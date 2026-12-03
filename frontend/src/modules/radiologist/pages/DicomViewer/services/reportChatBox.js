// "Ask about your report" box at the end of the report PDF. The PDF is one picture, so the clickable area is
// added separately on top of the button. Nothing here may stop the PDF: every failure just leaves the box out.
const API_BASE =
  (typeof import.meta !== "undefined" && import.meta.env &&
    (import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE)) || "";

function readToken() {
  for (const k of ["token", "access_token", "authToken", "jwt"]) {
    const v = localStorage.getItem(k);
    if (v) return v;
  }
  for (const k of ["auth", "user", "authUser"]) {
    try {
      const p = JSON.parse(localStorage.getItem(k) || "null");
      const t = p && (p.token || p.access_token || p.accessToken || p.jwt);
      if (t) return t;
    } catch { /* not JSON */ }
  }
  return null;
}

// Adds the box to the page being rendered. Returns {url}, or null when the chat is off for this case.
export async function addReportChatBox(mount, caseId) {
  try {
    const token = readToken();
    const page = mount.querySelector(".page");
    if (!token || !caseId || !page) return null;
    const res = await fetch(`${API_BASE}/report-chat/link/${encodeURIComponent(caseId)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4000),
    });
    const link = res.ok ? await res.json() : null;
    if (!link?.enabled) return null;

    const box = document.createElement("div");
    box.className = "report-chat-box";
    box.style.cssText = "display:flex;align-items:center;gap:18px;margin:26px 40px 20px;padding:12px 16px;border:1.5px solid #1f3f9e;border-radius:8px;font-family:Arial,sans-serif;color:#111827;";
    const left = document.createElement("div");
    left.style.flex = "1";
    const title = document.createElement("div");
    title.style.cssText = "font-size:14px;font-weight:700;margin-bottom:8px;";
    title.textContent = "Questions about this report?";
    const button = document.createElement("div");
    button.className = "report-chat-button";
    button.style.cssText = "background:#1f3f9e;color:#fff;font-size:15px;font-weight:700;text-align:center;padding:10px;border-radius:6px;";
    button.textContent = "Ask about your report";
    const note = document.createElement("div");
    note.style.cssText = "font-size:10.5px;line-height:1.4;color:#4b5563;margin-top:8px;";
    note.textContent =
      "Click the button or scan the code to ask an AI assistant about this report in simple words. It can make mistakes and is " +
      `not medical advice: ask your doctor before you act on it. The link works for ${link.days} days. Anyone who has it can read ` +
      "this report, so share it with care.";
    const qr = document.createElement("img");
    qr.src = link.qr;
    qr.alt = "";
    qr.style.cssText = "width:118px;height:118px;";
    left.append(title, button, note);
    box.append(left, qr);
    page.append(box);
    return { url: link.url };
  } catch (e) {
    console.warn("[report-chat] box left out:", e);
    return null;
  }
}

// Use as html2canvas "onclone". The picture is drawn from this copy of the page, so the button is measured here: the link
// stays on the button even when an image did not load and everything below it moved.
export function findReportChatButton(copy, chat) {
  if (!chat) return;
  try {
    const page = copy.getBoundingClientRect();
    const r = copy.querySelector(".report-chat-button").getBoundingClientRect();
    chat.area = { x: r.left - page.left, y: r.top - page.top, w: r.width, h: r.height, mm: 210 / page.width };
  } catch (e) {
    console.warn("[report-chat] button not found:", e);
  }
}

// Call when all pages are in the PDF. pages: the list from addReportPages (which part of the picture is on which page).
export function linkReportChat(pdf, chat, pages) {
  if (!chat?.area) return;
  try {
    const { x, y, w, h, mm } = chat.area;
    pages.forEach(({ from, to, top }, i) => {
      const a = Math.max(y, from);
      const b = Math.min(y + h, to);
      if (b - a < 1) return;
      pdf.setPage(i + 1);
      pdf.link(x * mm, (a - from + top) * mm, w * mm, (b - a) * mm, { url: chat.url });
    });
  } catch (e) {
    console.warn("[report-chat] button link left out:", e);
  }
}
