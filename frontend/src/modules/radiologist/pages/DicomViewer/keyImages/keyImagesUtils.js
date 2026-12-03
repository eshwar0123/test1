/**
 * keyImagesUtils.js
 *  - composeKeyImage(base64Png, viewportElement) → data-URL with the Cornerstone
 *    annotation SVG layer (measurements / arrows) drawn on top, downscaled to
 *    KEY_IMAGE_MAX_EDGE so a capture stays well under 1 MB.
 *  - applyKeyImagesToExportHtml(html, images) → the exported report HTML with the
 *    editor's interactive host removed and a print-ready "Key Images" section
 *    (2 per row, "Image 1 / Image 2" captions) inserted before the signature.
 */

export const KEY_IMAGE_MAX_EDGE = 1600;
export const KEY_IMAGES_HOST_ATTR = "data-key-images-host";
export const KEY_IMAGES_EXPORT_CLASS = "report-key-images";

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function svgLayerToImage(svg, width, height) {
  try {
    const clone = svg.cloneNode(true);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    if (!clone.getAttribute("width")) clone.setAttribute("width", width);
    if (!clone.getAttribute("height")) clone.setAttribute("height", height);
    const xml = new XMLSerializer().serializeToString(clone);
    const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
    return loadImage(url).then((img) => {
      URL.revokeObjectURL(url);
      return img;
    });
  } catch {
    return Promise.resolve(null);
  }
}

export async function composeKeyImage(base64Png, viewportElement) {
  const src = String(base64Png).startsWith("data:") ? base64Png : `data:image/png;base64,${base64Png}`;
  const base = await loadImage(src);
  if (!base) throw new Error("Could not decode the viewport capture");

  const srcW = base.naturalWidth || base.width;
  const srcH = base.naturalHeight || base.height;
  const scale = Math.max(srcW, srcH) > KEY_IMAGE_MAX_EDGE ? KEY_IMAGE_MAX_EDGE / Math.max(srcW, srcH) : 1;
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const out = document.createElement("canvas");
  out.width = outW;
  out.height = outH;
  const ctx = out.getContext("2d", { alpha: false });
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(base, 0, 0, outW, outH);

  // Cornerstone tools draw measurements on an <svg class="svg-layer"> that sits
  // over the canvas; add it so key images keep the measurements.
  const svg = viewportElement?.querySelector?.("svg.svg-layer, svg");
  if (svg) {
    const r = svg.getBoundingClientRect();
    const img = await svgLayerToImage(svg, r.width || outW, r.height || outH);
    if (img) {
      try {
        ctx.drawImage(img, 0, 0, outW, outH);
      } catch {
        /* tainted — skip overlay */
      }
    }
  }

  return { dataUrl: out.toDataURL("image/png"), width: outW, height: outH };
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Print-ready block (inline styles only — html2canvas + print both honour them). */
export function buildKeyImagesExportHtml(images, { title = "Key Images", onlyConfirmed = true } = {}) {
  const live = (images || []).filter((i) => !i.pending && (!onlyConfirmed || i.status === "confirmed"));
  if (!live.length) return "";
  const cell = (img, i) =>
    `<td style="width:50%;padding:6px 10px;text-align:center;vertical-align:top;border:0;">` +
      `<img src="${esc(img.file_url || img.url)}" alt="${esc(img.caption || `Image ${i + 1}`)}" ` +
        `style="width:100%;max-width:300px;max-height:260px;object-fit:contain;background:#000;border:1px solid #ddd;display:block;margin:0 auto;" />` +
      `<div style="margin-top:6px;font-size:12px;color:#111827;">${esc(img.caption || `Image ${i + 1}`)}</div>` +
    `</td>`;
  const rows = [];
  for (let i = 0; i < live.length; i += 2) {
    rows.push(`<tr>${cell(live[i], i)}${live[i + 1] ? cell(live[i + 1], i + 1) : `<td style="width:50%;border:0;"></td>`}</tr>`);
  }
  return (
    `<div class="${KEY_IMAGES_EXPORT_CLASS}" style="margin-top:14px;page-break-inside:avoid;break-inside:avoid;">` +
      `<div class="report-sec-title" style="margin-top:14px;font-size:13px;font-weight:700;color:#1a3fd6;border-bottom:2px solid #1a3fd6;padding-bottom:6px;margin-bottom:8px;">${esc(title)}</div>` +
      `<table style="width:100%;border-collapse:collapse;table-layout:fixed;border:0;"><tbody>${rows.join("")}</tbody></table>` +
    `</div>`
  );
}

/**
 * Remove the interactive editor host from exported HTML and insert the clean
 * key-images block before the signature (or at the end of the report body).
 */
export function applyKeyImagesToExportHtml(html, images) {
  if (!html) return html;
  const holder = document.createElement("div");
  holder.innerHTML = html;
  holder.querySelectorAll(`[${KEY_IMAGES_HOST_ATTR}], .${KEY_IMAGES_EXPORT_CLASS}`).forEach((n) => n.remove());

  const block = buildKeyImagesExportHtml(images);
  if (!block) return holder.innerHTML;

  const tmp = document.createElement("div");
  tmp.innerHTML = block;
  const node = tmp.firstElementChild;

  const sign =
    holder.querySelector(".report-sign-section") ||
    holder.querySelector('img[alt="Radiologist Signature"]')?.closest("div");
  if (sign && sign.parentNode) {
    // The signature may be wrapped (template reports): climb to the wrapper that is a
    // sibling of the section blocks so the images land between ADVICE and Signature.
    let anchor = sign;
    while (anchor.parentNode && anchor.parentNode !== holder && !anchor.previousElementSibling && anchor.parentNode.children.length === 1) {
      anchor = anchor.parentNode;
    }
    anchor.parentNode.insertBefore(node, anchor);
  } else {
    const body = holder.querySelector(".report-shell > div") || holder;
    body.appendChild(node);
  }
  return holder.innerHTML;
}

/**
 * Find (or create) the host element inside the editor where the React section is
 * portaled: right after the ADVICE / Clinical Advice body, before the signature.
 * Returns null when the editor has no report content yet.
 */
export function ensureKeyImagesHost(root) {
  if (!root) return null;
  const existing = root.querySelector(`[${KEY_IMAGES_HOST_ATTR}]`);
  if (existing) return existing;
  if (!root.firstElementChild) return null;

  const host = document.createElement("div");
  host.setAttribute(KEY_IMAGES_HOST_ATTR, "1");
  host.setAttribute("contenteditable", "false");
  host.className = "report-key-images-host";

  // 1) standard template: ADVICE box
  const advice = root.querySelector(".report-advice-box");
  if (advice && advice.parentNode) {
    advice.parentNode.insertBefore(host, advice.nextSibling);
    return host;
  }
  // 2) uploaded / built-in templates: <p>Clinical Advice:</p><div>…</div>
  const heads = Array.from(root.querySelectorAll("p"));
  for (const p of heads) {
    const t = (p.textContent || "").replace(/[:：]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!/^(clinical advice|advice|recommendations?)$/.test(t)) continue;
    const body = p.nextElementSibling;
    const after = body && body.tagName === "DIV" ? body : p;
    after.parentNode.insertBefore(host, after.nextSibling);
    return host;
  }
  // 3) before the signature
  const sign =
    root.querySelector(".report-sign-section") ||
    heads.find((p) => /^signature$/i.test((p.textContent || "").trim()));
  if (sign && sign.parentNode) {
    sign.parentNode.insertBefore(host, sign);
    return host;
  }
  // 4) end of the report body
  (root.querySelector(".report-shell > div") || root).appendChild(host);
  return host;
}
