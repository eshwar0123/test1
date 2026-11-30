/**
 * Organization "View" (/organization/scan-view/:caseId).
 *
 * DICOM studies in S3 open in the radiologist's viewer in preview mode: the same
 * series strip and slice order, without tools, report, AI or chat. Anything else
 * (NIfTI, JPG/PNG, files on local disk) stays on the previous slice viewer.
 */
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import DicomViewer from "../../../radiologist/pages/Dicomviewer";
import OrgScanViewer from "./OrgScanViewer";

const API_BASE =
  (import.meta.env && (import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE)) || "";

const readToken = () => {
  try {
    const t = JSON.parse(localStorage.getItem("auth") || "{}").token;
    if (t) return t;
  } catch { /* fall through */ }
  return localStorage.getItem("access_token") || localStorage.getItem("token");
};

export default function OrgStudyViewer() {
  const { caseId } = useParams();
  const navigate = useNavigate();
  const [result, setResult] = useState(null); // { caseId, urls } - urls null => previous viewer

  useEffect(() => {
    let alive = true;
    const token = readToken();
    fetch(`${API_BASE}/organization/dashboard/case-files/${encodeURIComponent(caseId)}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const dicom = (d?.files || []).filter(
          (f) => f.file_type === "dcm" && f.storage_type === "s3" && /^https?:/i.test(f.url || "")
        );
        if (alive) setResult({ caseId, urls: dicom.length ? dicom.map((f) => f.url) : null });
      })
      .catch(() => alive && setResult({ caseId, urls: null }));
    return () => { alive = false; };
  }, [caseId]);

  const embed = useMemo(() => {
    if (!result?.urls) return null;
    return {
      mode: "preview",
      groupingCaseId: result.caseId,
      title: result.caseId,
      subtitle: "View only",
      study: { fileUrl: result.urls[0], seriesFiles: result.urls },
      onClose: () => navigate("/organization/dashboard"),
    };
  }, [result, navigate]);

  if (!result || result.caseId !== caseId) {
    return (
      <div style={{ height: "100vh", background: "#050a14", color: "#94a3b8", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Inter, Arial, sans-serif" }}>
        Loading case files…
      </div>
    );
  }
  return embed ? <DicomViewer key={caseId} embed={embed} /> : <OrgScanViewer />;
}
