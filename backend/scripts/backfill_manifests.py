"""
Build series manifests for studies already stored in S3.

    cd backend
    python scripts/backfill_manifests.py                 # DRY RUN: lists what it would do
    python scripts/backfill_manifests.py --run --limit 3 # build three studies
    python scripts/backfill_manifests.py --run           # build the rest

Resumable: studies whose manifest is already current are skipped, so it can be
stopped and started again. --delay pauses between studies (default 2 s).

Files that are already fine are recorded as checked, so opening the study does not
check them again. --check-files also REWRITES compressed or headerless objects in
S3 (as opening the study does today). Off by default.
"""
import argparse
import os
import sys
import time

BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BACKEND)

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(BACKEND, ".env"))


def studies_from_database():
    from database import get_conn

    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT case_id, s3_key FROM radiology_schema.rad_scans "
                "WHERE storage_type = 's3' AND s3_key IS NOT NULL AND s3_key <> '' "
                "ORDER BY scan_date DESC NULLS LAST"
            )
            return cur.fetchall()
    finally:
        conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--run", action="store_true", help="actually build (default is a dry run)")
    parser.add_argument("--limit", type=int, default=0, help="stop after this many builds")
    parser.add_argument("--delay", type=float, default=2.0, help="seconds between studies")
    parser.add_argument("--check-files", action="store_true", help="also convert compressed/headerless files")
    args = parser.parse_args()

    from s3_storage import list_study_dicom_objects
    from radiologist import manifest_jobs
    from radiologist.series_manifest import manifest_state

    rows = studies_from_database()
    todo, current, skipped, failures, seen = 0, 0, [], [], set()
    print(f"{len(rows)} S3 studies in the database. {'RUNNING' if args.run else 'DRY RUN - nothing is written'}")

    for number, (case_id, s3_key) in enumerate(rows, 1):
        prefix = manifest_jobs.study_prefix(s3_key)
        if not prefix or s3_key.lower().endswith((".nii", ".nii.gz")):
            skipped.append(case_id)
            continue
        if prefix in seen:
            continue
        seen.add(prefix)
        label = f"[{number}/{len(rows)}] {case_id}"
        try:
            keys = [o["Key"] for o in list_study_dicom_objects(prefix)]
            if not keys:
                skipped.append(case_id)
                continue
            if manifest_state(prefix, keys)[0] == "ready":
                current += 1
                continue
            todo += 1
            if not args.run:
                print(f"{label}: would build ({len(keys)} files)")
            else:
                started = time.time()
                payload = manifest_jobs.build_now(prefix, check_files=args.check_files)
                if payload["unreadable"]:
                    failures.append((case_id, f"{payload['unreadable']} unreadable files"))
                print(f"{label}: {len(payload['series'])} series, {len(keys)} files, "
                      f"{payload['unreadable']} unreadable, {time.time() - started:.1f}s")
                time.sleep(args.delay)
        except Exception as exc:  # noqa: BLE001
            failures.append((case_id, str(exc)))
            print(f"{label}: FAILED {exc}")
        if args.limit and todo >= args.limit:
            break

    verb = "built" if args.run else "to build"
    print(f"\n{todo} {verb}, {current} already current, {len(skipped)} skipped (no DICOM), {len(failures)} failures")
    for case_id, why in failures:
        print(f"  FAILED {case_id}: {why}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
