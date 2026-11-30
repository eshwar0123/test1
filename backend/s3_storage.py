import os
import uuid
import mimetypes
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import BinaryIO, Optional

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

AWS_REGION    = os.getenv("AWS_REGION", "ap-south-1")
S3_BUCKET     = os.getenv("S3_BUCKET_NAME", "onix-s3")
S3_PREFIX     = os.getenv("S3_UPLOAD_PREFIX", "uploads")
PRESIGNED_TTL = int(os.getenv("S3_PRESIGNED_URL_TTL", "43200"))

# Use regional endpoint so presigned URLs use the correct regional hostname.
# Global endpoint (s3.amazonaws.com) + regional signing (ap-south-1) → 400 Bad Request.
s3 = boto3.client(
    "s3",
    region_name=AWS_REGION,
    endpoint_url=f"https://s3.{AWS_REGION}.amazonaws.com",
    # enough connections for the manifest builder to read headers in parallel
    config=Config(signature_version="s3v4", max_pool_connections=64),
)


def build_key(folder: str, sub_id: str, filename: str) -> str:
    safe = Path(filename).name.replace(" ", "_")
    uid  = uuid.uuid4().hex[:10]
    return f"{S3_PREFIX}/{folder}/{sub_id}/{uid}_{safe}"


def upload_fileobj(file_obj: BinaryIO, s3_key: str, content_type: Optional[str] = None) -> str:
    extra = {"ContentType": content_type} if content_type else {}
    s3.upload_fileobj(file_obj, S3_BUCKET, s3_key, ExtraArgs=extra)
    return s3_key


def upload_local_file(local_path: str, s3_key: str) -> str:
    content_type, _ = mimetypes.guess_type(local_path)
    extra = {"ContentType": content_type} if content_type else {}
    s3.upload_file(local_path, S3_BUCKET, s3_key, ExtraArgs=extra)
    return s3_key


def presigned_download(s3_key: str, ttl: int = PRESIGNED_TTL) -> str:
    return s3.generate_presigned_url(
        "get_object",
        Params={"Bucket": S3_BUCKET, "Key": s3_key},
        ExpiresIn=ttl,
    )


def presigned_upload(
    s3_key: str,
    content_type: str = "application/octet-stream",
    ttl: int = PRESIGNED_TTL,
) -> str:
    return s3.generate_presigned_url(
        "put_object",
        Params={"Bucket": S3_BUCKET, "Key": s3_key, "ContentType": content_type},
        ExpiresIn=ttl,
    )


def delete_object(s3_key: str) -> bool:
    try:
        s3.delete_object(Bucket=S3_BUCKET, Key=s3_key)
        return True
    except ClientError:
        return False


HISTORY_FOLDER = "history"
HISTORY_MAX_BYTES = int(os.getenv("HISTORY_MAX_UPLOAD_BYTES", str(50 * 1024 * 1024)))


def upload_history_file(file_obj: BinaryIO, case_id: str, filename: str,
                        content_type: Optional[str] = None) -> str:
    """Upload a patient-history attachment to s3://<bucket>/uploads/history/<case_id>/<uid>_<name>
    and return the S3 key (stored in organization_schema.bulk_uploads.history_path)."""
    key = build_key(HISTORY_FOLDER, case_id, filename)
    ctype = content_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
    upload_fileobj(file_obj, key, ctype)
    return key


def list_all_objects(prefix: str) -> list:
    """Every object under `prefix`. A single list_objects_v2 call stops at 1,000."""
    pages = s3.get_paginator("list_objects_v2").paginate(Bucket=S3_BUCKET, Prefix=prefix)
    return [obj for page in pages for obj in page.get("Contents", [])]


# ── Study file resolution — shared by every viewer, pipeline and script ─────
# A study must always be listed whole. Two things used to hide series:
#   * PACS-feed studies keep one folder per series under
#     uploads/Clients/<client>/<case folder>/..., and a case's s3_key could
#     point inside just one of those folders.
#   * Scanner exports often have no ".dcm" extension, and every listing
#     filtered on that extension.
CLIENTS_PREFIX = f"{S3_PREFIX}/Clients/"

_sniffed: dict = {}  # s3 key -> (ETag, is DICOM)
_sniff_pool = ThreadPoolExecutor(max_workers=16)


def study_root_prefix(prefix: str) -> str:
    """Widen a prefix inside a PACS-feed case to that case's folder, which is
    how machine_ingest/watcher.py defines one case. Other prefixes are
    returned unchanged."""
    if prefix and prefix.startswith(CLIENTS_PREFIX):
        parts = prefix[len(CLIENTS_PREFIX):].split("/")
        if len(parts) >= 3 and parts[0] and parts[1]:
            return f"{CLIENTS_PREFIX}{parts[0]}/{parts[1]}/"
    return prefix


def _may_be_unlabelled_dicom(key: str) -> bool:
    name = key.rsplit("/", 1)[-1].lower()
    if not name or name == "dicomdir":
        return False
    _stem, dot, ext = name.rpartition(".")
    # no extension, a known DICOM one, or a UID-style name ending in digits
    return not dot or ext in ("ima", "dicom") or ext.isdigit()


def _has_dicom_magic(obj: dict) -> bool:
    key, etag = obj["Key"], obj.get("ETag")
    known = _sniffed.get(key)
    if known and known[0] == etag:
        return known[1]
    try:
        head = s3.get_object(Bucket=S3_BUCKET, Key=key, Range="bytes=0-131")["Body"].read()
    except Exception:
        # Unknown, not "no": keep the file so a storage hiccup cannot hide a
        # slice. If it is not DICOM the viewer reports it as unreadable.
        return True
    verdict = head[128:132] == b"DICM"
    _sniffed[key] = (etag, verdict)
    return verdict


def dicom_objects(objects: list) -> list:
    """The DICOM files among `objects` (list_all_objects output), in the same
    order. ".dcm" is accepted by name; unlabelled files by their content."""
    unlabelled = [
        o for o in objects
        if not o["Key"].lower().endswith(".dcm")
        and _may_be_unlabelled_dicom(o["Key"]) and o.get("Size", 132) >= 132
    ]
    found = {o["Key"] for o, ok in zip(unlabelled, _sniff_pool.map(_has_dicom_magic, unlabelled)) if ok}
    return [o for o in objects if o["Key"].lower().endswith(".dcm") or o["Key"] in found]


def list_study_dicom_objects(prefix: str) -> list:
    """Every DICOM file of the study that `prefix` belongs to."""
    return dicom_objects(list_all_objects(study_root_prefix(prefix)))
