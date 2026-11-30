// What each stack viewport is showing right now, taken from the image on screen:
//   bValueByViewport: { [viewportId]: "b1000" }
//   seriesByViewport: { [viewportId]: <entry of the grouped series list> }
// Updating on every render event also re-renders the overlay after a series switch.
import { useEffect, useMemo, useState } from "react";
import * as csCore from "@cornerstonejs/core";

/** Same key for a series URL and the imageId built from it. */
const imageKey = (url) => {
  let key = String(url || "")
    .replace(/^wadouri:/i, "")
    .split("?")[0]
    .replace(/^[a-z]+:\/\/[^/]+/i, "")
    .replace(/^\/api\/radiology\/file/, "");
  // buildImageId may have encoded an already-encoded URL.
  for (let i = 0; i < 2; i++) {
    try { key = decodeURIComponent(key); } catch { break; }
  }
  return key;
};

export default function useBValueLabels(series) {
  const byImage = useMemo(() => {
    const map = new Map();
    (series || []).forEach((s) => s.urls?.forEach((url, i) => {
      map.set(imageKey(url), { series: s, bValue: s.bValues?.[i] ?? null });
    }));
    return map;
  }, [series]);

  const [shown, setShown] = useState({}); // viewportId -> entry of byImage

  useEffect(() => {
    const update = (viewportId, renderingEngineId) => {
      let imageId = null;
      try {
        imageId = csCore.getRenderingEngine(renderingEngineId)
          ?.getViewport(viewportId)?.getCurrentImageId?.();
      } catch { return; }
      const entry = (imageId && byImage.get(imageKey(imageId))) || null;
      setShown((prev) => {
        const old = prev[viewportId] ?? null;
        const unchanged = old?.series === entry?.series && old?.bValue === entry?.bValue;
        return unchanged ? prev : { ...prev, [viewportId]: entry };
      });
    };
    // Element events don't bubble, but a capturing listener still sees them.
    const onRender = (e) => update(e.detail?.viewportId, e.detail?.renderingEngineId);
    const event = csCore.Enums.Events.IMAGE_RENDERED;
    document.addEventListener(event, onRender, true);
    // Images already on screen when the series information arrives.
    (csCore.getRenderingEngines?.() || []).forEach((engine) =>
      engine.getViewports().forEach((vp) => update(vp.id, engine.id)));
    return () => document.removeEventListener(event, onRender, true);
  }, [byImage]);

  return useMemo(() => {
    const bValueByViewport = {};
    const seriesByViewport = {};
    Object.entries(shown).forEach(([viewportId, entry]) => {
      if (!entry) return;
      seriesByViewport[viewportId] = entry.series;
      if (entry.bValue != null) bValueByViewport[viewportId] = `b${Math.round(entry.bValue)}`;
    });
    return { bValueByViewport, seriesByViewport };
  }, [shown]);
}
