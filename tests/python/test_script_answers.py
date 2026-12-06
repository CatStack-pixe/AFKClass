import concurrent.futures
import copy
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import script_answers
from script_answers import lookup, mark_conflict, question_key, remember


TEMP_ROOT = Path(__file__).resolve().parents[2] / ".tmp"
# Frozen keys from baseline a5e9c2d and PR 4d44afa, independent of the new writer.
BASELINE_KEY = "5041358b4c902b932f9eaa3862adf4b3f64a4f245a3052386fba989c611e1445"
PR_NORMALIZED_KEY = "9d6515903633fb7645fd275aa40fa73e4efc2d4a84d7d6212eed6923da2400a1"
PR_COLLISION_KEYS = {
    "fullwidth_option_reorder": "4b8e4e11814813676e41a245208847d498415a84efd27784cce810ae1bbc7d41",
    "cjk_literal_space": "0386f1588485487ea357dd79c1f8291ba1ffb6e0430247297813759fc9781994",
    "python_context_indentation": "078cd52f070b96c351932d79cc088158d60dd648cf3f0321e184187436494a00",
}
PR_FIXED_POINT_KEY = "c0923f7026aeeb50a9772229bdda76e6e49e22579d1122b6f7b43fabf6feaba6"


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


def exact_record_path(directory, data):
    return Path(directory) / ("exact-" + question_key(data) + ".json")


def write_v1_record(directory, data, key, *, answer=None, conflict=False):
    """Write the historical wire format without using the current remember()."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    response = solution(data, answer)
    path = directory / (key + ".json")
    path.write_text(json.dumps({
        "version": 1, "provenance": "ai_reviewed", "question": data,
        "solver": response, "reviewer": response, "conflict": conflict,
    }, ensure_ascii=False), encoding="utf-8")
    return path


def semantic_collision_cases():
    original = question("width-old")
    original.update({
        "stem": "Which option is exactly ASCII uppercase A (U+0041)?",
        "context": "ASCII A is U+0041; fullwidth Ａ is U+FF21.",
        "options": [{"id": "A", "text": "A"}, {"id": "B", "text": "Ａ"}],
    })
    current = remapped_question(original, "width-new")
    current["options"][0]["text"], current["options"][1]["text"] = (
        current["options"][1]["text"], current["options"][0]["text"]
    )
    yield "fullwidth_option_reorder", original, current

    original = question("cjk-space-old")
    original.update({
        "stem": "Python 3 中，len('中 A') 的结果是多少？",
        "context": "len 返回字符串字符数，空格也计入长度。",
        "options": [{"id": "A", "text": "3"}, {"id": "B", "text": "2"}],
    })
    current = remapped_question(original, "cjk-space-new")
    current["stem"] = "Python 3 中，len('中A') 的结果是多少？"
    yield "cjk_literal_space", original, current

    original = question("indent-old")
    original.update({
        "stem": "执行 context 中的 Python 3 代码，标准输出是什么？",
        "context": "x = 1\nif False:\n    x = 2\n    print(x)",
        "options": [{"id": "A", "text": "无输出"}, {"id": "B", "text": "1"}],
    })
    current = remapped_question(original, "indent-new")
    current["context"] = "x = 1\nif False:\n    x = 2\nprint(x)"
    yield "python_context_indentation", original, current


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
        return exact_record_path(self.directory, self.question)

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
            ("version", 3),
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

    def test_semantic_collisions_miss_and_learn_separate_exact_answers(self):
        for source in ("current", "pr"):
            for name, original, current in semantic_collision_cases():
                with self.subTest(source=source, case=name):
                    directory = self.directory / source / name
                    if source == "pr":
                        legacy = write_v1_record(
                            directory, original, PR_COLLISION_KEYS[name]
                        )
                        legacy_bytes = legacy.read_bytes()
                    else:
                        self.assertTrue(remember(
                            directory, original, solution(original), solution(original)
                        ))
                    self.assertEqual(lookup(directory, original)["status"], "approve")
                    self.assertNotEqual(question_key(original), question_key(current))
                    self.assert_uncertain(
                        lookup(directory, current), "script_no_reviewed_match"
                    )
                    correct = solution(current, [current["options"][1]["id"]])
                    self.assertTrue(remember(directory, current, correct, correct))
                    self.assertEqual(
                        lookup(directory, current)["answer"],
                        [current["options"][1]["id"]],
                    )
                    self.assertEqual(
                        lookup(directory, original)["answer"],
                        [original["options"][0]["id"]],
                    )
                    if source == "pr":
                        self.assertEqual(legacy.read_bytes(), legacy_bytes)

    def test_unproven_formatting_variants_miss_even_with_pr_compatibility(self):
        for source in ("current", "pr"):
            for field in ("stem", "option", "context"):
                with self.subTest(source=source, field=field):
                    directory = self.directory / source / field
                    original = question()
                    if source == "pr":
                        write_v1_record(directory, original, PR_NORMALIZED_KEY)
                    else:
                        self.assertTrue(remember(
                            directory, original, solution(original), solution(original)
                        ))
                    current = remapped_question(original)
                    if field == "stem":
                        current["stem"] = "哪项描述符合本章的ＴＣＰ定义？"
                    elif field == "option":
                        current["options"][0]["text"] += "\u00a0"
                    else:
                        current["context"] = current["context"].replace(" TCP ", "TCP")
                    self.assert_uncertain(
                        lookup(directory, current), "script_no_reviewed_match"
                    )

    def test_baseline_exact_key_and_v1_approvals_remain_compatible(self):
        self.assertEqual(question_key(self.question), BASELINE_KEY)
        for key in (BASELINE_KEY, PR_NORMALIZED_KEY):
            with self.subTest(key=key):
                directory = self.directory / key
                path = write_v1_record(directory, self.question, key)
                before = path.read_bytes()
                current = remapped_question(self.question)
                result = lookup(directory, current)
                self.assertEqual(result["status"], "approve")
                self.assertEqual(result["answer"], ["new-dom-option-0"])
                self.assertEqual(result["source"], "script")
                self.assertTrue(remember(
                    directory, current, solution(current), solution(current)
                ))
                persisted = json.loads(
                    exact_record_path(directory, current).read_text(encoding="utf-8")
                )
                self.assertEqual(persisted["version"], 2)
                self.assertIs(persisted["conflict"], False)
                self.assertEqual(path.read_bytes(), before)

    def test_formatted_pr_record_migrates_only_for_identical_raw_content(self):
        original = copy.deepcopy(self.question)
        original["stem"] = "哪项描述符合本章的ＴＣＰ定义？"
        original["options"][0]["text"] += "\u00a0"
        path = write_v1_record(self.directory, original, PR_NORMALIZED_KEY)
        before = path.read_bytes()
        current = remapped_question(original)
        self.assertEqual(
            lookup(self.directory, current)["answer"], ["new-dom-option-0"]
        )
        self.assert_uncertain(
            lookup(self.directory, self.question), "script_no_reviewed_match"
        )
        self.assertTrue(remember(
            self.directory, current, solution(current), solution(current)
        ))
        self.assertEqual(lookup(self.directory, original)["answer"], ["original-A"])
        self.assertTrue(self.remember_answer())
        self.assertEqual(lookup(self.directory, self.question)["answer"], ["original-A"])
        self.assertEqual(path.read_bytes(), before)

    def test_v1_conflicts_survive_new_dom_reviews_and_damaged_reviews(self):
        for key in (BASELINE_KEY, PR_NORMALIZED_KEY):
            for damaged in (False, True):
                with self.subTest(key=key, damaged=damaged):
                    directory = self.directory / key / str(damaged)
                    path = write_v1_record(
                        directory, self.question, key, conflict=True
                    )
                    if damaged:
                        record = json.loads(path.read_text(encoding="utf-8"))
                        record["reviewer"] = {}
                        path.write_text(json.dumps(record), encoding="utf-8")
                    before = path.read_bytes()
                    current = remapped_question(self.question)
                    self.assert_uncertain(
                        lookup(directory, current), "script_record_invalid"
                    )
                    for index in (0, 1, 0):
                        pair = solution(current, [current["options"][index]["id"]])
                        self.assertFalse(remember(directory, current, pair, pair))
                        self.assert_uncertain(
                            lookup(directory, current), "script_record_invalid"
                        )
                    self.assertIs(json.loads(
                        exact_record_path(directory, current).read_text(encoding="utf-8")
                    )["conflict"], True)
                    self.assertEqual(path.read_bytes(), before)

    def test_pr_bucket_conflict_blocks_colliding_raw_identities(self):
        for name, original, current in semantic_collision_cases():
            for damaged in (False, True):
                with self.subTest(case=name, damaged=damaged):
                    directory = self.directory / name / str(damaged)
                    path = write_v1_record(
                        directory, original, PR_COLLISION_KEYS[name], conflict=True
                    )
                    if damaged:
                        record = json.loads(path.read_text(encoding="utf-8"))
                        record["question"] = {}
                        record["reviewer"] = {}
                        path.write_text(json.dumps(record), encoding="utf-8")
                    self.assert_uncertain(
                        lookup(directory, current), "script_record_invalid"
                    )
                    correct = solution(current, [current["options"][1]["id"]])
                    self.assertFalse(remember(directory, current, correct, correct))
                    self.assert_uncertain(
                        lookup(directory, current), "script_record_invalid"
                    )

    def test_all_legacy_answers_and_conflicts_participate_in_new_reviews(self):
        for conflict_key in (None, BASELINE_KEY, PR_NORMALIZED_KEY):
            for different_answers in (False, True):
                with self.subTest(
                    conflict_key=conflict_key, different_answers=different_answers
                ):
                    directory = self.directory / str(conflict_key) / str(different_answers)
                    write_v1_record(
                        directory, self.question, BASELINE_KEY,
                        conflict=conflict_key == BASELINE_KEY,
                    )
                    old_dom = remapped_question(self.question, "pr-dom")
                    write_v1_record(
                        directory, old_dom, PR_NORMALIZED_KEY,
                        answer=[old_dom["options"][int(different_answers)]["id"]],
                        conflict=conflict_key == PR_NORMALIZED_KEY,
                    )
                    current = remapped_question(self.question)
                    has_conflict = different_answers or conflict_key is not None
                    before = lookup(directory, current)
                    self.assertEqual(
                        before["status"], "uncertain" if has_conflict else "approve"
                    )
                    self.assertEqual(remember(
                        directory, current, solution(current), solution(current)
                    ), not has_conflict)
                    self.assertEqual(
                        lookup(directory, current)["status"],
                        "uncertain" if has_conflict else "approve",
                    )

    def test_v1_approval_disagreement_with_new_pair_becomes_sticky_conflict(self):
        for key in (BASELINE_KEY, PR_NORMALIZED_KEY):
            with self.subTest(key=key):
                directory = self.directory / key
                write_v1_record(directory, self.question, key)
                current = remapped_question(self.question)
                different = solution(current, [current["options"][1]["id"]])
                self.assertFalse(remember(directory, current, different, different))
                self.assertFalse(remember(
                    directory, current, solution(current), solution(current)
                ))
                self.assert_uncertain(
                    lookup(directory, current), "script_record_invalid"
                )

    def test_new_exact_records_never_overwrite_a_different_pr_identity(self):
        original = question()
        original.update({
            "stem": "ＴＣＰ", "context": "TCP",
            "options": [{"id": "A", "text": "TCP"}, {"id": "B", "text": "UDP"}],
        })
        current = remapped_question(original)
        current["stem"] = "TCP"
        self.assertEqual(question_key(current), PR_FIXED_POINT_KEY)
        self.assertNotEqual(question_key(original), PR_FIXED_POINT_KEY)
        path = write_v1_record(self.directory, original, PR_FIXED_POINT_KEY)
        before = path.read_bytes()
        # This old normalized filename is also current's baseline exact filename.
        self.assert_uncertain(
            lookup(self.directory, current), "script_no_reviewed_match"
        )
        pair = solution(current, [current["options"][1]["id"]])
        self.assertTrue(remember(self.directory, current, pair, pair))
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(lookup(self.directory, original)["answer"], ["A"])
        self.assertEqual(
            lookup(self.directory, current)["answer"], ["new-dom-option-1"]
        )
        self.assertTrue(mark_conflict(self.directory, current))
        self.assert_uncertain(
            lookup(self.directory, current), "script_record_invalid"
        )
        self.assertTrue(remember(
            self.directory, original, solution(original), solution(original)
        ))
        self.assertEqual(lookup(self.directory, original)["answer"], ["A"])
        self.assertEqual(path.read_bytes(), before)

    def test_invalid_v2_record_cannot_resurrect_a_v1_approval(self):
        for key in (BASELINE_KEY, PR_NORMALIZED_KEY):
            for damage in ("json", "low_confidence"):
                with self.subTest(key=key, damage=damage):
                    directory = self.directory / key / damage
                    write_v1_record(directory, self.question, key)
                    self.assertTrue(remember(
                        directory, self.question,
                        solution(self.question), solution(self.question),
                    ))
                    path = exact_record_path(directory, self.question)
                    record = json.loads(path.read_text(encoding="utf-8"))
                    record["reviewer"]["confidence"] = 0.98
                    path.write_text(
                        "{" if damage == "json" else json.dumps(record),
                        encoding="utf-8",
                    )
                    self.assert_uncertain(
                        lookup(directory, self.question), "script_record_invalid"
                    )
                    self.assertTrue(remember(
                        directory, self.question,
                        solution(self.question), solution(self.question),
                    ))
                    self.assertEqual(
                        lookup(directory, self.question)["status"], "approve"
                    )

    def test_conflict_marker_is_sticky_without_an_existing_review(self):
        self.assertTrue(mark_conflict(self.directory, self.question))
        self.assert_uncertain(
            lookup(self.directory, self.question), "script_record_invalid"
        )
        self.assertFalse(self.remember_answer())
        self.assert_uncertain(
            lookup(self.directory, self.question), "script_record_invalid"
        )

    def test_conflict_marker_preserves_legacy_records(self):
        for key in (BASELINE_KEY, PR_NORMALIZED_KEY):
            with self.subTest(key=key):
                directory = self.directory / key
                path = write_v1_record(directory, self.question, key)
                before = path.read_bytes()
                current = remapped_question(self.question)
                self.assertTrue(mark_conflict(directory, current))
                self.assertEqual(path.read_bytes(), before)
                self.assertFalse(remember(
                    directory, current, solution(current), solution(current)
                ))
                self.assert_uncertain(
                    lookup(directory, self.question), "script_record_invalid"
                )

    def test_unreadable_conflicts_block_lookup_and_prevent_replacement(self):
        for source in ("baseline", "pr", "v2"):
            for failure in ("read_text", "stat"):
                with self.subTest(source=source, failure=failure):
                    directory = self.directory / source / failure
                    if source == "v2":
                        self.assertTrue(mark_conflict(directory, self.question))
                        blocked = exact_record_path(directory, self.question)
                    else:
                        self.assertTrue(remember(
                            directory, self.question,
                            solution(self.question), solution(self.question),
                        ))
                        blocked = write_v1_record(
                            directory, self.question,
                            BASELINE_KEY if source == "baseline" else PR_NORMALIZED_KEY,
                            conflict=True,
                        )
                    before = {
                        path: path.read_bytes() for path in directory.glob("*.json")
                    }
                    original = getattr(Path, failure)

                    def inaccessible(path, *args, **kwargs):
                        if path == blocked:
                            raise PermissionError("synthetic record read failure")
                        return original(path, *args, **kwargs)

                    with patch.object(Path, failure, new=inaccessible):
                        self.assert_uncertain(
                            lookup(directory, self.question), "script_cache_unavailable"
                        )
                        with self.assertRaises(PermissionError):
                            remember(
                                directory, self.question,
                                solution(self.question), solution(self.question),
                            )
                        if source == "v2":
                            self.assertFalse(mark_conflict(directory, self.question))
                    self.assertEqual(
                        {path: path.read_bytes() for path in directory.glob("*.json")},
                        before,
                    )
                    self.assert_uncertain(
                        lookup(directory, self.question), "script_record_invalid"
                    )

    def test_concurrent_remember_cannot_overwrite_a_conflict_marker(self):
        self.assertTrue(self.remember_answer())
        entered = threading.Event()
        release = threading.Event()
        marking = threading.Event()
        store = script_answers._store

        def paused_store(directory, data, record, **kwargs):
            if record.get("conflict") is False:
                entered.set()
                if not release.wait(timeout=3):
                    raise TimeoutError("fixture write was not released")
            return store(directory, data, record, **kwargs)

        def mark():
            marking.set()
            return mark_conflict(self.directory, self.question)

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as workers:
            with patch.object(script_answers, "_store", side_effect=paused_store):
                reviewed = workers.submit(self.remember_answer)
                try:
                    self.assertTrue(entered.wait(timeout=3))
                    marked = workers.submit(mark)
                    self.assertTrue(marking.wait(timeout=3))
                    with self.assertRaises(concurrent.futures.TimeoutError):
                        marked.result(timeout=0.1)
                finally:
                    release.set()
                self.assertTrue(reviewed.result(timeout=3))
                self.assertTrue(marked.result(timeout=3))
        self.assertFalse(self.remember_answer())
        self.assert_uncertain(
            lookup(self.directory, self.question), "script_record_invalid"
        )


class CanonicalQuestionKeyTests(unittest.TestCase):
    """Only exact content can share a reviewed answer across DOM identities."""

    def test_fullwidth_and_cjk_spacing_keep_distinct_keys(self):
        base = question()
        variant = copy.deepcopy(base)
        variant["stem"] = "哪项描述符合本章的ＴＣＰ定义？"
        variant["options"][0]["text"] = "提供可靠的、面向连接的传输" + chr(0x00A0)
        self.assertNotEqual(question_key(base), question_key(variant))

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
