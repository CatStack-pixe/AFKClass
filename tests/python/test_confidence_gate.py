"""Public-contract tests for conservative chapter-homework approval."""

import copy
import json
import unittest
from pathlib import Path

from confidence_gate import validate_pair


def question(question_type="single"):
    return {
        "id": "chapter-3-q1",
        "type": question_type,
        "stem": "根据所给章节，哪些陈述符合定义？",
        "options": [
            {"id": "A", "text": "章节中列明的第一项"},
            {"id": "B", "text": "章节中列明的第二项"},
            {"id": "C", "text": "章节未列明的第三项"},
        ],
        "complete": True,
        "images": [],
        "context": "本章节定义包括第一项及第二项，排除第三项。",
    }


def solution(answer=None):
    return {
        "question_id": "chapter-3-q1",
        "answer": ["A"] if answer is None else answer,
        "confidence": 0.99,
        "uncertain": False,
        "explanation": "选项符合所给章节定义。",
        "checks": ["已对照章节定义核验所选项。"],
        "supported_by_context": True,
    }


class ConfidenceGateTests(unittest.TestCase):
    def setUp(self):
        self.question = question()
        self.first = solution()
        self.second = solution()

    def assert_hold(self, q=None, first=None, second=None, reason=None):
        result = validate_pair(
            self.question if q is None else q,
            self.first if first is None else first,
            self.second if second is None else second,
        )
        self.assertEqual(set(result), {"status", "reason", "answer"})
        self.assertEqual(result["status"], "hold")
        self.assertEqual(result["answer"], [])
        self.assertIsInstance(result["reason"], str)
        self.assertTrue(result["reason"])
        if reason is not None:
            self.assertEqual(result["reason"], reason)
        return result

    def test_agreeing_single_choice_at_threshold_approves(self):
        self.assertEqual(
            validate_pair(self.question, self.first, self.second),
            {
                "status": "approve",
                "reason": "confidence_gate_passed",
                "answer": ["A"],
            },
        )

    def test_multiple_choice_agreement_ignores_order(self):
        result = validate_pair(
            question("multiple"), solution(["B", "A"]), solution(["A", "B"])
        )
        self.assertEqual(result["status"], "approve")
        self.assertEqual(result["answer"], ["A", "B"])

    def test_true_false_uses_the_questions_exact_option_ids(self):
        q = question("true_false")
        q["options"] = [{"id": "T", "text": "正确"}, {"id": "F", "text": "错误"}]
        self.assertEqual(
            validate_pair(q, solution(["T"]), solution(["T"]))["status"], "approve"
        )
        self.assert_hold(
            q, solution(["true"]), solution(["true"]), "invalid_choice_answer"
        )

    def test_both_responses_must_reach_threshold_without_rounding(self):
        for index in (0, 1):
            for confidence in (0, 0.98, 0.9899999999999999):
                with self.subTest(index=index, confidence=confidence):
                    pair = [solution(), solution()]
                    pair[index]["confidence"] = confidence
                    self.assert_hold(first=pair[0], second=pair[1],
                                     reason="insufficient_confidence")

    def test_finite_numeric_confidence_and_real_booleans_are_required(self):
        invalid = {
            "confidence": [True, False, "0.99", None, float("nan"),
                           float("inf"), -float("inf"), -0.01, 1.01, 10**1000],
            "uncertain": [0, 1, "false", None],
            "supported_by_context": [0, 1, "true", None],
        }
        for field, values in invalid.items():
            for value in values:
                for index in (0, 1):
                    with self.subTest(field=field, value=repr(value), index=index):
                        pair = [solution(), solution()]
                        pair[index][field] = value
                        self.assert_hold(first=pair[0], second=pair[1],
                                         reason="invalid_solution")

    def test_integer_one_is_a_valid_json_number(self):
        self.first["confidence"] = self.second["confidence"] = 1
        self.assertEqual(
            validate_pair(self.question, self.first, self.second)["status"], "approve"
        )

    def test_either_uncertain_response_holds_even_with_full_confidence(self):
        for index in (0, 1):
            with self.subTest(index=index):
                pair = [solution(), solution()]
                pair[index]["confidence"] = 1
                pair[index]["uncertain"] = True
                self.assert_hold(first=pair[0], second=pair[1],
                                 reason="uncertain_solution")

    def test_both_responses_need_context_support_for_every_choice_type(self):
        for kind in ("single", "multiple", "true_false"):
            for index in (0, 1):
                with self.subTest(kind=kind, index=index):
                    q = question(kind)
                    if kind == "true_false":
                        q["options"] = q["options"][:2]
                    answer = ["A", "B"] if kind == "multiple" else ["A"]
                    pair = [solution(answer.copy()), solution(answer.copy())]
                    pair[index]["supported_by_context"] = False
                    self.assert_hold(q, pair[0], pair[1], "unsupported_by_context")

    def test_disagreement_holds_for_every_choice_type(self):
        for kind, answers in (
            ("single", (["A"], ["B"])),
            ("multiple", (["A", "B"], ["A", "C"])),
            ("true_false", (["A"], ["B"])),
        ):
            with self.subTest(kind=kind):
                q = question(kind)
                if kind == "true_false":
                    q["options"] = q["options"][:2]
                self.assert_hold(q, solution(answers[0]), solution(answers[1]),
                                 "answer_disagreement")

    def test_question_id_must_match_exactly_in_both_responses(self):
        for value in ("chapter-3-q2", " chapter-3-q1", "CHAPTER-3-Q1"):
            for index in (0, 1):
                with self.subTest(value=value, index=index):
                    pair = [solution(), solution()]
                    pair[index]["question_id"] = value
                    self.assert_hold(first=pair[0], second=pair[1],
                                     reason="question_id_mismatch")

    def test_id_types_do_not_coerce(self):
        for field in ("id", "question_id"):
            with self.subTest(field=field):
                q, first, second = question(), solution(), solution()
                if field == "id":
                    q["id"] = 1
                else:
                    first[field] = 1
                self.assert_hold(q, first, second)

    def test_incomplete_question_holds(self):
        self.question["complete"] = False
        self.assert_hold(reason="incomplete_question")

    def test_complete_must_be_a_boolean(self):
        for value in (1, "true", None):
            with self.subTest(value=value):
                self.question["complete"] = value
                self.assert_hold(reason="invalid_question")

    def test_any_remaining_image_is_unresolved_in_this_contract(self):
        for image in (
            "image.png",
            {"url": "image.png"},
            {"resolved": True, "text": "model-claimed resolution"},
            None,
        ):
            with self.subTest(image=image):
                self.question["images"] = [image]
                self.assert_hold(reason="unresolved_images")

    def test_missing_question_fields_or_wrong_container_types_hold(self):
        for field in self.question:
            with self.subTest(missing=field):
                q = question()
                del q[field]
                self.assert_hold(q=q, reason="invalid_question")
        for field, value in (
            ("stem", 123), ("stem", ""), ("stem", " \t\n"),
            ("context", None), ("type", 1), ("images", {}),
            ("options", {}), ("options", tuple(self.question["options"])),
        ):
            with self.subTest(field=field, value=value):
                q = question()
                q[field] = value
                self.assert_hold(q=q, reason="invalid_question")

    def test_unknown_and_free_form_types_always_hold(self):
        for kind, reason in (
            ("essay", "unsupported_question_type"),
            ("truefalse", "unsupported_question_type"),
            ("fill", "deterministic_verification_required"),
            ("short", "deterministic_verification_required"),
        ):
            with self.subTest(kind=kind):
                q = question(kind)
                q["options"] = []
                self.assert_hold(q=q, reason=reason)

    def test_extra_or_missing_solution_fields_hold_on_either_side(self):
        for index in (0, 1):
            for field in self.first:
                with self.subTest(index=index, missing=field):
                    pair = [solution(), solution()]
                    del pair[index][field]
                    self.assert_hold(first=pair[0], second=pair[1],
                                     reason="invalid_solution")
            with self.subTest(index=index, extra=True):
                pair = [solution(), solution()]
                pair[index]["submit"] = True
                self.assert_hold(first=pair[0], second=pair[1],
                                 reason="invalid_solution")

    def test_explanations_and_checks_must_be_nonempty_typed_values(self):
        for field, values in (
            ("explanation", ("", " \n\t", None, ["reason"])),
            ("checks", ([], "", ("checked",), None, [""], [" \t"], [1], [None])),
            ("answer", ("A", ("A",), None, [1], [True], [""], [" \n"])),
        ):
            for value in values:
                for index in (0, 1):
                    with self.subTest(field=field, value=value, index=index):
                        pair = [solution(), solution()]
                        pair[index][field] = value
                        self.assert_hold(first=pair[0], second=pair[1],
                                         reason="invalid_solution")

    def test_invalid_ids_duplicate_answers_and_cardinality_hold(self):
        for kind, invalid_answers in (
            ("single", ([], ["A", "B"], ["A", "A"], ["D"], ["a"], [" A"])),
            ("multiple", ([], ["A"], ["A", "A"], ["A", "B", "B"], ["A", "D"])),
            ("true_false", ([], ["A", "B"], ["A", "A"], ["D"])),
        ):
            for answer in invalid_answers:
                for index in (0, 1):
                    with self.subTest(kind=kind, answer=answer, index=index):
                        q = question(kind)
                        if kind == "true_false":
                            q["options"] = q["options"][:2]
                        valid = ["A", "B"] if kind == "multiple" else ["A"]
                        pair = [solution(valid.copy()), solution(valid.copy())]
                        pair[index]["answer"] = answer
                        self.assert_hold(q, pair[0], pair[1], "invalid_choice_answer")

    def test_duplicate_malformed_or_insufficient_options_hold(self):
        for options in (
            [], [{"id": "A", "text": "only option"}],
            [{"id": "A", "text": "one"}, {"id": "A", "text": "two"}],
            [{"id": 1, "text": "one"}, {"id": "B", "text": "two"}],
            [{"id": "", "text": "one"}, {"id": "B", "text": "two"}],
            [{"id": "A", "text": " "}, {"id": "B", "text": "two"}],
            [{"id": "A"}, {"id": "B", "text": "two"}],
            [{"id": "A", "text": 1}, {"id": "B", "text": "two"}],
            [{"id": "A", "text": "one", "selected": True},
             {"id": "B", "text": "two"}],
            ["A", "B"],
        ):
            with self.subTest(options=options):
                q = question()
                q["options"] = options
                self.assert_hold(q=q, reason="invalid_question")

    def test_true_false_requires_exactly_two_options(self):
        self.assert_hold(q=question("true_false"), reason="invalid_question")

    def test_input_caps_hold_without_partial_or_truncated_approval(self):
        for field, value in (
            ("id", "q" * 129), ("type", "t" * 33),
            ("stem", "s" * 16_385), ("context", "c" * 65_537),
            ("options", [{"id": str(i), "text": "option"} for i in range(65)]),
        ):
            with self.subTest(question_field=field):
                q = question()
                q[field] = value
                self.assert_hold(q=q, reason="invalid_question")
        for field, value in (("id", "x" * 129), ("text", "x" * 8_193)):
            with self.subTest(option_field=field):
                q = question()
                q["options"][0][field] = value
                self.assert_hold(q=q, reason="invalid_question")
        for field, value in (
            ("question_id", "q" * 129),
            ("answer", ["A"] * 65), ("answer", ["x" * 129]),
            ("explanation", "e" * 8_193),
            ("checks", ["check"] * 17), ("checks", ["c" * 1_025]),
        ):
            for index in (0, 1):
                with self.subTest(solution_field=field, index=index):
                    pair = [solution(), solution()]
                    pair[index][field] = value
                    self.assert_hold(first=pair[0], second=pair[1],
                                     reason="invalid_solution")

    def test_maximum_sized_valid_input_is_preserved(self):
        schema = json.loads(
            (Path(__file__).resolve().parents[2] / "bridge" / "solution.schema.json").read_text(encoding="utf-8")
        )["properties"]
        q = question("multiple")
        q["id"] = "q" * schema["question_id"]["maxLength"]
        q["stem"] = "s" * 16_384
        q["context"] = "c" * 65_536
        q["options"] = [
            {"id": str(i), "text": "o" * 8_192}
            for i in range(schema["answer"]["maxItems"])
        ]
        selected = [option["id"] for option in q["options"]]
        first = solution(selected)
        first["question_id"] = q["id"]
        first["explanation"] = "e" * schema["explanation"]["maxLength"]
        first["checks"] = [
            "c" * schema["checks"]["items"]["maxLength"]
            for _ in range(schema["checks"]["maxItems"])
        ]
        second = copy.deepcopy(first)
        second["answer"].reverse()
        result = validate_pair(q, first, second)
        self.assertEqual(result["status"], "approve")
        self.assertEqual(result["answer"], sorted(selected))

    def test_unrelated_question_metadata_is_never_inspected(self):
        class OpaqueMetadata:
            def __iter__(self):
                raise AssertionError("Unrelated metadata must not be inspected")

            def __str__(self):
                raise AssertionError("Unrelated metadata must not be disclosed")

        self.question["metadata"] = OpaqueMetadata()
        result = validate_pair(self.question, self.first, self.second)
        self.assertEqual(result["status"], "approve")
        self.assertEqual(result["answer"], ["A"])

    def test_hold_reasons_never_echo_question_or_model_content(self):
        secret = "PRIVATE_CHAPTER_DATA_请勿泄露"
        for failure in ("disagree", "extra_field", "wrong_id", "uncertain", "image"):
            with self.subTest(failure=failure):
                q, first, second = question(), solution(), solution()
                q["stem"] = q["context"] = secret
                first["explanation"] = second["explanation"] = secret
                first["checks"] = second["checks"] = [secret]
                if failure == "disagree":
                    second["answer"] = ["B"]
                elif failure == "extra_field":
                    first[secret] = secret
                elif failure == "wrong_id":
                    first["question_id"] = secret
                elif failure == "uncertain":
                    second["uncertain"] = True
                else:
                    q["images"] = [{"text": secret}]
                result = self.assert_hold(q, first, second)
                self.assertNotIn(secret, json.dumps(result, ensure_ascii=False))

    def test_inputs_are_not_modified_and_result_answer_is_detached(self):
        q, first, second = question("multiple"), solution(["B", "A"]), solution(["A", "B"])
        originals = copy.deepcopy((q, first, second))
        result = validate_pair(q, first, second)
        self.assertEqual((q, first, second), originals)
        result["answer"].append("C")
        self.assertEqual((q, first, second), originals)
        second["confidence"] = 0.5
        originals = copy.deepcopy((q, first, second))
        self.assert_hold(q, first, second)
        self.assertEqual((q, first, second), originals)

    def test_non_dictionary_inputs_hold_without_exceptions(self):
        for bad in (None, [], "question", True, 1):
            for index in (0, 1, 2):
                with self.subTest(bad=bad, index=index):
                    inputs = [question(), solution(), solution()]
                    inputs[index] = bad
                    result = validate_pair(*inputs)
                    self.assertEqual(result["status"], "hold")
                    self.assertEqual(result["answer"], [])


class SolutionSchemaTests(unittest.TestCase):
    def test_schema_is_strict_and_supports_an_empty_answer_when_abstaining(self):
        # Inspect the public output contract, not the gate's internal helpers.
        schema = json.loads(
            (Path(__file__).resolve().parents[2] / "bridge" / "solution.schema.json").read_text(encoding="utf-8")
        )
        self.assertEqual(schema["type"], "object")
        self.assertIs(schema["additionalProperties"], False)
        self.assertEqual(set(schema["required"]), set(solution()))
        self.assertEqual(set(schema["properties"]), set(solution()))
        properties = schema["properties"]
        self.assertEqual(properties["answer"]["minItems"], 0)
        # Structured Outputs accepts this schema subset. Duplicate choice IDs
        # are rejected by the local confidence gate before any approval.
        self.assertNotIn("uniqueItems", properties["answer"])
        self.assertEqual(properties["confidence"]["type"], "number")
        self.assertEqual(properties["confidence"]["minimum"], 0)
        self.assertEqual(properties["confidence"]["maximum"], 1)
        self.assertEqual(properties["uncertain"]["type"], "boolean")
        self.assertEqual(properties["supported_by_context"]["type"], "boolean")
        abstention = solution([])
        abstention["uncertain"] = True
        abstention["confidence"] = 0
        abstention["supported_by_context"] = False
        self.assertEqual(
            validate_pair(question(), abstention, copy.deepcopy(abstention))["answer"], []
        )


if __name__ == "__main__":
    unittest.main()
