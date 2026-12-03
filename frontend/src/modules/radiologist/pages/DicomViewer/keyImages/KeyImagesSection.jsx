/**
 * KeyImagesSection.jsx
 * "Key Images" block inside the report editor, after ADVICE / Clinical Advice.
 * Rendered through a portal into the host kept by useKeyImagesHost.
 *
 *   no images   → "+ Add Key Images" tile → viewer capture mode (press "Key Image" per slice)
 *   drafts      → thumbnails 2-per-row ("Image 1 / Image 2", click caption to rename, × to remove)
 *                 + "Confirm N key images"
 *   confirmed   → locked grid + "Edit key images"
 *   readOnly    → grid only
 *
 * Props: host (DOM node), keyImages (from useKeyImages), onAddClick(), readOnly
 */
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import "./keyImages.css";

export default function KeyImagesSection({ host, keyImages: ki, onAddClick, readOnly = false, title = "Key Images" }) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [captionEdit, setCaptionEdit] = useState(null); // { id, value }

  useEffect(() => {
    if (ki?.hasDrafts) setEditing(true);
  }, [ki?.hasDrafts]);

  if (!host || !ki) return null;

  const images = ki.images || [];
  const canEdit = !readOnly && (editing || images.length === 0);

  const handleAdd = () => {
    ki.startCapture();
    setEditing(true);
    onAddClick?.();
  };

  const handleConfirm = async () => {
    setConfirming(true);
    try {
      await ki.confirm();
      setEditing(false);
    } catch (e) {
      alert(`Could not confirm key images: ${e?.message || "error"}`);
    } finally {
      setConfirming(false);
    }
  };

  const commitCaption = async () => {
    if (!captionEdit) return;
    const { id, value } = captionEdit;
    setCaptionEdit(null);
    const current = images.find((i) => i.id === id);
    if (current && current.caption !== value) {
      try { await ki.updateCaption(id, value); } catch (e) { console.warn("[keyImages] caption save failed", e); }
    }
  };

  if (readOnly && images.length === 0) return null;

  const content = (
    <section className="ki-section" contentEditable={false} suppressContentEditableWarning>
      <div className="ki-section-head">
        <div className="report-sec-title ki-title">{title}</div>
        {!readOnly && images.length > 0 && !canEdit && (
          <button type="button" className="ki-link" onClick={() => setEditing(true)}>
            Edit key images
          </button>
        )}
        {!readOnly && canEdit && images.length > 0 && (
          <span className="ki-hint">click a caption to rename · × to remove</span>
        )}
      </div>

      {ki.error && <div className="ki-error">{ki.error}</div>}

      <div className="ki-grid">
        {images.map((img, i) => (
          <figure key={img.id} className={`ki-figure ${img.pending ? "ki-pending" : ""}`}>
            <div className="ki-thumb">
              <img src={img.file_url || img.url} alt={img.caption || `Image ${i + 1}`} draggable={false} />
              {img.pending && <span className="ki-spinner" />}
              {canEdit && !img.pending && (
                <button type="button" className="ki-remove" title="Remove key image" onClick={() => ki.remove(img.id)}>
                  ×
                </button>
              )}
              {img.status === "draft" && !img.pending && !readOnly && <span className="ki-draft-tag">draft</span>}
            </div>
            <figcaption>
              {canEdit && captionEdit?.id === img.id ? (
                <input
                  autoFocus
                  className="ki-caption-input"
                  value={captionEdit.value}
                  maxLength={200}
                  onChange={(e) => setCaptionEdit({ id: img.id, value: e.target.value })}
                  onBlur={commitCaption}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") commitCaption();
                    if (e.key === "Escape") setCaptionEdit(null);
                  }}
                />
              ) : (
                <span
                  className={canEdit ? "ki-caption ki-caption-editable" : "ki-caption"}
                  onClick={() => canEdit && setCaptionEdit({ id: img.id, value: img.caption || "" })}
                >
                  {img.caption || `Image ${i + 1}`}
                </span>
              )}
            </figcaption>
          </figure>
        ))}

        {canEdit && (
          <button type="button" className="ki-add-tile" onClick={handleAdd} disabled={!ki.caseId}>
            <span className="ki-plus">+</span>
            <span>Add Key Images</span>
            <small>press “Key Image” in the viewer on each slice</small>
          </button>
        )}
      </div>

      {canEdit && images.length > 0 && (
        <div className="ki-actions">
          {ki.captureMode && <span className="ki-hint">capture mode on in viewer…</span>}
          <button
            type="button"
            className="ki-confirm"
            onClick={handleConfirm}
            disabled={confirming || images.some((i) => i.pending)}
          >
            {confirming ? "Confirming…" : `Confirm ${images.length} key image${images.length > 1 ? "s" : ""}`}
          </button>
        </div>
      )}
    </section>
  );

  return createPortal(content, host);
}
