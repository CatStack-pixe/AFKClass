"""Script lookup of previously reviewed answers before any new model call."""

import hashlib
import json
import os
from pathlib import Path
import re
import threading

from confidence_gate import validate_pair


_LOCK = threading.RLock()
_MISSING = object()


# Read-only compatibility with PR 4d44afa. These lossy transforms locate old
# files; they must never establish question or evidence equivalence.
_WIDTH = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)}
for _space in (0x00A0, 0x2007, 0x202F, 0x3000):
    _WIDTH[_space] = 0x20
for _invisible in (0x00AD, 0x200B, 0x2060, 0xFEFF):
    _WIDTH[_invisible] = None

_CJK = ("\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff"
        "\uf900-\ufaff\ufe30-\ufe4f\U00020000-\U0002ffff")
_CJK_GAP = re.compile("(?<=[" + _CJK + "]) +| +(?=[" + _CJK + "])")


def _legacy_text(value):
    if not isinstance(value, str):
        return value
    return _CJK_GAP.sub("", " ".join(value.translate(_WIDTH).split()))


def _question_identity(question):
    data = {key: question[key] for key in
            ("type", "stem", "context", "complete", "images")}
    data["options"] = [option["text"] for option in question["options"]]
    # Unknown course scope must not permit cross-question reuse.
    data["scope"] = question.get("scope") or ("question:" + question["id"])
    if "text_format" in question:
        data["text_format"] = question["text_format"]
    if "lecture" in question:
        # Every source, transcript revision and coverage change needs a new
        # review. Store only the evidence identity, not a duplicate transcript.
        data["lecture"] = question["lecture"]
    return data


def _identity_key(data):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def question_key(question):
    """Preserve the baseline exact identity, excluding only known-scope DOM IDs."""
    return _identity_key(_question_identity(question))


def _legacy_key(question):
    data = _question_identity(question)
    for key in ("type", "stem", "context"):
        data[key] = _legacy_text(data[key])
    data["options"] = [_legacy_text(text) for text in data["options"]]
    return _identity_key(data)


def _read_record(path):
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        return _MISSING
    if size > 1_000_000:
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return None


def _records(directory, question):
    exact, legacy = question_key(question), _legacy_key(question)
    # v1 used the same namespace for baseline and normalized keys. A normalized
    # key can equal another question's exact key, so never overwrite a v1 file.
    candidates = (
        ("exact-" + exact, 2),
        (exact, 1),
        (legacy, 1),
    )
    seen = set()
    for key, version in candidates:
        if key in seen:
            continue
        seen.add(key)
        path = Path(directory) / (key + ".json")
        record = _read_record(path)
        if record is not _MISSING:
            yield record, version


def _same_question(record, question):
    """Return None for an unreadable identity, False for a different raw one."""
    try:
        if isinstance(record, dict):
            return question_key(record["question"]) == question_key(question)
    except (ValueError, TypeError, KeyError):
        pass
    return None


def _reviewed_answer(record, question, version):
    try:
        if (not isinstance(record, dict) or
                type(record.get("version")) is not int or
                record["version"] != version or record.get("conflict") is not False or
                record.get("provenance") != "ai_reviewed" or
                not _same_question(record, question)):
            return None
        old = record["question"]
        checked = validate_pair(old, record["solver"], record["reviewer"])
        if checked["status"] != "approve":
            return None
        # Rebind only exact ordered option texts, then run the whole gate again.
        ids = {option["id"]: question["options"][index]["id"]
               for index, option in enumerate(old["options"])}
        responses = []
        for role in ("solver", "reviewer"):
            response = dict(record[role])
            response["question_id"] = question["id"]
            response["answer"] = [ids[value] for value in response["answer"]]
            responses.append(response)
        checked = validate_pair(question, *responses)
        if checked["status"] != "approve":
            return None
        return checked
    except (ValueError, TypeError, KeyError, IndexError):
        return None


def _has_conflict(record):
    # A v1 normalized conflict may have involved several raw identities, while
    # only the last question survives in the file. Keep that entire old bucket
    # blocked even if its stored question or reviews are damaged.
    return isinstance(record, dict) and record.get("conflict") is True


def _store(directory, question, record, *, suffix=".tmp"):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / ("exact-" + question_key(question) + ".json")
    temporary = destination.with_suffix(suffix)
    temporary.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, destination)


def remember(directory, question, first, second):
    checked = validate_pair(question, first, second)
    if checked["status"] != "approve":
        return False
    # HTTP cache refreshes can mark a contradiction while the worker remembers
    # a new review. Serialize the complete read/merge/replace with that marker.
    with _LOCK:
        record = {"version": 2, "provenance": "ai_reviewed", "question": question,
                  "solver": first, "reviewer": second, "conflict": False}
        for previous, version in _records(directory, question):
            prior = _reviewed_answer(previous, question, version)
            if (_has_conflict(previous) or
                    (prior is not None and set(prior["answer"]) != set(checked["answer"]))):
                record["conflict"] = True
        _store(directory, question, record)
        return not record["conflict"]


def lookup(directory, question):
    """Require exact evidence and agreement across all compatible old records."""
    try:
        with _LOCK:
            approved = None
            found = False
            for record, version in _records(directory, question):
                if _has_conflict(record):
                    return {"status": "uncertain", "reason": "script_record_invalid"}
                found |= _same_question(record, question) is not False
                checked = _reviewed_answer(record, question, version)
                # Once a v2 record exists, invalidating it must not resurrect an
                # older approval through compatibility lookup.
                if version == 2 and checked is None:
                    return {"status": "uncertain", "reason": "script_record_invalid"}
                if checked is None:
                    continue
                if approved is not None and set(approved["answer"]) != set(checked["answer"]):
                    return {"status": "uncertain", "reason": "script_record_invalid"}
                if approved is None:
                    approved = checked
            if approved is not None:
                return {**approved, "reason": "script_reviewed_match", "source": "script",
                        "provenance": "ai_reviewed"}
            return {"status": "uncertain", "reason":
                    "script_record_invalid" if found else "script_no_reviewed_match"}
    except OSError:
        return {"status": "uncertain", "reason": "script_cache_unavailable"}
    except (ValueError, TypeError, KeyError, IndexError):
        return {"status": "uncertain", "reason": "script_record_invalid"}


def mark_conflict(directory, question):
    """Keep observed answer contradictions pending until a person reviews them."""
    try:
        with _LOCK:
            path = Path(directory) / ("exact-" + question_key(question) + ".json")
            record = _read_record(path)
            if not _same_question(record, question):
                record = {"version": 2, "provenance": "ai_reviewed", "question": question}
            record["conflict"] = True
            _store(directory, question, record, suffix=".conflict.tmp")
            return True
    except (OSError, ValueError, TypeError, KeyError):
        return False
