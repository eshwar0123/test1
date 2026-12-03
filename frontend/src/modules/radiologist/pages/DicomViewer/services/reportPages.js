// Cuts the one tall report picture into A4 pages at places where nothing is split.
// All positions are px in the 794px-wide copy of the report that html2canvas draws from.
const PAGE_W = 794;
const PAGE_H = (PAGE_W * 297) / 210;
const BOTTOM = 30;               // white space under the last line of a page
const TOP = 40;                  // white space above the first line of page 2, 3, ...
const SHORT_BOX = 300;           // section boxes up to this height are kept whole
const WHOLE = "img, tr, figure, svg, canvas, .report-sign-section, .report-chat-box";

// Use in html2canvas "onclone": image sizes are final there. Returns [{ from, to, top }], one per page, or null if it fails.
export function findReportPages(copy) {
  try {
    const y0 = copy.getBoundingClientRect().top;
    const keep = [];             // [top, bottom] of everything that must stay in one piece
    const add = (top, bottom) => { if (bottom - top > 0.5) keep.push([top - y0, bottom - y0]); };
    const addEl = (el) => { const r = el.getBoundingClientRect(); if (r.width) add(r.top, r.bottom); };

    copy.querySelectorAll(WHOLE).forEach(addEl);
    copy.querySelectorAll('img[alt="Radiologist Signature"]').forEach((img) => {
      if (!img.closest(".report-sign-section")) addEl(img.parentElement?.parentElement || img);
    });
    const texts = copy.ownerDocument.createTreeWalker(copy, 4 /* text */);
    const range = copy.ownerDocument.createRange();
    while (texts.nextNode()) {
      if (!texts.currentNode.data.trim() || texts.currentNode.parentElement.closest("style, script")) continue;
      range.selectNodeContents(texts.currentNode);
      for (const r of range.getClientRects()) if (r.width) add(r.top, r.bottom);
    }
    const pieces = keep.slice().sort((a, b) => a[0] - b[0]);

    const boxes = Array.from(copy.querySelectorAll(".report-answer.block"), (el) => {
      const r = el.getBoundingClientRect();
      return [r.top - y0, r.bottom - y0];
    });
    boxes.forEach((b) => { if (b[1] - b[0] <= SHORT_BOX) keep.push(b); });

    copy.querySelectorAll(".report-sec-title").forEach((el) => {     // a heading stays with the first thing under it
      const r = el.getBoundingClientRect();
      const bottom = r.bottom - y0;
      const next = pieces.find((p) => p[0] >= bottom - 1);
      const box = boxes.find((b) => b[0] >= bottom - 1 && b[0] < bottom + 40 && b[1] - b[0] <= SHORT_BOX);
      keep.push([r.top - y0, Math.max(bottom, next && next[0] < bottom + 60 ? next[1] : 0, box ? box[1] : 0)]);
    });

    const end = Math.max(...keep.map((k) => k[1]), ...boxes.map((b) => b[1])) + 12;
    const pages = [];
    for (let from = 0; from < end; ) {
      const top = pages.length ? TOP : 0;
      const room = PAGE_H - top - BOTTOM;
      let to = from + room;
      if (end - 12 <= to) to = end;                                  // the rest fits
      else {
        for (let moved = true; moved; ) {
          moved = false;
          for (const [a, b] of keep) {
            if (a < to - 0.5 && b > to + 0.5 && b - a <= room && a > from + 1) { to = a; moved = true; }
          }
        }
        if (to <= from + 20) to = from + room;                       // nothing fits: cut here rather than loop for ever
      }
      pages.push({ from, to, top });
      from = to;
    }
    return pages;
  } catch (e) {
    console.warn("[report-pages] using plain page cuts:", e);
    return null;
  }
}

// Draws each part of the picture on its own A4 page.
export function addReportPages(pdf, canvas, pages) {
  const scale = canvas.width / PAGE_W;
  const mm = 210 / PAGE_W;
  if (!pages?.length) {
    pages = [];
    for (let y = 0; y < canvas.height / scale - 1; y += PAGE_H) pages.push({ from: y, to: y + PAGE_H, top: 0 });
  }
  pages.forEach(({ from, to, top }, i) => {
    const y = Math.round(from * scale);
    const h = Math.min(Math.round(to * scale), canvas.height) - y;
    if (i) pdf.addPage();
    if (h <= 0) return;
    const part = document.createElement("canvas");
    part.width = canvas.width;
    part.height = h;
    part.getContext("2d").drawImage(canvas, 0, y, canvas.width, h, 0, 0, canvas.width, h);
    pdf.addImage(part.toDataURL("image/png"), "PNG", 0, top * mm, 210, (h / scale) * mm, undefined, "FAST");
  });
  return pages;
}
