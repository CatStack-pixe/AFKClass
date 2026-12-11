import concurrent.futures
import copy
import hashlib
import importlib.util
import json
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from itertools import product
from pathlib import Path
from unittest.mock import patch

from script_answers import lookup, question_key, remember
from test_script_answers import (
    BASELINE_KEY, PR_COLLISION_KEYS, PR_NORMALIZED_KEY, TEMP_ROOT,
    exact_record_path, question, remapped_question, semantic_collision_cases,
    solution, write_v1_record,
)


# Execute the real server source with an isolated root so importing these tests
# never touches the running service's configuration or state.
TEMP_ROOT.mkdir(exist_ok=True)
_server_import_directory = tempfile.TemporaryDirectory(
    prefix="server-test-import-", dir=TEMP_ROOT
)
unittest.addModuleCleanup(_server_import_directory.cleanup)
_server_spec = importlib.util.spec_from_file_location(
    "course_assistant_test_server", (Path(__file__).resolve().parents[2] / "bridge" / "server.py")
)
server = importlib.util.module_from_spec(_server_spec)
server.__file__ = str(Path(_server_import_directory.name) / "server.py")
with patch("logging.basicConfig"), patch(
    "secrets.token_urlsafe", return_value="fixture-only-token"
):
    _server_spec.loader.exec_module(server)
ACTUAL_RUN_SOLUTION = server.run_solution


class BridgeIntegrationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="server-tests-", dir=TEMP_ROOT
        )
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name)
        self.ready = False
        self.enterContext(patch.object(server, "STATE", self.state))
        self.enterContext(patch.object(server, "SYSTEM_CODEX_CONFIG", self.state / "codex-system.toml"))
        self.enterContext(patch.object(server, "JOBS", {}))
        self.enterContext(patch.object(server, "codex_ready", lambda *, wait=True: self.ready))
        self.solve = self.enterContext(
            patch.object(
                server,
                "run_solution",
                side_effect=lambda data, directory, role: solution(data),
            )
        )
        workers = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        self.enterContext(patch.object(server, "WORKERS", workers))
        self.addCleanup(workers.shutdown, wait=True)
        self.http = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.enterContext(patch.object(server, "PORT", self.http.server_port))
        self.thread = threading.Thread(
            target=self.http.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        self.thread.start()
        self.addCleanup(self.stop_http)
        self.base = "http://127.0.0.1:" + str(self.http.server_port)

    def stop_http(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join(timeout=3)

    def request(self, path, data=None, token=server.TOKEN):
        if data is not None and not isinstance(data, bytes):
            data = json.dumps(data).encode()
        req = urllib.request.Request(
            self.base + path,
            data=data,
            headers={"X-Course-Bridge": token, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=3) as response:
            return json.load(response)

    def submit(self, data):
        return self.request(
            "/solve",
            {"page": "https://mooc1.chaoxing.com/work/fixture", "question": data},
        )

    def await_result(self, job_id):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            result = self.request("/jobs/" + job_id)
            if result["status"] != "pending":
                return result
            time.sleep(0.01)
        self.fail("fixture solver did not finish")

    def assert_independent_calls(self):
        self.assertEqual(
            [call.args[2] for call in self.solve.call_args_list],
            ["solver", "independent_reviewer"],
        )

    def cached_approval(self, data, source):
        self.ready = source == "ai"
        if source == "script":
            self.assertTrue(
                remember(
                    self.state / "reviewed_answers",
                    data,
                    solution(data),
                    solution(data),
                )
            )
        job_id = self.submit(data)["job_id"]
        approved = self.await_result(job_id)
        self.assertEqual(approved["status"], "approve")
        self.assertEqual(approved["answer"], [data["options"][0]["id"]])
        self.assertEqual(approved["source"], source)
        server.WORKERS.submit(lambda: None).result(timeout=3)
        self.ready = False
        self.solve.reset_mock()
        return job_id

    def invalidate_review(self, data, change):
        directory = self.state / "reviewed_answers"
        record_path = exact_record_path(directory, data)
        if change == "conflict":
            other = solution(data, [data["options"][1]["id"]])
            self.assertFalse(remember(directory, data, other, other))
        elif change == "missing":
            record_path.unlink()
        elif change == "malformed":
            record_path.write_text("{", encoding="utf-8")
        elif change == "low_confidence":
            record = json.loads(record_path.read_text(encoding="utf-8"))
            record["reviewer"]["confidence"] = 0.98
            record_path.write_text(json.dumps(record), encoding="utf-8")
        else:
            self.fail("unknown review invalidation fixture")
        self.assertEqual(lookup(directory, data)["status"], "uncertain")

    def use_disk_cache(self, job_id):
        with server.LOCK:
            server.JOBS.pop(job_id)
        cached = self.state / "jobs" / job_id / "result.json"
        self.assertTrue(cached.is_file())

    def test_canonical_context_preserves_full_text_through_65536_characters(self):
        for length in (56000, 65536):
            with self.subTest(length=length):
                context = "BEGIN\n" + "x" * (length - 10) + "\nEND"
                self.assertEqual(len(context), length)
                canonical = server.canonical_question({**question(), "context": context})
                self.assertEqual(canonical["context"], context)
        with self.assertRaisesRegex(ValueError, "question context malformed"):
            server.canonical_question({**question(), "context": "x" * 65537})

    def test_solve_rejects_65537_character_context_before_starting_work(self):
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.submit({**question(), "context": "x" * 65537})
        self.assertEqual(rejected.exception.code, 400)
        self.assertEqual(json.load(rejected.exception)["reason"], "invalid_request")
        rejected.exception.close()
        self.solve.assert_not_called()
        self.assertEqual(server.JOBS, {})

    def test_solve_accepts_utf8_bodies_through_200000_bytes_without_truncation(self):
        self.ready = True
        for size in (150000, 200000):
            with self.subTest(size=size):
                data = {
                    **question(f"body-budget-{size}"),
                    "context": "\u5b57" * 35000 + f"\nBody size: {size}",
                }
                raw = json.dumps(
                    {"page": "https://mooc1.chaoxing.com/work/fixture", "question": data},
                    ensure_ascii=False,
                ).encode("utf-8")
                self.assertGreater(len(raw), 100000)
                self.assertLessEqual(len(raw), size)
                raw += b" " * (size - len(raw))
                self.assertEqual(len(raw), size)
                self.solve.reset_mock()
                submitted = self.request("/solve", raw)
                self.assertEqual(self.await_result(submitted["job_id"])["status"], "approve")
                self.assert_independent_calls()
                stored = json.loads(
                    (self.state / "jobs" / submitted["job_id"] / "question.json")
                    .read_text(encoding="utf-8")
                )
                self.assertEqual(stored["context"], data["context"])

    def test_solve_rejects_200001_byte_body_before_parsing_question(self):
        raw = json.dumps(
            {"page": "https://mooc1.chaoxing.com/work/fixture", "question": question()}
        ).encode("utf-8")
        raw += b" " * (200001 - len(raw))
        self.assertEqual(len(raw), 200001)
        with patch.object(server, "canonical_question") as canonical:
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                self.request("/solve", raw)
            self.assertEqual(rejected.exception.code, 400)
            self.assertEqual(json.load(rejected.exception)["reason"], "invalid_request")
            rejected.exception.close()
            canonical.assert_not_called()
        self.solve.assert_not_called()
        self.assertEqual(server.JOBS, {})

    def test_cached_approvals_revalidate_get_and_post_in_memory_and_on_disk(self):
        for route, cache, source, change in product(
            ("get", "post"),
            ("memory", "disk"),
            ("script", "ai"),
            ("conflict", "missing", "malformed", "low_confidence"),
        ):
            with self.subTest(route=route, cache=cache, source=source, change=change):
                data = question(f"cached-{route}-{cache}-{source}-{change}")
                data["context"] += " Fixture: " + data["id"]
                job_id = self.cached_approval(data, source)
                self.invalidate_review(data, change)
                if cache == "disk":
                    self.use_disk_cache(job_id)
                else:
                    self.assertEqual(server.JOBS[job_id]["status"], "approve")

                with patch.object(
                    server.WORKERS, "submit", wraps=server.WORKERS.submit
                ) as queued:
                    result = (
                        self.request("/jobs/" + job_id)
                        if route == "get"
                        else self.submit(data)
                    )
                    queued.assert_not_called()
                self.assertEqual(result["status"], "hold")
                self.assertEqual(result["reason"], "script_record_invalidated")
                self.assertEqual(result["answer"], [])
                self.assertEqual(server.JOBS[job_id]["status"], "hold")
                if route == "post":
                    self.assertEqual(result["job_id"], job_id)
                self.solve.assert_not_called()

    def test_invalidated_cached_approval_retries_independent_ai_when_ready(self):
        for cache, change, poll_first in product(
            ("memory", "disk"), ("missing", "malformed"), (False, True)
        ):
            with self.subTest(cache=cache, change=change, poll_first=poll_first):
                data = question(f"retry-{cache}-{change}-{poll_first}")
                data["context"] += " Fixture: " + data["id"]
                job_id = self.cached_approval(data, "script")
                self.invalidate_review(data, change)
                if cache == "disk":
                    self.use_disk_cache(job_id)
                self.ready = True
                if poll_first:
                    held = self.request("/jobs/" + job_id)
                    self.assertEqual(held["status"], "hold")
                    self.assertEqual(held["reason"], "script_record_invalidated")
                    self.solve.assert_not_called()

                retry = self.submit(data)
                self.assertEqual(retry["job_id"], job_id)
                self.assertEqual(retry["status"], "pending")
                approved = self.await_result(job_id)
                self.assertEqual(approved["status"], "approve")
                self.assertEqual(approved["source"], "ai")
                self.assertEqual(approved["answer"], [data["options"][0]["id"]])
                self.assert_independent_calls()
                self.assertEqual(
                    lookup(self.state / "reviewed_answers", data)["status"],
                    "approve",
                )

    def test_conflicted_cached_approval_holds_even_when_ai_pair_agrees(self):
        for cache, poll_first in product(("memory", "disk"), (False, True)):
            with self.subTest(cache=cache, poll_first=poll_first):
                data = question(f"conflicted-{cache}-{poll_first}")
                data["context"] += " Fixture: " + data["id"]
                job_id = self.cached_approval(data, "script")
                self.invalidate_review(data, "conflict")
                if cache == "disk":
                    self.use_disk_cache(job_id)
                self.ready = True
                if poll_first:
                    self.assertEqual(
                        self.request("/jobs/" + job_id)["status"], "hold"
                    )
                    self.solve.assert_not_called()

                retry = self.submit(data)
                self.assertEqual(retry["job_id"], job_id)
                self.assertEqual(retry["status"], "pending")
                held = self.await_result(job_id)
                self.assertEqual(
                    held,
                    {
                        "status": "hold",
                        "reason": "script_record_conflict",
                        "answer": [],
                        "source": "ai",
                    },
                )
                self.assert_independent_calls()
                directory = self.state / "reviewed_answers"
                self.assertEqual(lookup(directory, data)["status"], "uncertain")
                record = json.loads(
                    exact_record_path(directory, data).read_text(
                        encoding="utf-8"
                    )
                )
                self.assertIs(record["conflict"], True)

    def test_cached_answer_conflict_stays_held_on_repeated_offline_requests(self):
        for route, cache in product(("get", "post"), ("memory", "disk")):
            with self.subTest(route=route, cache=cache):
                data = question(f"sticky-cache-conflict-{route}-{cache}")
                data["context"] += " Fixture: " + data["id"]
                job_id = self.cached_approval(data, "script")

                # A fresh independent pair can repair a malformed record through
                # another DOM identity while the original job retains its answer.
                self.invalidate_review(data, "malformed")
                learned = remapped_question(data, "repaired-" + data["id"])
                self.ready = True
                self.solve.side_effect = lambda current, directory, role: solution(
                    current, [current["options"][1]["id"]]
                )
                learned_job = self.submit(learned)["job_id"]
                self.assertNotEqual(learned_job, job_id)
                repaired = self.await_result(learned_job)
                self.assertEqual(repaired["status"], "approve")
                self.assertEqual(repaired["source"], "ai")
                self.assertEqual(repaired["answer"], [learned["options"][1]["id"]])
                self.assert_independent_calls()
                server.WORKERS.submit(lambda: None).result(timeout=3)
                self.ready = False
                self.solve.reset_mock()
                self.solve.side_effect = (
                    lambda current, directory, role: solution(current)
                )
                if cache == "disk":
                    self.use_disk_cache(job_id)

                with patch.object(
                    server.WORKERS, "submit", wraps=server.WORKERS.submit
                ) as queued:
                    first = (
                        self.request("/jobs/" + job_id)
                        if route == "get"
                        else self.submit(data)
                    )
                    self.assertEqual(first["status"], "hold")
                    self.assertEqual(first["reason"], "cached_answer_conflict")
                    self.assertEqual(first["answer"], [])
                    repeated = (
                        self.request("/jobs/" + job_id)
                        if route == "get"
                        else self.submit(data)
                    )
                    queued.assert_not_called()
                self.solve.assert_not_called()
                self.assertEqual(repeated["status"], "hold")
                self.assertEqual(repeated["reason"], "cached_answer_conflict")
                self.assertEqual(repeated["answer"], [])

    def test_offline_cached_login_hold_promotes_without_clearing_jobs(self):
        for route, cache in product(("get", "post"), ("memory", "disk")):
            with self.subTest(route=route, cache=cache):
                data = question(f"offline-promotion-{route}-{cache}")
                data["context"] += " Fixture: " + data["id"]
                self.ready = False
                self.solve.reset_mock()
                jobs = server.JOBS
                job_id = self.submit(data)["job_id"]
                held = self.await_result(job_id)
                self.assertEqual(held["status"], "hold")
                self.assertEqual(held["reason"], "codex_login_required")
                server.WORKERS.submit(lambda: None).result(timeout=3)
                cached_hold = server.JOBS[job_id]

                learned = remapped_question(data, "reviewed-" + data["id"])
                self.assertTrue(
                    remember(
                        self.state / "reviewed_answers",
                        learned,
                        solution(learned),
                        solution(learned),
                    )
                )
                if cache == "disk":
                    self.use_disk_cache(job_id)
                else:
                    self.assertIs(server.JOBS[job_id], cached_hold)
                self.assertIs(server.JOBS, jobs)

                with patch.object(
                    server.WORKERS, "submit", wraps=server.WORKERS.submit
                ) as queued:
                    result = (
                        self.request("/jobs/" + job_id)
                        if route == "get"
                        else self.submit(data)
                    )
                    queued.assert_not_called()
                self.assertEqual(result["status"], "approve")
                self.assertEqual(result["answer"], [data["options"][0]["id"]])
                self.assertEqual(result["source"], "script")
                self.assertEqual(result["provenance"], "ai_reviewed")
                self.assertEqual(server.JOBS[job_id]["source"], "script")
                if route == "post":
                    self.assertEqual(result["job_id"], job_id)
                self.assertFalse(self.ready)
                self.solve.assert_not_called()

    def test_private_bridge_holds_until_login_and_then_independently_reviews(self):
        data = question()
        with self.assertRaises(urllib.error.HTTPError) as denied:
            self.request("/health", token="incorrect")
        self.addCleanup(denied.exception.close)
        self.assertEqual(denied.exception.code, 403)
        self.assertEqual(self.request("/health")["status"], "login_required")
        with self.assertRaises(urllib.error.HTTPError) as invalid_origin:
            self.request(
                "/solve", {"page": "https://unrelated.invalid/", "question": data}
            )
        self.addCleanup(invalid_origin.exception.close)
        held = self.await_result(self.submit(data)["job_id"])
        self.assertEqual(
            held,
            {
                "status": "hold",
                "reason": "codex_login_required",
                "answer": [],
                "source": "ai",
            },
        )
        self.solve.assert_not_called()
        self.ready = True
        approved = self.await_result(self.submit(data)["job_id"])
        self.assertEqual(approved["status"], "approve")
        self.assertEqual(approved["answer"], ["original-A"])
        self.assertEqual(approved["source"], "ai")
        self.assert_independent_calls()

    def test_job_file_write_failure_is_terminal_and_can_retry(self):
        for filename in ("question.json", "result.json"):
            with self.subTest(filename=filename):
                data = {**question(filename), "context": filename}
                self.ready = True
                atomic = server.atomic_json

                def fail_job_file(path, value):
                    if path.name == filename:
                        raise PermissionError("synthetic write failure")
                    return atomic(path, value)

                with patch.object(server, "atomic_json", side_effect=fail_job_file):
                    job = self.submit(data)
                    result = self.await_result(job["job_id"])
                self.assertEqual(result["reason"], "job_storage_unavailable")
                self.assertEqual(self.submit(data)["status"], "pending")
                self.assertEqual(self.await_result(job["job_id"])["status"], "approve")
                self.assert_independent_calls()
                self.solve.reset_mock()

    def test_corrupt_persisted_result_is_rebuilt_without_another_model_call(self):
        data = question()
        job = self.cached_approval(data, "ai")
        self.use_disk_cache(job)
        (self.state / "jobs" / job / "result.json").write_text("{", encoding="utf-8")
        self.assertEqual(self.request("/jobs/" + job)["reason"], "job_result_invalid")
        self.assertEqual(self.submit(data)["status"], "pending")
        self.assertEqual(self.await_result(job)["source"], "script")
        self.solve.assert_not_called()

    def test_solve_returns_while_login_probe_waits_and_bounds_the_queue(self):
        started, release = threading.Event(), threading.Event()

        def login(*, wait=True):
            if wait:
                started.set()
                release.wait(5)
            return True

        with patch.object(server, "codex_ready", side_effect=login):
            try:
                first = self.submit(question())
                self.assertEqual(first["phase"], "queued")
                self.assertTrue(started.wait(2))
                self.assertEqual(self.request("/jobs/" + first["job_id"])["phase"], "running")
                for item in range(1, server.MAX_PENDING_JOBS):
                    self.assertEqual(self.submit(question(str(item)))["phase"], "queued")
                self.assertEqual(self.submit(question("full"))["reason"], "solver_busy")
            finally:
                release.set()
            server.WORKERS.submit(lambda: None).result(timeout=3)

    def test_original_dom_format_never_reuses_a_previous_folded_cache_entry(self):
        legacy = {**question(), "stem": 'Which is "a b"?'}
        self.assertTrue(remember(self.state / "reviewed_answers", legacy, solution(legacy), solution(legacy)))
        current = {**legacy, "text_format": "visible-dom-v1"}
        decision = self.await_result(self.submit(current)["job_id"])
        self.assertEqual(decision["reason"], "codex_login_required")
        edited = {**current, "stem": 'Which is "a  b"?'}
        self.assertNotEqual(server.question_job_id(current), server.question_job_id(edited))

    def test_active_system_mcp_configuration_prevents_launching_the_solver(self):
        server.SYSTEM_CODEX_CONFIG.write_text('[mcp_servers.fixture]\ncommand = "fixture"\n', encoding="utf-8")
        with patch.object(server.subprocess, "Popen") as launch:
            with self.assertRaises(server.SolverIsolationUnavailable):
                server._run_codex(b"synthetic question", self.state)
        launch.assert_not_called()

    def test_solver_event_guard_distinguishes_cli_warnings_from_tool_execution(self):
        server.check_solver_events(b'{"type":"item.completed","item":{"type":"error","severity":"warning"}}')
        server.check_solver_events(b'{"type":"item.completed","item":{"type":"error",'
                                   b'"message":"Code Mode is unavailable because code-mode host is disabled."}}')
        for item_type in ("command_execution", "mcp_tool_call", "web_search", "error"):
            with self.subTest(item_type=item_type):
                stdout = json.dumps({"type": "item.completed", "item": {"type": item_type}}).encode()
                with self.assertRaisesRegex(RuntimeError, "unexpected_tool_action"):
                    server.check_solver_events(stdout)

    def test_persisted_ai_approval_answers_remapped_ids_with_ai_offline(self):
        self.ready = True
        data = question()
        initial_job = self.submit(data)
        approved = self.await_result(initial_job["job_id"])
        self.assertEqual(approved["status"], "approve")
        self.assertEqual(approved["source"], "ai")
        self.assert_independent_calls()
        records = list((self.state / "reviewed_answers").glob("*.json"))
        self.assertEqual(len(records), 1)
        record = json.loads(records[0].read_text(encoding="utf-8"))
        self.assertEqual(record["provenance"], "ai_reviewed")

        self.ready = False
        self.solve.reset_mock()
        server.JOBS.clear()
        current = remapped_question(data)
        current_job = self.submit(current)
        self.assertNotEqual(initial_job["job_id"], current_job["job_id"])
        result = self.await_result(current_job["job_id"])
        self.assertEqual(result["status"], "approve")
        self.assertEqual(result["answer"], ["new-dom-option-0"])
        self.assertEqual(result["source"], "script")
        self.assertEqual(result["provenance"], "ai_reviewed")
        self.solve.assert_not_called()

    def test_changed_options_context_and_scope_use_ai_fallback(self):
        data = question()
        directory = self.state / "reviewed_answers"
        self.assertTrue(remember(directory, data, solution(data), solution(data)))
        variants = {}
        for field, value in (
            ("context", data["context"] + "另一章节的题目背景。"),
            ("scope", "course-82/chapter-3"),
        ):
            changed = copy.deepcopy(data)
            changed[field] = value
            variants[field] = changed
        changed = copy.deepcopy(data)
        changed["options"][1]["text"] += "且面向连接"
        variants["option_text"] = changed
        changed = copy.deepcopy(data)
        changed["options"].reverse()
        variants["option_order"] = changed
        self.ready = True

        for name, changed in variants.items():
            with self.subTest(change=name):
                self.assertEqual(lookup(directory, changed)["status"], "uncertain")
                self.solve.reset_mock()
                result = self.await_result(self.submit(changed)["job_id"])
                self.assertEqual(result["status"], "approve")
                self.assertEqual(result["source"], "ai")
                self.assert_independent_calls()

    def test_semantic_collisions_require_new_worker_reviews_and_revalidate_jobs(self):
        directory = self.state / "reviewed_answers"
        for source in ("current", "pr"):
            for name, original, current in semantic_collision_cases():
                with self.subTest(source=source, case=name):
                    # Separate fixture scopes keep the current and PR runs independent.
                    original["scope"] += "/" + source
                    current["scope"] = original["scope"]
                    if source == "pr":
                        # The frozen PR hash includes the original scope.
                        original["scope"] = question()["scope"]
                        current["scope"] = original["scope"]
                        write_v1_record(
                            directory, original, PR_COLLISION_KEYS[name]
                        )
                    else:
                        self.assertTrue(remember(
                            directory, original, solution(original), solution(original)
                        ))
                    self.ready = False
                    self.solve.reset_mock()
                    self.assertEqual(lookup(directory, current)["status"], "uncertain")
                    job_id = self.submit(current)["job_id"]
                    held = self.await_result(job_id)
                    self.assertEqual(held["status"], "hold")
                    self.assertEqual(held["reason"], "codex_login_required")
                    self.solve.assert_not_called()
                    # A stale PR job approval must also lose approval on refresh.
                    stale = {
                        "status": "approve", "answer": [current["options"][0]["id"]],
                        "source": "script", "reason": "script_reviewed_match",
                    }
                    refreshed = server.refresh_cached_result(
                        current, stale, script_first=True
                    )
                    self.assertEqual(refreshed["status"], "hold")
                    self.assertEqual(refreshed["answer"], [])
                    self.ready = True
                    self.solve.side_effect = lambda data, directory, role: solution(
                        data, [data["options"][1]["id"]]
                    )
                    self.assertEqual(self.submit(current)["job_id"], job_id)
                    approved = self.await_result(job_id)
                    self.assertEqual(approved["status"], "approve")
                    self.assertEqual(approved["source"], "ai")
                    self.assertEqual(
                        approved["answer"], [current["options"][1]["id"]]
                    )
                    self.assert_independent_calls()
                    self.assertEqual(
                        lookup(directory, original)["answer"],
                        [original["options"][0]["id"]],
                    )

    def test_v1_approval_serves_new_dom_worker_offline_and_survives_refresh(self):
        for key, formatted in (
            (BASELINE_KEY, False),
            (PR_NORMALIZED_KEY, False),
            (PR_NORMALIZED_KEY, True),
        ):
            with self.subTest(key=key, formatted=formatted):
                directory = self.state / "reviewed_answers"
                for existing in directory.glob("*.json"):
                    existing.unlink()
                original = question()
                if formatted:
                    original["stem"] = "哪项描述符合本章的ＴＣＰ定义？"
                    original["options"][0]["text"] += "\u00a0"
                write_v1_record(directory, original, key)
                current = remapped_question(original, f"offline-{key}-{formatted}")
                self.ready = False
                self.solve.reset_mock()
                job_id = self.submit(current)["job_id"]
                approved = self.await_result(job_id)
                self.assertEqual(approved["status"], "approve")
                self.assertEqual(approved["source"], "script")
                self.assertEqual(approved["answer"], ["new-dom-option-0"])
                server.WORKERS.submit(lambda: None).result(timeout=3)
                for cache in ("memory", "disk"):
                    if cache == "disk":
                        self.use_disk_cache(job_id)
                    refreshed = self.request("/jobs/" + job_id)
                    self.assertEqual(refreshed["status"], "approve")
                    self.assertEqual(refreshed["answer"], ["new-dom-option-0"])
                self.solve.assert_not_called()

    def test_v1_conflict_holds_new_dom_worker_even_after_agreeing_ai_reviews(self):
        for key, exact_approval in product(
            (BASELINE_KEY, PR_NORMALIZED_KEY), (False, True)
        ):
            with self.subTest(key=key, exact_approval=exact_approval):
                directory = self.state / "reviewed_answers"
                for existing in directory.glob("*.json"):
                    existing.unlink()
                current = remapped_question(question(), f"conflict-{key}-{exact_approval}")
                if exact_approval:
                    self.assertTrue(remember(
                        directory, current, solution(current), solution(current)
                    ))
                legacy = write_v1_record(directory, question(), key, conflict=True)
                before = legacy.read_bytes()
                self.ready = True
                self.solve.reset_mock()
                job_id = self.submit(current)["job_id"]
                held = self.await_result(job_id)
                self.assertEqual(held["status"], "hold")
                self.assertEqual(held["reason"], "script_record_conflict")
                self.assertEqual(held["answer"], [])
                self.assert_independent_calls()
                server.WORKERS.submit(lambda: None).result(timeout=3)
                self.ready = False
                self.solve.reset_mock()
                for cache in ("memory", "disk"):
                    if cache == "disk":
                        self.use_disk_cache(job_id)
                    refreshed = self.request("/jobs/" + job_id)
                    self.assertEqual(refreshed["status"], "hold")
                    self.assertEqual(refreshed["reason"], "script_record_conflict")
                    self.assertEqual(refreshed["answer"], [])
                self.solve.assert_not_called()
                self.assertEqual(lookup(directory, current)["status"], "uncertain")
                self.assertIs(json.loads(
                    exact_record_path(directory, current).read_text(encoding="utf-8")
                )["conflict"], True)
                self.assertEqual(legacy.read_bytes(), before)

    def test_unreadable_legacy_conflict_holds_worker_without_overwriting_history(self):
        directory = self.state / "reviewed_answers"
        legacy = write_v1_record(
            directory, question(), PR_NORMALIZED_KEY, conflict=True
        )
        before = legacy.read_bytes()
        current = remapped_question(question())
        read_text = Path.read_text

        def inaccessible(path, *args, **kwargs):
            if path == legacy:
                raise PermissionError("synthetic record read failure")
            return read_text(path, *args, **kwargs)

        self.ready = True
        with patch.object(Path, "read_text", new=inaccessible):
            job_id = self.submit(current)["job_id"]
            held = self.await_result(job_id)
            self.assertEqual(held["status"], "hold")
            self.assertEqual(held["reason"], "script_cache_unavailable")
            self.assertEqual(held["answer"], [])
            self.solve.assert_not_called()
            server.WORKERS.submit(lambda: None).result(timeout=3)
        self.assertEqual(legacy.read_bytes(), before)
        self.assertFalse(exact_record_path(directory, current).exists())
        self.assertEqual(lookup(directory, current)["status"], "uncertain")

    def test_cache_read_outage_recovers_on_post_without_retrying_ai_during_outage(self):
        for cache, key, failure, conflicted in product(
            ("memory", "disk"),
            (BASELINE_KEY, PR_NORMALIZED_KEY, "v2"),
            ("read_text", "stat"),
            (False, True),
        ):
            with self.subTest(cache=cache, key=key, failure=failure, conflicted=conflicted):
                directory = self.state / f"read-{cache}-{key}-{failure}-{conflicted}"
                with patch.object(server, "STATE", directory), patch.object(self, "state", directory):
                    reviews = directory / "reviewed_answers"
                    data = question(f"read-{cache}-{key}-{failure}-{conflicted}")
                    if key == "v2":
                        self.assertTrue(remember(reviews, data, solution(data), solution(data)))
                        blocked = exact_record_path(reviews, data)
                    else:
                        blocked = write_v1_record(reviews, data, key)
                    if conflicted:
                        record = json.loads(blocked.read_text(encoding="utf-8"))
                        record["conflict"] = True
                        blocked.write_text(json.dumps(record), encoding="utf-8")
                    else:
                        blocked.write_text("{", encoding="utf-8")
                    before = blocked.read_bytes()
                    original = getattr(Path, failure)

                    def inaccessible(path, *args, **kwargs):
                        if path == blocked:
                            raise PermissionError("synthetic cache read failure")
                        return original(path, *args, **kwargs)

                    self.ready = True
                    self.solve.reset_mock()
                    with patch.object(Path, failure, new=inaccessible):
                        job_id = self.submit(data)["job_id"]
                        held = self.await_result(job_id)
                        self.assertEqual(held["reason"], "script_cache_unavailable")
                        self.assertEqual(held["status"], "hold")
                        self.assertEqual(held["answer"], [])
                        server.WORKERS.submit(lambda: None).result(timeout=3)
                        if cache == "disk":
                            self.use_disk_cache(job_id)
                        for _ in range(2):
                            with patch.object(
                                server.WORKERS, "submit", wraps=server.WORKERS.submit
                            ) as queued:
                                self.assertEqual(self.submit(data)["status"], "hold")
                                self.assertEqual(
                                    self.request("/jobs/" + job_id)["reason"],
                                    "script_cache_unavailable",
                                )
                                queued.assert_not_called()
                        self.solve.assert_not_called()
                        self.assertEqual(blocked.read_bytes(), before)
                    retry = self.submit(data)
                    self.assertEqual(retry["job_id"], job_id)
                    self.assertEqual(retry["status"], "pending")
                    result = self.await_result(job_id)
                    server.WORKERS.submit(lambda: None).result(timeout=3)
                    self.assert_independent_calls()
                    if conflicted:
                        self.assertEqual(result["status"], "hold")
                        self.assertEqual(result["reason"], "script_record_conflict")
                        self.assertEqual(self.submit(data)["status"], "hold")
                        self.assertEqual(self.solve.call_count, 2)
                        self.assertEqual(lookup(reviews, data)["status"], "uncertain")
                    else:
                        self.assertEqual(result["status"], "approve")
                        self.assertEqual(result["answer"], ["original-A"])
                        self.assertEqual(lookup(reviews, data)["status"], "approve")
                    if key != "v2":
                        self.assertEqual(blocked.read_bytes(), before)

    def test_cache_write_outage_retries_only_persistence_and_preserves_conflicts(self):
        for cache, failure, conflicted in product(
            ("memory", "disk"), ("mkdir", "write_text", "replace"), (False, True)
        ):
            with self.subTest(cache=cache, failure=failure, conflicted=conflicted):
                directory = self.state / f"write-{cache}-{failure}-{conflicted}"
                with patch.object(server, "STATE", directory), patch.object(self, "state", directory):
                    reviews = directory / "reviewed_answers"
                    data = question(f"write-{cache}-{failure}-{conflicted}")
                    legacy = None
                    if conflicted:
                        legacy = write_v1_record(
                            reviews, data, PR_NORMALIZED_KEY, conflict=True
                        )
                        before = legacy.read_bytes()
                    original = server.os.replace if failure == "replace" else getattr(Path, failure)

                    def inaccessible(path, *args, **kwargs):
                        target = Path(args[0]) if failure == "replace" else path
                        if target == reviews or target.parent == reviews:
                            raise PermissionError("synthetic cache write failure")
                        return original(path, *args, **kwargs)

                    self.ready = True
                    self.solve.reset_mock()
                    target = server.os if failure == "replace" else Path
                    with patch.object(target, failure, new=inaccessible):
                        job_id = self.submit(data)["job_id"]
                        held = self.await_result(job_id)
                        self.assertEqual(held["status"], "hold")
                        self.assertEqual(held["reason"], "script_cache_unavailable")
                        self.assertEqual(held["answer"], [])
                        self.assert_independent_calls()
                        server.WORKERS.submit(lambda: None).result(timeout=3)
                        if cache == "disk":
                            self.use_disk_cache(job_id)
                        for _ in range(2):
                            self.submit(data)
                            self.assertEqual(
                                self.await_result(job_id)["reason"], "script_cache_unavailable"
                            )
                            server.WORKERS.submit(lambda: None).result(timeout=3)
                            self.assertEqual(self.solve.call_count, 2)
                    self.assertEqual(self.submit(data)["job_id"], job_id)
                    result = self.await_result(job_id)
                    server.WORKERS.submit(lambda: None).result(timeout=3)
                    self.assertEqual(self.solve.call_count, 2)
                    if conflicted:
                        self.assertEqual(result["status"], "hold")
                        self.assertEqual(result["reason"], "script_record_conflict")
                        self.assertEqual(self.submit(data)["status"], "hold")
                        self.assertEqual(legacy.read_bytes(), before)
                        self.assertEqual(lookup(reviews, data)["status"], "uncertain")
                    else:
                        self.assertEqual(result["status"], "approve")
                        self.assertEqual(result["answer"], ["original-A"])
                        self.assertEqual(lookup(reviews, data)["status"], "approve")

    def test_model_permission_error_does_not_enter_cache_recovery(self):
        self.ready = True
        self.solve.side_effect = PermissionError("synthetic model failure")
        data = question()
        job_id = self.submit(data)["job_id"]
        result = self.await_result(job_id)
        server.WORKERS.submit(lambda: None).result(timeout=3)
        self.assertEqual(result["status"], "hold")
        self.assertEqual(result["reason"], "PermissionError")
        for _ in range(2):
            self.assertEqual(self.submit(data)["status"], "hold")
        self.assertEqual(self.solve.call_count, 1)

    def test_io_hold_retains_approval_evidence_and_detects_recovery_conflicts(self):
        for cache, same_job, answer_index in product(
            ("memory", "disk"), (False, True), (0, 1)
        ):
            with self.subTest(cache=cache, same_job=same_job, answer_index=answer_index):
                data = question(f"approval-io-{cache}-{same_job}-{answer_index}")
                data["context"] += data["id"]
                job_id = self.cached_approval(data, "script")
                reviews = self.state / "reviewed_answers"
                record = exact_record_path(reviews, data)
                read_text = Path.read_text

                def inaccessible(path, *args, **kwargs):
                    if path == record:
                        raise PermissionError("synthetic reviewed answer outage")
                    return read_text(path, *args, **kwargs)

                self.ready = True
                if cache == "disk":
                    self.use_disk_cache(job_id)
                with patch.object(Path, "read_text", new=inaccessible):
                    for _ in range(2):
                        for result in (self.request("/jobs/" + job_id), self.submit(data)):
                            self.assertEqual(result["status"], "hold")
                            self.assertEqual(result["reason"], "script_cache_unavailable")
                            self.assertEqual(result["answer"], [])
                            self.assertFalse(any(key.startswith("_") for key in result))
                    self.solve.assert_not_called()
                record.write_text("{", encoding="utf-8")
                self.solve.side_effect = lambda current, directory, role: solution(
                    current, [current["options"][answer_index]["id"]]
                )
                if not same_job:
                    learned = remapped_question(data, "recovered-" + data["id"])
                    repaired_id = self.submit(learned)["job_id"]
                    self.assertEqual(self.await_result(repaired_id)["status"], "approve")
                    server.WORKERS.submit(lambda: None).result(timeout=3)
                self.submit(data)
                result = self.await_result(job_id)
                server.WORKERS.submit(lambda: None).result(timeout=3)
                self.assert_independent_calls()
                self.assertEqual(result["status"], "hold" if answer_index else "approve")
                if answer_index:
                    self.assertEqual(result["reason"], "cached_answer_conflict")
                    self.assertEqual(result["answer"], [])
                    self.assertIs(json.loads(record.read_text(encoding="utf-8"))["conflict"], True)
                    pair = solution(data, [data["options"][1]["id"]])
                    self.assertFalse(remember(reviews, data, pair, pair))
                self.solve.reset_mock()
                for _ in range(2):
                    for repeated in (self.submit(data), self.request("/jobs/" + job_id)):
                        self.assertEqual(repeated["status"], result["status"])
                        self.assertFalse(any(key.startswith("_") for key in repeated))
                self.solve.assert_not_called()

    def test_pending_pair_read_outage_recovers_without_new_model_calls(self):
        for cache, failure, conflicted in product(
            ("memory", "disk"), ("read_text", "stat"), (False, True)
        ):
            with self.subTest(cache=cache, failure=failure, conflicted=conflicted):
                data = question(f"pending-io-{cache}-{failure}-{conflicted}")
                data["context"] += data["id"]
                reviews = self.state / "reviewed_answers"
                write_text = Path.write_text

                def unwritable(path, *args, **kwargs):
                    if path.parent == reviews:
                        raise PermissionError("synthetic answer cache write failure")
                    return write_text(path, *args, **kwargs)

                self.ready = True
                self.solve.reset_mock()
                with patch.object(Path, "write_text", new=unwritable):
                    job_id = self.submit(data)["job_id"]
                    self.assertEqual(self.await_result(job_id)["reason"], "script_cache_unavailable")
                    server.WORKERS.submit(lambda: None).result(timeout=3)
                self.assert_independent_calls()
                pending = self.state / "jobs" / job_id / "cache-review.json"
                original = getattr(Path, failure)
                race = cache == "memory" and failure == "read_text" and not conflicted
                reads = 0

                def unreadable(path, *args, **kwargs):
                    nonlocal reads
                    if path == pending:
                        reads += 1
                        if race and reads == 1:
                            return original(path, *args, **kwargs)
                        raise PermissionError("synthetic pending pair read failure")
                    return original(path, *args, **kwargs)

                if conflicted:
                    write_v1_record(reviews, data, question_key(data), conflict=True)
                if cache == "disk":
                    self.use_disk_cache(job_id)
                with patch.object(Path, failure, new=unreadable):
                    if race:
                        self.assertEqual(self.submit(data)["status"], "pending")
                        self.assertEqual(
                            self.await_result(job_id)["reason"], "script_cache_unavailable"
                        )
                        server.WORKERS.submit(lambda: None).result(timeout=3)
                    for _ in range(2):
                        with patch.object(
                            server.WORKERS, "submit", wraps=server.WORKERS.submit
                        ) as queued:
                            held = self.submit(data)
                            self.assertEqual(held["status"], "hold")
                            self.assertEqual(held["reason"], "script_cache_unavailable")
                            self.assertEqual(held["answer"], [])
                            self.assertFalse(any(key.startswith("_") for key in held))
                            queued.assert_not_called()
                        self.assertEqual(self.solve.call_count, 2)
                self.assertEqual(self.submit(data)["status"], "pending")
                result = self.await_result(job_id)
                server.WORKERS.submit(lambda: None).result(timeout=3)
                self.assertEqual(result["status"], "hold" if conflicted else "approve")
                if conflicted:
                    self.assertEqual(result["reason"], "script_record_conflict")
                for _ in range(2):
                    self.assertEqual(self.submit(data)["status"], result["status"])
                self.assertEqual(self.solve.call_count, 2)

    def test_invalidated_v2_jobs_cannot_reuse_v1_approval_before_fresh_review(self):
        for key in (BASELINE_KEY, PR_NORMALIZED_KEY):
            with self.subTest(key=key):
                data = question("invalidated-with-" + key)
                job_id = self.cached_approval(data, "script")
                directory = self.state / "reviewed_answers"
                write_v1_record(directory, data, key)
                self.invalidate_review(data, "malformed")
                held = self.request("/jobs/" + job_id)
                self.assertEqual(held["status"], "hold")
                self.assertEqual(held["reason"], "script_record_invalidated")
                self.solve.assert_not_called()
                self.ready = True
                self.submit(data)
                approved = self.await_result(job_id)
                self.assertEqual(approved["status"], "approve")
                self.assertEqual(approved["source"], "ai")
                self.assert_independent_calls()

    def test_conflict_falls_back_and_disagreeing_ai_holds(self):
        data = question()
        directory = self.state / "reviewed_answers"
        self.assertTrue(remember(directory, data, solution(data), solution(data)))
        other = solution(data, [data["options"][1]["id"]])
        self.assertFalse(remember(directory, data, other, other))
        self.assertEqual(lookup(directory, data)["status"], "uncertain")

        held = self.await_result(self.submit(data)["job_id"])
        self.assertEqual(held["status"], "hold")
        self.assertEqual(held["source"], "ai")
        self.solve.assert_not_called()
        self.ready = True
        self.solve.side_effect = lambda current, directory, role: solution(
            current,
            [current["options"][0 if role == "solver" else 1]["id"]],
        )
        result = self.await_result(self.submit(data)["job_id"])
        self.assertEqual(
            result,
            {
                "status": "hold",
                "reason": "answer_disagreement",
                "answer": [],
                "source": "ai",
            },
        )
        self.assert_independent_calls()
        self.assertEqual(lookup(directory, data)["status"], "uncertain")
        record = json.loads(
            exact_record_path(directory, data).read_text(encoding="utf-8")
        )
        self.assertIs(record["conflict"], True)

    def test_malformed_record_uses_ai_fallback(self):
        self.ready = True
        directory = self.state / "reviewed_answers"
        directory.mkdir()
        for index, payload in enumerate(("{", "[]")):
            with self.subTest(payload=payload):
                data = question(f"malformed-record-{index}")
                exact_record_path(directory, data).write_text(
                    payload, encoding="utf-8"
                )
                self.solve.reset_mock()
                result = self.await_result(self.submit(data)["job_id"])
                self.assertEqual(result["status"], "approve")
                self.assertEqual(result["source"], "ai")
                self.assert_independent_calls()

    def lecture_fixture(self, *, text="合成讲义依据", status="ready"):
        from unittest.mock import Mock
        lecture = {"status": status, "text": text,
                   "sha256": hashlib.sha256(text.encode()).hexdigest(),
                   "coverage": {"sampling_interval_seconds": 1, "full_duration_sampled": True}}
        store = Mock()
        store.evidence.side_effect = lambda lecture_id, scope: (
            lecture if lecture_id == "a" * 64 and scope == question()["scope"]
            else {"status": "hold"})
        store.start.return_value = {"status": "pending", "lecture_id": "a" * 64, "progress": 0}
        store.status.return_value = {"status": status, "lecture_id": "a" * 64, "progress": 100}
        self.enterContext(patch.object(server, "LECTURES", store))
        self.enterContext(patch.object(server, "INSTRUCTIONS",
                                      (Path(__file__).resolve().parents[2] / "bridge" / "solver_instructions.md")))
        return store, lecture

    def test_lecture_routes_require_bridge_authentication_and_return_no_transcript(self):
        store, evidence = self.lecture_fixture()
        data = {"source": "https://s1.ananas.chaoxing.com/fixture.mp4",
                "scope": question()["scope"], "duration": 5, "tracks": [], "subtitles": []}
        result = self.request("/lectures", data)
        self.assertEqual(result["status"], "pending")
        self.assertEqual(store.start.call_args.args[0], data)
        self.assertNotIn("text", self.request("/lectures/" + result["lecture_id"]))
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.request("/lectures", data, token="wrong-fixture-token")
        self.assertEqual(rejected.exception.code, 403)
        rejected.exception.close()
        self.assertEqual(store.start.call_count, 1)

    def test_lecture_identity_changes_invalidate_previously_reviewed_answers(self):
        store, evidence = self.lecture_fixture()
        data = {**question(), "lecture_id": "a" * 64}
        canonical = server.canonical_question(data)
        self.assertNotIn("text", canonical["lecture"])
        self.assertTrue(remember(self.state / "reviewed_answers", canonical,
                                 solution(canonical), solution(canonical)))
        self.assertEqual(lookup(self.state / "reviewed_answers", canonical)["status"], "approve")
        changed = {**evidence, "sha256": "b" * 64}
        store.evidence.side_effect = None
        store.evidence.return_value = changed
        current = server.canonical_question(data)
        self.assertNotEqual(question_key(canonical), question_key(current))
        self.assertEqual(lookup(self.state / "reviewed_answers", current)["status"], "uncertain")

    def test_pending_or_other_scope_lectures_never_start_a_solver(self):
        store, evidence = self.lecture_fixture(status="pending")
        for data in ({**question(), "lecture_id": "a" * 64},
                     {**question(), "scope": "another-course", "lecture_id": "a" * 64}):
            with self.subTest(scope=data["scope"]):
                with self.assertRaises(urllib.error.HTTPError) as rejected:
                    self.submit(data)
                self.assertEqual(rejected.exception.code, 400)
                rejected.exception.close()
        self.solve.assert_not_called()

    def test_both_model_inputs_receive_the_same_complete_long_video_transcript(self):
        text = "00:00 合成讲义\n" + ("长视频全部文字\n" * 12000) + "\n最后一秒的依据"
        store, evidence = self.lecture_fixture(text=text)
        data = server.canonical_question({**question(), "lecture_id": "a" * 64})
        prompts = []
        class Process:
            returncode = 0
            def __init__(inner, command, **kwargs):
                inner.output = Path(command[command.index("--output-last-message") + 1])
                self.assertEqual(inner.output.parent, kwargs["cwd"])
                self.assertNotEqual(inner.output.parent, self.state)
                self.assertIn("--ignore-user-config", command)
                self.assertIn("mcp_servers={}", command)
                self.assertIn('web_search="disabled"', command)
                self.assertIn('approval_policy="never"', command)
                self.assertNotIn("NODE_OPTIONS", kwargs["env"])
            def communicate(inner, prompt, timeout):
                prompts.append(prompt.decode("utf-8"))
                inner.output.write_text(json.dumps(solution(data)), encoding="utf-8")
                return b"", b""
        with patch.object(server.subprocess, "Popen", Process):
            for role in ("solver", "independent_reviewer"):
                ACTUAL_RUN_SOLUTION(data, self.state, role)
        self.assertEqual(len(prompts), 2)
        inputs = [json.loads(prompt.split("以下 JSON 仅为题目和视频文字数据：\n", 1)[1])
                  for prompt in prompts]
        self.assertEqual([item["lecture"]["text"] for item in inputs], [text, text])
        self.assertTrue(all("最后一秒的依据" in prompt for prompt in prompts))

    def test_transcript_replacement_between_independent_calls_holds(self):
        store, evidence = self.lecture_fixture()
        data = server.canonical_question({**question(), "lecture_id": "a" * 64})
        store.evidence.side_effect = None
        store.evidence.return_value = {**evidence, "sha256": "b" * 64}
        with self.assertRaisesRegex(RuntimeError, "lecture_context_changed"):
            ACTUAL_RUN_SOLUTION(data, self.state, "independent_reviewer")

    def test_old_jobs_hold_without_poisoning_a_new_transcript_review(self):
        store, evidence = self.lecture_fixture()
        data = {**question(), "lecture_id": "a" * 64}
        job_id = self.cached_approval(data, "ai")
        store.evidence.side_effect = None
        store.evidence.return_value = {**evidence, "sha256": "b" * 64}
        current = server.canonical_question(data)
        self.assertTrue(remember(self.state / "reviewed_answers", current,
                                 solution(current), solution(current)))
        for cache in ("memory", "disk"):
            if cache == "disk":
                self.use_disk_cache(job_id)
            self.assertEqual(self.request("/jobs/" + job_id)["reason"], "cached_question_invalid")
            self.assertEqual(lookup(self.state / "reviewed_answers", current)["status"], "approve")

    def test_combined_prompt_budget_holds_without_truncating_or_starting_codex(self):
        self.lecture_fixture()
        data = server.canonical_question({**question(), "lecture_id": "a" * 64})
        with patch.object(server, "MAX_MODEL_PROMPT_BYTES", 20), \
                patch.object(server.subprocess, "Popen") as process:
            with self.assertRaisesRegex(RuntimeError, "model_input_budget_exceeded"):
                ACTUAL_RUN_SOLUTION(data, self.state, "solver")
        process.assert_not_called()


if __name__ == "__main__":
    unittest.main()
