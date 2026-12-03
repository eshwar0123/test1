"""Text helpers: HTML report -> plain text, and the copy without identity details that goes to Claude."""
import re
from html.parser import HTMLParser

_BLOCKS = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "ul", "ol", "table"}


class _Text(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("style", "script"):
            self.skip += 1
        elif tag in _BLOCKS:
            self.out.append("\n- " if tag == "li" else "\n")

    def handle_endtag(self, tag):
        if tag in ("style", "script"):
            self.skip = max(0, self.skip - 1)
        elif tag in _BLOCKS:
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def plain_text(raw: str) -> str:
    """Report sections are plain text or editor HTML. '<' in plain text ('< 5 mm') must survive."""
    text = raw or ""
    if re.search(r"</?[a-zA-Z][a-zA-Z0-9]*(\s[^<>]*)?/?>", text):
        parser = _Text()
        parser.feed(text)
        parser.close()
        text = "".join(parser.out)
    text = text.replace("\xa0", " ").replace("**", "")
    return re.sub(r"\n\s*\n+", "\n\n", "\n".join(line.strip() for line in text.splitlines())).strip()


_LABELS = (r"patient'?s? name|patient id|name|uhid|mrn|accession(?: no| number)?|ref(?:erred|erring)?\.?(?: by| doctor| physician| dr)|"
           r"reported by|address|phone|mobile|e-?mail|date of birth|dob|aadhaar(?: no)?|abha(?: no| id)?")
_LABELLED = re.compile(rf"\b(?:{_LABELS})[ \t]*[:\-][ \t]*.*?(?=\s{{2,}}|\t|\s+(?:{_LABELS}|age|sex|gender|study|modality|date)\b[^:\n]{{0,8}}:|$)",
                       re.I | re.M)
_EMAIL = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.]+\b")
_PHONE = re.compile(r"(?<![\d.])(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)")
_NOT_NAMES = {"male", "female", "baby", "mrs", "miss", "master", "year", "years", "yrs", "month", "months", "the"}


def _squeeze(text: str) -> str:
    return re.sub(r"[\W_]+", "", text).lower()


def without_identity(text: str, identifiers: list) -> str:
    """Removes the given names and ids, labelled fields, phones and e-mails.
    Raises ValueError when a given identifier is still there afterwards."""
    for value in identifiers:
        value = re.sub(r"\s+\d{1,3}\s*[YMWD]?\s*/?\s*[MFO]?\s*$", "", (value or "").strip(), flags=re.I)   # "NAME 33/F" -> "NAME"
        words = [w for w in re.split(r"[\s.,/]+", value) if len(w) >= 3 and not w.isdigit() and w.lower() not in _NOT_NAMES]
        for item in ([value] if len(value) >= 3 else []) + words:
            text = re.sub(rf"(?<!\w){re.escape(item)}(?!\w)", "[removed]", text, flags=re.I)
        if len(_squeeze(value)) >= 3 and _squeeze(value) in _squeeze(text):
            raise ValueError("identity details are still in the text")
    for pattern, new in ((_LABELLED, ""), (_EMAIL, "[removed]"), (_PHONE, "[removed]")):
        text = pattern.sub(new, text)
    return text.strip()
