// Background download of ONLY the series currently on screen, starting at the
// visible slice and working outward. Other series are downloaded when the user
// selects them, so they don't compete for the connection.
import { useEffect, useRef } from "react";
import * as csCore from "@cornerstonejs/core";
import { toSameOriginUrl } from "./useViewerDataLoader";
import { buildImageId } from "../utils/viewerUtils";

const CONCURRENCY = 6;
const POLL_MS = 400;
// Used only if series grouping failed or doesn't apply: slices either side.
const FALLBACK_WINDOW = 25;

const fileName = (url) => {
  let name = String(url || "").split("?")[0].split("/").pop() || "";
  // buildImageId may have encoded an already-encoded URL.
  for (let i = 0; i < 2; i++) {
    try { name = decodeURIComponent(name); } catch { break; }
  }
  return name;
};

/** [c, c+1, c-1, c+2, c-2, ...] */
const outward = (ids, centre) => {
  const out = [];
  for (let d = 0; d < ids.length; d++) {
    if (d === 0) out.push(ids[centre]);
    else {
      if (centre + d < ids.length) out.push(ids[centre + d]);
      if (centre - d >= 0) out.push(ids[centre - d]);
    }
  }
  return out.filter(Boolean);
};

/** One round-robin queue over several lists, so side-by-side panes fill together. */
const interleave = (lists) => {
  const out = new Set();
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) {
    lists.forEach((list) => { if (list[i]) out.add(list[i]); });
  }
  return [...out];
};

export default function useVisibleSeriesPrefetch({
  enabled,
  renderingEngineRef,
  series,          // useSeriesGrouping output, or null
  groupingPending, // true while series are still being worked out
}) {
  const latest = useRef({});
  latest.current = { series, groupingPending };

  useEffect(() => {
    if (!enabled) return undefined;
    let run = null; // { key, cancelled }

    const start = (key, queue) => {
      const mine = { key, cancelled: false };
      run = mine;
      let next = 0;
      const worker = async () => {
        while (!mine.cancelled && next < queue.length) {
          const id = queue[next++];
          try { await csCore.imageLoader.loadAndCacheImage(id); } catch { /* skip bad slice */ }
        }
      };
      for (let i = 0; i < CONCURRENCY; i++) worker();
    };

    const check = () => {
      const { series: groups, groupingPending: pending } = latest.current;
      if (pending) return;

      let viewports = [];
      try { viewports = renderingEngineRef.current?.getViewports?.() || []; } catch { return; }

      const targets = new Map(); // series key -> ordered imageIds
      for (const vp of viewports) {
        let current = null;
        try { current = vp.getCurrentImageId?.(); } catch { /* not mounted yet */ }
        if (!current) continue;
        const name = fileName(current);
        const group = groups?.find((s) => s.urls?.some((u) => fileName(u) === name));

        if (group) {
          if (targets.has(group.seriesUid)) continue;
          const ids = group.urls.map(toSameOriginUrl).map(buildImageId);
          const centre = group.urls.findIndex((u) => fileName(u) === name);
          targets.set(group.seriesUid, outward(ids, centre));
        } else {
          const ids = vp.getImageIds?.() || [];
          const at = ids.indexOf(current);
          if (at < 0 || ids.length < 2) continue;
          const from = Math.max(0, at - FALLBACK_WINDOW);
          const slice = ids.slice(from, at + FALLBACK_WINDOW + 1);
          // Restart only after moving well away from the last window.
          targets.set(`window:${vp.id}:${Math.floor(at / FALLBACK_WINDOW)}`, outward(slice, at - from));
        }
      }

      if (!targets.size) return;
      const key = [...targets.keys()].sort().join("|");
      if (run?.key === key) return;
      if (run) run.cancelled = true;
      start(key, interleave([...targets.values()]));
    };

    const timer = setInterval(check, POLL_MS);
    return () => {
      clearInterval(timer);
      if (run) run.cancelled = true;
    };
  }, [enabled, renderingEngineRef]);
}
