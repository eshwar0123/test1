"""
Key Images — viewer snapshots attached to a case's report.

Routes (nginx strips /api):
    POST   /radiology/key-images/{case_id}?user_id=      upload one PNG (base64) → row + urls
    GET    /radiology/key-images/{case_id}               list live images, in display order
    PATCH  /radiology/key-images/item/{image_id}         caption / order_index
    DELETE /radiology/key-images/item/{image_id}         soft delete
    POST   /radiology/key-images/{case_id}/confirm       mark drafts confirmed (+ final order)
    GET    /radiology/key-images/file/{image_id}         stream the PNG (same-origin, stable URL —
                                                         used by the editor thumbnails and the PDF)

Storage: s3://onix-s3/uploads/key-images/<case_id>/<image_id>.png
Metadata: radiology_schema.report_key_images (sql/key_images_schema.sql)

Frontend: frontend/src/modules/radiologist/pages/DicomViewer/keyImages/
"""

from __future__ import annotations

import base64
import binascii
import io
import re
import uuid
from typing import Optional

from botocore.exceptions import ClientError
from fastapi import APIRouter, Body, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from psycopg2.extras import RealDictCursor

from database import get_conn
from s3_storage import S3_BUCKET, S3_PREFIX, presigned_download, s3

router = APIRouter(prefix="/radiology/key-images", tags=["Key Images"])

KEY_IMAGE_FOLDER = "key-images"
MAX_IMAGE_BYTES = 8 * 1024 * 1024   # 8 MB per capture
MAX_IMAGES_PER_CASE = 12

_CASE_RE = re.compile(r"^[A-Za-z0-9_\-]{3,64}$")
_DATA_URL_RE = re.compile(r"^data:image/png;base64,", re.I)
_VIEWER_KINDS = ("dicom", "nifti", "mpr")

_SELECT = """
    SELECT id, case_id, radiologist_id, s3_key, caption, order_index, series_desc,
           instance_index, viewer_kind, width, height, status, created_at
      FROM radiology_schema.report_key_images
"""


# ─── models ──────────────────────────────────────────────────────────────────
class KeyImageIn(BaseModel):
    image_base64: str = Field(..., description="PNG as base64; data-URL prefix optional")
    caption: str = ""
    series_desc: Optional[str] = None
    instance_index: Optional[int] = None
    viewer_kind: str = "dicom"
    width: Optional[int] = None
    height: Optional[int] = None


class KeyImagePatch(BaseModel):
    caption: Optional[str] = None
    order_index: Optional[int] = None


class ConfirmIn(BaseModel):
    ordered_ids: Optional[list[str]] = None


# ─── helpers ─────────────────────────────────────────────────────────────────
def _check_case(case_id: str) -> str:
    if not _CASE_RE.match(case_id or ""):
        raise HTTPException(status_code=400, detail="invalid case_id")
    return case_id


def _s3_key(case_id: str, image_id: str) -> str:
    return f"{S3_PREFIX}/{KEY_IMAGE_FOLDER}/{case_id}/{image_id}.png"


def _decode_png(b64: str) -> bytes:
    b64 = _DATA_URL_RE.sub("", (b64 or "").strip())
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="image_base64 is not valid base64")
    if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise HTTPException(status_code=400, detail="only PNG captures are accepted")
    if len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail=f"image larger than {MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    return raw


def _row_out(r: dict) -> dict:
    try:
        url = presigned_download(r["s3_key"])
    except Exception:
        url = f"/api/radiology/key-images/file/{r['id']}"
    return {
        "id": str(r["id"]),
        "case_id": r["case_id"],
        "caption": r["caption"] or "",
        "order_index": r["order_index"],
        "series_desc": r["series_desc"],
        "instance_index": r["instance_index"],
        "viewer_kind": r["viewer_kind"],
        "width": r["width"],
        "height": r["height"],
        "status": r["status"],
        "url": url,                                                # presigned S3 (12 h)
        "file_url": f"/api/radiology/key-images/file/{r['id']}",  # same-origin, stable
        "created_at": r["created_at"].isoformat() if r.get("created_at") else None,
    }


def _fetch_live(cur, case_id: str) -> list:
    cur.execute(_SELECT + " WHERE case_id = %s AND deleted_at IS NULL ORDER BY order_index, created_at", (case_id,))
    return cur.fetchall()


# ─── routes ──────────────────────────────────────────────────────────────────
@router.post("/{case_id}", status_code=201)
def add_key_image(case_id: str, payload: KeyImageIn = Body(...), user_id: Optional[str] = Query(default=None)):
    _check_case(case_id)
    raw = _decode_png(payload.image_base64)
    image_id = str(uuid.uuid4())
    key = _s3_key(case_id, image_id)

    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                "SELECT COUNT(*) AS n, COALESCE(MAX(order_index), -1) AS mx "
                "FROM radiology_schema.report_key_images WHERE case_id = %s AND deleted_at IS NULL",
                (case_id,),
            )
            agg = cur.fetchone()
            if agg["n"] >= MAX_IMAGES_PER_CASE:
                raise HTTPException(status_code=409, detail=f"max {MAX_IMAGES_PER_CASE} key images per case")

            try:
                s3.put_object(Bucket=S3_BUCKET, Key=key, Body=raw, ContentType="image/png")
            except ClientError as e:
                raise HTTPException(status_code=502, detail=f"S3 upload failed: {e.response.get('Error', {}).get('Code')}")

            cur.execute(
                """
                INSERT INTO radiology_schema.report_key_images
                    (id, case_id, radiologist_id, s3_key, caption, order_index, series_desc,
                     instance_index, viewer_kind, width, height, status)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'draft')
                RETURNING id, case_id, radiologist_id, s3_key, caption, order_index, series_desc,
                          instance_index, viewer_kind, width, height, status, created_at
                """,
                (
                    image_id, case_id, user_id, key, (payload.caption or "").strip()[:200],
                    int(agg["mx"]) + 1, payload.series_desc, payload.instance_index,
                    payload.viewer_kind if payload.viewer_kind in _VIEWER_KINDS else "dicom",
                    payload.width, payload.height,
                ),
            )
            row = cur.fetchone()
        conn.commit()
        return _row_out(row)
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(status_code=500, detail=f"add_key_image failed: {type(e).__name__}: {e}")
    finally:
        conn.close()


@router.get("/{case_id}")
def list_key_images(case_id: str):
    _check_case(case_id)
    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            return [_row_out(r) for r in _fetch_live(cur, case_id)]
    finally:
        conn.close()


@router.patch("/item/{image_id}")
def update_key_image(image_id: uuid.UUID, payload: KeyImagePatch = Body(...)):
    sets, vals = [], []
    if payload.caption is not None:
        sets.append("caption = %s"); vals.append(payload.caption.strip()[:200])
    if payload.order_index is not None:
        sets.append("order_index = %s"); vals.append(int(payload.order_index))
    if not sets:
        raise HTTPException(status_code=400, detail="nothing to update")
    sets.append("updated_at = now()")
    vals.append(str(image_id))

    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                f"UPDATE radiology_schema.report_key_images SET {', '.join(sets)} "
                "WHERE id = %s AND deleted_at IS NULL "
                "RETURNING id, case_id, radiologist_id, s3_key, caption, order_index, series_desc, "
                "instance_index, viewer_kind, width, height, status, created_at",
                vals,
            )
            row = cur.fetchone()
        conn.commit()
        if not row:
            raise HTTPException(status_code=404, detail="key image not found")
        return _row_out(row)
    finally:
        conn.close()


@router.delete("/item/{image_id}", status_code=204)
def delete_key_image(image_id: uuid.UUID):
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE radiology_schema.report_key_images SET deleted_at = now(), updated_at = now() "
                "WHERE id = %s AND deleted_at IS NULL",
                (str(image_id),),
            )
            n = cur.rowcount
        conn.commit()
        if n == 0:
            raise HTTPException(status_code=404, detail="key image not found")
        return None
    finally:
        conn.close()


@router.post("/{case_id}/confirm")
def confirm_key_images(case_id: str, payload: ConfirmIn = Body(default=ConfirmIn())):
    """Report 'Confirm' button: fixes the display order and marks drafts confirmed."""
    _check_case(case_id)
    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            if payload.ordered_ids:
                for idx, iid in enumerate(payload.ordered_ids):
                    try:
                        uuid.UUID(str(iid))
                    except ValueError:
                        continue
                    cur.execute(
                        "UPDATE radiology_schema.report_key_images SET order_index = %s, updated_at = now() "
                        "WHERE id = %s AND case_id = %s AND deleted_at IS NULL",
                        (idx, str(iid), case_id),
                    )
            cur.execute(
                "UPDATE radiology_schema.report_key_images SET status = 'confirmed', updated_at = now() "
                "WHERE case_id = %s AND deleted_at IS NULL AND status <> 'confirmed'",
                (case_id,),
            )
            rows = _fetch_live(cur, case_id)
        conn.commit()
        return [_row_out(r) for r in rows]
    finally:
        conn.close()


@router.get("/file/{image_id}")
def stream_key_image(image_id: uuid.UUID):
    """Same-origin PNG stream — used for editor thumbnails and the html2canvas PDF."""
    conn = get_conn()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                "SELECT s3_key FROM radiology_schema.report_key_images WHERE id = %s AND deleted_at IS NULL",
                (str(image_id),),
            )
            row = cur.fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="key image not found")
    try:
        obj = s3.get_object(Bucket=S3_BUCKET, Key=row["s3_key"])
    except ClientError:
        raise HTTPException(status_code=404, detail="image missing in storage")
    return StreamingResponse(
        io.BytesIO(obj["Body"].read()),
        media_type="image/png",
        headers={"Cache-Control": "private, max-age=86400"},
    )
