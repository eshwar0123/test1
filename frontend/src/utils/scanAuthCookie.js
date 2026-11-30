// Mirrors the login token into a same-site cookie so that every request for scan
// data (image loaders, workers, plain fetch calls) carries it. The backend check
// is in backend/auth/scan_access.py.
const COOKIE_NAME = "onix_scan_token";
let lastToken;

export function syncScanAuthCookie() {
  let token = "";
  try {
    token = JSON.parse(localStorage.getItem("auth") || "{}")?.token || "";
  } catch {
    token = "";
  }
  if (token === lastToken) return;
  lastToken = token;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  const expire = token ? "" : "; Max-Age=0";
  document.cookie = `${COOKIE_NAME}=${token}; Path=/; SameSite=Strict${secure}${expire}`;
}

// Login and logout write localStorage from several pages, so sync right before
// each fetch, plus on a timer for requests that do not go through fetch.
export function installScanAuthCookie() {
  syncScanAuthCookie();
  const originalFetch = window.fetch.bind(window);
  window.fetch = (...args) => {
    syncScanAuthCookie();
    return originalFetch(...args);
  };
  window.addEventListener("storage", syncScanAuthCookie);
  setInterval(syncScanAuthCookie, 2000);
}
