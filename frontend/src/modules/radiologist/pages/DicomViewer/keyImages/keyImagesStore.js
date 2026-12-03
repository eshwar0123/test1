/**
 * keyImagesStore.js
 * Tiny shared store so the viewer toolbar and the report panel stay in sync
 * (they live on the same page). No external deps — uses useSyncExternalStore.
 *
 * State per case:
 *   images      [{ id, caption, order_index, url, file_url, status, series_desc, instance_index, pending }]
 *   captureMode true while the user is picking key images for the report
 *   loading / error
 *
 * Also mirrors `images` into sessionStorage (onix:keyImages:<caseId>) so the
 * section renders instantly on reload and survives a dropped request.
 */
import { useSyncExternalStore } from "react";

const CACHE_PREFIX = "onix:keyImages:";

let state = {
  caseId: null,
  images: [],
  captureMode: false,
  loading: false,
  error: null,
};

const listeners = new Set();

function emit() {
  for (const l of listeners) l();
}

function readCache(caseId) {
  try {
    const raw = sessionStorage.getItem(CACHE_PREFIX + caseId);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function writeCache(caseId, images) {
  try {
    sessionStorage.setItem(CACHE_PREFIX + caseId, JSON.stringify(images));
  } catch {
    /* quota / private mode — ignore */
  }
}

export const keyImagesStore = {
  get: () => state,

  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  set(patch) {
    state = { ...state, ...patch };
    if (patch.images && state.caseId) writeCache(state.caseId, state.images);
    emit();
  },

  /** Switch to a case; hydrates from sessionStorage immediately. */
  setCase(caseId) {
    if (state.caseId === caseId) return;
    state = {
      caseId,
      images: caseId ? readCache(caseId) : [],
      captureMode: false,
      loading: false,
      error: null,
    };
    emit();
  },

  setImages(images) {
    const sorted = [...images].sort(
      (a, b) => a.order_index - b.order_index || (a.created_at || "").localeCompare(b.created_at || "")
    );
    keyImagesStore.set({ images: sorted });
  },

  upsert(img) {
    const idx = state.images.findIndex((i) => i.id === img.id);
    const next = [...state.images];
    if (idx === -1) next.push(img);
    else next[idx] = { ...next[idx], ...img };
    keyImagesStore.setImages(next);
  },

  remove(id) {
    keyImagesStore.set({ images: state.images.filter((i) => i.id !== id) });
  },

  setCaptureMode(on) {
    keyImagesStore.set({ captureMode: !!on });
  },
};

/** React hook — subscribe to the whole store (cheap; state is tiny). */
export function useKeyImagesStore() {
  return useSyncExternalStore(keyImagesStore.subscribe, keyImagesStore.get, keyImagesStore.get);
}
