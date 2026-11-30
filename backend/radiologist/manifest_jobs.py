"""
Builds S3 series manifests in the background, so opening a study never waits for
headers to be read.

queue_manifest() is called when a study arrives (machine ingest, organization
upload), when a viewer or worklist finds a manifest missing or outdated, and by
scripts/backfill_manifests.py (which calls build_now()).

One study is built at a time; its files are read in parallel.
"""
import logging
import queue
import threading
import time
from concurrent.futures import ThreadPoolExecutor

log = logging.getLogger("uvicorn.error")

RETRY_AFTER_SECONDS = 600  # don't rebuild a study that just failed on every open

_jobs: "queue.Queue[str]" = queue.Queue()
_lock = threading.Lock()
_pending: set = set()
_failed_at: dict = {}  # study prefix -> time of the last incomplete build
_worker = None
_check_pool = ThreadPoolExecutor(max_workers=16)


def study_prefix(s3_key_or_prefix: str) -> str:
    """Study folder for a rad_scans.s3_key (a folder, or one file inside it)."""
    from s3_storage import study_root_prefix

    key = (s3_key_or_prefix or "").strip()
    folder = key[: key.rfind("/") + 1]
    # Refuse folders so shallow that they would cover many studies.
    if folder.count("/") < 3:
        return ""
    return study_root_prefix(folder)


def recently_failed(prefix: str) -> bool:
    return time.time() - _failed_at.get(prefix, 0) < RETRY_AFTER_SECONDS


def _convert_if_needed(obj: dict) -> None:
    from storage.router import _ensure_dcm_normalized

    _ensure_dcm_normalized(obj["Key"], obj.get("ETag"))


def _record_if_fine(obj: dict) -> None:
    from s3_storage import s3, S3_BUCKET
    from storage.router import _header_is_fine, _remember_verified, _verified_dcm_keys

    key, etag = obj["Key"], obj.get("ETag")
    if not key.lower().endswith(".dcm") or _verified_dcm_keys.get(key) == etag:
        return
    try:
        head = s3.get_object(Bucket=S3_BUCKET, Key=key, Range="bytes=0-65535")["Body"].read()
        if _header_is_fine(head):
            _remember_verified(key, etag)
    except Exception:  # noqa: BLE001
        pass  # left for the normal check on open


def build_now(prefix: str, check_files: bool = True) -> dict:
    """Check/convert the study's files, then build and save its manifest."""
    from s3_storage import list_study_dicom_objects
    from radiologist.series_manifest import build_s3_manifest

    objects = list_study_dicom_objects(prefix)
    if not objects:
        return {"series": [], "unreadable": 0, "files": []}

    # The check presigned-series would otherwise run while a doctor waits.
    # check_files=False only records files that are already fine: nothing is rewritten.
    try:
        check = _convert_if_needed if check_files else _record_if_fine
        list(_check_pool.map(check, objects))
    except Exception as exc:  # noqa: BLE001
        log.warning("[manifest-job] file check failed for %s: %s", prefix, exc)

    payload = build_s3_manifest(prefix, [o["Key"] for o in objects])
    if payload["unreadable"]:
        _failed_at[prefix] = time.time()
        log.error(
            "[manifest-job] FLAGGED %s: %d of %d files unreadable after retries",
            prefix, payload["unreadable"], len(objects),
        )
    else:
        _failed_at.pop(prefix, None)
    return payload


def _run() -> None:
    while True:
        prefix = _jobs.get()
        try:
            build_now(prefix)
        except Exception:  # noqa: BLE001
            _failed_at[prefix] = time.time()
            log.exception("[manifest-job] build failed for %s", prefix)
        finally:
            with _lock:
                _pending.discard(prefix)
            _jobs.task_done()


def queue_manifest(s3_key_or_prefix: str) -> bool:
    """Queue a (re)build. Safe to call often; never raises."""
    global _worker
    try:
        prefix = study_prefix(s3_key_or_prefix)
        if not prefix:
            return False
        with _lock:
            if prefix in _pending:
                return True
            _pending.add(prefix)
            if _worker is None or not _worker.is_alive():
                _worker = threading.Thread(target=_run, name="manifest-builder", daemon=True)
                _worker.start()
        _jobs.put(prefix)
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning("[manifest-job] could not queue %r: %s", s3_key_or_prefix, exc)
        return False
