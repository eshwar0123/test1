/**
 * useKeyImages.js
 * Data hook for a case's key images — list / add / caption / remove / confirm.
 * Backend: backend/radiologist/key_images.py  (/api/radiology/key-images/...)
 *
 *   const ki = useKeyImages(caseId);
 *   ki.images, ki.loading, ki.error, ki.captureMode, ki.hasDrafts
 *   await ki.addDataUrl(pngDataUrl, { series_desc, instance_index, viewer_kind })
 *   await ki.updateCaption(id, text)
 *   await ki.remove(id)
 *   await ki.confirm()
 *   ki.startCapture() / ki.stopCapture()
 */
import { useCallback, useEffect } from "react";
import { BACKEND_URL } from "../utils/constants";
import { actingReportUserId } from "../utils/actingReportUserId";
import { keyImagesStore, useKeyImagesStore } from "./keyImagesStore";

const API = `${BACKEND_URL}/radiology/key-images`;

function currentUserId() {
  try {
    return (
      actingReportUserId() ||
      localStorage.getItem("user_id") ||
      JSON.parse(localStorage.getItem("auth") || "{}").userId ||
      null
    );
  } catch {
    return null;
  }
}

async function http(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    credentials: "include",
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.detail || `${method} ${url} failed (${res.status})`);
  return data;
}

export function dataUrlToBase64(dataUrl) {
  const i = String(dataUrl).indexOf(",");
  return i === -1 ? dataUrl : dataUrl.slice(i + 1);
}

export function useKeyImages(caseId) {
  const state = useKeyImagesStore();

  useEffect(() => {
    keyImagesStore.setCase(caseId || null);
    if (!caseId) return undefined;
    let alive = true;
    keyImagesStore.set({ loading: true, error: null });
    http("GET", `${API}/${encodeURIComponent(caseId)}`)
      .then((list) => alive && keyImagesStore.setImages(list))
      .catch((e) => alive && keyImagesStore.set({ error: e.message }))
      .finally(() => alive && keyImagesStore.set({ loading: false }));
    return () => {
      alive = false;
    };
  }, [caseId]);

  const refresh = useCallback(async () => {
    if (!caseId) return [];
    const list = await http("GET", `${API}/${encodeURIComponent(caseId)}`);
    keyImagesStore.setImages(list);
    return list;
  }, [caseId]);

  /** Upload a PNG data-URL; shows an optimistic thumbnail while uploading. */
  const addDataUrl = useCallback(
    async (dataUrl, meta = {}) => {
      if (!caseId) throw new Error("No case selected");
      const tempId = `tmp-${Date.now()}`;
      keyImagesStore.upsert({
        id: tempId,
        url: dataUrl,
        file_url: dataUrl,
        caption: meta.caption || "",
        order_index: keyImagesStore.get().images.length,
        status: "draft",
        pending: true,
        series_desc: meta.series_desc || null,
        instance_index: meta.instance_index ?? null,
      });
      try {
        const uid = currentUserId();
        const saved = await http(
          "POST",
          `${API}/${encodeURIComponent(caseId)}${uid ? `?user_id=${encodeURIComponent(uid)}` : ""}`,
          {
            image_base64: dataUrlToBase64(dataUrl),
            caption: meta.caption || "",
            series_desc: meta.series_desc || null,
            instance_index: meta.instance_index ?? null,
            viewer_kind: meta.viewer_kind || "dicom",
            width: meta.width ?? null,
            height: meta.height ?? null,
          }
        );
        keyImagesStore.remove(tempId);
        keyImagesStore.upsert(saved);
        return saved;
      } catch (e) {
        keyImagesStore.remove(tempId);
        keyImagesStore.set({ error: e.message });
        throw e;
      }
    },
    [caseId]
  );

  const updateCaption = useCallback(async (id, caption) => {
    keyImagesStore.upsert({ id, caption });
    const saved = await http("PATCH", `${API}/item/${id}`, { caption });
    keyImagesStore.upsert(saved);
    return saved;
  }, []);

  const remove = useCallback(async (id) => {
    keyImagesStore.remove(id);
    if (!String(id).startsWith("tmp-")) await http("DELETE", `${API}/item/${id}`);
  }, []);

  const confirm = useCallback(async () => {
    if (!caseId) return [];
    const ids = keyImagesStore.get().images.filter((i) => !i.pending).map((i) => i.id);
    const list = await http("POST", `${API}/${encodeURIComponent(caseId)}/confirm`, { ordered_ids: ids });
    keyImagesStore.setImages(list);
    keyImagesStore.setCaptureMode(false);
    return list;
  }, [caseId]);

  const startCapture = useCallback(() => keyImagesStore.setCaptureMode(true), []);
  const stopCapture = useCallback(() => keyImagesStore.setCaptureMode(false), []);

  return {
    caseId,
    images: state.images,
    loading: state.loading,
    error: state.error,
    captureMode: state.captureMode,
    hasDrafts: state.images.some((i) => i.status !== "confirmed"),
    refresh,
    addDataUrl,
    updateCaption,
    remove,
    confirm,
    startCapture,
    stopCapture,
  };
}
