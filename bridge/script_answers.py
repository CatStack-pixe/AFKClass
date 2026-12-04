"""Script lookup of previously reviewed answers before any new model call."""

import hashlib
import json
import os
from pathlib import Path

from confidence_gate import validate_pair


def question_key(question):
    data = {key: question[key] for key in
            ("type", "stem", "context", "complete", "images")}
    data["options"] = [option["text"] for option in question["options"]]
    # Unknown course scope must not permit cross-question reuse.
    data["scope"] = question.get("scope") or ("question:" + question["id"])
    if "lecture" in question:
        # Every source, transcript revision and coverage change needs a new
        # review. Store only the evidence identity, not a duplicate transcript.
        data["lecture"] = question["lecture"]
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def remember(directory, question, first, second):
    checked = validate_pair(question, first, second)
    if checked["status"] != "approve":
        return False
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / (question_key(question) + ".json")
    record = {"version": 1, "provenance": "ai_reviewed", "question": question,
              "solver": first, "reviewer": second, "conflict": False}
    if destination.exists():
        prior = lookup(directory, question)
        try:
            previous = json.loads(destination.read_text(encoding="utf-8")) if destination.stat().st_size <= 1_000_000 else {}
        except (OSError, ValueError):
            previous = {}
        if ((isinstance(previous, dict) and previous.get("conflict") is True) or
                (prior["status"] == "approve" and
                 set(prior["answer"]) != set(checked["answer"]))):
            record["conflict"] = True
    temporary = destination.with_suffix(".tmp")
    temporary.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, destination)
    return not record["conflict"]


def lookup(directory, question):
    """Missing, conflicting or invalid records go to AI without guessed answers."""
    try:
        path = Path(directory) / (question_key(question) + ".json")
        if not path.is_file():
            return {"status": "uncertain", "reason": "script_no_reviewed_match"}
        if path.stat().st_size > 1_000_000:
            return {"status": "uncertain", "reason": "script_record_invalid"}
        record = json.loads(path.read_text(encoding="utf-8"))
        if (not isinstance(record, dict) or
                record.get("version") != 1 or record.get("conflict") is not False or
                record.get("provenance") != "ai_reviewed" or
                question_key(record["question"]) != question_key(question)):
            return {"status": "uncertain", "reason": "script_record_invalid"}
        old = record["question"]
        checked = validate_pair(old, record["solver"], record["reviewer"])
        if checked["status"] != "approve":
            return {"status": "uncertain", "reason": "script_record_invalid"}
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
            return {"status": "uncertain", "reason": "script_record_invalid"}
        return {**checked, "reason": "script_reviewed_match", "source": "script",
                "provenance": "ai_reviewed"}
    except (OSError, ValueError, TypeError, KeyError, IndexError):
        return {"status": "uncertain", "reason": "script_record_invalid"}


def mark_conflict(directory, question):
    """Keep observed answer contradictions pending until a person reviews them."""
    try:
        path = Path(directory) / (question_key(question) + ".json")
        if not path.is_file() or path.stat().st_size > 1_000_000:
            return False
        record = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(record, dict) or question_key(record["question"]) != question_key(question):
            return False
        record["conflict"] = True
        temporary = path.with_suffix(".conflict.tmp")
        temporary.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        os.replace(temporary, path)
        return True
    except (OSError, ValueError, TypeError, KeyError):
        return False
