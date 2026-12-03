"""Patient report chat.

  POST /report-chat/link/{case_id}   login needed. {enabled, url, qr, days} for the report PDF; {enabled: false} adds nothing.
  GET  /report-chat/r/{token}        public. The chat page (chat.js builds it).
  GET  /report-chat/r/{token}/report public. The submitted report as plain text.
  POST /report-chat/r/{token}/ask    public. Body {question}; streams one JSON object per line.

There is no password: whoever has the link can read that one report until the link expires.
Chats are kept in memory only and are gone after a restart.
"""
import json
import secrets
import time
from pathlib import Path

import segno
from fastapi import APIRouter, Cookie, Depends, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from auth.dependencies import get_current_user
from database import get_conn
from . import claude_client, config, crud
from .clean import plain_text, without_identity

router = APIRouter(prefix="/report-chat", tags=["Report chat"])

HEADERS = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "X-Accel-Buffering": "no",                 # nginx passes the answer on as it is written
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; "
                               "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}
HEAD = ('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" '
        'content="width=device-width, initial-scale=1"><title>Ask Onix AI</title><link rel="icon" href="/favicon.ico">')
PAGE = HEAD + '<script src="../page-script" type="module"></script></head><body></body></html>'
CHAT_LIFETIME = 2 * 3600
MAX_HISTORY = 20
chats = {}                                     # (token, chat id) -> {"messages": [...], "last": time}

NOT_VALID = "This link is not valid or has expired."
NOT_READY = "This report is not ready yet. Please try again later."


class Question(BaseModel):
    question: str = Field(min_length=1, max_length=500)


def _with_conn(fn, *args):
    conn = get_conn()
    try:
        return fn(conn, *args)
    finally:
        conn.close()


def _report(token: str) -> dict:
    report = _with_conn(crud.report_for_token, token)
    if report is None:
        raise HTTPException(404, NOT_VALID, headers=HEADERS)
    text = plain_text(report["report_text"])
    if not text:
        raise HTTPException(409, NOT_READY, headers=HEADERS)
    return {**report, "text": text}


@router.post("/link/{case_id}")
def link_for_pdf(case_id: str, user=Depends(get_current_user)):
    user_id = str(user.get("user_id") or "")
    if not user_id or not config.enabled_for(case_id) or not _with_conn(crud.may_use_case, case_id, user_id):
        return {"enabled": False}
    link = _with_conn(crud.link_for_case, case_id)
    url = f"{config.base_url()}/r/{link['token']}"
    return {"enabled": True, "url": url, "qr": segno.make(url, error="m").png_data_uri(scale=6, border=2), "days": config.link_days()}


@router.get("/page-script")          # no ".js" in the address: nginx serves every *.js address from the website folder
def chat_js():
    return FileResponse(Path(__file__).parent / "chat.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})


@router.get("/r/{token}")
def chat_page(token: str, request: Request):
    try:
        _report(token)
    except HTTPException as exc:
        return HTMLResponse(f"{HEAD}</head><body><p>{exc.detail}</p></body></html>", exc.status_code, HEADERS)
    response = HTMLResponse(PAGE, headers=HEADERS)
    response.set_cookie("report_chat", secrets.token_urlsafe(16), httponly=True, samesite="strict",
                        secure=config.base_url().startswith("https"), path="/")
    return response


@router.get("/r/{token}/report")
def view_report(token: str):
    return PlainTextResponse(_report(token)["text"], headers=HEADERS)


@router.post("/r/{token}/ask")
async def ask(token: str, body: Question, report_chat: str = Cookie(default="")):
    report = await run_in_threadpool(_report, token)
    question = body.question.strip()
    if not question:
        raise HTTPException(422, "Please type a question.")
    if not report_chat:
        raise HTTPException(400, "Please open the link again.")
    try:
        clean_text = without_identity(report["text"], report["identifiers"])
    except ValueError:                         # never send a report that still shows who the patient is
        claude_client.log.error("[report-chat] name check failed for case %s", report["case_id"])
        raise HTTPException(503, claude_client.BUSY)
    if not await run_in_threadpool(_with_conn, crud.use_question, token):
        raise HTTPException(429, "This link has reached its question limit.")

    now = time.time()
    for key in [k for k, c in chats.items() if now - c["last"] > CHAT_LIFETIME]:
        del chats[key]
    chat = chats.setdefault((token, report_chat), {"messages": [], "last": now})
    chat["last"] = now

    async def answer():
        pieces = []
        async for kind, value in claude_client.ask_claude(clean_text, chat["messages"][-MAX_HISTORY:], question):
            if kind == "text":
                pieces.append(value)
            elif kind == "done":
                claude_client.log.info("[report-chat] answered, usage %s", value)
                chat["messages"] += [{"role": "user", "content": question},
                                     {"role": "assistant", "content": "".join(pieces)}]
            elif not pieces:
                await run_in_threadpool(_with_conn, crud.give_back_question, token)
            yield json.dumps({"type": kind, "value": value}) + "\n"

    return StreamingResponse(answer(), media_type="application/x-ndjson", headers=HEADERS)
