"""
backend/machine_ingest/fix_s3_keys.py

Finds every S3 case whose viewer listing was missing part of the study, and
points its s3_key at the folder that holds the whole study.

A case is reported when the files the viewer USED to list (".dcm" files in
the folder of s3_key) differ from the files of the whole study (every DICOM
file under the study root, with or without a ".dcm" extension).

Run ON THE SERVER, from backend/:
    python -m machine_ingest.fix_s3_keys                    # dry run: report only
    python -m machine_ingest.fix_s3_keys --case GENRAD-SUB-1 # one case
    python -m machine_ingest.fix_s3_keys --apply            # write, after saving a CSV backup
    python -m machine_ingest.fix_s3_keys --revert FILE.csv  # restore from that backup

The dry run reads S3 and the database but changes nothing.
"""
import csv
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from io import BytesIO

import pydicom
from psycopg2.extras import RealDictCursor

from database import get_conn
from s3_storage import s3, S3_BUCKET, dicom_objects, list_all_objects, study_root_prefix

from .watcher import common_folder_prefix

TABLES = ("radiology_schema.rad_scans", "organization_schema.bulk_uploads")
_pool = ThreadPoolExecutor(max_workers=16)


def _header(key: str):
    """(SeriesInstanceUID, Modality) of one object, or None if unreadable."""
    for byte_range in ("bytes=0-65535", None):
        try:
            kwargs = {"Bucket": S3_BUCKET, "Key": key}
            if byte_range:
                kwargs["Range"] = byte_range
            data = s3.get_object(**kwargs)["Body"].read()
            ds = pydicom.dcmread(BytesIO(data), stop_before_pixels=True, force=True)
            uid = ds.get("SeriesInstanceUID")
            if uid:
                return str(uid), str(ds.get("Modality") or "?")
        except Exception:
            continue
    return None


def _inspect(case_id: str, old_key: str):
    """Compare the old viewer listing with the whole study. None if they match."""
    old_prefix = old_key[: old_key.rfind("/") + 1]
    root = study_root_prefix(old_prefix)
    objects = list_all_objects(root)
    before = {o["Key"] for o in objects if o["Key"].startswith(old_prefix) and o["Key"].lower().endswith(".dcm")}
    after = [o["Key"] for o in dicom_objects(objects)]
    if not after or before == set(after):
        return None

    headers = dict(zip(after, _pool.map(_header, after)))
    series = lambda keys: len({headers[k][0] for k in keys if headers.get(k)})
    modalities = sorted({h[1] for h in headers.values() if h})
    return {
        "case_id": case_id,
        "old_key": old_key,
        "new_key": common_folder_prefix(after),
        "modality": "/".join(modalities) or "?",
        "files_before": len(before), "files_after": len(after),
        "series_before": series(before), "series_after": series(after),
        "unreadable": sum(1 for h in headers.values() if not h),
    }


def report(apply: bool, only_case: str = None) -> None:
    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                "SELECT case_id, s3_key FROM radiology_schema.rad_scans "
                "WHERE storage_type = 's3' AND s3_key IS NOT NULL AND s3_key <> ''"
                + (" AND case_id = %s" if only_case else ""),
                (only_case,) if only_case else None,
            )
            rows = [dict(r) for r in cur.fetchall()]

        affected, failed = [], 0
        for r in rows:
            if r["s3_key"].lower().endswith((".nii", ".nii.gz")):
                continue
            try:
                found = _inspect(r["case_id"], r["s3_key"])
            except Exception as e:
                failed += 1
                print(f"{r['case_id']}: could not be checked ({e})")
                continue
            if found:
                affected.append(found)
                print(
                    f"{found['case_id']} [{found['modality']}] "
                    f"series {found['series_before']} -> {found['series_after']}, "
                    f"files {found['files_before']} -> {found['files_after']}"
                    + (f", {found['unreadable']} unreadable" if found["unreadable"] else "")
                    + f"\n    old s3_key: {found['old_key']}\n    new s3_key: {found['new_key']}"
                )

        to_write = [a for a in affected if a["new_key"] != a["old_key"]]
        print(
            f"\nChecked {len(rows)} S3 case(s). {len(affected)} were missing files in the viewer; "
            f"{len(to_write)} need a new s3_key. {failed} could not be checked."
        )
        ct_mr = [a for a in affected if any(m in a["modality"] for m in ("CT", "MR"))]
        print(f"Of the affected cases, {len(ct_mr)} are CT or MR.")

        if not apply:
            print("Dry run only: nothing was changed. Re-run with --apply to write the new s3_key values.")
            return
        if not to_write:
            return

        backup = f"s3_key_backup_{datetime.now():%Y%m%d_%H%M%S}.csv"
        with conn.cursor(cursor_factory=RealDictCursor) as cur, open(backup, "w", newline="", encoding="utf-8") as fh:
            out = csv.writer(fh)
            out.writerow(["table", "case_id", "old_s3_key"])
            for a in to_write:
                for table in TABLES:
                    cur.execute(f"SELECT s3_key FROM {table} WHERE case_id = %s", (a["case_id"],))
                    for row in cur.fetchall():
                        out.writerow([table, a["case_id"], row["s3_key"] or ""])
        print(f"Backup of the old values written to {backup}")

        with conn.cursor() as cur:
            for a in to_write:
                for table in TABLES:
                    cur.execute(f"UPDATE {table} SET s3_key = %s WHERE case_id = %s", (a["new_key"], a["case_id"]))
        conn.commit()
        print(f"Updated {len(to_write)} case(s). To undo: python -m machine_ingest.fix_s3_keys --revert {backup}")
    finally:
        conn.close()


def revert(path: str) -> None:
    with open(path, newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            for r in rows:
                if r["table"] not in TABLES:
                    raise SystemExit(f"Unexpected table in backup: {r['table']}")
                cur.execute(
                    f"UPDATE {r['table']} SET s3_key = %s WHERE case_id = %s",
                    (r["old_s3_key"] or None, r["case_id"]),
                )
        conn.commit()
    finally:
        conn.close()
    print(f"Restored {len(rows)} value(s) from {path}")


if __name__ == "__main__":
    args = sys.argv[1:]
    if "--revert" in args:
        revert(args[args.index("--revert") + 1])
    else:
        report("--apply" in args, args[args.index("--case") + 1] if "--case" in args else None)
