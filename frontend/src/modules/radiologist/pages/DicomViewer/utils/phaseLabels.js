// Labels the series of a dynamic (multiphase) acquisition as "Phase N · +Xs".
//
// Deliberately does NOT name phases "arterial" / "venous" / "pre-contrast":
// injection time and contrast tags are often empty, and a wrong name is worse
// than none.

const DYNAMIC_RE = /dyn|dce|perf|phase/i;

/** DICOM TM (HHMMSS.ffffff) → seconds since midnight, or null. */
export const tmToSeconds = (tm) => {
  const m = /^(\d{2})(\d{2})?(\d{2}(?:\.\d+)?)?$/.exec(String(tm || "").trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
};

/** Seconds from a to b, tolerating a scan that crosses midnight. */
const elapsed = (a, b) => (b - a < -43200 ? b - a + 86400 : b - a);

const formatDelay = (s) => {
  const t = Math.round(s);
  return t < 180 ? `+${t}s` : `+${Math.floor(t / 60)}m${String(t % 60).padStart(2, "0")}s`;
};

/** Returns a new series array; dynamic members gain phaseLabel + phaseNote. */
export function addPhaseLabels(series) {
  if (!Array.isArray(series)) return series;

  const groups = new Map();
  for (const s of series) {
    const time = tmToSeconds(s.acquisitionTime);
    if (time == null || !s.seriesDescription) continue;
    const key = [s.modality, s.seriesDescription, s.plane].join("|");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ s, time });
  }

  const labels = new Map(); // seriesUid -> { phaseLabel, phaseNote }
  for (const members of groups.values()) {
    const looksDynamic = members.some(
      ({ s }) => DYNAMIC_RE.test(s.seriesDescription) || s.contrastAgent || s.temporalPosition != null
    );
    if (!looksDynamic) continue;

    members.sort((a, b) => elapsed(b.time, a.time) || (a.s.seriesNumber ?? 0) - (b.s.seriesNumber ?? 0));
    const times = [...new Set(members.map((m) => m.time))];
    if (times.length < 3) continue;

    const injected = members.map(({ s }) => tmToSeconds(s.contrastStartTime)).find((t) => t != null);
    for (const { s, time } of members) {
      const afterInjection = injected != null ? elapsed(injected, time) : null;
      const useInjection = afterInjection != null && afterInjection >= 0;
      const delay = useInjection ? afterInjection : elapsed(times[0], time);
      labels.set(s.seriesUid, {
        phaseLabel: `Phase ${times.indexOf(time) + 1} · ${formatDelay(delay)}`,
        phaseNote: useInjection
          ? "Time is measured from contrast injection"
          : "Time is measured from the first phase, NOT from contrast injection",
      });
    }
  }

  return series.map((s) => (labels.has(s.seriesUid) ? { ...s, ...labels.get(s.seriesUid) } : s));
}
