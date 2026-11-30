// Slice order within one series. Mirrors _order_instances() in
// backend/radiologist/series_manifest.py — change both together.
//
// Normally: position along the slice normal. When a series holds more than one
// image per position (diffusion b0 + b1000, dynamics, multi-echo), the order is
// sub-stack first, then position, so one full stack scrolls before the next.

/** b-value from SequenceName, e.g. "*ep_b0", "*ep_b1000t", "*ep_b800#3". */
export const bValueFromSequenceName = (name) => {
  const m = /ep.*?b(\d+)[a-z]?(?:#\d+)?$/i.exec(String(name || "").trim());
  return m ? Number(m[1]) : null;
};

const byNumberThenUrl = (a, b) => {
  const an = a.instanceNumber ?? Infinity;
  const bn = b.instanceNumber ?? Infinity;
  if (an !== bn) return an - bn;
  return String(a.url).localeCompare(String(b.url), undefined, { numeric: true });
};

const samePlaceKey = (i) =>
  i.ipp ? [...(i.iop || []).map((v) => v.toFixed(3)), ...i.ipp.map((v) => v.toFixed(1))].join(",") : null;

/** Sorts `instances` in place. */
export function orderInstances(instances) {
  const iop = instances.find((i) => i.iop && i.iop.length >= 6)?.iop;
  let normal = null;
  if (iop) {
    const [rx, ry, rz, cx, cy, cz] = iop;
    normal = [ry * cz - rz * cy, rz * cx - rx * cz, rx * cy - ry * cx];
  }
  const depth = (i) =>
    normal && i.ipp ? i.ipp[0] * normal[0] + i.ipp[1] * normal[1] + i.ipp[2] * normal[2] : null;
  const byPosition = (a, b) => {
    const da = depth(a);
    const db = depth(b);
    if (da != null && db != null && da !== db) return da - db;
    return byNumberThenUrl(a, b);
  };

  const places = instances.map(samePlaceKey).filter(Boolean);
  if (new Set(places).size === places.length) return instances.sort(byPosition);

  const varies = (field) => new Set(instances.map((i) => i[field] ?? null)).size > 1;
  // b-value if it separates the images, otherwise temporal position / echo time.
  const fields = varies("bValue") ? ["bValue"] : ["temporalPosition", "echoTime"].filter(varies);
  const stackOf = (i) => fields.map((f) => i[f] ?? -1);

  // Whatever those tags don't separate is split into InstanceNumber blocks:
  // the k-th image found at a position belongs to block k.
  const seen = new Map();
  const block = new Map();
  for (const i of [...instances].sort(byNumberThenUrl)) {
    const place = samePlaceKey(i);
    const key = `${stackOf(i).join("|")}@${place}`;
    const k = place ? seen.get(key) || 0 : 0;
    seen.set(key, k + 1);
    block.set(i, k);
  }

  return instances.sort((a, b) => {
    const sa = stackOf(a);
    const sb = stackOf(b);
    for (let f = 0; f < sa.length; f++) if (sa[f] !== sb[f]) return sa[f] - sb[f];
    if (block.get(a) !== block.get(b)) return block.get(a) - block.get(b);
    return byPosition(a, b);
  });
}
