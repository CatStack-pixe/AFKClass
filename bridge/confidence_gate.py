"""Bounded, fail-closed checks for two independently produced model responses.

This module performs no I/O. Passing the gate does not prove correctness or
independent generation; the caller must generate each response from the question
alone. Images and free-form answers require verifiers outside this interface.
"""

from math import isfinite


_QUESTION_FIELDS = frozenset(
    {"id", "type", "stem", "options", "complete", "images", "context"}
)
_SOLUTION_FIELDS = frozenset(
    {
        "question_id",
        "answer",
        "confidence",
        "uncertain",
        "explanation",
        "checks",
        "supported_by_context",
    }
)
_CHOICE_TYPES = frozenset({"single", "multiple", "true_false"})
_FREE_FORM_TYPES = frozenset({"fill", "short"})
_OPTION_FIELDS = frozenset({"id", "text"})

# Caps apply before inspecting strings or iterating lists. Keep response limits
# synchronized with solution.schema.json.
_MAX_ID_CHARS = 128
_MAX_STEM_CHARS = 16_384
_MAX_CONTEXT_CHARS = 65_536
_MAX_OPTIONS = 64
_MAX_OPTION_TEXT_CHARS = 8_192
_MAX_EXPLANATION_CHARS = 8_192
_MAX_CHECKS = 16
_MAX_CHECK_CHARS = 1_024
_MIN_CONFIDENCE = 0.99


def _text(value: object, limit: int, *, allow_empty: bool = False) -> bool:
    return (
        type(value) is str
        and len(value) <= limit
        and (allow_empty or bool(value.strip()))
    )


def _hold(reason: str) -> dict:
    # Reasons are fixed codes, never copied or interpolated from input content.
    return {"status": "hold", "reason": reason, "answer": []}


def _question_problem(question: object) -> str | None:
    # Check only the known fields; do not copy or traverse unrelated metadata.
    if type(question) is not dict or not all(
        field in question for field in _QUESTION_FIELDS
    ):
        return "invalid_question"
    if not (
        _text(question["id"], _MAX_ID_CHARS)
        and _text(question["type"], 32)
        and _text(question["stem"], _MAX_STEM_CHARS)
        and _text(question["context"], _MAX_CONTEXT_CHARS, allow_empty=True)
        and type(question["complete"]) is bool
        and type(question["images"]) is list
        and type(question["options"]) is list
        and len(question["options"]) <= _MAX_OPTIONS
    ):
        return "invalid_question"
    if not question["complete"]:
        return "incomplete_question"
    # There is no trusted image-resolution representation in the input contract.
    # Every remaining image is conservatively treated as unresolved.
    if question["images"]:
        return "unresolved_images"
    if question["type"] in _FREE_FORM_TYPES:
        return "deterministic_verification_required"
    if question["type"] not in _CHOICE_TYPES:
        return "unsupported_question_type"

    options = question["options"]
    if len(options) < 2 or (
        question["type"] == "true_false" and len(options) != 2
    ):
        return "invalid_question"
    option_ids = set()
    for option in options:
        if not (
            type(option) is dict
            and len(option) == len(_OPTION_FIELDS)
            and _OPTION_FIELDS.issubset(option)
            and _text(option["id"], _MAX_ID_CHARS)
            and _text(option["text"], _MAX_OPTION_TEXT_CHARS)
        ):
            return "invalid_question"
        if option["id"] in option_ids:
            return "invalid_question"
        option_ids.add(option["id"])
    return None


def _valid_solution(solution: object) -> bool:
    if not (
        type(solution) is dict
        and len(solution) == len(_SOLUTION_FIELDS)
        and _SOLUTION_FIELDS.issubset(solution)
    ):
        return False
    if not (
        _text(solution["question_id"], _MAX_ID_CHARS)
        and type(solution["answer"]) is list
        and len(solution["answer"]) <= _MAX_OPTIONS
        and type(solution["uncertain"]) is bool
        and type(solution["supported_by_context"]) is bool
        and _text(solution["explanation"], _MAX_EXPLANATION_CHARS)
        and type(solution["checks"]) is list
        and 1 <= len(solution["checks"]) <= _MAX_CHECKS
    ):
        return False
    confidence = solution["confidence"]
    # bool is an int subclass, but is not a JSON number for this contract.
    if type(confidence) not in (int, float):
        return False
    if type(confidence) is float and not isfinite(confidence):
        return False
    if not 0 <= confidence <= 1:
        return False
    return all(_text(answer, _MAX_ID_CHARS) for answer in solution["answer"]) and all(
        _text(check, _MAX_CHECK_CHARS) for check in solution["checks"]
    )


def _choice_answer(question: dict, solution: dict) -> list[str] | None:
    answer = solution["answer"]
    if question["type"] == "multiple":
        if len(answer) < 2:
            return None
    elif len(answer) != 1:
        return None

    selected = set(answer)
    if len(selected) != len(answer):
        return None
    option_ids = {option["id"] for option in question["options"]}
    if not selected.issubset(option_ids):
        return None
    # Normalize only multiple-choice order; do not trim or case-fold IDs.
    return sorted(selected) if question["type"] == "multiple" else list(answer)


def validate_pair(question: dict, first: dict, second: dict) -> dict:
    """Return an approval or a content-free hold for one chapter question.

    Responses must follow solution.schema.json. The caller is responsible for
    chapter-assignment routing and independent model calls. Free-form questions
    always hold because this API has no deterministic verifier.
    """
    problem = _question_problem(question)
    if problem:
        return _hold(problem)
    if not _valid_solution(first) or not _valid_solution(second):
        return _hold("invalid_solution")
    if first["question_id"] != question["id"] or second["question_id"] != question["id"]:
        return _hold("question_id_mismatch")
    if first["uncertain"] or second["uncertain"]:
        return _hold("uncertain_solution")
    if first["confidence"] < _MIN_CONFIDENCE or second["confidence"] < _MIN_CONFIDENCE:
        return _hold("insufficient_confidence")
    if not first["supported_by_context"] or not second["supported_by_context"]:
        return _hold("unsupported_by_context")

    first_answer = _choice_answer(question, first)
    second_answer = _choice_answer(question, second)
    if first_answer is None or second_answer is None:
        return _hold("invalid_choice_answer")
    if first_answer != second_answer:
        return _hold("answer_disagreement")
    return {
        "status": "approve",
        "reason": "confidence_gate_passed",
        "answer": first_answer,
    }
