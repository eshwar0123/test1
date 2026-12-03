/**
 * KeyImageCaptureBar.jsx
 * Floating bar shown over the viewer while the report's "+ Add Key Images" flow
 * is active: "N added · press Key Image on each slice · Done".
 *
 * Props: keyImages (from useKeyImages), onDone()
 */
import React from "react";
import "./keyImages.css";

export default function KeyImageCaptureBar({ keyImages: ki, onDone }) {
  if (!ki?.captureMode) return null;
  const n = ki.images.length;
  return (
    <div className="ki-capture-bar" role="status">
      <span className="ki-capture-dot" />
      <span>
        Adding key images for the report — <b>{n}</b> added. Scroll to the slice, then press <b>Key Image</b>.
      </span>
      <button
        type="button"
        className="ki-capture-done"
        onClick={() => {
          ki.stopCapture();
          onDone?.();
        }}
      >
        Done
      </button>
    </div>
  );
}
