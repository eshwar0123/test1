// src/modules/radiologist/pages/DicomViewer/hooks/useVolumeMprLoader.js
//
// 3-PANE VOLUME MPR — axial / sagittal / coronal reformats of ONE series.
//
// Strategy: register unconditional metadata providers for imagePixelModule and
// imagePlaneModule BEFORE calling createAndCacheVolume, so the volume can be
// allocated without a warm-up of every slice.
//
// Slices use the SAME same-origin imageIds as the stack viewer, so anything
// already viewed or prefetched is reused instead of downloaded again. Loading
// is progressive, middle slice first; progress is reported via onProgress.

import { useEffect } from "react";
import * as csCore from "@cornerstonejs/core";
import dicomParser from "dicom-parser";
import {
  ToolGroupManager,
  Enums as ToolsEnums,
  StackScrollTool,
  PanTool,
  ZoomTool,
  WindowLevelTool,
  LengthTool,
  RectangleROITool,
  CircleROITool,
  PlanarFreehandROITool,
  ArrowAnnotateTool,
} from "@cornerstonejs/tools";
import { initCornerstoneOnce } from "./useCornerstoneInit";
import { toSameOriginUrl } from "./useViewerDataLoader";
import { buildImageId, waitForElementsReady } from "../utils/viewerUtils";
import { applyProjectionToViewports } from "../dicom/utils/projectionModes";
import {
  GRAPHICS_LOST_MESSAGE,
  GRAPHICS_UNAVAILABLE_MESSAGE,
  createViewerEngine,
  watchGraphicsLoss,
  destroyRenderingEngine,
  seriesVolumeId,
  claimVolume,
  releaseVolume,
  dropVolumeIfUnowned,
} from "../dicom/utils/gpuLifecycle";

export const MPR_VP_IDS = ["MPR_VOL_AX", "MPR_VOL_SAG", "MPR_VOL_COR"];

// How often the panes are redrawn while the volume is still streaming in.
const STREAM_RENDER_INTERVAL_MS = 1000;

const ORIENTATIONS = () => {
  const O = csCore.Enums.OrientationAxis;
  return [O.AXIAL, O.SAGITTAL, O.CORONAL];
};

const safeAddTool = (tg, name, opts) => {
  try { tg.addTool(name, opts); }
  catch (e) { if (!String(e?.message || e).includes("already")) throw e; }
};

export default function useVolumeMprLoader({
  enabled,
  seriesUid,
  availableSeries,
  refs,
  setError,
  setLoading,
  renderingEngineRef,
  renderingEngineIdRef,
  toolGroupIdRef,
  viewportIdsRef,
  getProjection,
  onReady,
  onProgress,
}) {
  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let localEngine = null;
    let localTgId = null;
    let localVolume = null;
    let localVolumeId = null;
    let volumeToken = null;
    let progressTimer = null;
    let lastStreamRenderAt = 0;
    let lastStreamRenderFrames = -1;
    let tornDown = false;
    const registeredProviders = [];

    // Shared by effect cleanup and by a lost graphics context. Order matters:
    // stop loading, free the GPU side (actors, 3D texture, engine, WebGL
    // contexts), then drop the volume from the Cornerstone volume cache.
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      cancelled = true;
      clearInterval(progressTimer);
      onProgress?.(null);
      // Drop this volume's queued slice requests.
      try { localVolume?.cancelLoading(); } catch {}
      // Clean up registered providers so they don't leak across mode switches
      registeredProviders.forEach((p) => {
        try { csCore.metaData.removeProvider(p); } catch {}
      });
      try { if (localTgId) ToolGroupManager.destroyToolGroup(localTgId); } catch {}
      destroyRenderingEngine(localEngine, localVolume);
      if (renderingEngineRef.current === localEngine) renderingEngineRef.current = null;
      // Removes only the volume wrapper. Never purge the image cache here: it
      // is shared with the stack view.
      releaseVolume(localVolumeId, volumeToken);
    };

    // Capture specific internal Cornerstone3D console.warn messages so we
    // can surface them directly in the on-screen error, instead of needing
    // DevTools console access to see whether a known failure mode (cache
    // eviction, image-not-found) occurred during this attempt.
    const capturedWarnings = [];
    const WATCH_PATTERNS = ["purged from the cache", "Image not found for imageId", "truncated fetch"];
    const originalWarn = console.warn.bind(console);
    console.warn = (...args) => {
      try {
        const text = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
        if (WATCH_PATTERNS.some((p) => text.includes(p))) {
          capturedWarnings.push(text.slice(0, 200));
        }
      } catch {}
      originalWarn(...args);
    };

    const run = async () => {
      try {
        setLoading?.(true);
        setError?.(null);
        onProgress?.(null);
        console.log("[volMpr] 3-pane setup START", { seriesUid });

        await initCornerstoneOnce();
        if (cancelled) return;

        await new Promise((r) => setTimeout(r, 120));
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        if (cancelled) return;

        // ── Wait for all three elements to mount ──────────────────────────
        const els = () => (refs || []).map((r) => r?.current);
        let ready = false;
        for (let attempt = 0; attempt < 25 && !cancelled; attempt++) {
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const e = els();
          if (e.length === 3 && e.every((x) => x && x.clientWidth > 0 && x.clientHeight > 0)) {
            ready = true; break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (cancelled) return;
        if (!ready) ready = await waitForElementsReady(els());
        if (!ready) throw new Error("MPR viewports not ready (layout 0 size).");
        const [axEl, sagEl, corEl] = els();

        // ── Find the selected series ──────────────────────────────────────
        const series = availableSeries?.find?.((s) => s.seriesUid === seriesUid);
        if (!series || !Array.isArray(series.urls) || series.urls.length === 0) {
          throw new Error("No series selected for MPR.");
        }

        // Cornerstone's image cache evicts old entries once it hits its max
        // size (default is fairly small relative to a long browsing session
        // with many series already opened) — confirmed via the internal
        // "purged from the cache before it completed loading" warning.
        // purgeCache() itself is NOT safe to call here: if this effect
        // re-fires quickly (switching series, a re-render), a NEW run's
        // purge can wipe out a PREVIOUS run's still-in-flight prefetches,
        // which are cornerstone-internal and don't stop just because our
        // own `cancelled` flag is set. Only raise the ceiling — never purge.
        try {
          csCore.cache.setMaxCacheSize(3 * 1024 * 1024 * 1024); // 3GB
        } catch (cacheErr) {
          console.warn("[volMpr] cache resize failed:", cacheErr?.message);
        }

        // Same URL → imageId mapping as useViewerDataLoader, so the Cornerstone
        // cache and the browser HTTP cache are shared with the stack view.
        const sliceUrls = series.urls.map(toSameOriginUrl);
        const imageIds = sliceUrls.map(buildImageId);
        if (imageIds.length < 3) {
          throw new Error("MPR needs a multi-slice series (3+ slices).");
        }
        const midIndex = Math.floor(imageIds.length / 2);

        // ── Register metadata providers BEFORE volume build ───────────────
        // The streaming volume builder needs imagePixelModule AND
        // imagePlaneModule for every imageId BEFORE it allocates the voxel
        // array. Instead of relying on loadAndCacheImage warm-up (which
        // fails on S3 blob URLs), we register providers directly from
        // the series object + safe MR defaults. volume.load() will then
        // load actual pixel data via the WADO loader.
        const imageIdSet = new Set(imageIds);

        // series.rows/columns/etc come from useSeriesGrouping's lightweight,
        // range-limited header parse, which can silently miss group 0028
        // tags for some files/vendors — when that happens `series.rows` is
        // null and the `|| 512` fallback kicks in with a value that has NO
        // relationship to the real image, guaranteeing every per-frame pixel
        // insertion fails (confirmed: a 260x320 series wrongly declared as
        // 512x512 produced a fully empty volume with zero WebGL errors and
        // no thrown exception — completely silent). Re-parsing the first
        // actual file directly here, with a real (non-range-limited) fetch,
        // is the only way to guarantee these values are correct before we
        // commit to allocating the whole volume around them.
        let realRows = series.rows;
        let realColumns = series.columns;
        let realBitsAllocated = series.bitsAllocated;
        let realPixelSpacing = series.pixelSpacing;
        try {
          // Only the header is needed, so ask for the first 64 KB.
          const res = await fetch(sliceUrls[0], { headers: { Range: "bytes=0-65535" } });
          const buf = new Uint8Array(await res.arrayBuffer());
          let ds;
          try {
            ds = dicomParser.parseDicom(buf, { untilTag: "x7fe00010" });
          } catch (e) {
            ds = e && typeof e === "object" && e.dataSet ? e.dataSet : null;
          }
          if (ds) {
            const dsRows = ds.uint16("x00280010");
            const dsCols = ds.uint16("x00280011");
            const dsBitsAlloc = ds.uint16("x00280100");
            const dsPixSpacing = ds.string("x00280030");
            if (Number.isFinite(dsRows) && dsRows > 0) realRows = dsRows;
            if (Number.isFinite(dsCols) && dsCols > 0) realColumns = dsCols;
            if (Number.isFinite(dsBitsAlloc) && dsBitsAlloc > 0) realBitsAllocated = dsBitsAlloc;
            if (dsPixSpacing) {
              const parts = String(dsPixSpacing).split("\\").map(Number);
              if (parts.length >= 2 && parts.every(Number.isFinite)) realPixelSpacing = parts;
            }
            if (realRows !== series.rows || realColumns !== series.columns) {
              console.warn(
                `[volMpr] series.rows/columns (${series.rows}x${series.columns}) disagreed with ` +
                `direct re-parse (${realRows}x${realColumns}) — using the re-parsed values.`
              );
            }
          }
        } catch (probeErr) {
          console.warn("[volMpr] direct dimension re-parse failed, falling back to series metadata:", probeErr?.message);
        }

        // — imagePixelModule: uniform for all slices in an MR series.
        const rows = realRows || 512;
        const columns = realColumns || 512;
        const bitsAllocated = realBitsAllocated ?? 16;
        // Declaring the REAL BitsStored/HighBit (e.g. 12/11 for a common MR
        // encoding that allocates 16 bits but only uses 12) triggers a
        // Cornerstone3D/WebGL texture-upload bug — texSubImage3D rejects the
        // buffer as "not big enough" when bitsStored != bitsAllocated (same
        // class of bug as cornerstonejs/cornerstone3D#1379, a known
        // int16/uint16 buffer-size mismatch in the volume texture path).
        // The physical memory layout is genuinely bitsAllocated-wide either
        // way, so keeping stored==allocated here only affects the *declared*
        // precision Cornerstone reports, not the actual pixel values or the
        // window/level range we compute separately — but it avoids the
        // texture allocator taking the broken code path entirely.
        const bitsStored = bitsAllocated;
        const highBit = bitsAllocated - 1;
        const pixelRepresentation = series.pixelRepresentation ?? 1; // signed (standard for MR)
        const pixelProvider = (type, imageId) => {
          if (type !== "imagePixelModule") return;
          if (!imageIdSet.has(imageId)) return;
          return {
            bitsAllocated,
            bitsStored,
            highBit,
            pixelRepresentation,
            samplesPerPixel: 1,
            photometricInterpretation: "MONOCHROME2",
            rows,
            columns,
          };
        };
        csCore.metaData.addProvider(pixelProvider, 10000);
        registeredProviders.push(pixelProvider);

        // — imagePlaneModule: per-slice geometry from series.positions/iop.
        const pos = Array.isArray(series.positions) ? series.positions : [];
        const iop = Array.isArray(series.iop) && series.iop.length >= 6
          ? series.iop : [1, 0, 0, 0, 1, 0];
        const forUID = series.frameOfReferenceUID || "SYNTHETIC_MPR";

        // In-plane pixel spacing (row, column) in mm/px, from DICOM tag
        // (0028,0030). Falls back to isotropic 1mm/px only when a series
        // genuinely has none (e.g. a synthetic/derived stack).
        const [rowSpacing, colSpacing] = Array.isArray(realPixelSpacing) && realPixelSpacing.length >= 2
          ? realPixelSpacing
          : [1, 1];

        // Derive spacing from real positions if available
        let spacing = 1;
        if (pos.length >= 2 && Array.isArray(pos[0]) && Array.isArray(pos[1])) {
          const dx = (pos[1][0]||0) - (pos[0][0]||0);
          const dy = (pos[1][1]||0) - (pos[0][1]||0);
          const dz = (pos[1][2]||0) - (pos[0][2]||0);
          const d = Math.sqrt(dx*dx + dy*dy + dz*dz);
          if (d > 0.01) spacing = d;
        }

        const posMap = new Map();
        imageIds.forEach((id, idx) => {
          const pp = Array.isArray(pos[idx]) && pos[idx].length >= 3
            ? pos[idx] : [0, 0, idx * spacing];
          posMap.set(id, pp);
        });

        const planeProvider = (type, imageId) => {
          if (type !== "imagePlaneModule") return;
          if (!posMap.has(imageId)) return;
          return {
            imageOrientationPatient: iop,
            imagePositionPatient: posMap.get(imageId),
            pixelSpacing: [rowSpacing, colSpacing],
            rowPixelSpacing: rowSpacing,
            columnPixelSpacing: colSpacing,
            rows,
            columns,
            sliceThickness: spacing,
            spacingBetweenSlices: spacing,
            frameOfReferenceUID: forUID,
            usingDefaultValues: false,
          };
        };
        csCore.metaData.addProvider(planeProvider, 10000);
        registeredProviders.push(planeProvider);

        // — generalSeriesModule: modality info.
        const seriesProvider = (type, imageId) => {
          if (type !== "generalSeriesModule") return;
          if (!imageIdSet.has(imageId)) return;
          return { modality: series.modality || "MR" };
        };
        csCore.metaData.addProvider(seriesProvider, 10000);
        registeredProviders.push(seriesProvider);

        // Verify both modules resolve
        const testPx = csCore.metaData.get("imagePixelModule", imageIds[0]);
        const testPl = csCore.metaData.get("imagePlaneModule", imageIds[0]);
        console.log("[volMpr] metadata check — pixel:", !!testPx, "plane:", !!testPl);

        // ── Engine + orthographic viewports ───────────────────────────────
        const reId = `volmpr_engine_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const tgId = `volmpr_tools_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        renderingEngineIdRef.current = reId;
        toolGroupIdRef.current = tgId;
        localTgId = tgId;

        // Draws through the page's shared WebGL contexts; fails with a readable
        // message when the browser has no WebGL to give.
        const engine = createViewerEngine(reId, true);
        localEngine = engine;
        renderingEngineRef.current = engine;
        watchGraphicsLoss(engine, () => {
          if (cancelled) return;
          console.error("[volMpr] WebGL context lost");
          teardown();
          setLoading?.(false);
          setError?.(GRAPHICS_LOST_MESSAGE);
        });

        const [oAx, oSag, oCor] = ORIENTATIONS();
        engine.setViewports([
          { viewportId: MPR_VP_IDS[0], type: csCore.Enums.ViewportType.ORTHOGRAPHIC, element: axEl,  defaultOptions: { orientation: oAx,  background: [0, 0, 0] } },
          { viewportId: MPR_VP_IDS[1], type: csCore.Enums.ViewportType.ORTHOGRAPHIC, element: sagEl, defaultOptions: { orientation: oSag, background: [0, 0, 0] } },
          { viewportId: MPR_VP_IDS[2], type: csCore.Enums.ViewportType.ORTHOGRAPHIC, element: corEl, defaultOptions: { orientation: oCor, background: [0, 0, 0] } },
        ]);
        viewportIdsRef.current = [...MPR_VP_IDS];
        engine.resize(true, false);

        // ── Build volume ─────────────────────────────────────────────────────────
        // Load the middle slice first: it supplies the auto window.
        const midImage = await csCore.imageLoader.loadAndCacheImage(imageIds[midIndex]);
        if (cancelled) return;

        // Stable per series; only one of our volumes is kept alive at a time.
        const volumeId = seriesVolumeId("mpr", seriesUid);
        localVolumeId = volumeId;
        volumeToken = claimVolume(volumeId);
        const volume = await csCore.volumeLoader.createAndCacheVolume(volumeId, { imageIds });
        if (cancelled) {
          // Closed while the volume was being created: do not leave it cached.
          dropVolumeIfUnowned(volumeId);
          return;
        }
        localVolume = volume;

        // Fetch order: middle slice outward (default is first-to-last).
        const centre = (volume.imageIds.length - 1) / 2;
        const loadOrder = volume.imageIds
          .map((id, i) => ({ id, distance: Math.abs(i - centre) }))
          .sort((a, b) => a.distance - b.distance)
          .map((entry) => entry.id);
        // Cornerstone reverses the request list before queueing it.
        volume.getImageLoadRequests = (priority) =>
          volume.getImageIdsRequests([...loadOrder].reverse(), priority);

        // load() returns immediately; slices keep arriving and the viewports
        // re-render as they do. Poll the counters so the user can see when the
        // volume is still incomplete.
        // Cornerstone would re-render all three panes every few slices while
        // the volume streams in. Render on a 1 s throttle instead, and once
        // more when the last slice has arrived (see reportProgress).
        volume.autoRenderOnLoad = false;
        volume.load();
        const total = volume.imageIds.length;
        const reportProgress = () => {
          const processed = volume.framesProcessed || 0;
          const loaded = volume.framesLoaded || 0;
          const done = processed >= total;
          const failed = processed - loaded;
          const now = Date.now();
          if (
            !cancelled &&
            processed !== lastStreamRenderFrames &&
            (done || now - lastStreamRenderAt >= STREAM_RENDER_INTERVAL_MS)
          ) {
            lastStreamRenderFrames = processed;
            lastStreamRenderAt = now;
            try { engine.renderViewports(MPR_VP_IDS); } catch {}
          }
          if (done) {
            clearInterval(progressTimer);
            if (loaded === 0) {
              onProgress?.(null);
              setError?.("MPR could not load any slice of this series.");
              return;
            }
          }
          onProgress?.(done && failed === 0 ? null : { loaded, failed, total, done });
        };
        progressTimer = setInterval(reportProgress, 250);
        reportProgress();

        // Initial window: the series' own values, else the 1st-99th percentile
        // of the middle slice (the full volume is not in memory yet).
        let voiRange = null;
        if (Number.isFinite(series.defaultWindowCenter) && Number.isFinite(series.defaultWindowWidth)) {
          const wc = series.defaultWindowCenter;
          const ww = series.defaultWindowWidth;
          voiRange = { lower: wc - ww / 2, upper: wc + ww / 2 };
        } else {
          try {
            const sorted = Float32Array.from(midImage.getPixelData()).sort();
            const lower = sorted[Math.floor(sorted.length * 0.01)];
            const upper = sorted[Math.floor(sorted.length * 0.99)];
            if (upper > lower) voiRange = { lower, upper };
          } catch { /* viewport keeps its own default */ }
        }

        // MR only (CT windows are left exactly as they were). The series window
        // is read from ONE file's header, and for MR it can be far from what the
        // volume holds, which shows as flat grey / near-black panes. If it does
        // not fit the middle slice, use that slice's 1st-99th percentile.
        if (voiRange && series.modality !== "CT") {
          try {
            const sorted = Float32Array.from(midImage.getPixelData()).sort();
            const p1 = sorted[Math.floor(sorted.length * 0.01)];
            const p99 = sorted[Math.floor(sorted.length * 0.99)];
            const dataSpan = p99 - p1;
            const windowSpan = voiRange.upper - voiRange.lower;
            const misses = voiRange.upper <= p1 || voiRange.lower >= p99;
            const tooWide = windowSpan > 5 * dataSpan;
            const replace = dataSpan > 0 && (misses || tooWide);
            console.log("[volMpr] window check", {
              modality: series.modality, seriesWindow: voiRange, p1, p99,
              min: sorted[0], max: sorted[sorted.length - 1], replaced: replace,
            });
            if (replace) voiRange = { lower: p1, upper: p99 };
          } catch { /* keep the series window */ }
        }

        for (const vpId of MPR_VP_IDS) {
          if (cancelled) return;
          const vp = engine.getViewport(vpId);
          await vp.setVolumes([{ volumeId }]);
          // resetCamera() can reset VOI back to its own auto default, so it
          // must run BEFORE we apply our explicit window — otherwise it
          // silently clobbers the voiRange set right after it.
          vp.resetCamera?.();
          if (voiRange) { try { vp.setProperties({ voiRange }, volumeId); } catch {} }
        }
        if (cancelled) return;
        engine.renderViewports(MPR_VP_IDS);

        // ── Tool group ────────────────────────────────────────────────────
        let tg = ToolGroupManager.getToolGroup(tgId) || ToolGroupManager.createToolGroup(tgId);
        if (!tg) throw new Error("Failed to create MPR tool group.");
        safeAddTool(tg, StackScrollTool.toolName);
        safeAddTool(tg, PanTool.toolName);
        safeAddTool(tg, ZoomTool.toolName);
        safeAddTool(tg, WindowLevelTool.toolName);
        safeAddTool(tg, LengthTool.toolName);
        safeAddTool(tg, RectangleROITool.toolName);
        safeAddTool(tg, CircleROITool.toolName);
        safeAddTool(tg, PlanarFreehandROITool.toolName);
        safeAddTool(tg, ArrowAnnotateTool.toolName, {
          configuration: {
            arrowFirst: true,
            getTextCallback: (cb) => cb(" "),
            changeTextCallback: (d, e, cb) => cb(" "),
          },
        });
        MPR_VP_IDS.forEach((id) => { try { tg.addViewport(id, reId); } catch {} });
        tg.setToolActive(PanTool.toolName, {
          bindings: [{ mouseButton: ToolsEnums.MouseBindings.Auxiliary }],
        });
        tg.setToolActive(WindowLevelTool.toolName, {
          bindings: [
            { mouseButton: ToolsEnums.MouseBindings.Primary },
            { mouseButton: ToolsEnums.MouseBindings.Secondary },
          ],
        });

        const proj = getProjection?.() || {};
        applyProjectionToViewports(engine, MPR_VP_IDS, proj.mode, proj.slabThicknessMm, proj.quality);
        engine.renderViewports(MPR_VP_IDS);

        setLoading?.(false);
        onReady?.();
        console.log("[volMpr] 3-pane ready ✓");
      } catch (e) {
        if (cancelled) return;
        console.error("[volMpr] setup failed:", e);
        // Fold any captured internal warnings into the on-screen message so
        // the actual cause (cache eviction, missing image, truncated fetch)
        // is visible without needing to open DevTools at all.
        if (e?.message === GRAPHICS_UNAVAILABLE_MESSAGE || e?.message === GRAPHICS_LOST_MESSAGE) {
          setError?.(e.message);
          setLoading?.(false);
          return;
        }
        const uniqueWarnings = [...new Set(capturedWarnings)];
        const suffix = uniqueWarnings.length
          ? ` [DIAG: ${uniqueWarnings.length} internal warning(s) — ${uniqueWarnings.slice(0, 2).join(" | ")}]`
          : " [DIAG: no matching internal warnings captured]";
        setError?.((e?.message || "Failed to set up MPR view.") + suffix);
        setLoading?.(false);
      } finally {
        console.warn = originalWarn;
      }
    };

    run();

    return teardown;
  }, [enabled, seriesUid]); // eslint-disable-line react-hooks/exhaustive-deps
}
