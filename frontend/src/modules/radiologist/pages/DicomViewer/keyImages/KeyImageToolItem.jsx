/**
 * KeyImageToolItem.jsx
 * Toolbar item "Key Image" — same look as the other viewer tools (vtb-btn + label).
 * Dropped into DicomToolbar / NiftiToolbar right after "Capture".
 *
 * Props: onAddKeyImage(), count, captureMode, disabled, toolItemStyle, toolLabelStyle
 */
import React from "react";
import "./keyImages.css";

export default function KeyImageToolItem({
  onAddKeyImage,
  count = 0,
  captureMode = false,
  disabled = false,
  toolItemStyle,
  toolLabelStyle,
}) {
  return (
    <div style={toolItemStyle} className="ki-tool-item">
      <button
        className="vtb-btn"
        onClick={() => !disabled && onAddKeyImage?.()}
        disabled={disabled}
        title="Add key image to report (snapshot of the active viewport)"
        aria-label="Add key image"
        style={{
          background: captureMode ? "#1e3a8a" : "#1f2937",
          color: disabled ? "#6b7280" : "#e5e7eb",
          border: captureMode ? "2px solid #3b82f6" : "1px solid #1e2a3a",
          borderRadius: 6,
          padding: "8px 10px",
          display: "flex",
          alignItems: "center",
          position: "relative",
          cursor: disabled ? "not-allowed" : "pointer",
        }}
      >
        <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 5.5h2.2l1-1.5h5.6l1 1.5H14v7H2v-7z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
          <circle cx="8" cy="9" r="2.2" stroke="currentColor" strokeWidth="1.2" />
          <path d="M12.5 1.5v2.4M11.3 2.7h2.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        {count > 0 && <span className="ki-badge">{count}</span>}
      </button>
      <span style={toolLabelStyle}>Key Image</span>
    </div>
  );
}
