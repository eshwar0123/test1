/**
 * useKeyImagesHost.js
 * Keeps a <div data-key-images-host contenteditable="false"> inside the report
 * editor (after ADVICE / Clinical Advice) so KeyImagesSection can be portaled into
 * the report. Templates / History / AI rewrites replace editor.innerHTML, so a
 * MutationObserver re-creates the host whenever it disappears.
 */
import { useEffect, useRef, useState } from "react";
import { ensureKeyImagesHost, KEY_IMAGES_HOST_ATTR } from "./keyImagesUtils";

export default function useKeyImagesHost(reportEditorRef, enabled = true) {
  const [host, setHost] = useState(null);
  const hostRef = useRef(null);

  useEffect(() => {
    const root = reportEditorRef?.current;
    if (!root || !enabled) {
      hostRef.current = null;
      setHost(null);
      return undefined;
    }

    let raf = 0;
    const sync = () => {
      raf = 0;
      const r = reportEditorRef.current;
      if (!r) return;
      const current = hostRef.current;
      if (current && r.contains(current)) return;            // still mounted — nothing to do
      const next = ensureKeyImagesHost(r);
      if (next && next !== current) {
        // A restored History version carries the old (stale) React markup — clear it.
        if (next.hasAttribute(KEY_IMAGES_HOST_ATTR) && next.childNodes.length && next !== current) {
          next.innerHTML = "";
        }
        hostRef.current = next;
        setHost(next);
      } else if (!next && current) {
        hostRef.current = null;
        setHost(null);
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(sync);
    };

    sync();
    const mo = new MutationObserver(schedule);
    mo.observe(root, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [reportEditorRef, enabled]);

  return host;
}
