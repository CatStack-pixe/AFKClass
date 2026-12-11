"""Local Codex bridge for chapter questions; credentials stay in Codex's store."""

import argparse
import concurrent.futures
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from confidence_gate import validate_pair
from script_answers import (lookup as script_lookup, remember as script_remember,
                            mark_conflict as script_mark_conflict)
from lecture_context import LectureStore
from storage import atomic_json, prune_archives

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
AUTH_LOCK = threading.Lock()
AUTH_WORKER = concurrent.futures.ThreadPoolExecutor(max_workers=1)
AUTH = {"checked": float("-inf"), "ready": None, "probe": None}
LOG = logging.getLogger("chapter-assistant")
logging.basicConfig(
    handlers=[RotatingFileHandler(STATE / "assistant.log", maxBytes=2 * 1024**2,
                                  backupCount=2, encoding="utf-8", delay=True)],
    level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
)
CODEX = Path(os.environ.get("APPDATA", "")) / "npm" / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
SCHEMA = ROOT / "solution.schema.json"
INSTRUCTIONS = ROOT / "solver_instructions.md"
SOLVER_ENV_KEYS = {
    "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "SYSTEMROOT", "SYSTEMDRIVE",
    "WINDIR", "COMSPEC", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP",
    "PATH", "PATHEXT", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY",
    "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
}
ENVIRONMENT = {key: value for key, value in os.environ.items() if key.upper() in SOLVER_ENV_KEYS}
ENVIRONMENT["PATH"] = (
    os.pathsep.join((str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs"),
                     str(Path(os.environ.get("APPDATA", "")) / "npm"), ENVIRONMENT.get("PATH", "")))
)
NODE = shutil.which("node.exe", path=ENVIRONMENT["PATH"]) or "node.exe"
SYSTEM_CODEX_CONFIG = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "OpenAI" / "Codex" / "config.toml"
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MAX_MODEL_PROMPT_BYTES = 4_000_000
MAX_PENDING_JOBS = 3
MAX_RECENT_JOBS = 256
MAX_JOB_ARCHIVES = 1024
JOB_ARCHIVE_AGE = 14 * 24 * 3600
JOB_ID = re.compile(r"[0-9a-f]{64}\Z")
RETRY_ON_SOLVE = {"job_storage_unavailable", "job_result_invalid", "cached_question_invalid", "solver_timeout"}


def _probe_codex():
    try:
        result = subprocess.run(
            [NODE, str(CODEX), "-c", 'cli_auth_credentials_store="auto"', "login", "status"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=30, env=ENVIRONMENT, cwd=ROOT,
            creationflags=CREATE_NO_WINDOW,
        )
        ready = result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ready = False
    with AUTH_LOCK:
        AUTH.update(checked=time.monotonic(), ready=ready)
    return ready


def codex_ready(*, wait=True):
    with AUTH_LOCK:
        if time.monotonic() - AUTH["checked"] < 20:
            return AUTH["ready"]
        probe = AUTH["probe"]
        if probe is None or probe.done():
            probe = AUTH["probe"] = AUTH_WORKER.submit(_probe_codex)
    return probe.result() if wait else None


def canonical_question(data, *, restoring=False):
    if not isinstance(data, dict):
        raise ValueError("question must be an object")
    allowed = ("id", "type", "stem", "options", "complete", "images", "context")
    question = {key: data.get(key) for key in allowed}
    question["scope"] = data.get("scope", "")
    if "text_format" in data:
        if data["text_format"] != "visible-dom-v1":
            raise ValueError("unknown question text format")
        question["text_format"] = data["text_format"]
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


class SolverTimeout(RuntimeError):
    pass


class SolverIsolationUnavailable(RuntimeError):
    pass


class JobStorageUnavailable(OSError):
    pass


def write_job_json(path, value):
    try:
        atomic_json(path, value)
    except OSError as exc:
        raise JobStorageUnavailable from exc


def run_solution(question, directory, role):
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
    with tempfile.TemporaryDirectory(prefix="afkclass-solver-") as workspace:
        result = _run_codex(encoded_prompt, Path(workspace))
    write_job_json(directory / (role + ".json"), result)
    return result


def _run_codex(encoded_prompt, workspace):
    # An empty CLI map does not erase named entries from a system TOML layer.
    # Refuse the request if that layer would add tools, without changing it.
    try:
        with SYSTEM_CODEX_CONFIG.open("rb") as stream:
            configured_servers = tomllib.load(stream).get("mcp_servers", {})
    except FileNotFoundError:
        configured_servers = {}
    except (OSError, ValueError):
        raise SolverIsolationUnavailable from None
    if not isinstance(configured_servers, dict) or any(
        not isinstance(entry, dict) or entry.get("enabled", True) is not False
        for entry in configured_servers.values()
    ):
        raise SolverIsolationUnavailable
    output_path = workspace / "solution.json"
    command = [
        NODE, str(CODEX), "exec", "--ignore-user-config", "--ignore-rules",
        "--model", "gpt-6.1-sol", "-c", 'model_reasoning_effort="xhigh"',
        "-c", 'cli_auth_credentials_store="auto"', "-c", 'approval_policy="never"',
        "-c", 'web_search="disabled"', "-c", "mcp_servers={}", "-c", "project_doc_max_bytes=0", "-c", "notify=[]",
        "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
        "--json", "--output-schema", str(SCHEMA),
        "--output-last-message", str(output_path), "-C", str(workspace),
    ]
    for feature in ("shell_tool", "apps", "browser_use", "browser_use_external",
                    "computer_use", "view_image", "code_mode", "code_mode_only", "code_mode_host", "unified_exec",
                    "skill_search", "skill_mcp_dependency_install", "tool_suggest", "plugins",
                    "hooks", "remote_plugin", "image_generation", "multi_agent", "multi_agent_v2",
                    "goals", "memories", "sleep_tool"):
        command.extend(["--disable", feature])
    command.append("-")
    process = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=ENVIRONMENT, cwd=workspace, creationflags=CREATE_NO_WINDOW,
    )
    try:
        stdout, _ = process.communicate(encoded_prompt, timeout=300)
    except subprocess.TimeoutExpired:
        try:
            if os.name == "nt":
                subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               timeout=10, creationflags=CREATE_NO_WINDOW)
        except (OSError, subprocess.TimeoutExpired):
            pass
        if process.poll() is None:
            process.kill()
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        raise SolverTimeout from None
    if process.returncode:
        raise RuntimeError("solver_failed")
    check_solver_events(stdout)
    if not output_path.exists() or output_path.stat().st_size > 256_000:
        raise RuntimeError("solver_output_missing")
    return json.loads(output_path.read_text(encoding="utf-8"))


def check_solver_events(stdout):
    # CLI configuration warnings are error items with a separate severity.
    # Tool items are still rejected regardless of the subprocess exit status.
    turn_started = False
    for line in stdout.decode("utf-8", errors="replace").splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("type") in {"error", "turn.failed"}:
            raise RuntimeError("solver_failed")
        if event.get("type") == "turn.started":
            turn_started = True
        item = event.get("item", {})
        item_type = item.get("type")
        if item_type == "error":
            # Older CLIs emitted this particular startup warning untyped.
            code_mode_disabled = not turn_started and str(item.get("message", "")).startswith(
                "Code Mode is unavailable because code-mode host is disabled."
            )
            if code_mode_disabled or item.get("severity") == "warning":
                continue
        if item_type and item_type not in {"reasoning", "agent_message"}:
            raise RuntimeError("unexpected_tool_action")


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
    with LOCK:
        JOBS[job_id] = pending("running")
    try:
        try:
            directory.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise JobStorageUnavailable from exc
        write_job_json(directory / "question.json", question)
        if question["type"] not in {"single", "multiple", "true_false"}:
            result = {"status": "hold", "reason": "unsupported_question_type", "answer": []}
        elif not question["complete"] or question["images"]:
            result = {"status": "hold", "reason": "question_content_incomplete", "answer": []}
        else:
            script = script_lookup(STATE / "reviewed_answers", question)
            write_job_json(directory / "script.json", script)
            if script["status"] == "approve":
                result = script
            elif script.get("reason") == "script_cache_unavailable":
                result = {**script, "status": "hold", "answer": [], "source": "script"}
            else:
                pair = pending_cache_review(directory, question) if retry_cache else None
                if pair is None:
                    if not codex_ready():
                        raise CodexLoginRequired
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
                        write_job_json(directory / "cache-review.json", {
                            "question": question, "solver": first, "reviewer": second,
                        })
                        result = {"status": "hold", "reason": "script_cache_unavailable",
                                  "answer": [], "source": "ai",
                                  "_approved_answer": result["answer"]}
                    else:
                        if not remembered:
                            result = {"status": "hold", "reason": "script_record_conflict",
                                      "answer": [], "source": "ai"}
    except CodexLoginRequired:
        result = {"status": "hold", "reason": "codex_login_required", "answer": [], "source": "ai"}
    except PendingCacheUnavailable:
        result = {"status": "hold", "reason": "script_cache_unavailable",
                  "answer": [], "source": "ai"}
    except JobStorageUnavailable:
        result = hold("job_storage_unavailable", approved_answer)
    except SolverTimeout:
        result = hold("solver_timeout", approved_answer)
    except SolverIsolationUnavailable:
        result = hold("solver_isolation_unavailable", approved_answer)
    except Exception as exc:
        # Never write CLI stderr: login and provider errors can contain credentials.
        result = {"status": "hold", "reason": type(exc).__name__, "answer": []}
        LOG.info("Job held due to %s", type(exc).__name__)
    try:
        if approved_answer is not None:
            result = refresh_cached_result(question, {**result, "_approved_answer": approved_answer})
        write_job_json(directory / "result.json", result)
    except (OSError, TypeError, ValueError) as exc:
        LOG.info("Job state could not be saved: %s", type(exc).__name__)
        result = hold("job_storage_unavailable", result.get("_approved_answer") or
                      approved_answer or (result.get("answer") if result["status"] == "approve" else None))
    with LOCK:
        remember_job(job_id, result)
        protected = {key for key, item in JOBS.items() if item["status"] == "pending"}
        protected.add(job_id)
    try:
        expired = prune_archives(directory.parent, protected=protected,
                                 max_age=JOB_ARCHIVE_AGE, max_count=MAX_JOB_ARCHIVES)
    except OSError as exc:
        LOG.info("Job archive cleanup could not run: %s", type(exc).__name__)
    else:
        with LOCK:
            for key in expired:
                if JOBS.get(key, {}).get("status") != "pending":
                    JOBS.pop(key, None)


class CodexLoginRequired(RuntimeError):
    pass


def hold(reason, approved_answer=None):
    result = {"status": "hold", "reason": reason, "answer": []}
    if approved_answer is not None:
        result["_approved_answer"] = approved_answer
    return result


def pending(phase):
    return {"status": "pending", "phase": phase, "answer": []}


def question_job_id(question):
    return hashlib.sha256(
        ("script-first-v1:" + json.dumps(question, sort_keys=True, ensure_ascii=False)).encode()
    ).hexdigest()


def remember_job(job_id, result):
    """Keep recently touched statuses; caller holds LOCK, active entries stay pinned."""
    JOBS.pop(job_id, None)
    JOBS[job_id] = result
    if len(JOBS) > MAX_RECENT_JOBS:
        for oldest, state in JOBS.items():
            if state["status"] != "pending":
                del JOBS[oldest]
                break


def load_job_result(job_id):
    path = STATE / "jobs" / job_id / "result.json"
    try:
        if path.stat().st_size > 1_000_000:
            return hold("job_result_invalid")
        result = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(result, dict) or result.get("status") not in {"approve", "hold"}:
            return hold("job_result_invalid")
        for field in ("answer", "_approved_answer"):
            if field == "_approved_answer" and field not in result:
                continue
            values = result.get(field)
            if not isinstance(values, list) or not all(isinstance(item, str) and item for item in values):
                return hold("job_result_invalid")
            if len(values) != len(set(values)):
                return hold("job_result_invalid")
        if bool(result["answer"]) != (result["status"] == "approve"):
            return hold("job_result_invalid")
        return result
    except FileNotFoundError:
        return None
    except OSError:
        return hold("job_storage_unavailable")
    except (ValueError, TypeError):
        return hold("job_result_invalid")


def queue_job(job_id, question, prior=None):
    """Queue exactly one job while holding LOCK."""
    if sum(result["status"] == "pending" for result in JOBS.values()) >= MAX_PENDING_JOBS:
        return hold("solver_busy")
    prior = prior or {}
    retry_cache = prior.get("reason") == "script_cache_unavailable" and prior.get("source") == "ai"
    result = pending("queued")
    remember_job(job_id, result)
    try:
        WORKERS.submit(process_job, job_id, question, retry_cache=retry_cache,
                       approved_answer=prior.get("_approved_answer"))
    except RuntimeError:
        result = hold("solver_busy", prior.get("_approved_answer"))
        remember_job(job_id, prior or result)
    return result


def should_retry(job_id, question, result):
    reason = result.get("reason")
    if reason in RETRY_ON_SOLVE or reason == "solver_busy":
        return True
    if reason == "script_cache_unavailable":
        if script_lookup(STATE / "reviewed_answers", question).get("reason") == reason:
            return False
        if result.get("source") == "ai":
            try:
                pending_cache_review(STATE / "jobs" / job_id, question)
            except PendingCacheUnavailable:
                return False
        return True
    return reason in {"codex_login_required", "script_record_invalidated"} and codex_ready(wait=False) is True

def refresh_cached_result(question, result, *, script_first=False):
    if not result or result.get("status") == "pending" or result.get("reason") in RETRY_ON_SOLVE:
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

    def read_json(self, limit):
        length = int(self.headers.get("Content-Length", "0"))
        self.connection.settimeout(5)
        if not 0 < length <= limit:
            # Drain a bounded near-limit upload so closing the socket does not
            # reset the connection before a Windows client receives the error.
            if limit < length <= limit + 65536:
                self.rfile.read(length)
            raise ValueError("request size invalid")
        body = self.rfile.read(length)
        if len(body) != length:
            raise ValueError("incomplete request body")
        return json.loads(body)

    def do_GET(self):
        if not self.permitted():
            return self.reply(403, {"status": "denied"})
        if self.path == "/health":
            ready = codex_ready(wait=False)
            return self.reply(200, {
                "version": "0.3.3",
                "status": "checking" if ready is None else "ready" if ready else "login_required",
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
            if not JOB_ID.fullmatch(job_id):
                return self.reply(400, {"status": "invalid"})
            with LOCK:
                result = JOBS.get(job_id) or load_job_result(job_id)
                if result and result["status"] != "pending" and result.get("reason") not in RETRY_ON_SOLVE:
                    question_file = STATE / "jobs" / job_id / "question.json"
                    try:
                        question = canonical_question(json.loads(question_file.read_text(encoding="utf-8")),
                                                      restoring=True)
                        if question_job_id(question) != job_id:
                            raise ValueError("stored question does not match job id")
                        result = refresh_cached_result(question, result)
                    except OSError:
                        result = hold("job_storage_unavailable", result.get("_approved_answer") or
                                      (result.get("answer") if result["status"] == "approve" else None))
                    except (ValueError, TypeError, KeyError):
                        result = hold("cached_question_invalid")
                    remember_job(job_id, result)
            return self.reply(200 if result else 404, result or {"status": "missing"})
        self.reply(404, {"status": "missing"})

    def do_POST(self):
        if not self.permitted():
            return self.reply(403, {"status": "denied"})
        if self.path == "/lectures":
            try:
                data = self.read_json(4_000_000)
            except (OSError, ValueError, TypeError):
                return self.reply(400, {"status": "hold", "reason": "invalid_lecture_request"})
            result = LECTURES.start(data)
            return self.reply(202 if result.get("status") == "pending" else 200, result)
        if self.path != "/solve":
            return self.reply(404, {"status": "missing"})
        try:
            data = self.read_json(200000)
            if not isinstance(data, dict) or not isinstance(data.get("page"), str):
                raise ValueError("page missing")
            page = urlsplit(data.get("page", ""))
            if page.scheme != "https" or not (
                (page.hostname or "").endswith(".chaoxing.com")
                or page.hostname in {"chaoxing.com", "mooc1.xuexitong.com"}
            ):
                raise ValueError("page origin invalid")
            question = canonical_question(data["question"])
            job_id = question_job_id(question)
        except (OSError, ValueError, KeyError, TypeError):
            return self.reply(400, {"status": "hold", "reason": "invalid_request", "answer": []})
        with LOCK:
            result = JOBS.get(job_id) or load_job_result(job_id)
            if result is not None:
                result = refresh_cached_result(question, result, script_first=True)
                remember_job(job_id, result)
            if result is None or should_retry(job_id, question, result):
                result = queue_job(job_id, question, result)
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
