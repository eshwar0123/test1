// src/modules/radiologist/pages/DicomViewer/dicom/utils/gpuLifecycle.js
//
// GPU lifetime of the viewer's rendering engines and MPR/MIP volumes.
//
// ONE set of WebGL contexts for the whole page. A Cornerstone RenderingEngine
// normally creates its own pool of WebGL contexts (7) and abandons them on
// destroy(). The viewer builds a new engine for every case, series and layout
// (2D / MPR / MIP / compare), so contexts and shaders were created and torn
// down constantly — the pattern that ends in a lost D3D11 device on Intel
// integrated graphics.
//
// createViewerEngine() still returns a normal, separate RenderingEngine per
// run (so engine ids, tool groups and annotation keys behave exactly as
// before), but every engine draws through the same context pool, created once
// and kept for the life of the page. Only one engine is alive at a time.
//
// Nothing here changes what is drawn.

import * as csCore from "@cornerstonejs/core";

export const GRAPHICS_LOST_MESSAGE =
  "Graphics context was lost. Reload the page to continue.";
export const GRAPHICS_UNAVAILABLE_MESSAGE =
  "Graphics (WebGL) is not available in this browser session. " +
  "Close all browser windows, reopen the browser and open the case again.";
/** Dispatched on `window` once when the browser takes the WebGL context away. */
export const GRAPHICS_LOST_EVENT = "onix:graphics-lost";

let sharedPool = null;   // Cornerstone WebGLContextPool, kept for the page
let liveEngine = null;   // the one engine currently drawing through it
let graphicsLost = false;
const lostCallbacks = new Map(); // engine -> callback

export const isGraphicsLost = () => graphicsLost;

/* csCore.RenderingEngine is a thin wrapper; the context pool, the viewports
   and the destroyed flag live on its `_implementation`. */
const implOf = (engine) => engine?._implementation || engine;

const rawContextOf = (canvas) => {
  try { return canvas.getContext("webgl2") || canvas.getContext("webgl"); }
  catch { return null; }
};

const poolGlWindows = (pool) => {
  try {
    return pool.getAllContexts()
      .map((w) => { try { return w.getOpenGLRenderWindow(); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
};

/**
 * Throw a readable error when the browser will not give us WebGL, instead of
 * letting vtk fail with "Cannot create proxy with a non-object as target or
 * handler" from inside `new RenderingEngine()`.
 */
export const assertGraphicsAvailable = (requireGpu = false) => {
  if (graphicsLost) throw new Error(GRAPHICS_LOST_MESSAGE);
  if (csCore.getShouldUseCPURendering?.()) {
    // Cornerstone started without a GPU; stack viewports render on the CPU,
    // volume viewports (MPR / MIP) cannot.
    if (requireGpu) throw new Error(GRAPHICS_UNAVAILABLE_MESSAGE);
    return;
  }
  if (sharedPool) return; // contexts already exist and are not lost
  const probe = document.createElement("canvas");
  probe.width = 1;
  probe.height = 1;
  const gl = rawContextOf(probe);
  if (!gl) throw new Error(GRAPHICS_UNAVAILABLE_MESSAGE);
  try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
};

const onContextLost = () => {
  if (graphicsLost) return;
  graphicsLost = true;
  console.error("[gpu] WebGL context lost");
  [...lostCallbacks.values()].forEach((cb) => {
    try { cb(); } catch (e) { console.error("[gpu] context-loss handler failed", e); }
  });
  try { window.dispatchEvent(new CustomEvent(GRAPHICS_LOST_EVENT)); } catch {}
};

const adoptPool = (pool) => {
  sharedPool = pool;
  const glWindows = poolGlWindows(pool);
  glWindows.forEach((w) => {
    try { w.getCanvas().addEventListener("webglcontextlost", onContextLost); } catch {}
  });
  let norm16 = null;
  try { norm16 = !!rawContextOf(glWindows[0].getCanvas())?.getExtension("EXT_texture_norm16"); } catch {}
  // norm16 true  -> 16-bit volumes use a 16-bit integer texture (2 bytes/voxel)
  // norm16 false -> they fall back to a 32-bit float texture (4 bytes/voxel)
  console.log("[gpu] WebGL context pool created for the page", { contexts: glWindows.length, norm16 });
};

/**
 * Create the rendering engine for one loader run. Replaces
 * `new csCore.RenderingEngine(id)`; dispose with destroyRenderingEngine().
 *
 * @param {string}  id          rendering engine id (unique per run, as before)
 * @param {boolean} requireGpu  true for volume viewports (MPR / MIP)
 */
export const createViewerEngine = (id, requireGpu = false) => {
  assertGraphicsAvailable(requireGpu);

  // One engine at a time on the shared contexts.
  if (liveEngine) destroyRenderingEngine(liveEngine);
  liveEngine = null;

  let engine;
  if (!sharedPool) {
    // First engine of the page: let Cornerstone build the pool, then keep it.
    engine = new csCore.RenderingEngine(id);
    if (implOf(engine).contextPool) adoptPool(implOf(engine).contextPool);
  } else {
    // Later engines: build without contexts of their own, attach the pool.
    const rendering = csCore.getConfiguration().rendering;
    const count = rendering.webGlContextCount;
    try {
      rendering.webGlContextCount = 0;
      engine = new csCore.RenderingEngine(id);
    } finally {
      rendering.webGlContextCount = count;
    }
    implOf(engine).contextPool = sharedPool;
  }

  const impl = implOf(engine);
  if (impl.contextPool && impl.contextPool === sharedPool) {
    // Any direct destroy() must also go through the shared-pool path.
    engine.destroy = () => destroyRenderingEngine(engine);
    if (impl !== engine) impl.destroy = () => destroyRenderingEngine(engine);
    liveEngine = engine;
  }
  return engine;
};

/** Call `onLost` once if the browser takes the WebGL context away while this engine is alive. */
export const watchGraphicsLoss = (engine, onLost) => {
  if (!engine) return;
  lostCallbacks.set(engine, onLost);
};

/**
 * Dispose a rendering engine created by createViewerEngine(): actors off the
 * viewports, the volume's 3D texture deleted from the GPU, viewports and their
 * renderers removed. The WebGL contexts themselves are kept for the next
 * engine.
 *
 * @param {object} engine    may be null / already destroyed
 * @param {object} [volume]  the volume shown in it, if any
 */
export const destroyRenderingEngine = (engine, volume) => {
  if (!engine) return;
  lostCallbacks.delete(engine);
  if (liveEngine === engine) liveEngine = null;
  const impl = implOf(engine);
  if (impl.hasBeenDestroyed) return;

  const pool = impl.contextPool;
  const usesSharedPool = !!pool && pool === sharedPool;

  let viewports = [];
  try { viewports = impl.getViewports(); } catch {}

  if (volume) {
    viewports.forEach((vp) => { try { vp.removeAllActors?.(); } catch {} });
    // Volume viewports all render in the pool's first context.
    const texture = volume.vtkOpenGLTexture;
    const glWindow = usesSharedPool ? poolGlWindows(pool)[0] : null;
    if (texture && glWindow && !graphicsLost) {
      try { texture.releaseGraphicsResources(glWindow); } catch {}
    }
  }

  const baseDestroy = Object.getPrototypeOf(impl).destroy;
  if (usesSharedPool) {
    // Take this engine's renderers out of the shared contexts, then detach the
    // pool so Cornerstone's destroy() does not delete it.
    viewports.forEach((vp) => { try { impl.disableElement(vp.id); } catch {} });
    impl.contextPool = null;
  }
  try { baseDestroy.call(impl); } catch {}
};

/* ─── MPR / MIP volume bookkeeping ──────────────────────────────
   Volume ids are stable per series, and only one of our volumes is kept in
   the Cornerstone volume cache at a time. Removing a volume here drops only
   the volume wrapper: the decoded slices stay in the image cache, which is
   shared with the stack view, so reopening the same series does not download
   or decode anything again. */

const VOLUME_ID_PREFIX = "cornerstoneStreamingImageVolume:onix_";
const volumeOwners = new Map(); // volumeId -> token of the run that owns it

export const seriesVolumeId = (kind, seriesUid) =>
  `${VOLUME_ID_PREFIX}${kind}_${seriesUid || `nouid_${Date.now()}`}`;

const removeVolumeIfCached = (volumeId) => {
  try {
    if (csCore.cache.getVolume(volumeId)) csCore.cache.removeVolumeLoadObject(volumeId);
  } catch {}
};

/** Take ownership of `volumeId` for one loader run; drops every other volume of ours. */
export const claimVolume = (volumeId) => {
  [...volumeOwners.keys()].forEach((id) => {
    if (id === volumeId) return;
    volumeOwners.delete(id);
    removeVolumeIfCached(id);
  });
  const token = Symbol(volumeId);
  volumeOwners.set(volumeId, token);
  return token;
};

/** Give the volume up on teardown. A newer run that re-claimed the id keeps it. */
export const releaseVolume = (volumeId, token) => {
  if (!volumeId || volumeOwners.get(volumeId) !== token) return;
  volumeOwners.delete(volumeId);
  removeVolumeIfCached(volumeId);
};

/** For a run that was cancelled while its volume was still being created. */
export const dropVolumeIfUnowned = (volumeId) => {
  if (volumeId && !volumeOwners.has(volumeId)) removeVolumeIfCached(volumeId);
};
