// Downloads the main series of the next few pending cases into the browser's HTTP
// cache while the radiologist is on the worklist, so opening them is quick.
// Nothing is decoded or kept in memory. Stops as soon as the signal aborts
// (leaving the worklist, e.g. by opening a case).
//
// Turn off in one browser: localStorage.setItem("onixPrefetch", "off")
import { toSameOriginUrl } from "../hooks/useViewerDataLoader";
import { buildImageId } from "../utils/viewerUtils";

export const LIMITS = {
  cases: 2,
  bytes: 150 * 1024 * 1024, // per browser tab session, counted uncompressed
  slices: 600,              // per series
  parallel: 3,
};
const PRIORITY = { stat: 0, urgent: 1, routine: 2 };

let bytesUsed = 0;
const finished = new Set(); // case ids already fetched in this tab

const connectionAllows = () => {
  const c = navigator.connection;
  if (!c) return true;
  return !c.saveData && (!c.effectiveType || c.effectiveType === "4g") && !(c.downlink < 5);
};

export const pickCases = (cases) =>
  (cases || [])
    .filter((c) => c.storageType === "s3" && c.s3Key && c.status !== "completed")
    .filter((c) => !/\.nii(\.gz)?$/i.test(c.s3Key))
    .sort((a, b) => (PRIORITY[a.priority] ?? 3) - (PRIORITY[b.priority] ?? 3))
    .slice(0, LIMITS.cases);

async function mainSeriesUrls(item, options) {
  const prefix = item.s3Key.substring(0, item.s3Key.lastIndexOf("/") + 1);
  if (!prefix) return [];
  const query = `prefix=${encodeURIComponent(prefix)}`;

  const manifestRes = await fetch(`/api/radiology/s3-manifest?${query}`, options);
  if (manifestRes.status !== 200) return [];
  const manifest = await manifestRes.json();
  // "Main" = the series with the most slices that is not a scout.
  const main = (manifest.series || [])
    .filter((s) => !s.isScout && s.keys?.length)
    .sort((a, b) => b.keys.length - a.keys.length)[0];
  if (!main) return [];

  const listRes = await fetch(`/api/storage/presigned-series?${query}`, options);
  if (!listRes.ok) return [];
  const list = await listRes.json();
  const byKey = new Map((list.urls || []).map((u) => [u.key, u.url]));

  // Must be exactly the URL the viewer will request, or the cache is not reused.
  return main.keys
    .slice(0, LIMITS.slices)
    .map((key) => byKey.get(key))
    .filter(Boolean)
    .map((url) => buildImageId(toSameOriginUrl(url)).replace(/^wadouri:/, ""));
}

// Ask the server to have the series list ready for the next pending cases. Small
// requests, so this also runs on slow connections.
const WARM_CASES = 5;
async function warmManifests(cases, signal) {
  const pending = (cases || [])
    .filter((c) => c.storageType === "s3" && c.s3Key && c.status !== "completed")
    .filter((c) => !/\.nii(\.gz)?$/i.test(c.s3Key))
    .sort((a, b) => (PRIORITY[a.priority] ?? 3) - (PRIORITY[b.priority] ?? 3))
    .slice(0, WARM_CASES);
  for (const item of pending) {
    if (signal.aborted) return;
    const prefix = item.s3Key.substring(0, item.s3Key.lastIndexOf("/") + 1);
    try {
      await fetch(`/api/radiology/series-manifest?prefix=${encodeURIComponent(prefix)}&warm=1`, { signal });
    } catch { /* not essential */ }
  }
}

export async function prefetchWorklist(cases, signal) {
  await warmManifests(cases, signal);
  if (localStorage.getItem("onixPrefetch") === "off" || !connectionAllows()) return;

  let token = null;
  try { token = JSON.parse(localStorage.getItem("auth") || "{}")?.token; } catch { /* none */ }
  if (!token) return;
  const options = { signal, headers: { Authorization: `Bearer ${token}` } };

  for (const item of pickCases(cases)) {
    if (signal.aborted || bytesUsed >= LIMITS.bytes) return;
    if (finished.has(item.id)) continue;
    try {
      const urls = await mainSeriesUrls(item, options);
      let next = 0;
      let failed = 0;
      const worker = async () => {
        while (next < urls.length && bytesUsed < LIMITS.bytes && !signal.aborted) {
          const res = await fetch(urls[next++], { ...options, priority: "low" });
          if (!res.ok) {
            failed += 1;
            if (failed > 3) return;
            continue;
          }
          bytesUsed += (await res.arrayBuffer()).byteLength;
        }
      };
      await Promise.all(Array.from({ length: LIMITS.parallel }, worker));
      if (!signal.aborted) finished.add(item.id);
    } catch (e) {
      if (signal.aborted) return;
      console.warn("[prefetch] skipped a case:", e?.message || e);
    }
  }
}
