"""
Login check for every route that exposes scans or patient lists.

A request is allowed when it carries a valid login JWT, either as
`Authorization: Bearer <token>` or in the `onix_scan_token` cookie (set by the
web app, so image loaders and plain fetch() calls are covered). The patient
share page has no login: after the link password it gets a short-lived cookie
that opens the files of that one study folder (and signed URLs for JPG/PNG X-rays).

SCAN_AUTH (environment):
  log      (default) allow everything, but log requests that WOULD be refused
  enforce  refuse them with 401
  off      no check

This checks that the caller is signed in. It does NOT check that this user is
allowed to see this particular case.
"""
import base64
import hashlib
import hmac
import logging
import os
import re
import time
from urllib.parse import parse_qs, unquote

import jwt

from auth.dependencies import ALGORITHM, SECRET_KEY

log = logging.getLogger("uvicorn.error")

COOKIE_NAME = "onix_scan_token"
SIGNED_PREFIX = "/radiology/image-dicom/"
FILE_PREFIX = "/radiology/file/"
SHARE_COOKIE_PREFIX = "onix_share_"
PROTECTED = (
    "/storage/",
    "/radiology/file/",
    "/radiology/image-dicom/",
    "/radiology/image-scale",
    "/radiology/study/",
    "/radiology/s3-manifest",
    "/radiology/series-manifest",
    "/radiology/series-cache/",
    "/radiology/scan-preview",
    "/radiology/scan-projection",
    "/radiology/scan-mpr",
    "/radiology/scans",
    "/radiology/dicom-series/",
    "/radiology/bulk-series/",
    "/uploads/dicom-file/",
    "/uploads/dicom-series/",
    "/uploads/nii/",
)


def _mode() -> str:
    mode = os.getenv("SCAN_AUTH", "log").strip().lower()
    return mode if mode in ("off", "log", "enforce") else "enforce"


def _signature(path: str, expires: int) -> str:
    message = f"scan-url|{path}|{expires}".encode("utf-8")
    return hmac.new(SECRET_KEY.encode("utf-8"), message, hashlib.sha256).hexdigest()


def signed_query(key: str, ttl_seconds: int) -> str:
    """Query string that opens /radiology/image-dicom/{key}.dcm without a login."""
    expires = int(time.time()) + ttl_seconds
    return f"exp={expires}&sig={_signature(f'{SIGNED_PREFIX}{key}.dcm', expires)}"


def share_cookie(prefix: str, ttl_seconds: int):
    """(name, value) of a cookie that opens the files under one study folder."""
    expires = int(time.time()) + ttl_seconds
    encoded = base64.urlsafe_b64encode(prefix.encode("utf-8")).decode("ascii").rstrip("=")
    name = SHARE_COOKIE_PREFIX + hashlib.sha256(prefix.encode("utf-8")).hexdigest()[:12]
    return name, f"{expires}.{encoded}.{_signature('share|' + prefix, expires)}"


def _shared_prefix(value: str):
    """Folder a share cookie opens, or None when it is forged or expired."""
    try:
        expires_text, encoded, signature = value.split(".")
        expires = int(expires_text)
        prefix = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode("utf-8")
    except Exception:  # noqa: BLE001
        return None
    if expires < time.time() or not prefix.endswith("/"):
        return None
    expected = _signature("share|" + prefix, expires)
    return prefix if hmac.compare_digest(signature.encode("utf-8"), expected.encode("utf-8")) else None


def _requested_key(path: str):
    """Storage key a file request asks for, read the same way the route reads it."""
    if path.startswith(FILE_PREFIX):
        key = path[len(FILE_PREFIX):]
    elif path.startswith(SIGNED_PREFIX) and path.endswith(".dcm"):
        key = path[len(SIGNED_PREFIX):-len(".dcm")]
    else:
        return None
    bucket = os.getenv("S3_BUCKET_NAME", "onix-s3")
    if bucket and key.startswith(bucket + "/"):
        key = key[len(bucket) + 1:]
    if re.search(r"%[0-9A-Fa-f]{2}", key):
        key = unquote(key)
    return None if ".." in key else key


def _valid_token(token: str) -> bool:
    try:
        jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM], options={"require": ["exp"]})
        return True
    except Exception:  # noqa: BLE001
        return False


def _is_authorised(scope, path: str) -> bool:
    headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}

    scheme, _, token = headers.get("authorization", "").partition(" ")
    if scheme.lower() == "bearer" and _valid_token(token.strip()):
        return True

    # Parsed pair by pair: one malformed cookie from elsewhere must not hide ours.
    key = _requested_key(path) if scope.get("method") in ("GET", "HEAD") else None
    for part in headers.get("cookie", "").split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE_NAME and _valid_token(value):
            return True
        if key and name.startswith(SHARE_COOKIE_PREFIX):
            prefix = _shared_prefix(value)
            if prefix and key.startswith(prefix):
                return True

    if path.startswith(SIGNED_PREFIX) and scope.get("method") in ("GET", "HEAD"):
        query = parse_qs(scope.get("query_string", b"").decode("latin-1"))
        try:
            expires = int(query["exp"][0])
            signature = query["sig"][0]
        except (KeyError, ValueError):
            return False
        return expires >= time.time() and hmac.compare_digest(
            signature.encode("utf-8"), _signature(path, expires).encode("utf-8")
        )
    return False


class ScanAccessMiddleware:
    """Plain ASGI middleware, so file responses are streamed untouched."""

    def __init__(self, app):
        self.app = app
        if SECRET_KEY == "dev_secret_change_me":
            log.warning("[scan-auth] JWT_SECRET is not set: login tokens can be forged. Set it.")
        log.warning("[scan-auth] mode=%s", _mode())

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("method") == "OPTIONS" or _mode() == "off":
            return await self.app(scope, receive, send)

        path = scope.get("path", "")
        if path.startswith("/api/"):  # in case a proxy does not strip /api
            path = path[4:]
        group = next((p for p in PROTECTED if path.startswith(p)), None)
        if group is None or _is_authorised(scope, path):
            return await self.app(scope, receive, send)

        # Log the route group only: file names contain patient names.
        headers = dict(scope.get("headers", []))
        client = headers.get(b"x-real-ip", b"").decode("latin-1") or (scope.get("client") or ["?"])[0]
        agent = headers.get(b"user-agent", b"").decode("latin-1")[:120]
        mode = _mode()
        log.warning(
            "[scan-auth] %s unauthenticated %s %s* from %s agent=%r",
            "REFUSED" if mode == "enforce" else "WOULD REFUSE",
            scope.get("method"), group, client, agent,
        )
        if mode != "enforce":
            return await self.app(scope, receive, send)

        await send({
            "type": "http.response.start",
            "status": 401,
            "headers": [(b"content-type", b"application/json"), (b"cache-control", b"no-store")],
        })
        await send({"type": "http.response.body", "body": b'{"detail":"Login required"}'})
