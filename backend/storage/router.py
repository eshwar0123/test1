import io
import json
import os
import threading
from urllib.parse import quote
import tempfile
from concurrent.futures import ThreadPoolExecutor

from fastapi import APIRouter, UploadFile, File, Form, HTTPException, Request
from s3_storage import (
    build_key,
    upload_fileobj,
    upload_local_file,
    presigned_download,
    presigned_upload,
    list_all_objects,
    dicom_objects,
    study_root_prefix,
)
from pydicom import dcmread
from dicom_transcode import transcode_dicom_if_compressed

router = APIRouter(prefix="/storage", tags=["storage"])

# Self-heals every .dcm key before it is handed out as a presigned URL
# (compressed pixel data and/or missing Part 10 header, see
# dicom_transcode.py). A verified object is remembered on disk by its ETag, so
# it is checked once, not again after every restart. A re-uploaded object gets
# a new ETag and is checked again.
_VERIFIED_FILE = os.path.join(os.path.dirname(__file__), "verified_dcm_keys.jsonl")
_verified_lock = threading.Lock()
_normalize_pool = ThreadPoolExecutor(max_workers=8)


def _load_verified() -> dict:
    verified = {}
    try:
        with open(_VERIFIED_FILE, encoding="utf-8") as fh:
            for line in fh:
                try:
                    key, etag = json.loads(line)
                    verified[key] = etag
                except ValueError:
                    continue
    except OSError:
        pass
    return verified


_verified_dcm_keys: dict = _load_verified()  # s3 key -> ETag
_verified_mtime = 0.0


def _reload_verified_if_changed() -> None:
    global _verified_mtime
    try:
        mtime = os.path.getmtime(_VERIFIED_FILE)
    except OSError:
        return
    if mtime != _verified_mtime:
        _verified_mtime = mtime
        _verified_dcm_keys.update(_load_verified())


def _remember_verified(s3_key: str, etag: str) -> None:
    with _verified_lock:
        _verified_dcm_keys[s3_key] = etag
        try:
            with open(_VERIFIED_FILE, "a", encoding="utf-8") as fh:
                fh.write(json.dumps([s3_key, etag]) + "\n")
        except OSError as e:
            print(f"[storage] could not persist verified key: {e}")


def _header_is_fine(head: bytes) -> bool:
    """True if these first bytes show an uncompressed Part 10 DICOM file."""
    if head[128:132] != b"DICM":
        return False
    meta = dcmread(io.BytesIO(head), stop_before_pixels=True).file_meta
    return not meta.TransferSyntaxUID.is_compressed


def _ensure_dcm_normalized(s3_key: str, etag: str = None) -> None:
    if not s3_key.lower().endswith(".dcm"):
        return
    from s3_storage import s3, S3_BUCKET
    try:
        if etag is None:
            etag = s3.head_object(Bucket=S3_BUCKET, Key=s3_key)["ETag"]
        if _verified_dcm_keys.get(s3_key) == etag:
            return

        # Cheap check first: most files are fine and need only their header.
        try:
            head = s3.get_object(Bucket=S3_BUCKET, Key=s3_key, Range="bytes=0-65535")["Body"].read()
            if _header_is_fine(head):
                _remember_verified(s3_key, etag)
                return
        except Exception:
            pass  # header not readable from the prefix: do the full check

        with tempfile.NamedTemporaryFile(suffix=".dcm", delete=False) as tmp:
            tmp_path = tmp.name
        try:
            s3.download_file(S3_BUCKET, s3_key, tmp_path)
            if transcode_dicom_if_compressed(tmp_path):
                s3.upload_file(tmp_path, S3_BUCKET, s3_key)
                print(f"[storage] self-healed on view: {s3_key}")
                _remember_verified(s3_key, s3.head_object(Bucket=S3_BUCKET, Key=s3_key)["ETag"])
            else:
                # Nothing rewritten (already fine, or decompression failed):
                # remember in memory only, so it is retried after a restart
                # (e.g. once a missing plugin has been installed).
                _verified_dcm_keys[s3_key] = etag
        finally:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    except Exception as e:
        # Non-fatal: the viewer will just fail to decode this one file the
        # way it already does today; don't block handing out the URL.
        print(f"[storage] self-heal check failed for {s3_key}: {e}")


@router.post("/upload")
async def upload_file(
    folder: str      = Form(...),  # dicom | nifti | reports | signatures | degrees
    sub_id: str      = Form(...),  # case_id or user_id
    file: UploadFile = File(...),
):
    try:
        s3_key = build_key(folder, sub_id, file.filename)

        if folder == "dicom" and (file.filename or "").lower().endswith(".dcm"):
            # Normalize compressed transfer syntaxes before they land in S3 —
            # the desktop Cornerstone viewer fetches straight from S3 and
            # can't decode them client-side, so this is the only place that
            # can fix it for this upload path.
            with tempfile.NamedTemporaryFile(suffix=".dcm", delete=False) as tmp:
                tmp_path = tmp.name
                content = await file.read()
                tmp.write(content)
            try:
                transcode_dicom_if_compressed(tmp_path)
                upload_local_file(tmp_path, s3_key)
            finally:
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        else:
            upload_fileobj(file.file, s3_key, content_type=file.content_type)

        return {"success": True, "s3_key": s3_key}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/download-url")
def download_url(s3_key: str):
    _ensure_dcm_normalized(s3_key)
    url = presigned_download(s3_key)
    return {"url": url, "expires_seconds": 3600}


@router.post("/presigned-upload-url")
def get_presigned_upload_url(
    folder: str,
    sub_id: str,
    filename: str,
    content_type: str = "application/octet-stream",
):
    s3_key = build_key(folder, sub_id, filename)
    url    = presigned_upload(s3_key, content_type)
    return {"upload_url": url, "s3_key": s3_key}

@router.get("/list-keys")
def list_s3_keys(prefix: str):
    """List all S3 keys under a given prefix — used to load multi-file DICOM series."""
    try:
        keys = [o["Key"] for o in list_all_objects(prefix)]
        return {"keys": keys, "count": len(keys)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/presigned-series")
def presigned_series(prefix: str, request: Request):
    """Return presigned download URLs for all files under an S3 prefix.
    Self-heals every not-yet-verified .dcm file in the series first (in
    parallel — a case can be a few hundred files, checking them one at a
    time would make the viewer visibly wait on first open)."""
    try:
        # Always the whole study, whichever folder inside it the caller named,
        # and every DICOM file whether or not it is called ".dcm".
        objects = list_all_objects(study_root_prefix(prefix))
        all_keys = [o["Key"] for o in objects]
        etags = {o["Key"]: o.get("ETag") for o in dicom_objects(objects)}
        keys = list(etags)

        if not keys:
            # No DICOM files: a case of plain 2D images (JPG / PNG X-rays). Return them
            # sorted by name so the viewer's image mode can page through them.
            image_keys = sorted(k for k in all_keys if k.lower().endswith((".jpg", ".jpeg", ".png")))
            if image_keys:
                # Served as DICOM, converted on the fly by the backend (nothing is stored):
                # website and mobile open these like any .dcm.
                base = str(request.base_url).rstrip("/")
                urls = [{"key": k, "url": f"{base}/api/radiology/image-dicom/{quote(k)}.dcm"} for k in image_keys]
                return {"urls": urls, "count": len(urls), "kind": "image"}

        _reload_verified_if_changed()
        to_check = [k for k in keys if _verified_dcm_keys.get(k) != etags[k]]
        if to_check:
            list(_normalize_pool.map(_ensure_dcm_normalized, to_check, [etags[k] for k in to_check]))

        urls = [{"key": k, "url": presigned_download(k)} for k in keys]
        return {"urls": urls, "count": len(urls)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
