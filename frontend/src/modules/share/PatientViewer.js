import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import DicomViewer from "../radiologist/pages/Dicomviewer";
import { toSameOriginUrl } from "../radiologist/pages/DicomViewer/hooks/useViewerDataLoader";

// Public, read-only patient image viewer at /view/:token.
// The radiologist's viewer with its viewing tools: no report, AI, chat, saved
// annotations or image download.
// The patient must enter the link's password (given by the centre) before any
// image is returned. The server re-checks expiry + password on every request and
// answers 410 once the link has expired. Each successful request also sets a
// short-lived cookie that opens this study's files; this page renews it (with the
// same password, kept in memory only) before it lapses.

const shell = {
  minHeight: "100vh", background: "#05080f", color: "#e2e8f0", display: "flex", flexDirection: "column",
  fontFamily: "Inter, Arial, sans-serif",
};

function PasswordForm({ onSubmit, error, busy, locked }) {
  const [value, setValue] = useState("");
  return (
    <div style={{ ...shell, alignItems: "center", justifyContent: "center", textAlign: "center", padding: 24 }}>
      <img src="/logo1.png" alt="" style={{ width: 120, marginBottom: 28, opacity: 0.9 }} onError={(e) => { e.currentTarget.style.display = "none"; }} />
      <div style={{ fontSize: 22, fontWeight: 800, marginBottom: 8 }}>Enter your password</div>
      <div style={{ color: "#94a3b8", maxWidth: 360, marginBottom: 18 }}>
        Your scan images are protected. Type the password the centre gave you to view them.
      </div>
      <form
        onSubmit={(e) => { e.preventDefault(); if (value.trim() && !busy && !locked) onSubmit(value.trim()); }}
        style={{ display: "flex", flexDirection: "column", gap: 12, width: "100%", maxWidth: 300 }}
      >
        <input
          type="text" value={value} autoFocus autoComplete="off" autoCapitalize="characters" spellCheck={false}
          onChange={(e) => setValue(e.target.value.toUpperCase())}
          placeholder="Password" disabled={locked}
          style={{ padding: "12px 14px", borderRadius: 10, border: "1px solid #334155", background: "#0b1220", color: "#fff", fontSize: 20, letterSpacing: 4, textAlign: "center", fontFamily: "monospace" }}
        />
        <button
          type="submit" disabled={busy || locked || !value.trim()}
          style={{ padding: "11px 14px", borderRadius: 10, border: "none", background: locked ? "#334155" : "#2563eb", color: "#fff", fontWeight: 700, fontSize: 15, cursor: busy || locked ? "not-allowed" : "pointer" }}
        >
          {busy ? "Checking…" : "View images"}
        </button>
        {error && <div style={{ color: "#fca5a5", fontSize: 13 }}>{error}</div>}
      </form>
    </div>
  );
}

function Message({ title, text }) {
  return (
    <div style={{ ...shell, alignItems: "center", justifyContent: "center", textAlign: "center", padding: 24 }}>
      <img src="/logo1.png" alt="" style={{ width: 120, marginBottom: 28, opacity: 0.9 }} onError={(e) => { e.currentTarget.style.display = "none"; }} />
      <div style={{ fontSize: 22, fontWeight: 800, marginBottom: 8 }}>{title}</div>
      {text && <div style={{ color: "#94a3b8", maxWidth: 360 }}>{text}</div>}
    </div>
  );
}

export default function PatientViewer() {
  const { token } = useParams();
  const [state, setState] = useState("loading"); // loading | password | ready | expired | notfound | error
  const [pwError, setPwError] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const passwordRef = useRef("");
  const [data, setData] = useState(null);

  // POST with the password; null means "not usable" (state already updated).
  const fetchLinkData = useCallback(async (password) => {
    const r = await fetch(`/api/share/patient/${encodeURIComponent(token)}`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (r.status === 410) { setState("expired"); return null; }
    if (r.status === 404) { setState("notfound"); return null; }
    if (r.status === 403 || r.status === 429) {
      const j = await r.json().catch(() => null);
      setPwError(j?.detail || "Incorrect password.");
      if (r.status === 429) setLocked(true);
      setState("password");
      return null;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }, [token]);

  // Is the link alive? (no password needed to learn it expired / doesn't exist)
  useEffect(() => {
    let alive = true;
    fetch(`/api/share/patient/${encodeURIComponent(token)}/status`, { cache: "no-store" })
      .then(async (r) => {
        if (!alive) return;
        if (r.status === 410) return setState("expired");
        if (r.status === 404) return setState("notfound");
        if (!r.ok) return setState("error");
        const j = await r.json().catch(() => ({}));
        if (j?.locked) { setLocked(true); setPwError("Too many wrong attempts. Please ask the centre for a new link."); }
        setState("password");
      })
      .catch(() => alive && setState("error"));
    return () => { alive = false; };
  }, [token]);

  const submitPassword = useCallback(async (password) => {
    setPwBusy(true);
    setPwError("");
    try {
      const j = await fetchLinkData(password);
      if (!j) return;
      passwordRef.current = password;
      setData(j);
      setState("ready");
    } catch {
      setPwError("Could not check the password. Please try again.");
    } finally {
      setPwBusy(false);
    }
  }, [fetchLinkData]);

  // After unlocking: renew the file-access cookie before it lapses, and again
  // when a backgrounded tab comes back (browsers delay timers there).
  // The viewer keeps the data it opened with, so nothing reloads.
  useEffect(() => {
    if (state !== "ready") return undefined;
    let alive = true;
    let timer = null;
    let renewAt = 0;
    const schedule = (seconds) => {
      clearTimeout(timer);
      renewAt = Date.now() + seconds * 1000;
      timer = setTimeout(renew, seconds * 1000);
    };
    const nextFor = (ttl) => Math.max(60, (Number(ttl) || 900) - 120);
    async function renew() {
      try {
        const j = await fetchLinkData(passwordRef.current);
        if (!alive || !j) return;
        schedule(nextFor(j.image_url_ttl_seconds));
      } catch {
        if (alive) schedule(30);
      }
    }
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() >= renewAt) renew();
    };
    schedule(nextFor(data?.image_url_ttl_seconds));
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [state, fetchLinkData]); // eslint-disable-line react-hooks/exhaustive-deps

  // The link may expire while the page is open.
  useEffect(() => {
    if (state !== "ready" || !data?.expires_at) return undefined;
    const left = new Date(data.expires_at).getTime() - Date.now();
    if (!Number.isFinite(left)) return undefined;
    const timer = setTimeout(() => setState("expired"), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [state, data]);

  // Built once per unlock: the viewer reloads if these objects change.
  const embed = useMemo(() => {
    if (!data) return null;
    // Same URLs the radiologist's viewer loads (/api/radiology/file/...).
    const files = (data.series || []).flatMap((s) => s.urls || []).map(toSameOriginUrl);
    const pt = data.patient || {};
    const expiry = data.expires_at ? new Date(data.expires_at) : null;
    return {
      mode: "shared",
      manifest: data.manifest || null,
      title: pt.study_type || pt.modality || "Your scan images",
      subtitle: expiry ? `Available until ${expiry.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "",
      study: {
        fileUrl: files[0],
        seriesFiles: files,
        patientName: pt.name || undefined,
        patientAge: pt.age ? String(pt.age).replace(/\s*y(ears?|rs?)?$/i, "") : undefined,
        patientSex: pt.sex || undefined,
        modality: pt.modality || undefined,
        study: pt.study_type || undefined,
      },
    };
  }, [data]);

  if (state === "loading") return <Message title="Loading your images…" />;
  if (state === "password") return <PasswordForm onSubmit={submitPassword} error={pwError} busy={pwBusy} locked={locked} />;
  if (state === "expired") return <Message title="This link has expired" text="Please contact the centre that shared it with you." />;
  if (state === "notfound") return <Message title="Link not found" text="Check that you opened the complete link." />;
  if (state === "error") return <Message title="Could not load the images" text="Please check your connection and reload the page." />;

  return <DicomViewer embed={embed} />;
}
