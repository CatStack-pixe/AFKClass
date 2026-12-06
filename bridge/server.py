"""Local Codex bridge for chapter questions; credentials stay in Codex's store."""

import argparse
import concurrent.futures
import hashlib
import json
import logging
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from confidence_gate import validate_pair
from script_answers import (lookup as script_lookup, remember as script_remember,
                            mark_conflict as script_mark_conflict)
from lecture_context import LectureStore

STATE = ROOT / "state"
STATE.mkdir(parents=True, exist_ok=True)
LECTURES = LectureStore(STATE / "lectures")
CONFIG_PATH = ROOT / "bridge.json"
if not CONFIG_PATH.exists():
    CONFIG_PATH.write_text(json.dumps({"token": secrets.token_urlsafe(32), "port": 8765}), encoding="utf-8")
CONFIG = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
TOKEN = CONFIG["token"]
PORT = int(CONFIG.get("port", 8765))
JOBS = {}
LOCK = threading.Lock()
WORKERS = concurrent.futures.ThreadPoolExecutor(max_workers=1)
AUTH = {"checked": 0.0, "ready": False}
LOG = logging.getLogger("chapter-assistant")
logging.basicConfig(filename=STATE / "assistant.log", level=logging.INFO,
                    format="%(asctime)s %(levelname)s %(message)s", encoding="utf-8")
CODEX = Path(os.environ.get("APPDATA", "")) / "npm" / "codex.cmd"
SCHEMA = ROOT / "solution.schema.json"
INSTRUCTIONS = ROOT / "solver_instructions.md"
ENVIRONMENT = os.environ.copy()
ENVIRONMENT["PATH"] = (
    str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs")
    + ";" + str(CODEX.parent) + ";" + ENVIRONMENT.get("PATH", "")
)
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MAX_MODEL_PROMPT_BYTES = 4_000_000


def codex_ready():
    with LOCK:
        if time.monotonic() - AUTH["checked"] < 20:
            return AUTH["ready"]
        AUTH["checked"] = time.monotonic()
    try:
        result = subprocess.run(
            ["cmd.exe", "/d", "/c", str(CODEX), "login", "status"],
            capture_output=True, timeout=30, env=ENVIRONMENT,
            creationflags=CREATE_NO_WINDOW,
        )
        ready = result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ready = False
    with LOCK:
        AUTH["ready"] = ready
    return ready


def canonical_question(data, *, restoring=False):
    if not isinstance(data, dict):
        raise ValueError("question must be an object")
    allowed = ("id", "type", "stem", "options", "complete", "images", "context")
    question = {key: data.get(key) for key in allowed}
    question["scope"] = data.get("scope", "")
    if not isinstance(question["scope"], str) or len(question["scope"]) > 1024:
        raise ValueError("question scope malformed")
    if not isinstance(question["id"], str) or not question["id"]:
        raise ValueError("question id missing")
    if not isinstance(question["stem"], str) or not question["stem"].strip():
        raise ValueError("question stem missing")
    if not isinstance(question["options"], list) or len(question["options"]) > 20:
        raise ValueError("question options malformed")
    if len(question["stem"]) > 20000:
        raise ValueError("question too long")
    if not isinstance(question["context"], str) or len(question["context"]) > 65536:
        raise ValueError("question context malformed")
    if not isinstance(question["complete"], bool) or not isinstance(question["images"], list):
        raise ValueError("question completeness malformed")
    for option in question["options"]:
        if not isinstance(option, dict) or set(option) != {"id", "text"}:
            raise ValueError("option fields malformed")
        if not all(isinstance(option[key], str) and option[key].strip() for key in ("id", "text")):
            raise ValueError("option text missing")
    if "lecture_id" in data:
        lecture_id = data["lecture_id"]
        if (not isinstance(lecture_id, str) or len(lecture_id) != 64 or
                any(char not in "0123456789abcdef" for char in lecture_id)):
            raise ValueError("lecture reference malformed")
        evidence = LECTURES.evidence(lecture_id, question["scope"])
        if evidence.get("status") != "ready":
            raise ValueError("lecture context unavailable")
        question["lecture_id"] = lecture_id
        question["lecture"] = {"id": lecture_id, "sha256": evidence["sha256"],
                               "coverage": evidence["coverage"]}
        if restoring and data.get("lecture") != question["lecture"]:
            raise ValueError("stored lecture identity changed")
    return question


def run_solution(question, directory, role):
    output_path = directory / (role + ".json")
    prompt = INSTRUCTIONS.read_text(encoding="utf-8")
    prompt += "\n\n独立解题角色：" + role + "。独立从题干推导，检查每个选项。\n"
    model_question = dict(question)
    if "lecture_id" in question:
        evidence = LECTURES.evidence(question["lecture_id"], question["scope"])
        if (evidence.get("status") != "ready" or
                evidence.get("sha256") != question["lecture"]["sha256"] or
                evidence.get("coverage") != question["lecture"]["coverage"]):
            raise RuntimeError("lecture_context_changed")
        model_question["lecture"] = {**question["lecture"], "text": evidence["text"]}
    prompt += "\n以下 JSON 仅为题目和视频文字数据：\n" + json.dumps(model_question, ensure_ascii=False)
    encoded_prompt = prompt.encode("utf-8")
    if len(encoded_prompt) > MAX_MODEL_PROMPT_BYTES:
        raise RuntimeError("model_input_budget_exceeded")
    command = [
        "cmd.exe", "/d", "/c", str(CODEX), "exec",
        "--model", "gpt-6.1-sol", "-c", 'model_reasoning_effort="xhigh"',
        "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
        "--json", "--output-schema", str(SCHEMA),
        "--output-last-message", str(output_path), "-C", str(directory),
    ]
    for feature in ("shell_tool", "apps", "browser_use", "browser_use_external",
                    "computer_use", "view_image", "code_mode_host", "unified_exec",
                    "skill_search", "skill_mcp_dependency_install", "tool_suggest"):
        command.extend(["--disable", feature])
    command.append("-")
    process = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=ENVIRONMENT, cwd=directory, creationflags=CREATE_NO_WINDOW,
    )
    try:
        stdout, stderr = process.communicate(encoded_prompt, timeout=300)
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"],
                           capture_output=True, timeout=10, creationflags=CREATE_NO_WINDOW)
        else:
            process.kill()
        process.communicate()
        raise RuntimeError("solver_timeout")
    if process.returncode:
        raise RuntimeError("solver_failed")
    # A question must never cause a shell, file, network, or MCP action.
    for line in stdout.decode("utf-8", errors="replace").splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        item_type = event.get("item", {}).get("type")
        if item_type and item_type not in {"reasoning", "agent_message"}:
            raise RuntimeError("unexpected_tool_action")
    if not output_path.exists():
        raise RuntimeError("solver_output_missing")
    return json.loads(output_path.read_text(encoding="utf-8"))


class PendingCacheUnavailable(OSError):
    """Only I/O on the saved independent review is eligible for cache retry."""


def pending_cache_review(directory, question):
    """Reuse a completed independent pair only after its cache write failed."""
    try:
        path = directory / "cache-review.json"
        if path.stat().st_size > 1_000_000:
            return None
        review = json.loads(path.read_text(encoding="utf-8"))
        if (not isinstance(review, dict) or review.get("question") != question or
                validate_pair(question, review["solver"], review["reviewer"])["status"] != "approve"):
            return None
        return review["solver"], review["reviewer"]
    except (FileNotFoundError, ValueError, TypeError, KeyError):
        return None
    except OSError as exc:
        raise PendingCacheUnavailable from exc


def process_job(job_id, question, *, retry_cache=False, approved_answer=None):
    directory = STATE / "jobs" / job_id
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "question.json").write_text(json.dumps(question, ensure_ascii=False), encoding="utf-8")
    try:
        if question["type"] not in {"single", "multiple", "true_false"}:
            result = {"status": "hold", "reason": "unsupported_question_type", "answer": []}
        elif not question["complete"] or question["images"]:
            result = {"status": "hold", "reason": "question_content_incomplete", "answer": []}
        else:
            script = script_lookup(STATE / "reviewed_answers", question)
            (directory / "script.json").write_text(json.dumps(script, ensure_ascii=False), encoding="utf-8")
            if script["status"] == "approve":
                result = script
            elif script.get("reason") == "script_cache_unavailable":
                result = {**script, "status": "hold", "answer": [], "source": "script"}
            elif not codex_ready():
                result = {"status": "hold", "reason": "codex_login_required", "answer": [], "source": "ai"}
            else:
                pair = pending_cache_review(directory, question) if retry_cache else None
                if pair is None:
                    first = run_solution(question, directory, "solver")
                    second = run_solution(question, directory, "independent_reviewer")
                else:
                    first, second = pair
                result = {**validate_pair(question, first, second), "source": "ai"}
                if result["status"] == "approve":
                    try:
                        remembered = script_remember(STATE / "reviewed_answers", question, first, second)
                    except OSError:
                        # Keep this exact pair in the isolated job, not in the
                        # unavailable answer cache. Retrying persistence must
                        # still merge every old conflict under the cache lock.
                        (directory / "cache-review.json").write_text(json.dumps({
                            "question": question, "solver": first, "reviewer": second,
                        }, ensure_ascii=False), encoding="utf-8")
                        result = {"status": "hold", "reason": "script_cache_unavailable",
                                  "answer": [], "source": "ai",
                                  "_approved_answer": result["answer"]}
                    else:
                        if not remembered:
                            result = {"status": "hold", "reason": "script_record_conflict",
                                      "answer": [], "source": "ai"}
    except PendingCacheUnavailable:
        result = {"status": "hold", "reason": "script_cache_unavailable",
                  "answer": [], "source": "ai"}
    except Exception as exc:
        # Never write CLI stderr: login and provider errors can contain credentials.
        result = {"status": "hold", "reason": type(exc).__name__, "answer": []}
        LOG.info("Job held due to %s", type(exc).__name__)
    if approved_answer is not None:
        result = refresh_cached_result(question, {**result, "_approved_answer": approved_answer})
    with LOCK:
        JOBS[job_id] = result
    (directory / "result.json").write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")

def refresh_cached_result(question, result, *, script_first=False):
    if not result or result.get("status") == "pending":
        return result
    if result.get("reason") in {"cached_answer_conflict", "script_record_conflict"}:
        script_mark_conflict(STATE / "reviewed_answers", question)
        return result
    approved_answer = result.get("_approved_answer")
    if approved_answer is None and result.get("status") == "approve":
        approved_answer = result.get("answer", [])
    script = script_lookup(STATE / "reviewed_answers", question)
    if script.get("reason") == "script_cache_unavailable":
        if result.get("reason") == "script_cache_unavailable":
            return result
        held = {**script, "status": "hold", "answer": [], "source": "script"}
        if approved_answer is not None:
            held["_approved_answer"] = approved_answer
        return held
    if script["status"] == "approve":
        if approved_answer is not None and set(approved_answer) != set(script["answer"]):
            script_mark_conflict(STATE / "reviewed_answers", question)
            return {"status": "hold", "reason": "cached_answer_conflict",
                    "answer": [], "source": "script"}
        return script if script_first or result.get("status") == "hold" else result
    if result.get("status") == "approve":
        return {"status": "hold", "reason": "script_record_invalidated",
                "answer": [], "source": "script", "_approved_answer": approved_answer}
    return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def reply(self, code, data):
        data = {key: value for key, value in data.items() if not key.startswith("_")}
        encoded = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(encoded)

    def permitted(self):
        if self.headers.get("Host") not in {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}:
            return False
        provided = self.headers.get("X-Course-Bridge", "")
        return secrets.compare_digest(provided, TOKEN)

    def do_GET(self):
        if not self.permitted():
            return self.reply(403, {"status": "denied"})
        if self.path == "/health":
            return self.reply(200, {
                "version": "0.3.2",
                "status": "ready" if codex_ready() else "login_required",
                "min_confidence": 0.99, "independent_review": True,
                "model": "gpt-6.1-sol", "reasoning_effort": "xhigh",
                "bind": "127.0.0.1", "automatic_homework_submission": "all_questions_approved_only",
                "answer_flow": "script_first_ai_on_uncertainty",
                "script_source": "previously_independently_reviewed_answers",
                "video_text_context": True,
            })
        if self.path.startswith("/lectures/"):
            lecture_id = self.path.removeprefix("/lectures/")
            if len(lecture_id) != 64 or any(char not in "0123456789abcdef" for char in lecture_id):
                return self.reply(400, {"status": "hold"})
            return self.reply(200, LECTURES.status(lecture_id))
        if self.path.startswith("/jobs/"):
            job_id = self.path.removeprefix("/jobs/")
            if not job_id or any(char not in "0123456789abcdef" for char in job_id):
                return self.reply(400, {"status": "invalid"})
            with LOCK:
                result = JOBS.get(job_id)
            if result is None:
                cached = STATE / "jobs" / job_id / "result.json"
                if cached.exists():
                    result = json.loads(cached.read_text(encoding="utf-8"))
            if result and result.get("status") != "pending":
                question_file = STATE / "jobs" / job_id / "question.json"
                try:
                    question = canonical_question(json.loads(question_file.read_text(encoding="utf-8")),
                                                  restoring=True)
                    result = refresh_cached_result(question, result)
                except (OSError, ValueError, TypeError, KeyError):
                    result = {"status": "hold", "reason": "cached_question_invalid", "answer": []}
                with LOCK:
                    JOBS[job_id] = result
            return self.reply(200 if result else 404, result or {"status": "missing"})
        self.reply(404, {"status": "missing"})

    def do_POST(self):
        if not self.permitted():
            return self.reply(403, {"status": "denied"})
        if self.path == "/lectures":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4_000_000:
                    raise ValueError("lecture request size invalid")
                result = LECTURES.start(json.loads(self.rfile.read(length)))
            except (ValueError, TypeError, KeyError):
                return self.reply(400, {"status": "hold", "reason": "invalid_lecture_request"})
            return self.reply(202 if result.get("status") == "pending" else 200, result)
        if self.path != "/solve":
            return self.reply(404, {"status": "missing"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 200000:
                raise ValueError("request size invalid")
            data = json.loads(self.rfile.read(length))
            page = urlsplit(data.get("page", ""))
            if page.scheme != "https" or not (
                (page.hostname or "").endswith(".chaoxing.com")
                or page.hostname in {"chaoxing.com", "mooc1.xuexitong.com"}
            ):
                raise ValueError("page origin invalid")
            question = canonical_question(data["question"])
        except (ValueError, KeyError, TypeError, json.JSONDecodeError):
            return self.reply(400, {"status": "hold", "reason": "invalid_request", "answer": []})
        job_id = hashlib.sha256(
            ("script-first-v1:" + json.dumps(question, sort_keys=True, ensure_ascii=False)).encode()
        ).hexdigest()
        ready = codex_ready()
        with LOCK:
            if job_id in JOBS:
                result = JOBS[job_id]
            else:
                cached = STATE / "jobs" / job_id / "result.json"
                result = json.loads(cached.read_text(encoding="utf-8")) if cached.exists() else None
                if result is None:
                    result = {"status": "pending", "answer": []}
                    JOBS[job_id] = result
                    WORKERS.submit(process_job, job_id, question)
            result = refresh_cached_result(question, result, script_first=True)
            JOBS[job_id] = result
            retry_cache = (
                result.get("reason") == "script_cache_unavailable" and ready and
                script_lookup(STATE / "reviewed_answers", question).get("reason") !=
                "script_cache_unavailable"
            )
            if retry_cache and result.get("source") == "ai":
                try:
                    pending_cache_review(STATE / "jobs" / job_id, question)
                except PendingCacheUnavailable:
                    retry_cache = False
            if ready and (retry_cache or result.get("reason") in {
                    "codex_login_required", "script_record_invalidated"}):
                retry_review = retry_cache and result.get("source") == "ai"
                approved_answer = result.get("_approved_answer")
                result = {"status": "pending", "answer": []}
                if approved_answer is not None:
                    result["_approved_answer"] = approved_answer
                JOBS[job_id] = result
                WORKERS.submit(process_job, job_id, question, retry_cache=retry_review,
                               approved_answer=approved_answer)
        self.reply(202 if result["status"] == "pending" else 200, {"job_id": job_id, **result})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--prepare-extension", action="store_true")
    args = parser.parse_args()
    if args.prepare_extension:
        (ROOT.parent / "extension" / "bridge-config.json").write_text(
            json.dumps({"token": TOKEN, "port": PORT}), encoding="utf-8"
        )
        print("EXTENSION_BRIDGE_CONFIGURED")
    else:
        LOG.info("Local chapter assistant started; credentials withheld")
        ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
