"""Settings of the patient report chat, read from backend/.env on every use.

REPORT_CHAT             off (default) | test (only the cases listed below) | on
REPORT_CHAT_TEST_CASES  comma-separated case ids for "test"
REPORT_CHAT_API_KEY     separate Claude key for this feature (the other Claude features keep their own)
"""
import os


def switched_off() -> bool:
    return os.getenv("REPORT_CHAT", "off").strip().lower() not in ("on", "test")


def enabled_for(case_id: str) -> bool:
    mode = os.getenv("REPORT_CHAT", "off").strip().lower()
    if mode == "on":
        return True
    cases = {c.strip() for c in os.getenv("REPORT_CHAT_TEST_CASES", "").split(",") if c.strip()}
    return mode == "test" and case_id in cases


def api_key() -> str:
    return os.getenv("REPORT_CHAT_API_KEY", "").strip()


def model() -> str:
    return os.getenv("REPORT_CHAT_MODEL", "claude-sonnet-5-5")


def effort() -> str:
    return os.getenv("REPORT_CHAT_EFFORT", "low")


def link_days() -> int:
    return int(os.getenv("REPORT_CHAT_LINK_DAYS", "30"))


def max_questions() -> int:
    return int(os.getenv("REPORT_CHAT_MAX_QUESTIONS", "50"))


def base_url() -> str:
    return os.getenv("REPORT_CHAT_BASE_URL", "https://onixai.in/api/report-chat").rstrip("/")
