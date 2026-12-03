"""Database part of the report chat: one secret link per case, in its own schema. Existing tables are only read."""
import secrets
from typing import Any, Dict, Optional

from . import config

_READY = False


def ensure_schema(conn) -> None:
    global _READY
    if _READY:
        return
    with conn.cursor() as cur:
        cur.execute("CREATE SCHEMA IF NOT EXISTS report_chat_schema")
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS report_chat_schema.links (
              case_id     TEXT PRIMARY KEY,
              token       TEXT NOT NULL UNIQUE,
              expires_at  TIMESTAMPTZ NOT NULL,
              questions   INT NOT NULL DEFAULT 0,
              created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """
        )
    conn.commit()
    _READY = True


def may_use_case(conn, case_id: str, user_id: str) -> bool:
    """The case's radiologist or report author, its organization (and technicians), or an admin."""
    from organization import crud as org_crud

    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT EXISTS (SELECT 1 FROM radiology_schema.rad_scans WHERE case_id = %(c)s AND user_id::text = %(u)s)
                OR EXISTS (SELECT 1 FROM radiology_schema.reports   WHERE case_id = %(c)s AND user_id::text = %(u)s)
                OR EXISTS (SELECT 1 FROM core_schema.users WHERE user_id::text = %(u)s AND lower(btrim(role)) = 'admin')
            """,
            {"c": case_id, "u": user_id},
        )
        if cur.fetchone()[0]:
            return True
        org_id = org_crud.get_org_id_for_user(org_crud.resolve_org_user_id(user_id))
        if not org_id:
            return False
        cur.execute(
            "SELECT 1 FROM radiology_schema.rad_scans WHERE case_id = %s AND %s IN (id_organisation, ref_organisation)",
            (case_id, str(org_id)),
        )
        return cur.fetchone() is not None


def link_for_case(conn, case_id: str) -> Dict[str, Any]:
    """The case's link. A working link is kept (so earlier PDFs stay valid) and its time starts again;
    an expired one is replaced."""
    ensure_schema(conn)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO report_chat_schema.links AS l (case_id, token, expires_at)
            VALUES (%s, %s, NOW() + %s * INTERVAL '1 day')
            ON CONFLICT (case_id) DO UPDATE SET
              token      = CASE WHEN l.expires_at > NOW() THEN l.token ELSE EXCLUDED.token END,
              questions  = CASE WHEN l.expires_at > NOW() THEN l.questions ELSE 0 END,
              expires_at = EXCLUDED.expires_at
            RETURNING token, expires_at
            """,
            (case_id, secrets.token_urlsafe(32), config.link_days()),
        )
        token, expires_at = cur.fetchone()
    conn.commit()
    return {"token": token, "expires_at": expires_at}


def report_for_token(conn, token: str) -> Optional[Dict[str, Any]]:
    """The SUBMITTED report behind a link, never a draft. None when the link is wrong, expired or switched off.
    report_text is None while the report is not submitted yet."""
    if config.switched_off():
        return None                            # off means the database is not touched at all
    ensure_schema(conn)
    with conn.cursor() as cur:
        cur.execute("SELECT case_id FROM report_chat_schema.links WHERE token = %s AND expires_at > NOW()", (token,))
        row = cur.fetchone()
        if not row or not config.enabled_for(row[0]):
            return None
        case_id = row[0]
        cur.execute(
            """
            SELECT report_text FROM admin_schema.case_submission
             WHERE case_id = %s AND completed_at IS NOT NULL
             ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1
            """,
            (case_id,),
        )
        sub = cur.fetchone()
        cur.execute(
            """
            SELECT patient_name, referring_doctor, NULL FROM radiology_schema.rad_scans WHERE case_id = %(c)s
            UNION ALL
            SELECT patient_name, referring_doctor, radiologist_name FROM radiology_schema.reports WHERE case_id = %(c)s
            """,
            {"c": case_id},
        )
        names = {v.strip() for r in cur.fetchall() for v in r if v and v.strip()}
    return {"case_id": case_id, "report_text": sub[0] if sub else None, "identifiers": sorted(names | {case_id})}


def use_question(conn, token: str) -> bool:
    with conn.cursor() as cur:
        cur.execute("UPDATE report_chat_schema.links SET questions = questions + 1 WHERE token = %s AND questions < %s",
                    (token, config.max_questions()))
        ok = cur.rowcount == 1
    conn.commit()
    return ok


def give_back_question(conn, token: str) -> None:
    with conn.cursor() as cur:
        cur.execute("UPDATE report_chat_schema.links SET questions = questions - 1 WHERE token = %s AND questions > 0", (token,))
    conn.commit()
