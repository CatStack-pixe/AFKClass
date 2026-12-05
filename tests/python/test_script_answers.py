import copy
import json
import tempfile
import unittest
from pathlib import Path

from script_answers import lookup, question_key, remember


TEMP_ROOT = Path(__file__).resolve().parents[2] / ".tmp"


def question(question_id="chapter-question-1"):
    return {
        "id": question_id,
        "scope": "course-81/chapter-3",
        "type": "single",
        "stem": "哪项描述符合本章的 TCP 定义？",
        "options": [
            {"id": "original-A", "text": "提供可靠的、面向连接的传输"},
            {"id": "original-B", "text": "仅提供无连接的数据报传输"},
            {"id": "original-C", "text": "负责网络层路由选择"},
        ],
        "complete": True,
        "images": [],
        "context": "本章定义 TCP 为提供可靠的、面向连接的传输层协议。",
    }


def solution(data, answer=None):
    return {
        "question_id": data["id"],
        "answer": list(answer) if answer is not None else [data["options"][0]["id"]],
        "confidence": 0.99,
        "uncertain": False,
        "explanation": "所选描述与本章给出的 TCP 定义一致。",
        "checks": ["对照完整题干、选项和章节定义。"],
        "supported_by_context": True,
    }


def remapped_question(data, question_id="new-dom-question"):
    current = copy.deepcopy(data)
    current["id"] = question_id
    for index, option in enumerate(current["options"]):
        option["id"] = f"new-dom-option-{index}"
    return current


class ScriptAnswersTests(unittest.TestCase):
    def setUp(self):
        TEMP_ROOT.mkdir(exist_ok=True)
        temporary = tempfile.TemporaryDirectory(
            prefix="script-answers-tests-", dir=TEMP_ROOT
        )
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name) / "reviewed_answers"
        self.question = question()

    def remember_answer(self, answer=None):
        return remember(
            self.directory,
            self.question,
            solution(self.question, answer),
            solution(self.question, answer),
        )

    def record_path(self):
        return self.directory / (question_key(self.question) + ".json")

    def assert_uncertain(self, result, reason):
        self.assertEqual(result["status"], "uncertain")
        self.assertEqual(result["reason"], reason)
        self.assertFalse(result.get("answer"))

    def test_persisted_review_remaps_question_and_option_ids(self):
        self.assertTrue(self.remember_answer())
        record = json.loads(self.record_path().read_text(encoding="utf-8"))
        self.assertEqual(record["provenance"], "ai_reviewed")
        self.assertIs(record["conflict"], False)

        current = remapped_question(self.question)
        original = copy.deepcopy(current)
        self.assertEqual(question_key(self.question), question_key(current))
        result = lookup(Path(str(self.directory)), current)

        self.assertEqual(result["status"], "approve")
        self.assertEqual(result["answer"], ["new-dom-option-0"])
        self.assertEqual(result["source"], "script")
        self.assertEqual(result["provenance"], "ai_reviewed")
        self.assertEqual(current, original)

    def test_changed_question_content_options_context_and_scope_miss(self):
        self.assertTrue(self.remember_answer())
        variants = {}
        for field, value in (
            ("stem", self.question["stem"] + "请选择错误描述。"),
            ("context", self.question["context"] + "本题采用另一章节定义。"),
            ("scope", "course-82/chapter-3"),
            ("type", "multiple"),
            ("complete", False),
            ("images", ["question-image.png"]),
        ):
            changed = copy.deepcopy(self.question)
            changed[field] = value
            variants[field] = changed
        changed = copy.deepcopy(self.question)
        changed["options"][1]["text"] += "，并保证可靠性"
        variants["option_text"] = changed
        changed = copy.deepcopy(self.question)
        changed["options"].reverse()
        variants["option_order"] = changed

        for name, changed in variants.items():
            with self.subTest(change=name):
                self.assertNotEqual(question_key(self.question), question_key(changed))
                self.assert_uncertain(
                    lookup(self.directory, changed), "script_no_reviewed_match"
                )

    def test_missing_scope_prevents_reuse_across_question_ids(self):
        self.question.pop("scope")
        self.assertTrue(self.remember_answer())
        self.assertEqual(lookup(self.directory, self.question)["status"], "approve")
        self.assert_uncertain(
            lookup(self.directory, remapped_question(self.question)),
            "script_no_reviewed_match",
        )

    def test_unapproved_or_disagreeing_reviews_are_not_persisted(self):
        first = solution(self.question)
        variants = [
            solution(self.question, [self.question["options"][1]["id"]]),
            {**solution(self.question), "confidence": 0.98},
            {**solution(self.question), "uncertain": True},
            {**solution(self.question), "supported_by_context": False},
        ]
        for second in variants:
            with self.subTest(review=second):
                self.assertFalse(remember(self.directory, self.question, first, second))
                self.assertFalse(self.record_path().exists())
                self.assert_uncertain(
                    lookup(self.directory, self.question), "script_no_reviewed_match"
                )

    def test_conflict_stays_uncertain_after_another_approved_review(self):
        self.assertTrue(self.remember_answer())
        self.assertFalse(self.remember_answer([self.question["options"][1]["id"]]))
        self.assert_uncertain(
            lookup(self.directory, self.question), "script_record_invalid"
        )
        self.assertFalse(self.remember_answer())
        self.assert_uncertain(
            lookup(self.directory, remapped_question(self.question)),
            "script_record_invalid",
        )
        record = json.loads(self.record_path().read_text(encoding="utf-8"))
        self.assertIs(record["conflict"], True)

    def test_malformed_or_unapproved_record_stays_uncertain(self):
        self.assertTrue(self.remember_answer())
        original = json.loads(self.record_path().read_text(encoding="utf-8"))
        variants = {}
        for field, value in (
            ("version", 2),
            ("provenance", "verified"),
            ("conflict", "false"),
            ("question", {}),
            ("solver", {}),
            ("reviewer", {}),
        ):
            record = copy.deepcopy(original)
            record[field] = value
            variants[field] = record
        record = copy.deepcopy(original)
        record["question"]["stem"] += "不同题干"
        variants["different_stem"] = record
        record = copy.deepcopy(original)
        record["reviewer"]["answer"] = [self.question["options"][1]["id"]]
        variants["disagreement"] = record
        record = copy.deepcopy(original)
        record.pop("solver")
        variants["missing_solver"] = record

        for name, record in variants.items():
            with self.subTest(record=name):
                self.record_path().write_text(json.dumps(record), encoding="utf-8")
                self.assert_uncertain(
                    lookup(self.directory, self.question), "script_record_invalid"
                )
        self.record_path().write_text("{", encoding="utf-8")
        self.assert_uncertain(
            lookup(self.directory, self.question), "script_record_invalid"
        )

    def test_non_object_json_record_stays_uncertain(self):
        self.assertTrue(self.remember_answer())
        for record in ([], None, 1, "not an answer record"):
            with self.subTest(record=record):
                self.record_path().write_text(json.dumps(record), encoding="utf-8")
                self.assert_uncertain(
                    lookup(self.directory, self.question), "script_record_invalid"
                )

    def test_fresh_approved_pair_repairs_malformed_record(self):
        self.assertTrue(self.remember_answer())
        record = json.loads(self.record_path().read_text(encoding="utf-8"))
        record["reviewer"]["confidence"] = 0.98
        for payload in ("{", "[]", json.dumps(record)):
            with self.subTest(payload=payload):
                self.record_path().write_text(payload, encoding="utf-8")
                self.assert_uncertain(
                    lookup(self.directory, self.question), "script_record_invalid"
                )
                current = remapped_question(self.question)
                first = solution(current)
                unapproved = {**solution(current), "confidence": 0.98}
                self.assertFalse(
                    remember(self.directory, current, first, unapproved)
                )
                self.assertEqual(
                    self.record_path().read_text(encoding="utf-8"), payload
                )
                self.assertTrue(
                    remember(self.directory, current, first, solution(current))
                )
                repaired = lookup(self.directory, self.question)
                self.assertEqual(repaired["status"], "approve")
                self.assertEqual(repaired["answer"], ["original-A"])
                self.assertEqual(repaired["source"], "script")
                persisted = json.loads(
                    self.record_path().read_text(encoding="utf-8")
                )
                self.assertIs(persisted["conflict"], False)
                self.assertEqual(persisted["question"]["id"], current["id"])

    def test_explicit_conflict_survives_malformed_review_repair(self):
        self.assertTrue(self.remember_answer())
        record = json.loads(self.record_path().read_text(encoding="utf-8"))
        record["conflict"] = True
        record["reviewer"] = {}
        self.record_path().write_text(json.dumps(record), encoding="utf-8")

        current = remapped_question(self.question)
        self.assertFalse(
            remember(
                self.directory, current, solution(current), solution(current)
            )
        )
        self.assert_uncertain(
            lookup(self.directory, current), "script_record_invalid"
        )
        persisted = json.loads(self.record_path().read_text(encoding="utf-8"))
        self.assertIs(persisted["conflict"], True)


class CanonicalQuestionKeyTests(unittest.TestCase):
    """Formatting drift must not cost a question its already reviewed answer."""

    def test_fullwidth_and_cjk_spacing_share_one_key(self):
        base = question()
        variant = copy.deepcopy(base)
        variant["stem"] = "哪项描述符合本章的ＴＣＰ定义？"
        variant["options"][0]["text"] = "提供可靠的、面向连接的传输" + chr(0x00A0)
        self.assertEqual(question_key(base), question_key(variant))

    def test_signs_stay_significant(self):
        base = question()
        base["stem"] = "计算 -2 的绝对值"
        variant = copy.deepcopy(base)
        variant["stem"] = "计算 2 的绝对值"
        self.assertNotEqual(question_key(base), question_key(variant))

    def test_digit_spacing_stays_significant(self):
        base = question()
        base["stem"] = "计算 1 2 的和"
        variant = copy.deepcopy(base)
        variant["stem"] = "计算 12 的和"
        self.assertNotEqual(question_key(base), question_key(variant))

    def test_case_stays_significant(self):
        base = question()
        base["stem"] = "本章的 TCP 定义"
        variant = copy.deepcopy(base)
        variant["stem"] = "本章的 tcp 定义"
        self.assertNotEqual(question_key(base), question_key(variant))

    def test_option_order_affects_key(self):
        """Option order is part of the question identity. Reordering options
        creates a different question that will not match cached answers."""
        base = question()
        variant = copy.deepcopy(base)
        variant["options"].reverse()
        self.assertNotEqual(question_key(base), question_key(variant))


if __name__ == "__main__":
    unittest.main()
