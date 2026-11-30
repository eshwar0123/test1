// src/modules/radiologist/DicomViewer/hooks/useSeriesGrouping.js
//
// Parses a flat list of DICOM URLs and groups them into renderable image
// series. Drives the bottom SeriesPickerStrip in Dicomviewer.js.
//
// WHAT CHANGED vs the previous version (and why your counts differed from IDV):
//   1. SOP-CLASS FILTERING. We now read SOPClassUID (0008,0016) and drop
//      non-image objects (SR, PhoenixZIPReport, Raw Data, Presentation State,
//      Encapsulated PDF, MR Spectroscopy...). These were the SE 99 / SE 9999
//      "error strips" — they have no pixel data and must never be mounted as
//      image series. A Rows/Columns presence check backs up the denylist for
//      unknown private classes.
//   2. DEDUP by SOPInstanceUID (0008,0018). A file present under two URLs was
//      previously counted twice.
//   3. DERIVED-FRAME HANDLING. Siemens packs DERIVED images (calc/recon/screen)
//      into the SAME SeriesInstanceUID as the ORIGINAL acquisition. IDV counts
//      only the primary stack; we were counting ORIGINAL + DERIVED, which is
//      why we read 20/20/20/18 where IDV read 18/18/12/16. We now drop DERIVED
//      instances ONLY when the series also has ORIGINAL ones (a pure-derived
//      series — e.g. a standalone MIP — is kept intact as its own strip).
//   4. POSITION SORT. Slices are ordered by ImagePositionPatient projected onto
//      the slice normal, falling back to InstanceNumber then URL. InstanceNumber
//      alone mis-orders Siemens interleaved acquisitions.
//
// Performance notes (unchanged):
//   - Only the first ~256KB of each file is fetched (Range header) to read
//     headers. Pixel data is skipped.
//   - Parsing is done in parallel chunks of 8.
//   - Results are cached in a module-level Map keyed by caseId, and in a
//     shared backend cache.

import { useEffect, useRef, useState } from "react";
import dicomParser from "dicom-parser";
import { addPhaseLabels } from "../utils/phaseLabels";
import { orderInstances, bValueFromSequenceName } from "../utils/sliceOrder";

/* ─── Cache version. Bump this whenever the series shape changes so stale
       backend caches (old grouping logic) are ignored and re-parsed. ─── */
const CACHE_VERSION = 7;

/* ─── Derived-frame policy ───────────────────────────────────
   "drop"  → remove DERIVED instances from a series that also has ORIGINALs
             (matches IDV; this is the default).
   "keep"  → count everything (the old behaviour). Flip to this if the console
             breakdown shows legitimate images being dropped. */
const DERIVED_MODE = "drop";

/* ─── Module-level cache (survives unmounts within a session) ─── */
const groupingCache = new Map(); // caseId -> { series: [...], parsedAt: number }
const inflight = new Map();      // caseId -> Promise so concurrent mounts share work

/* ─── Backend cache (shared across all users) ──────────────── */
const BACKEND_CACHE_BASE = "/api/radiology/series-cache";

/* ─── Completeness checks ────────────────────────────────────
   A cached grouping is only trusted when it was built with no read failures
   AND it covers every file the study has now. Otherwise a grouping made
   during a partial upload or a flaky network would hide slices forever. */
const filePath = (url) => {
  try { return decodeURIComponent(new URL(url, "http://x").pathname); }
  catch { return String(url).split("?")[0]; }
};
const baseName = (url) => filePath(url).split("/").pop();

const coversAll = (entry, seriesFiles, keyOf) => {
  if (!entry || entry.unreadable !== 0 || !Array.isArray(entry.files)) return false;
  if (entry.files.length < seriesFiles.length) return false;
  const have = new Set(entry.files);
  return seriesFiles.every((u) => have.has(keyOf(u)));
};

async function loadSeriesCacheFromBackend(caseId) {
  try {
    const res = await fetch(`${BACKEND_CACHE_BASE}/${encodeURIComponent(caseId)}`);
    if (res.status === 404) return null;
    if (!res.ok) return null;
    const obj = await res.json();
    // Ignore caches written by an older grouping version.
    if (!obj || obj.v !== CACHE_VERSION || !Array.isArray(obj.series)) return null;
    return { series: obj.series, files: obj.files, unreadable: obj.unreadable, nonImage: obj.nonImage };
  } catch { return null; }
}

async function saveSeriesCacheToBackend(caseId, data) {
  try {
    await fetch(`${BACKEND_CACHE_BASE}/${encodeURIComponent(caseId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ v: CACHE_VERSION, parsedAt: Date.now(), ...data }),
    });
  } catch (e) {
    console.warn("[useSeriesGrouping] backend save failed:", e && e.message || e);
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   PERF: server-side manifest (preferred path).

   Client-side header parsing means fetching the first 256 KB of every file:
   for a 299-slice CT that's ~76 MB pulled over the wire, in 38 sequential
   chunks, purely to read a handful of tags — and it happens WHILE
   useViewerDataLoader is downloading the same files for rendering.

   The backend already has these files on local disk. Have it walk the folder
   once at ingest with pydicom(stop_before_pixels=True) and cache the grouped
   result. Then this hook is a single ~20 KB JSON fetch.

   The client parser below is kept as a fallback for studies ingested before
   the manifest endpoint existed.
   ═══════════════════════════════════════════════════════════════════════ */
const MANIFEST_BASE = "/api/radiology/study";

async function loadManifestFromServer(caseId, seriesFiles) {
  if (!caseId || caseId.startsWith("__files_")) return null;
  try {
    const res = await fetch(`${MANIFEST_BASE}/${encodeURIComponent(caseId)}/manifest`);
    if (!res.ok) return null;
    const obj = await res.json();
    if (!obj || obj.v !== CACHE_VERSION || !Array.isArray(obj.series)) return null;
    if (obj.series.length === 0) return null;
    // The manifest lists local-disk files, so compare by file name.
    if (!coversAll(obj, seriesFiles, baseName)) {
      console.warn("[useSeriesGrouping] server manifest does not cover every file — parsing headers instead");
      return null;
    }
    console.log(
      "[useSeriesGrouping] server manifest hit —",
      obj.series.length, "series, no client-side header parsing needed"
    );
    return obj;
  } catch { return null; }
}

/* PERF: 24 parallel instead of 8 — modern browsers allow 6 per host over
   HTTP/1.1 and effectively unlimited over HTTP/2, so 8 left the pipe idle. */
const PARSE_CHUNK_SIZE = 24;
/* PERF: 256 KB → 32 KB. Everything we read (groups 0008/0018/0020/0028) sits
   before the pixel data. 32 KB covers the overwhelming majority; the rare
   file with a large private block (Siemens CSA) escalates on parse failure.
   For a 299-slice study this is 76 MB → 9.5 MB. */
const HEADER_RANGE_BYTES = 32 * 1024;
const HEADER_RANGE_ESCALATED = 512 * 1024;

/* ─── DICOM tag helpers ─────────────────────────────────────── */
const TAGS = {
  patientName:             "x00100010",
  patientId:               "x00100020",
  studyInstanceUID:        "x0020000d",
  seriesInstanceUID:       "x0020000e",
  sopInstanceUID:          "x00080018",
  sopClassUID:             "x00080016",
  seriesNumber:            "x00200011",
  seriesDescription:       "x0008103e",
  modality:                "x00080060",
  instanceNumber:          "x00200013",
  imageType:               "x00080008",
  numberOfFrames:          "x00280008",
  echoNumbers:             "x00180086",
  acquisitionNumber:       "x00200012",
  rows:                    "x00280010",
  columns:                 "x00280011",
  windowCenter:            "x00281050",
  windowWidth:             "x00281051",
  imageOrientationPatient: "x00200037",
  imagePositionPatient:    "x00200032",
  frameOfReferenceUID:     "x00200052",
  pixelSpacing:            "x00280030",
  bitsAllocated:           "x00280100",
  bitsStored:              "x00280101",
  highBit:                 "x00280102",
  pixelRepresentation:     "x00280103",
  seriesTime:              "x00080031",
  acquisitionTime:         "x00080032",
  contrastAgent:           "x00180010",
  contrastStartTime:       "x00181042",
  temporalPosition:        "x00200100",
  echoTime:                "x00180081",
  sequenceName:            "x00180024",
  diffusionBValue:         "x00189087",
  siemensBValue:           "x0019100c",
  siemensCreator:          "x00190010",
};

const readString = (ds, tag) => {
  try {
    const v = ds.string(tag);
    return v ? String(v).trim() : null;
  } catch { return null; }
};

const readNumber = (ds, tag) => {
  try {
    const v = ds.string(tag);
    if (v == null) return null;
    const n = parseFloat(String(v).split("\\")[0]);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
};

const readFloatArray = (ds, tag) => {
  try {
    const v = ds.string(tag);
    if (v == null) return null;
    const arr = String(v).split("\\").map((s) => parseFloat(s));
    return arr.length && arr.every(Number.isFinite) ? arr : null;
  } catch { return null; }
};

/* ─── Non-image SOP class detection ────────────────────────── */
// Anything matching one of these prefixes carries no displayable pixel stack.
const NON_IMAGE_SOP_PREFIXES = [
  "1.2.840.10008.5.1.4.1.1.88",   // Structured Report family + Key Object Selection
  "1.2.840.10008.5.1.4.1.1.104",  // Encapsulated PDF / CDA / STL
  "1.2.840.10008.5.1.4.1.1.66",   // Raw Data, Spatial Registration, Surface, etc.
  "1.2.840.10008.5.1.4.1.1.11",   // Presentation State storage
  "1.2.840.10008.5.1.4.1.1.4.2",  // MR Spectroscopy (no image stack)
  "1.3.12.2.1107.5.9.1",          // Siemens CSA Non-Image (PhoenixZIPReport)
  "1.2.840.10008.1.3.10",         // Media Storage Directory (DICOMDIR)
];
const isNonImageSopClass = (sop) =>
  !!sop && NON_IMAGE_SOP_PREFIXES.some((p) => sop.startsWith(p));

/* ─── Derived-frame detection ──────────────────────────────── */
// ImageType is e.g. ORIGINAL\PRIMARY\M\ND  or  DERIVED\PRIMARY\PROJECTION IMAGE
const isDerivedType = (imageType) => {
  if (!imageType) return false;
  return String(imageType).toUpperCase().split("\\").includes("DERIVED");
};

/* ─── Detect orientation from ImageOrientationPatient ──────── */
const detectPlaneFromIop = (iop) => {
  if (!iop || iop.length < 6 || iop.some((n) => !Number.isFinite(n))) return null;
  const [rx, ry, rz, cx, cy, cz] = iop;
  const nx = ry * cz - rz * cy;
  const ny = rz * cx - rx * cz;
  const nz = rx * cy - ry * cx;
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  const max = Math.max(ax, ay, az);
  if (max < 0.7) return "oblique";
  if (max === az) return "axial";
  if (max === ax) return "sagittal";
  if (max === ay) return "coronal";
  return null;
};

/* ─── Scout / localizer detection ──────────────────────────── */
const SCOUT_RE = /scout|localizer|survey|tracker|topogram|\bloc\b/i;
const isScoutDescription = (desc) => !!desc && SCOUT_RE.test(desc);

/* ─── Fetch + parse a single file's header ─────────────────── */
const FETCH_ATTEMPTS = 3;

/* Retries network errors, throttling and server errors. A dropped request
   must never silently turn into a missing slice. */
const fetchBytes = async (url, bytes) => {
  let lastError;
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 500 * attempt));
    try {
      const res = await fetch(url, bytes ? { headers: { Range: `bytes=0-${bytes - 1}` } } : undefined);
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      lastError = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429 && res.status !== 408) break;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
};

const tryParse = (byteArray) => {
  try {
    return dicomParser.parseDicom(byteArray, { untilTag: "x7fe00010" });
  } catch (e) {
    if (e && typeof e === "object" && e.dataSet) return e.dataSet;
    try {
      return dicomParser.parseDicom(byteArray);
    } catch (e2) {
      if (e2 && typeof e2 === "object" && e2.dataSet) return e2.dataSet;
      return null;
    }
  }
};

/* A truncated read yields a partial dataset, not an error. Accept it only if
   it reached Rows (0028,0010), which comes after every tag used to group and
   order slices. */
const isHeaderComplete = (ds) =>
  !!ds &&
  !!readString(ds, TAGS.seriesInstanceUID) &&
  (!!ds.elements[TAGS.rows] || isNonImageSopClass(readString(ds, TAGS.sopClassUID)));

/* b-value: standard (0018,9087), else Siemens private (0019,100C), else the
   SequenceName. */
const readBValue = (ds) => {
  const element = ds.elements[TAGS.diffusionBValue];
  if (element) {
    // FD: 8 binary bytes. Some writers store text instead.
    const v = element.length === 8 && element.vr !== "DS"
      ? ds.double(TAGS.diffusionBValue)
      : readNumber(ds, TAGS.diffusionBValue);
    if (Number.isFinite(v)) return v;
  }
  if (/SIEMENS/i.test(readString(ds, TAGS.siemensCreator) || "")) {
    const v = readNumber(ds, TAGS.siemensBValue);
    if (v != null) return v;
  }
  return bValueFromSequenceName(readString(ds, TAGS.sequenceName));
};

export const parseHeader = async (url) => {
  /* PERF: escalating range. Small read first; only files that genuinely need
     more (large private blocks) pay for a bigger request. 0 = whole file. */
  let ds = null;
  for (const bytes of [HEADER_RANGE_BYTES, HEADER_RANGE_ESCALATED, 0]) {
    ds = tryParse(await fetchBytes(url, bytes));
    if (isHeaderComplete(ds)) break;
  }
  if (!ds || !readString(ds, TAGS.seriesInstanceUID)) {
    throw new Error("no readable DICOM header");
  }

  const iop = readFloatArray(ds, TAGS.imageOrientationPatient);

  return {
    url,
    seriesInstanceUID:  readString(ds, TAGS.seriesInstanceUID),
    sopInstanceUID:     readString(ds, TAGS.sopInstanceUID),
    sopClassUID:        readString(ds, TAGS.sopClassUID),
    seriesNumber:       readNumber(ds, TAGS.seriesNumber),
    seriesDescription:  readString(ds, TAGS.seriesDescription),
    modality:           readString(ds, TAGS.modality),
    instanceNumber:     readNumber(ds, TAGS.instanceNumber),
    imageType:          readString(ds, TAGS.imageType),
    numberOfFrames:     readNumber(ds, TAGS.numberOfFrames),
    echoNumbers:        readNumber(ds, TAGS.echoNumbers),
    acquisitionNumber:  readNumber(ds, TAGS.acquisitionNumber),
    rows:               readNumber(ds, TAGS.rows),
    columns:            readNumber(ds, TAGS.columns),
    windowCenter:       readNumber(ds, TAGS.windowCenter),
    windowWidth:        readNumber(ds, TAGS.windowWidth),
    imageOrientationPatient: iop,
    imagePositionPatient:    readFloatArray(ds, TAGS.imagePositionPatient),
    frameOfReferenceUID:     readString(ds, TAGS.frameOfReferenceUID),
    pixelSpacing:            readFloatArray(ds, TAGS.pixelSpacing),
    bitsAllocated:           readNumber(ds, TAGS.bitsAllocated),
    bitsStored:              readNumber(ds, TAGS.bitsStored),
    highBit:                 readNumber(ds, TAGS.highBit),
    pixelRepresentation:     readNumber(ds, TAGS.pixelRepresentation),
    acquisitionTime:         readString(ds, TAGS.acquisitionTime) || readString(ds, TAGS.seriesTime),
    contrastAgent:           readString(ds, TAGS.contrastAgent),
    contrastStartTime:       readString(ds, TAGS.contrastStartTime),
    temporalPosition:        readNumber(ds, TAGS.temporalPosition),
    echoTime:                readNumber(ds, TAGS.echoTime),
    bValue:                  readBValue(ds),
    plane:              detectPlaneFromIop(iop),
  };
};

/* ─── Run parseHeader over urls, several at a time ─── */
/* A pool, not fixed chunks: one slow file no longer holds up the other 23. The
   browser itself still limits connections per host (about 6 over HTTP/1.1). */
const PARTIAL_EVERY_MS = 1500;
const parseAllInChunks = async (urls, onProgress, onPartial) => {
  const out = new Array(urls.length);
  let next = 0;
  let done = 0;
  let published = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      try { out[i] = await parseHeader(urls[i]); }
      catch (e) {
        console.warn("[useSeriesGrouping] parseHeader failed:", urls[i], "→", e?.message || e);
        out[i] = { url: urls[i], _parseError: true };
      }
      done++;
      onProgress?.(done, urls.length);
      if (onPartial && done < urls.length && Date.now() - published > PARTIAL_EVERY_MS) {
        published = Date.now();
        onPartial(groupBySeries(out.filter(Boolean), { quiet: true }));
      }
    }
  };
  await Promise.all(Array.from({ length: PARSE_CHUNK_SIZE }, worker));
  // Second pass, a few at a time, for anything the burst above lost.
  const failed = out.map((p, i) => (p._parseError ? i : -1)).filter((i) => i >= 0);
  for (let i = 0; i < failed.length; i += 4) {
    await Promise.all(
      failed.slice(i, i + 4).map(async (idx) => {
        try { out[idx] = await parseHeader(urls[idx]); } catch { /* stays failed */ }
      })
    );
  }
  return out;
};

/* ─── Build the series-metadata skeleton from one instance ─── */
const seriesMetaFrom = (p) => ({
  seriesInstanceUID: p.seriesInstanceUID,
  seriesNumber:      p.seriesNumber,
  seriesDescription: p.seriesDescription,
  modality:          p.modality,
  sopClassUID:       p.sopClassUID,
  plane:             p.plane,
  windowCenter:      p.windowCenter,
  windowWidth:       p.windowWidth,
  rows:              p.rows,
  columns:           p.columns,
  imageOrientationPatient: p.imageOrientationPatient,
  frameOfReferenceUID:     p.frameOfReferenceUID,
  pixelSpacing:            p.pixelSpacing,
  bitsAllocated:           p.bitsAllocated,
  bitsStored:              p.bitsStored,
  highBit:                 p.highBit,
  pixelRepresentation:     p.pixelRepresentation,
  contrastAgent:           p.contrastAgent,
  contrastStartTime:       p.contrastStartTime,
  temporalPosition:        p.temporalPosition,
});

/* ─── Group parsed entries into renderable image series ────── */
export const groupBySeries = (parsed, { quiet = false } = {}) => {
  const log = quiet ? () => {} : console.log;
  const warn = quiet ? () => {} : console.warn;
  const imageGroups = new Map();
  const nonImageGroups = new Map();
  const orphans = [];

  const classify = (p) => {
    if (!p || p._parseError || !p.seriesInstanceUID) return "orphan";
    const sop = p.sopClassUID || "";
    // Explicit non-image SOP classes (SR, PDF, raw, pres-state, spectroscopy,
    // Siemens CSA, DICOMDIR) are always non-image.
    if (isNonImageSopClass(sop)) return "nonimage";
    // If we have a SOP class and it's NOT denylisted, treat it as an image.
    // Do NOT demote on missing rows/columns: a partial header parse can miss
    // group 0028, which previously dropped whole valid series (empty strip).
    if (sop) return "image";
    // No SOP class parsed — fall back to pixel dimensions.
    const hasDims =
      Number.isFinite(p.rows) && Number.isFinite(p.columns) && p.rows > 0 && p.columns > 0;
    return hasDims ? "image" : "nonimage";
  };

  let multiFrameWarned = false;

  for (const p of parsed) {
    const kind = classify(p);
    if (kind === "orphan") { orphans.push(p); continue; }

    if (p.numberOfFrames && p.numberOfFrames > 1 && !multiFrameWarned) {
      warn(
        "[useSeriesGrouping] multi-frame instance detected (NumberOfFrames>1). " +
        "Counts treat each file as one image; enhanced/multi-frame objects need per-frame imageIds."
      );
      multiFrameWarned = true;
    }

    const target = kind === "image" ? imageGroups : nonImageGroups;
    const key = p.seriesInstanceUID;
    if (!target.has(key)) {
      target.set(key, { ...seriesMetaFrom(p), instances: [], _seenSop: new Set(), _dupCount: 0 });
    }
    const g = target.get(key);

    // Dedup by SOPInstanceUID — the same instance under two URLs counts once.
    if (p.sopInstanceUID) {
      if (g._seenSop.has(p.sopInstanceUID)) { g._dupCount++; continue; }
      g._seenSop.add(p.sopInstanceUID);
    }

    g.instances.push({
      url: p.url,
      instanceNumber: p.instanceNumber,
      imageType: p.imageType,
      acquisitionTime: p.acquisitionTime,
      ipp: p.imagePositionPatient,
      iop: p.imageOrientationPatient,
      bValue: p.bValue,
      temporalPosition: p.temporalPosition,
      echoTime: p.echoTime,
    });

    // Backfill series-level metadata from whichever instance has it.
    // Mixed SeriesNumbers under one SeriesInstanceUID: label with the lowest.
    if (p.seriesNumber != null && (g.seriesNumber == null || p.seriesNumber < g.seriesNumber)) {
      g.seriesNumber = p.seriesNumber;
    }
    if (!g.seriesDescription && p.seriesDescription) g.seriesDescription = p.seriesDescription;
    if (!g.modality && p.modality) g.modality = p.modality;
    if (g.windowCenter == null && p.windowCenter != null) g.windowCenter = p.windowCenter;
    if (g.windowWidth == null && p.windowWidth != null) g.windowWidth = p.windowWidth;
    if (!g.plane && p.plane) g.plane = p.plane;
    if (!g.imageOrientationPatient && p.imageOrientationPatient) g.imageOrientationPatient = p.imageOrientationPatient;
    if (!g.frameOfReferenceUID && p.frameOfReferenceUID) g.frameOfReferenceUID = p.frameOfReferenceUID;
    if (!g.pixelSpacing && p.pixelSpacing) g.pixelSpacing = p.pixelSpacing;
    if (g.bitsAllocated == null && p.bitsAllocated != null) g.bitsAllocated = p.bitsAllocated;
    if (g.bitsStored == null && p.bitsStored != null) g.bitsStored = p.bitsStored;
    if (g.highBit == null && p.highBit != null) g.highBit = p.highBit;
    if (g.pixelRepresentation == null && p.pixelRepresentation != null) g.pixelRepresentation = p.pixelRepresentation;
  }

  // ── Per-series: drop derived extras, sort, log a breakdown ──
  for (const g of imageGroups.values()) {
    const total = g.instances.length;
    const derived = g.instances.filter((i) => isDerivedType(i.imageType));
    const original = g.instances.filter((i) => !isDerivedType(i.imageType));

    let droppedDerived = 0;
    if (DERIVED_MODE === "drop" && original.length > 0 && derived.length > 0) {
      g.instances = original;       // keep only the primary stack (matches IDV)
      droppedDerived = derived.length;
    }

    orderInstances(g.instances);

    // ImageType histogram for transparency in the console.
    const hist = {};
    for (const i of [...g.instances, ...(droppedDerived ? derived : [])]) {
      const k = i.imageType || "(none)";
      hist[k] = (hist[k] || 0) + 1;
    }
    log(
      `[useSeriesGrouping] SE ${g.seriesNumber ?? "?"} "${g.seriesDescription || "?"}": ` +
      `parsed=${total} dropped_derived=${droppedDerived} dropped_dup=${g._dupCount} ` +
      `→ final=${g.instances.length} | ImageType ${JSON.stringify(hist)}`
    );
    g._droppedDerived = droppedDerived;
  }

  // ── Report (but do NOT render) non-image objects and orphans ──
  if (nonImageGroups.size) {
    const desc = Array.from(nonImageGroups.values()).map(
      (g) => `SE ${g.seriesNumber ?? "?"} "${g.seriesDescription || "?"}" [${g.sopClassUID}] x${g.instances.length}`
    );
    log("[useSeriesGrouping] excluded non-image objects:", desc.join("; "));
  }
  if (orphans.length) {
    warn(
      `[useSeriesGrouping] excluded ${orphans.length} unparsed/headerless file(s):`,
      orphans.map((o) => o.url).slice(0, 10)
    );
  }

  // ── Build final array (image series only), sorted by SeriesNumber ──
  const arr = Array.from(imageGroups.values())
    .filter((g) => g.instances.length > 0)
    .sort((a, b) => {
      const an = a.seriesNumber ?? Infinity;
      const bn = b.seriesNumber ?? Infinity;
      return an - bn;
    });

  const finalShape = arr.map((g) => ({
    seriesUid:           g.seriesInstanceUID,
    seriesNumber:        g.seriesNumber,
    seriesDescription:   g.seriesDescription || (g.modality ? `${g.modality} series` : "Unnamed series"),
    modality:            g.modality,
    sopClassUID:         g.sopClassUID,
    plane:               g.plane,
    defaultWindowCenter: g.windowCenter,
    defaultWindowWidth:  g.windowWidth,
    rows:                g.rows,
    columns:             g.columns,
    instanceCount:       g.instances.length,
    urls:                g.instances.map((i) => i.url),
    // Geometry for cross-reference sync, linked crosshair, and MPR.
    positions:           g.instances.map((i) => (Array.isArray(i.ipp) ? i.ipp : null)),
    bValues:             g.instances.map((i) => i.bValue ?? null),
    iop:                 g.imageOrientationPatient || null,
    frameOfReferenceUID: g.frameOfReferenceUID || null,
    pixelSpacing:        g.pixelSpacing || null,
    bitsAllocated:       g.bitsAllocated ?? null,
    bitsStored:          g.bitsStored ?? null,
    highBit:             g.highBit ?? null,
    pixelRepresentation: g.pixelRepresentation ?? null,
    isScout:             isScoutDescription(g.seriesDescription),
    isImageSeries:       true,
    droppedDerived:      g._droppedDerived || 0,
    acquisitionTime:     g.instances.map((i) => i.acquisitionTime).filter(Boolean).sort()[0] || null,
    contrastAgent:       g.contrastAgent || null,
    contrastStartTime:   g.contrastStartTime || null,
    temporalPosition:    g.temporalPosition ?? null,
  }));

  log(
    "[useSeriesGrouping] grouped",
    parsed.length, "files →",
    finalShape.length, "image series:",
    finalShape.map((s) => `${s.seriesNumber ?? "?"}:${s.seriesDescription}(${s.instanceCount})`).join(", ")
  );

  // Reports, presentation states etc. are not series, but say how many there were.
  finalShape.nonImage = Array.from(nonImageGroups.values()).reduce((n, g) => n + g.instances.length, 0);
  return finalShape;
};

/* ─── Server manifest for S3 studies (built when the study arrives) ─── */
const S3_MANIFEST_URL = "/api/radiology/series-manifest";
const MANIFEST_WAIT_MS = 8000; // how long to wait for a build before reading headers here
const MANIFEST_POLL_MS = 700;

/** "uploads/dicom/CASE/x.dcm" from a presigned S3 URL, else null. */
export const storageKeyOf = (url) => {
  if (!/[?&]x-amz-signature=/i.test(String(url))) return null;
  const path = filePath(url);
  const at = path.indexOf("/uploads/");
  return at >= 0 ? path.slice(at + 1) : null;
};

const commonFolder = (keys) => {
  let folder = keys[0].slice(0, keys[0].lastIndexOf("/") + 1);
  for (const key of keys) {
    while (folder && !key.startsWith(folder)) {
      folder = folder.slice(0, folder.lastIndexOf("/", folder.length - 2) + 1);
    }
  }
  return folder;
};

/** Storage key from any URL of a stored file (presigned or /radiology/file/). */
const keyFromAnyUrl = (url) => {
  const path = filePath(url);
  const at = path.indexOf("/uploads/");
  return at >= 0 ? path.slice(at + 1) : null;
};

/** Manifest -> the same series objects groupBySeries() returns, or null when it
    does not match exactly the files this viewer was given. */
export const seriesFromManifest = (manifest, seriesFiles, keyOf = storageKeyOf) => {
  const urlByKey = new Map(seriesFiles.map((u) => [keyOf(u), u]));
  const known = new Set(manifest.files || []);
  if (![...urlByKey.keys()].every((k) => known.has(k))) return null;
  const series = [];
  for (const s of manifest.series || []) {
    const urls = s.keys.map((k) => urlByKey.get(k));
    if (urls.some((u) => !u)) return null; // never show a series with slices left out
    series.push({
      seriesUid: s.seriesUid,
      seriesNumber: s.seriesNumber,
      seriesDescription: s.seriesDescription,
      modality: s.modality,
      sopClassUID: s.sopClassUID,
      plane: s.plane,
      defaultWindowCenter: s.defaultWindowCenter,
      defaultWindowWidth: s.defaultWindowWidth,
      // The browser parser has always left these null (it reads binary tags as
      // text), and the volume (MPR/MIP) loaders rely on their defaults. Passing
      // real values here would change how CT volumes are built, so don't.
      rows: null,
      columns: null,
      bitsAllocated: null,
      bitsStored: null,
      highBit: null,
      pixelRepresentation: null,
      instanceCount: urls.length,
      urls,
      positions: s.positionsMm,
      bValues: s.bValues,
      iop: s.imageOrientationPatient,
      frameOfReferenceUID: s.frameOfReferenceUID,
      pixelSpacing: s.pixelSpacing,
      isScout: s.isScout,
      isImageSeries: true,
      droppedDerived: s.droppedDerived,
      acquisitionTime: s.acquisitionTime,
      contrastAgent: s.contrastAgent,
      contrastStartTime: s.contrastStartTime,
      temporalPosition: s.temporalPosition,
    });
  }
  return series.length ? series : null;
};

async function loadS3Manifest(seriesFiles) {
  const keys = seriesFiles.map(storageKeyOf);
  if (keys.some((k) => !k)) return null;
  const prefix = commonFolder(keys);
  if (prefix.split("/").length < 4) return null;
  const started = Date.now();
  try {
    while (Date.now() - started < MANIFEST_WAIT_MS) {
      const res = await fetch(`${S3_MANIFEST_URL}?prefix=${encodeURIComponent(prefix)}`);
      if (res.status !== 200 && res.status !== 202) return null;
      const body = await res.json();
      if (body.status === "partial") return null;
      if (body.manifest) {
        const series = seriesFromManifest(body.manifest, seriesFiles);
        if (series) return { series, unreadable: 0, nonImage: body.manifest.nonImage || 0 };
      }
      // Being (re)built on the server.
      await new Promise((r) => setTimeout(r, MANIFEST_POLL_MS));
    }
  } catch (e) {
    console.warn("[useSeriesGrouping] server manifest unavailable:", e?.message || e);
  }
  return null;
}

/* ─── Resolve one study's grouping ─────────────────────────── */
async function resolveGrouping(caseId, cacheKey, seriesFiles, onProgress, onPartial, { given, localOnly } = {}) {
  if (given) {
    const series = seriesFromManifest(given, seriesFiles, keyFromAnyUrl);
    if (series) return { series, unreadable: 0, nonImage: given.nonImage || 0 };
  }
  // localOnly (patient link, not signed in): no server lookups, read the headers here.
  if (!localOnly) {
    /* PERF: fastest path first — a single JSON fetch, precomputed server-side. */
    const manifest = await loadManifestFromServer(caseId, seriesFiles);
    if (manifest) return { series: manifest.series, unreadable: 0, nonImage: manifest.nonImage || 0 };

    const prebuilt = await loadS3Manifest(seriesFiles);
    if (prebuilt) return prebuilt;
  }

  const persisted = localOnly ? null : await loadSeriesCacheFromBackend(cacheKey);
  if (coversAll(persisted, seriesFiles, filePath)) {
    // Cached URLs carry expired presigned query params — swap in fresh ones.
    const fresh = new Map(seriesFiles.map((u) => [filePath(u), u]));
    return {
      series: persisted.series.map((s) => ({
        ...s,
        urls: s.urls.map((u) => fresh.get(filePath(u)) || u),
      })),
      unreadable: 0,
      nonImage: persisted.nonImage || 0,
    };
  }

  const parsed = await parseAllInChunks(seriesFiles, onProgress, onPartial);
  const series = groupBySeries(parsed);
  const unreadable = parsed.filter((p) => p._parseError).length;
  const nonImage = series.nonImage;
  // Never persist an incomplete result: the next open must try again.
  if (unreadable === 0 && !localOnly) {
    saveSeriesCacheToBackend(cacheKey, { series, files: seriesFiles.map(filePath), unreadable, nonImage });
  }
  return { series, unreadable, nonImage };
}

/* ─── Public hook ──────────────────────────────────────────── */
export default function useSeriesGrouping({ caseId, seriesFiles, enabled = true, manifest = null, localOnly = false }) {
  const cacheKey = caseId || (Array.isArray(seriesFiles) ? `__files_${seriesFiles.length}_${seriesFiles[0] || ""}` : null);
  const [state, setState] = useState(() => {
    const cached = cacheKey ? groupingCache.get(cacheKey) : null;
    return {
      series:     cached?.series || null,
      unreadable: 0,
      nonImage:   cached?.nonImage || 0,
      total:      0,
      loading:    enabled && !cached && Array.isArray(seriesFiles) && seriesFiles.length > 0,
      progress:   null,
      partial:    null,
      error:      null,
    };
  });
  const cancelRef = useRef(false);

  useEffect(() => {
    cancelRef.current = false;
    const idle = { series: null, unreadable: 0, nonImage: 0, total: 0, loading: false, progress: null, partial: null, error: null };

    if (!enabled || !Array.isArray(seriesFiles) || seriesFiles.length === 0 || !cacheKey) {
      setState(idle);
      return;
    }
    const total = seriesFiles.length;

    const cached = groupingCache.get(cacheKey);
    if (cached && cached.total === total) {
      setState({ ...idle, series: cached.series, nonImage: cached.nonImage || 0, total });
      return;
    }

    const flightKey = `${cacheKey}|${total}`;
    let promise = inflight.get(flightKey);
    if (!promise) {
      promise = resolveGrouping(caseId, cacheKey, seriesFiles, (done, count) => {
        if (!cancelRef.current) setState((s) => ({ ...s, progress: { done, total: count } }));
      }, (partial) => {
        // For the strip only: `series` stays null until every header is read.
        if (!cancelRef.current) setState((s) => ({ ...s, partial }));
      }, { given: manifest, localOnly })
        .then(({ series, unreadable, nonImage }) => {
          const labelled = addPhaseLabels(series);
          if (unreadable === 0) groupingCache.set(cacheKey, { series: labelled, total, nonImage });
          return { series: labelled, unreadable, nonImage };
        })
        .finally(() => inflight.delete(flightKey));
      inflight.set(flightKey, promise);
    }

    setState({ ...idle, loading: true, total, progress: { done: 0, total } });

    promise.then(
      ({ series, unreadable, nonImage }) => {
        if (cancelRef.current) return;
        setState({ ...idle, series, unreadable, nonImage, total });
      },
      (error) => {
        if (cancelRef.current) return;
        setState({ ...idle, error });
      }
    );

    return () => { cancelRef.current = true; };
  }, [cacheKey, enabled, seriesFiles]);

  return state;
}

/**
 * Imperative helper: clear the grouping cache for one case (or all).
 * Call after re-uploads or test data swaps.
 */
export function clearSeriesGroupingCache(caseId) {
  if (caseId) groupingCache.delete(caseId);
  else groupingCache.clear();
}
