import React from "react";
import { Routes, Route } from "react-router-dom";
import DefaultLayout from "./layout/DefaultLayout";
import OrgStudyViewer from "./views/dashboard/OrgStudyViewer";
import routes from "./routes";

export default function OrganizationApp() {
  return (
    <Routes>
      {/* ── Standalone full-page routes (no sidebar / header) ── */}
      <Route path="/scan-view/:caseId" element={<OrgStudyViewer />} />

      {/* ── Layout-wrapped routes ── */}
      <Route path="/" element={<DefaultLayout />}>
        {routes.map((route, idx) => (
          <Route
            key={idx}
            path={route.path}
            element={route.element}
          >
            {(route.children || []).map((child, cidx) => (
              <Route
                key={cidx}
                index={child.index}
                path={child.path}
                element={child.element}
              />
            ))}
          </Route>
        ))}
      </Route>
    </Routes>
  );
}

