# ============================================================
# backend/admin/revenue.py
#
#   GET /admin/revenue?start=YYYY-MM-DD&end=YYYY-MM-DD&org_id=...&group=day|month
#
# Revenue tracker for the admin panel. Covers every organization that has the
# Payment (billing) page - see organization/billing/crud.py.
#
#   received = payments the organization recorded        (billing_payments)
#   billed   = everything charged to the organization for reports completed in
#              the period, counted per modality (X-ray / MRI / CT):
#                - reports completed BEFORE the organization first opened its
#                  Payment page: the flat rate each (any modality). These are the
#                  wallet's opening balance, spread back onto their real dates.
#                - reports completed after that: X-ray only, same fee rule the
#                  organization sees on its Balance page. MRI and CT have no
#                  rate yet, so they are not charged.
#   balance  = the organization's wallet balance right now (not period-bound)
#
#   Over all time, for each organization:  balance = received - billed.
#
# Read-only: it never creates a wallet. An organization that has not opened its
# Payment page yet has no wallet row and is reported as activated = false.
# All dates are IST calendar dates.
# ============================================================

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg2.extras import RealDictCursor

from database import get_conn
from organization.billing import crud as billing

from .router import require_admin

router = APIRouter(prefix="/admin/revenue", tags=["Admin Revenue"])

IST = timezone(timedelta(hours=5, minutes=30))
MAX_DAY_BUCKETS = 62      # longer ranges are grouped by month
MAX_TRANSACTIONS = 500
MODALITIES = ("xray", "mri", "ct", "other")   # billed-report counts are reported per modality


def _modality(raw: Optional[str]) -> str:
    m = (raw or "").strip().upper()
    if m in billing.XRAY_TYPES:
        return "xray"
    if m in ("MR", "MRI"):
        return "mri"
    if m == "CT":
        return "ct"
    return "other"


def _modality_counts(charges) -> Dict[str, int]:
    out = {m: 0 for m in MODALITIES}
    for c in charges:
        if c["modality"]:
            out[c["modality"]] += 1
    return out


# Reports completed before the wallet started (they make up its opening balance).
_OPENING_SQL = """
SELECT cs.org_id,
       cs.case_id,
       MIN(cs.completed_at)::date AS completed_on,
       MAX(w.rate_per_xray)       AS rate,
       MAX(cs.modality_type)      AS modality_raw
  FROM admin_schema.case_submission cs
  JOIN organization_schema.billing_wallet w ON w.org_id = cs.org_id
 WHERE cs.completed_at IS NOT NULL
 GROUP BY cs.org_id, cs.case_id
HAVING MIN(cs.completed_at) <= MAX(w.charge_from)
"""

_CHARGES_SQL = """
SELECT cs.org_id,
       cs.case_id,
       MIN(cs.completed_at)::date AS completed_on,
       MAX(w.rate_per_xray)       AS rate,
       (SELECT b2.image_file_names::text
          FROM organization_schema.bulk_uploads b2
         WHERE b2.case_id = cs.case_id LIMIT 1) AS image_names
  FROM admin_schema.case_submission cs
  JOIN organization_schema.billing_wallet w ON w.org_id = cs.org_id
 WHERE cs.completed_at IS NOT NULL
   AND cs.completed_at > w.charge_from
   AND UPPER(COALESCE(cs.modality_type, '')) IN %(xray)s
 GROUP BY cs.org_id, cs.case_id
"""


def _load() -> Dict[str, Any]:
    billing.ensure_tables()
    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                "SELECT org_id, org_name FROM organization_schema.org_profile "
                "WHERE org_id IS NOT NULL"
            )
            profiles = cur.fetchall()
            cur.execute(
                "SELECT org_id, opening_balance, rate_per_xray, charge_from "
                "FROM organization_schema.billing_wallet"
            )
            wallets = {r["org_id"]: r for r in cur.fetchall()}
            cur.execute(
                """SELECT id, org_id, amount, utr, method, created_at,
                          (created_at AT TIME ZONE 'Asia/Kolkata') AS paid_at
                     FROM organization_schema.billing_payments
                    WHERE status <> 'failed'"""   # money that never arrived is not revenue
            )
            payments = cur.fetchall()
            cur.execute(_CHARGES_SQL, {"xray": billing.XRAY_TYPES})
            charges = cur.fetchall()
            cur.execute(_OPENING_SQL)
            opening = cur.fetchall()
        return {"profiles": profiles, "wallets": wallets, "payments": payments,
                "charges": charges, "opening": opening}
    finally:
        conn.close()


def _in_range(d: date, start: Optional[date], end: Optional[date]) -> bool:
    return (start is None or d >= start) and (end is None or d <= end)


def _bucket_keys(start: date, end: date, group: str) -> List[str]:
    keys: List[str] = []
    if group == "month":
        y, m = start.year, start.month
        while (y, m) <= (end.year, end.month):
            keys.append(f"{y:04d}-{m:02d}")
            y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    else:
        d = start
        while d <= end:
            keys.append(d.isoformat())
            d += timedelta(days=1)
    return keys


@router.get("")
def revenue(
    start: Optional[date] = Query(None),
    end: Optional[date] = Query(None),
    org_id: Optional[str] = Query(None),
    group: Optional[str] = Query(None, pattern="^(day|month)$"),
    user=Depends(require_admin),
):
    if start and end and start > end:
        raise HTTPException(422, "The start date must be on or before the end date.")

    data = _load()
    wallets = data["wallets"]

    # Only organizations on the billing allowlist. One that was switched off there
    # disappears from the tracker too; its wallet and payments stay in the database.
    names: Dict[str, str] = {}
    for p in data["profiles"]:
        oid = p["org_id"]
        if oid in names and names[oid]:
            continue
        if billing.is_billed_org(oid, p.get("org_name")):
            names[oid] = (p.get("org_name") or "").strip()
    data["payments"] = [p for p in data["payments"] if p["org_id"] in names]
    data["charges"] = [c for c in data["charges"] if c["org_id"] in names]

    if org_id and org_id not in names:
        raise HTTPException(404, "This organization does not have billing enabled.")

    for c in data["charges"]:
        c["modality"] = "xray"   # _CHARGES_SQL only selects X-ray cases for now
        c["opening"] = False
        c["fee"] = billing.fee_for_slices(billing.count_slices(c.get("image_names")), float(c["rate"]))

    # Opening balance, itemised: one flat-rate charge per report completed before
    # the wallet started. Whatever the stored opening balance holds beyond those
    # (it is a snapshot; cases can change afterwards) is posted on the start date,
    # so billed always adds up to exactly what the wallet was charged.
    opening_sum: Dict[str, float] = defaultdict(float)
    for c in data["opening"]:
        if c["org_id"] not in names:
            continue
        c["modality"] = _modality(c.get("modality_raw"))
        c["opening"] = True
        c["fee"] = float(c["rate"])
        opening_sum[c["org_id"]] += c["fee"]
        data["charges"].append(c)
    for oid, w in wallets.items():
        if oid not in names:
            continue
        rest = round(-float(w["opening_balance"]) - opening_sum[oid], 2)
        if abs(rest) >= 0.01:
            data["charges"].append({"org_id": oid, "case_id": None, "opening": True, "modality": None,
                                    "completed_on": w["charge_from"].date(), "fee": rest})
    for p in data["payments"]:
        p["amount"] = float(p["amount"])
        p["day"] = p["paid_at"].date()

    # ── Per-organization rows (always every organization, for the picker/table) ──
    rows: Dict[str, Dict[str, Any]] = {
        oid: {
            "org_id": oid,
            "org_name": name or oid,
            "activated": oid in wallets,
            "received": 0.0, "payments": 0,
            "billed": 0.0, "cases": 0, "modalities": {m: 0 for m in MODALITIES},
            "balance": float(wallets[oid]["opening_balance"]) if oid in wallets else 0.0,
        }
        for oid, name in names.items()
    }
    for p in data["payments"]:
        r = rows[p["org_id"]]
        r["balance"] += p["amount"]
        if _in_range(p["day"], start, end):
            r["received"] += p["amount"]
            r["payments"] += 1
    for c in data["charges"]:
        r = rows.get(c["org_id"])
        if not r:
            continue
        if not c["opening"]:          # opening charges are already in opening_balance
            r["balance"] -= c["fee"]
        if _in_range(c["completed_on"], start, end):
            r["billed"] += c["fee"]
            if c["modality"]:
                r["cases"] += 1
                r["modalities"][c["modality"]] += 1
    for r in rows.values():
        for k in ("received", "billed", "balance"):
            r[k] = round(r[k], 2)

    org_rows = sorted(rows.values(), key=lambda r: (-r["received"], r["org_name"].lower()))
    scope = [r for r in org_rows if not org_id or r["org_id"] == org_id]

    # ── Scoped (all organizations, or the selected one) ──
    pays = [p for p in data["payments"]
            if (not org_id or p["org_id"] == org_id) and _in_range(p["day"], start, end)]
    chgs = [c for c in data["charges"]
            if (not org_id or c["org_id"] == org_id) and _in_range(c["completed_on"], start, end)]

    today = datetime.now(IST).date()
    days = [p["day"] for p in pays] + [c["completed_on"] for c in chgs]
    s = start or (min(days) if days else today)
    e = end or max([today] + days)
    e = max(e, s)
    if not group:
        group = "day" if (e - s).days < MAX_DAY_BUCKETS else "month"
    elif group == "day" and (e - s).days >= 366:
        group = "month"   # never return thousands of daily buckets
    key = (lambda d: d.isoformat()[:7]) if group == "month" else (lambda d: d.isoformat())

    rec, bil = defaultdict(float), defaultdict(float)
    for p in pays:
        rec[key(p["day"])] += p["amount"]
    for c in chgs:
        bil[key(c["completed_on"])] += c["fee"]
    series = [{"bucket": k, "received": round(rec.get(k, 0.0), 2), "billed": round(bil.get(k, 0.0), 2)}
              for k in _bucket_keys(s, e, group)]

    pays.sort(key=lambda p: (p["paid_at"], p["id"]), reverse=True)
    transactions = [{
        "payment_id": p["id"],
        "org_id": p["org_id"],
        "org_name": rows[p["org_id"]]["org_name"],
        "amount": p["amount"],
        "transaction_id": p["utr"],
        "method": p["method"],
        "paid_at": p["paid_at"].strftime("%Y-%m-%dT%H:%M:%S"),
        "invoice_number": billing.invoice_number(p["id"], p["created_at"]),
    } for p in pays[:MAX_TRANSACTIONS]]

    return {
        "ok": True,
        "start": start.isoformat() if start else None,
        "end": end.isoformat() if end else None,
        "org_id": org_id,
        "group": group,
        "totals": {
            "received": round(sum(p["amount"] for p in pays), 2),
            "payments": len(pays),
            "billed": round(sum(c["fee"] for c in chgs), 2),
            "cases": sum(1 for c in chgs if c["modality"]),
            "modalities": _modality_counts(chgs),
            # Money still owed right now (negative wallet balances), not period-bound.
            "outstanding": round(sum(-r["balance"] for r in scope if r["balance"] < 0), 2),
            "organizations": len(scope),
        },
        "organizations": org_rows,
        "series": series,
        "transactions": transactions,
        "transactions_total": len(pays),
    }


@router.get("/payments/{payment_id}/invoice")
def payment_invoice(payment_id: int, user=Depends(require_admin)):
    """The same invoice the organization downloads from its Balance page."""
    billing.ensure_tables()
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT org_id FROM organization_schema.billing_payments WHERE id = %s",
                (payment_id,),
            )
            row = cur.fetchone()
    finally:
        conn.close()
    inv = billing.get_payment_invoice(row[0], payment_id) if row else None
    if not inv:
        raise HTTPException(404, "Payment not found.")
    return {"ok": True, "invoice": inv}
