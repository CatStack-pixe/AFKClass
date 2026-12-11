"""Independent, conservative lecture evidence store (Python 3.12+).

Only local copies are decoded. No browser state, solver executor, credentials,
cookies, environment proxy, or remote OCR service is used. ``start`` is
idempotent within a store; its identity binds the exact scope, signed source
URL, duration, every supplied cue, and every subtitle URL/language. URLs are
hashed for persistence and otherwise stay in memory.

Files in root/<lecture_id>: report.json, text.txt, timeline.json, samples.jsonl,
source.mp4, subtitle-NN.txt, cues.json and checkpoint.json. A hold retains all
material obtained so far.
Ready means verified full-duration *one-second sampling*, not frame-by-frame
recognition or verified OCR accuracy. The last frame is sampled too. OpenCV
cannot distinguish a decoder error from EOF in isolation: readiness therefore
also requires agreement between sequentially decoded frame count, container
frame count, monotonic presentation timestamps, nominal FPS and caller duration.
Disagreement is reported as hold, after preserving the decoded evidence.

Coverage schema (also present in evidence):
  method, sampling_interval_seconds, full_duration_sampling, frame_by_frame,
  recognition_accuracy, declared_duration_seconds, observed_duration_seconds,
  last_sample_seconds, sampled_seconds, expected_sampled_seconds, samples, decoded_frames,
  metadata_frames, metadata_fps, timestamp_origin_seconds, timestamp_basis,
  end_of_stream, frame_count_matches, duration_matches, duration_tolerance_seconds, timing_matches,
  sampling_gaps, low_confidence_lines, unclear_samples, identical_frame_reuses,
  subtitle_sources, subtitle_sources_completed, subtitle_cues, ocr_intervals,
  text_characters, text_bytes, model_character_limit, model_byte_limit,
  video_sha256, limitations.

``workers`` is None or 1: a dedicated single worker owns both download and OCR.
start(data) accepts purpose="prefetch" or "question" (default question). Purpose
is excluded from identity; demand promotes an existing job without demoting it.
The worker chooses demand at each completed file/sample boundary. Native calls
finish before yielding; a paused extraction retains its decoder in this process.
close(wait=True) drains work; close(wait=False) requests a checkpointed stop at
the next boundary. It does not interrupt a native call.

Checkpoint format is independent of FORMAT_VERSION. Recovery requires start()
with the original signed URL in memory. Completed local files, cue provenance,
journal hash/offset and timing cursor are verified before decoding from frame 0;
committed samples are aligned by frame/time/hash and never OCRed again. A torn
or extra journal tail fails closed; during a verified reuse transaction only,
the original tail is archived before recovering the validated committed prefix.
A crash in active
work conservatively charges elapsed wall time including downtime. Gracefully
paused/queued time is excluded from the cumulative six-hour extraction budget.
Only one LectureStore should own a root; there is no cross-process file lock.

After verifying downloaded bytes, a different ID may reuse ready OCR samples
with the same scope, duration, cue text and subtitle languages. The donor's
artifacts, checkpoint and actual video hash are verified first. Every current
frame is still decoded, including the tail; samples must align by frame/time/hash.
Existing partial samples remain authoritative. An immutable, verified rollback
snapshot protects the current checkpoint and derived files during reuse.

Patch _download, _extract or _make_ocr for offline tests. _extract returns an
iterator yielding at committed samples; synchronous injected extractors remain
supported. No native dependency is imported before extraction actually needs it.
"""

from __future__ import annotations

import copy
import hashlib
import http.client
import ipaddress
import json
import math
import os
import queue
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from storage import atomic_bytes as _atomic_bytes, atomic_json as _atomic_json, prune_archives

MAX_VIDEO_BYTES = 2 * 1024**3
MAX_SUBTITLE_BYTES = 1024**2
MAX_SUBTITLES = 16
MAX_SCOPE_CHARACTERS = 1024
MAX_URL_CHARACTERS = 16_384
MAX_TRACKS = 30_000
MAX_CUE_CHARACTERS = 20_000
MAX_LANGUAGE_CHARACTERS = 128
MAX_DURATION = 6 * 60 * 60
MAX_MODEL_CHARACTERS = 1_000_000
MAX_MODEL_BYTES = 4 * 1024**2
SOCKET_TIMEOUT = 30
DOWNLOAD_SECONDS = 30 * 60
EXTRACTION_SECONDS = 6 * 60 * 60
RETRYABLE_HOLDS = {"download_timeout", "download_unavailable", "storage_failed"}
MAX_QUEUED_LECTURES = 6
MAX_RECENT_LECTURES = 128
MAX_LECTURE_ARCHIVES = 64
MAX_LECTURE_ARCHIVE_BYTES = 8 * 1024**3
LECTURE_ARCHIVE_AGE = 14 * 24 * 3600
MAX_REDIRECTS = 5
LOW_CONFIDENCE = 0.5
FORMAT_VERSION = "lecture-context-v3-origin-rapidocr-3.10.0"
CHECKPOINT_VERSION = "lecture-checkpoint-v1"
_ID = re.compile(r"[0-9a-f]{64}\Z")
_TIME = r"(?:(\d{2,}):)?(\d{2}):(\d{2})[.,](\d{3})"
_CUE = re.compile(r"^(" + _TIME + r")\s+-->\s+(" + _TIME + r")(?:[ \t]+.*)?$")
_LIMITATIONS = [
    "One frame per occupied second and the last frame; not every frame.",
    "Text between samples can be missed; OCR accuracy is unverified.",
    "Low scores are retained; no detected text can mean blank or unreadable.",
    "Final frame duration is estimated from nominal FPS.",
    "EOF is cross-checked against metadata; undetected codec errors remain possible.",
]


class _Hold(Exception):
    """A fixed code; never includes third-party exception text or a URL."""

    def __init__(self, code):
        self.code = code
        super().__init__(code)


class _Pause(Exception):
    """Cooperative yield during a partial download, never a terminal hold."""


def _digest(value):
    return hashlib.sha256(value).hexdigest()


def _json_bytes(value):
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def _file_hash(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _Hold("invalid_request")
    try:
        result = float(value)
    except (ValueError, OverflowError):
        raise _Hold("invalid_request") from None
    if not math.isfinite(result):
        raise _Hold("invalid_request")
    return result


def _validate_url(url):
    """Exact domain boundary, HTTPS, no userinfo, unusual ports or controls."""
    if isinstance(url, str) and len(url) > MAX_URL_CHARACTERS:
        raise _Hold("source_url_limit")
    if not isinstance(url, str) or not url or any(
        ord(char) <= 32 or ord(char) == 127 for char in url
    ):
        raise _Hold("source_not_allowed")
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        port = parts.port
    except (ValueError, UnicodeError):
        raise _Hold("source_not_allowed") from None
    if (
        parts.scheme.lower() != "https"
        or parts.username is not None
        or parts.password is not None
        or port not in (None, 443)
        or parts.fragment
        or "\\" in url
        or not re.fullmatch(r"[a-zA-Z0-9.-]+", host)
        or any(
            not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
            for label in host.split(".")
        )
        or not (host.lower() == "chaoxing.com" or host.lower().endswith(".chaoxing.com")
                or host.lower() in {"s1.cldisk.com", "s2.cldisk.com"})
    ):
        raise _Hold("source_not_allowed")
    return host.lower()


def _public_addresses(host, port=443):
    resolved = queue.Queue(maxsize=1)

    def resolve():
        try:
            resolved.put(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
        except (OSError, UnicodeError, ValueError):
            resolved.put(None)

    # getaddrinfo has no portable timeout. A daemon resolver keeps an OS DNS
    # stall from occupying the OCR worker indefinitely or blocking shutdown.
    threading.Thread(target=resolve, daemon=True, name="lecture-dns").start()
    try:
        addresses = resolved.get(timeout=SOCKET_TIMEOUT)
    except queue.Empty:
        raise _Hold("download_timeout") from None
    if not addresses:
        raise _Hold("source_dns_failed")
    for family, _, _, _, address in addresses:
        try:
            ip = ipaddress.ip_address(address[0])
        except ValueError:
            raise _Hold("source_not_public") from None
        if (
            family not in (socket.AF_INET, socket.AF_INET6)
            or not ip.is_global
            or ip.is_multicast
            or (getattr(ip, "ipv4_mapped", None) is not None
                and not ip.ipv4_mapped.is_global)
        ):
            raise _Hold("source_not_public")
    return addresses


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        # Resolve once, validate ALL answers, then connect to the pinned address.
        # TLS still verifies the original hostname, never the numeric address.
        host = _validate_url("https://" + self.host + "/")
        if self._tunnel_host or self.port != 443:
            raise _Hold("source_not_allowed")
        last_error = None
        deadline = time.monotonic() + min(self.timeout, SOCKET_TIMEOUT)
        for family, socktype, proto, _, address in _public_addresses(host):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _Hold("download_timeout")
            raw = socket.socket(family, socktype, proto)
            try:
                raw.settimeout(remaining)
                raw.connect(address)
                self.sock = self._context.wrap_socket(raw, server_hostname=host)
                return
            except OSError as exc:
                raw.close()
                last_error = exc
        if isinstance(last_error, ssl.SSLError):
            raise _Hold("download_tls_failed") from None
        if isinstance(last_error, (TimeoutError, socket.timeout)):
            raise _Hold("download_timeout") from None
        raise _Hold("download_failed")


class _PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, request):
        _validate_url(request.full_url)
        return self.do_open(_PublicHTTPSConnection, request, context=self._context)


class _Redirects(urllib.request.HTTPRedirectHandler):
    max_redirections = MAX_REDIRECTS
    max_repeats = 2

    def redirect_request(self, request, fp, code, msg, headers, newurl):
        try:
            _validate_url(newurl)
            count = getattr(request, "_lecture_redirects", 0) + 1
            if count > MAX_REDIRECTS:
                raise _Hold("redirect_limit")
            redirected = super().redirect_request(request, fp, code, msg, headers, newurl)
            if redirected is not None:
                redirected._lecture_redirects = count
            return redirected
        except Exception:
            # urllib closes accepted redirects itself, but not a response whose
            # redirect_request callback raises.
            fp.close()
            raise


def _tls_context():
    """Supplement an older Windows trust store without relaxing TLS checks."""
    import certifi

    context = ssl.create_default_context()
    context.load_verify_locations(cafile=certifi.where())
    return context


def _download(source, destination, limit, progress=None):
    """urllib streaming download, bounded size/time, with no ambient credentials."""
    _validate_url(source)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _PublicHTTPSHandler(context=_tls_context()),
        _Redirects(),
    )
    request = urllib.request.Request(
        source, headers={
            "Accept-Encoding": "identity", "Accept": "*/*",
            "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                           "AppleWebKit/537.36 (KHTML, like Gecko) "
                           "Chrome/130.0.0.0 Safari/537.36"),
            "Referer": "https://mooc1.chaoxing.com/",
        }
    )
    deadline = time.monotonic() + DOWNLOAD_SECONDS
    try:
        with opener.open(request, timeout=SOCKET_TIMEOUT) as response:
            _validate_url(response.geturl())
            if response.status != 200 or response.headers.get("Content-Range"):
                raise _Hold("download_incomplete")
            if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                raise _Hold("download_encoding")
            length = response.headers.get("Content-Length")
            if length is not None:
                try:
                    length = int(length)
                except ValueError:
                    raise _Hold("download_incomplete") from None
                if length < 0:
                    raise _Hold("download_incomplete")
                if length > limit:
                    raise _Hold("download_size_limit")
            received = 0
            with destination.open("wb") as output:
                if progress:
                    progress(0, length)
                read = getattr(response, "read1", response.read)
                while True:
                    if time.monotonic() > deadline:
                        raise _Hold("download_budget_exceeded")
                    block = read(min(1024 * 1024, limit - received + 1))
                    if not block:
                        break
                    if received + len(block) > limit:
                        output.write(block[:limit - received])
                        raise _Hold("download_size_limit")
                    output.write(block)
                    received += len(block)
                    if progress:
                        progress(received, length)
            if received == 0 or (length is not None and received != length):
                raise _Hold("download_incomplete")
    except _Hold:
        raise
    except (TimeoutError, socket.timeout):
        raise _Hold("download_timeout") from None
    except ssl.SSLError:
        raise _Hold("download_tls_failed") from None
    except urllib.error.HTTPError as exc:
        exc.close()
        if exc.code in (408, 429, 500, 502, 503, 504):
            raise _Hold("download_unavailable") from None
        raise _Hold("redirect_limit" if 300 <= exc.code < 400 else "download_failed") from None
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, (TimeoutError, socket.timeout)):
            raise _Hold("download_timeout") from None
        if isinstance(exc.reason, ssl.SSLError):
            raise _Hold("download_tls_failed") from None
        raise _Hold("download_unavailable") from None
    except (ConnectionError, http.client.RemoteDisconnected):
        raise _Hold("download_unavailable") from None
    except (OSError, ValueError, http.client.HTTPException):
        raise _Hold("download_failed") from None


def _timestamp(value):
    match = re.fullmatch(_TIME, value)
    if not match:
        raise _Hold("subtitle_parse_failed")
    hours, minutes, seconds, millis = match.groups()
    if int(minutes) >= 60 or int(seconds) >= 60:
        raise _Hold("subtitle_parse_failed")
    return int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds) + int(millis) / 1000


def _parse_subtitles(text):
    """Yield every VTT/SRT cue in file order. Markup is inert, preserved text."""
    text = text.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n[ \t]*\n", text.strip("\n"))
    vtt = bool(blocks and re.match(r"^WEBVTT(?:[ \t]|$)", blocks[0].split("\n")[0]))
    if vtt:
        if "-->" in blocks[0]:
            raise _Hold("subtitle_parse_failed")
        blocks = blocks[1:]
    for block in blocks:
        lines = block.split("\n")
        if not any(line.strip() for line in lines):
            continue
        if vtt and (lines[0] in ("STYLE", "REGION") or re.match(r"NOTE(?:[ \t]|$)", lines[0])):
            continue
        index = 0 if "-->" in lines[0] else 1
        if index >= len(lines):
            raise _Hold("subtitle_parse_failed")
        match = _CUE.fullmatch(lines[index])
        if not match:
            raise _Hold("subtitle_parse_failed")
        start, end = _timestamp(match.group(1)), _timestamp(match.group(6))
        if end < start:
            raise _Hold("subtitle_parse_failed")
        yield {"kind": "subtitle", "start": start, "end": end,
               "text": "\n".join(lines[index + 1:])}


def _make_ocr():
    import rapidocr
    from rapidocr._version import __version__ as ocr_version

    if ocr_version != "3.10.0":
        raise _Hold("ocr_version_mismatch")
    models = Path(rapidocr.__file__).resolve().parent / "models"
    paths = {
        "Det": models / "PP-OCRv6_det_small.onnx",
        "Cls": models / "ch_ppocr_mobile_v2.0_cls_mobile.onnx",
        "Rec": models / "PP-OCRv6_rec_small.onnx",
    }
    if not all(path.is_file() for path in paths.values()):
        raise _Hold("ocr_models_missing")
    params = {
        "Global.text_score": 0.0,
        "Global.log_level": "critical",
        "EngineConfig.onnxruntime.intra_op_num_threads": 2,
        "EngineConfig.onnxruntime.inter_op_num_threads": 2,
        "EngineConfig.onnxruntime.use_cuda": False,
        "EngineConfig.onnxruntime.use_dml": False,
        "EngineConfig.onnxruntime.use_cann": False,
        "EngineConfig.onnxruntime.use_coreml": False,
    }
    for task, path in paths.items():
        params[task + ".engine_type"] = rapidocr.EngineType.ONNXRUNTIME
        params[task + ".model_path"] = str(path)
    return rapidocr.RapidOCR(params=params)


def _recognize(ocr, frame):
    result = ocr(frame)
    texts, scores = getattr(result, "txts", None), getattr(result, "scores", None)
    if texts is None and scores is None:
        if getattr(result, "boxes", None) is not None:
            raise _Hold("ocr_failed")
        return []
    if texts is None or scores is None or len(texts) != len(scores):
        raise _Hold("ocr_result_invalid")
    lines = []
    for text, score in zip(texts, scores):
        if not isinstance(text, str):
            raise _Hold("ocr_result_invalid")
        score = _number(float(score))
        if not 0 <= score <= 1:
            raise _Hold("ocr_result_invalid")
        lines.append({"text": text, "score": score, "low_confidence": score < LOW_CONFIDENCE})
    return lines


def _coverage(duration, subtitle_count):
    return {
        "method": "full-duration-one-second-sampling",
        "sampling_interval_seconds": 1,
        "full_duration_sampling": False,
        "frame_by_frame": False,
        "recognition_accuracy": "unverified",
        "declared_duration_seconds": duration,
        "observed_duration_seconds": None,
        "last_sample_seconds": None,
        "sampled_seconds": 0,
        "expected_sampled_seconds": None,
        "samples": 0,
        "decoded_frames": 0,
        "metadata_frames": None,
        "metadata_fps": None,
        "timestamp_origin_seconds": None,
        "timestamp_basis": "presentation-timestamps-cross-checked-with-fps",
        "end_of_stream": False,
        "frame_count_matches": False,
        "duration_matches": False,
        "duration_tolerance_seconds": None,
        "timing_matches": False,
        "sampling_gaps": 0,
        "low_confidence_lines": 0,
        "unclear_samples": 0,
        "identical_frame_reuses": 0,
        "subtitle_sources": subtitle_count,
        "subtitle_sources_completed": 0,
        "subtitle_cues": 0,
        "ocr_intervals": 0,
        "text_characters": 0,
        "text_bytes": 0,
        "model_character_limit": MAX_MODEL_CHARACTERS,
        "model_byte_limit": MAX_MODEL_BYTES,
        "video_sha256": None,
        "limitations": list(_LIMITATIONS),
    }


def _extract(video, duration, emit, coverage):
    """Yield after committed samples; replay a validated prefix without OCR."""
    import cv2

    runtime = getattr(emit, "runtime", {})
    committed = runtime.get("samples", [])
    cursor = runtime.get("cursor")
    check_budget = getattr(emit, "check_budget", lambda: None)
    check_budget()
    capture = cv2.VideoCapture(str(video))
    try:
        if not capture.isOpened():
            raise _Hold("video_open_failed")
        fps = float(capture.get(cv2.CAP_PROP_FPS))
        count = float(capture.get(cv2.CAP_PROP_FRAME_COUNT))
        if not math.isfinite(fps) or fps <= 0 or not math.isfinite(count) or count <= 0:
            raise _Hold("video_metadata_invalid")
        if not count.is_integer():
            raise _Hold("video_metadata_invalid")
        coverage.update(metadata_frames=int(count), metadata_fps=fps)
        ocr = None
        get_ocr = getattr(emit, "get_ocr", _make_ocr)
        decoded = 0
        last_bin = -1
        last_sample_frame = -1
        previous_timestamp = None
        origin = None
        timestamps_valid = True
        previous_hash = None
        previous_lines = None
        timestamp = 0.0
        replayed = 0
        # Capture length now: emit appends to that same list.
        prefix_count = len(committed)
        reusable = runtime.get("reusable_samples", [])
        sample_index = 0
        coverage["sampled_seconds"] = coverage["sampling_gaps"] = 0

        def sample(at, frame, tail=False):
            nonlocal previous_hash, previous_lines, last_sample_frame, replayed, ocr, sample_index
            frame_hash = _digest(
                str((frame.shape, str(frame.dtype))).encode("ascii") + frame.tobytes()
            )
            position = {
                "next_frame": decoded, "last_bin": last_bin,
                "timestamp": timestamp, "timestamp_origin": origin,
                "timestamps_valid": timestamps_valid, "tail": tail,
            }
            if replayed < prefix_count:
                saved = committed[replayed]
                if (saved["frame"] != decoded - 1 or saved["frame_sha256"] != frame_hash
                        or abs(saved["start"] - at) > 1e-7):
                    raise _Hold("checkpoint_alignment_failed")
                replayed += 1
                if replayed == prefix_count and position != cursor:
                    raise _Hold("checkpoint_alignment_failed")
                previous_hash, previous_lines = frame_hash, saved["lines"]
                last_sample_frame = decoded - 1
                sample_index += 1
                return False
            reused = previous_hash == frame_hash
            if reusable:
                if sample_index >= len(reusable):
                    raise _Hold("reuse_alignment_failed")
                saved = reusable[sample_index]
                if (saved["frame"] != decoded - 1 or saved["frame_sha256"] != frame_hash
                        or abs(saved["start"] - at) > 1e-7
                        or (sample_index == len(reusable) - 1
                            and position != runtime["reusable_cursor"])):
                    raise _Hold("reuse_alignment_failed")
                lines = previous_lines if reused else saved["lines"]
                runtime["reused_from"] = runtime["reusable_from"]
            else:
                if not reused and ocr is None:
                    ocr = get_ocr()
                lines = previous_lines if reused else _recognize(ocr, frame)
            runtime["cursor"] = position
            emit({"start": at, "frame": decoded - 1, "frame_sha256": frame_hash,
                  "lines": lines, "identical_frame_reused": reused})
            sample_index += 1
            previous_hash, previous_lines = frame_hash, lines
            last_sample_frame = decoded - 1
            check_budget()
            return True

        while True:
            check_budget()
            if not capture.grab():
                coverage["end_of_stream"] = True
                break
            decoded += 1
            coverage["decoded_frames"] = decoded
            # Retrieving every decoded frame costs a copy, but exposes read
            # failures even between OCR samples and retains the true tail.
            success, frame = capture.retrieve()
            if not success or frame is None or frame.size == 0:
                raise _Hold("frame_read_failed")
            raw = float(capture.get(cv2.CAP_PROP_POS_MSEC)) / 1000
            if origin is None:
                origin = raw if math.isfinite(raw) and raw >= 0 else 0.0
                coverage["timestamp_origin_seconds"] = origin
            timestamp = raw - origin
            if (
                not math.isfinite(timestamp) or timestamp < 0
                or (previous_timestamp is not None and timestamp <= previous_timestamp)
            ):
                timestamps_valid = False
                timestamp = max((decoded - 1) / fps,
                                (previous_timestamp or 0) + (1 / fps if decoded > 1 else 0))
            previous_timestamp = timestamp
            if timestamp >= MAX_DURATION:
                raise _Hold("duration_limit")
            current_bin = math.floor(timestamp + 1e-7)
            if current_bin != last_bin:
                coverage["sampling_gaps"] += max(0, current_bin - last_bin - 1)
                last_bin = current_bin
                coverage["sampled_seconds"] += 1
                if sample(timestamp, frame):
                    yield

        if decoded == 0:
            raise _Hold("frame_read_failed")
        if last_sample_frame != decoded - 1:
            if sample(timestamp, frame, tail=True):
                yield
        if replayed != prefix_count:
            raise _Hold("checkpoint_alignment_failed")
        if reusable and sample_index != len(reusable):
            raise _Hold("reuse_alignment_failed")
        check_budget()
        observed = timestamp + 1 / fps
        tolerance = max(0.25, 2 / fps)
        duration_tolerance = max(0.05, min(0.5, 1 / fps))
        expected_seconds = math.ceil(observed - 1e-7)
        coverage.update(
            observed_duration_seconds=observed,
            expected_sampled_seconds=expected_seconds,
            frame_count_matches=decoded == int(count),
            duration_matches=abs(observed - duration) <= duration_tolerance,
            duration_tolerance_seconds=duration_tolerance,
            timing_matches=timestamps_valid and abs(observed - decoded / fps) <= tolerance,
        )
        coverage["sampling_gaps"] = max(
            coverage["sampling_gaps"], expected_seconds - coverage["sampled_seconds"]
        )
        if decoded != int(count):
            raise _Hold("frame_count_mismatch")
        if not coverage["timing_matches"]:
            raise _Hold("video_timing_unverified")
        if not coverage["duration_matches"]:
            raise _Hold("duration_mismatch")
        if observed > MAX_DURATION:
            raise _Hold("duration_limit")
        if coverage["sampling_gaps"]:
            raise _Hold("sampling_gap")
        coverage["full_duration_sampling"] = True
    finally:
        capture.release()


def _format_time(seconds):
    # Milliseconds are rendered without rounding the internal timeline.
    millis = round(seconds * 1000)
    hours, millis = divmod(millis, 3_600_000)
    minutes, millis = divmod(millis, 60_000)
    seconds, millis = divmod(millis, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}.{millis:03d}"


def _render(cues, samples, observed_end=None):
    intervals = []
    for sample in samples:
        signature = tuple(line["text"] for line in sample["lines"])
        if intervals:
            intervals[-1]["end"] = sample["start"]
        if intervals and intervals[-1]["_signature"] == signature:
            interval = intervals[-1]
            interval["samples"] += 1
            for line, new in zip(interval["lines"], sample["lines"]):
                line["score"] = min(line["score"], new["score"])
                line["low_confidence"] |= new["low_confidence"]
        else:
            intervals.append({
                "kind": "ocr", "start": sample["start"], "end": sample["start"],
                "lines": [dict(line) for line in sample["lines"]],
                "samples": 1, "_signature": signature,
            })
    if intervals and observed_end is not None:
        intervals[-1]["end"] = max(intervals[-1]["start"], observed_end)
    for interval in intervals:
        del interval["_signature"]
    timeline = sorted(
        [dict(cue) for cue in cues] + intervals,
        key=lambda item: (item["start"], item["end"], item["kind"]),
    )
    chunks = []
    for item in timeline:
        label = "SUBTITLE" if item["kind"] == "subtitle" else "OCR"
        chunks.append(
            f'[{_format_time(item["start"])} --> {_format_time(item["end"])}] {label}\n'
        )
        if item["kind"] == "subtitle":
            chunks.append(item["text"] + "\n")
        elif not item["lines"] or not any(line["text"].strip() for line in item["lines"]):
            chunks.append("[NO_TEXT_DETECTED: BLANK_OR_UNREADABLE]\n")
        else:
            for line in item["lines"]:
                if line["low_confidence"]:
                    chunks.append(f'[LOW_CONFIDENCE score={line["score"]:.6f}] ')
                chunks.append(line["text"] + "\n")
        chunks.append("\n")
    return "".join(chunks), timeline, len(intervals)


class LectureStore:
    def __init__(self, root, workers=None):
        if workers is not None and (type(workers) is not int or workers != 1):
            raise ValueError("workers must be None or 1")
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._states = {}
        self._jobs = {}
        self._sequence = 0
        self._draining = False
        self._stop_requested = False
        self._ocr = None
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="lecture-ocr")
        self._closed = False

    def close(self, wait=True):
        with self._lock:
            self._closed = True
            if not wait:
                self._stop_requested = True
        self._executor.shutdown(wait=wait)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    @staticmethod
    def _state(lecture_id, status, progress=0, reason=None, coverage=None):
        value = {"lecture_id": lecture_id, "status": status, "progress": progress}
        if reason:
            value["reason"] = reason
        if status == "ready" and coverage is not None:
            value["coverage"] = copy.deepcopy(coverage)
        return value

    def _normalize(self, data):
        if not isinstance(data, dict):
            raise _Hold("invalid_request")
        scope, source = data.get("scope"), data.get("source")
        if not isinstance(scope, str) or not scope:
            raise _Hold("invalid_scope")
        if len(scope) > MAX_SCOPE_CHARACTERS:
            raise _Hold("scope_limit")
        if not scope.strip():
            raise _Hold("invalid_scope")
        _validate_url(source)
        duration = _number(data.get("duration"))
        if duration <= 0:
            raise _Hold("invalid_duration")
        if duration > MAX_DURATION:
            raise _Hold("duration_limit")
        tracks = data.get("tracks", [])
        subtitles = data.get("subtitles", [])
        if not isinstance(tracks, list) or not isinstance(subtitles, list):
            raise _Hold("invalid_tracks")
        if len(tracks) > MAX_TRACKS:
            raise _Hold("track_count_limit")
        if len(subtitles) > MAX_SUBTITLES:
            raise _Hold("subtitle_count_limit")
        cues = []
        text_characters = 0
        for track in tracks:
            if not isinstance(track, dict) or not isinstance(track.get("text"), str):
                raise _Hold("invalid_tracks")
            if len(track["text"]) > MAX_CUE_CHARACTERS:
                raise _Hold("cue_text_limit")
            text_characters += len(track["text"])
            if text_characters > MAX_MODEL_CHARACTERS:
                raise _Hold("track_text_limit")
            start, end = _number(track.get("start")), _number(track.get("end"))
            if start < 0 or end < start or end > duration + 1e-6:
                raise _Hold("invalid_tracks")
            cues.append({"start": start, "end": end, "text": track["text"]})
        external = []
        for subtitle in subtitles:
            if not isinstance(subtitle, dict):
                raise _Hold("invalid_subtitles")
            _validate_url(subtitle.get("source"))
            language = subtitle.get("language", "")
            if not isinstance(language, str):
                raise _Hold("invalid_subtitles")
            if len(language) > MAX_LANGUAGE_CHARACTERS:
                raise _Hold("subtitle_language_limit")
            external.append({"source": subtitle["source"], "language": language})
        normalized = {"version": FORMAT_VERSION, "scope": scope, "source": source,
                      "duration": duration, "tracks": cues, "subtitles": external}
        try:
            encoded = _json_bytes(normalized)
        except (UnicodeError, ValueError):
            raise _Hold("invalid_request") from None
        return normalized, _digest(encoded)

    def start(self, data):
        try:
            purpose = data.get("purpose", "question") if isinstance(data, dict) else None
            if purpose not in ("prefetch", "question"):
                raise _Hold("invalid_purpose")
            normalized, lecture_id = self._normalize(data)
        except _Hold as exc:
            return self._state("0" * 64, "hold", reason=exc.code)
        with self._lock:
            job = self._jobs.get(lecture_id)
            if job is not None:
                if purpose == "question":
                    job["purpose"] = "question"
                return copy.deepcopy(self._states[lecture_id])
            cached = self._states.get(lecture_id) or self._load(lecture_id)
            if cached and (cached["status"] == "ready" or (
                    cached["status"] == "hold" and cached.get("reason") not in RETRYABLE_HOLDS)):
                self._remember(lecture_id, cached)
                return copy.deepcopy(cached)
            if self._closed:
                return self._state(lecture_id, "hold", reason="store_closed")
            if len(self._jobs) >= MAX_QUEUED_LECTURES:
                return self._state(lecture_id, "hold", reason="lecture_busy")
            state = self._state(lecture_id, "pending")
            self._remember(lecture_id, state)
            job = {
                "id": lecture_id, "data": normalized, "purpose": purpose,
                "sequence": self._sequence, "phase": "queued",
                "active_seconds": 0.0, "active_started": None,
                "download_seconds": {}, "download_started": None,
                "download_key": None, "iterator": None,
            }
            self._sequence += 1
            self._jobs[lecture_id] = job
            if not self._draining:
                self._draining = True
                self._executor.submit(self._drain)
            return dict(state)

    def _drain(self):
        """One actual worker; pick demand again at every generator boundary."""
        while True:
            with self._lock:
                if not self._jobs:
                    self._draining = False
                    return
                if self._stop_requested:
                    jobs = list(self._jobs.values())
                    self._jobs.clear()
                    self._draining = False
                    stop = True
                else:
                    job = min(self._jobs.values(), key=lambda item: (
                        item["purpose"] != "question", item["sequence"]
                    ))
                    job["phase"] = "running"
                    stop = False
            if stop:
                for paused in jobs:
                    iterator = paused.get("iterator")
                    if iterator is not None:
                        try:
                            iterator.close()
                            if "coverage" in paused:
                                self._save_text(
                                    self.root / paused["id"], paused["cues"],
                                    paused["samples"], paused["coverage"],
                                )
                                self._checkpoint(paused)
                        except Exception:
                            self._invalidate(paused["id"], "storage_failed")
                return
            if job["iterator"] is None:
                job["iterator"] = self._work(job["id"], job["data"])
            try:
                next(job["iterator"])
                job["phase"] = "paused"
            except StopIteration:
                with self._lock:
                    self._jobs.pop(job["id"], None)
                self._prune()
            except Exception:
                self._invalidate(job["id"], "storage_failed")
                with self._lock:
                    self._jobs.pop(job["id"], None)

    def _remember(self, lecture_id, state):
        self._states.pop(lecture_id, None)
        self._states[lecture_id] = state
        if len(self._states) > MAX_RECENT_LECTURES:
            for oldest in self._states:
                if oldest not in self._jobs and oldest != lecture_id:
                    del self._states[oldest]
                    break

    def _prune(self):
        with self._lock:
            try:
                removed = prune_archives(
                    self.root, protected=self._jobs, max_age=LECTURE_ARCHIVE_AGE,
                    max_count=MAX_LECTURE_ARCHIVES, max_bytes=MAX_LECTURE_ARCHIVE_BYTES,
                )
            except OSError:
                # Keep verified evidence available when cleanup cannot complete.
                return
            for lecture_id in removed:
                self._states.pop(lecture_id, None)

    def _should_yield(self, job):
        with self._lock:
            return self._stop_requested or (
                job["purpose"] == "prefetch" and any(
                    other is not job and other["purpose"] == "question"
                    for other in self._jobs.values()
                )
            )

    def status(self, lecture_id):
        if not isinstance(lecture_id, str) or not _ID.fullmatch(lecture_id):
            return self._state("0" * 64, "hold", reason="invalid_lecture_id")
        with self._lock:
            state = self._states.get(lecture_id)
            if state is not None:
                return copy.deepcopy(state)
            loaded = self._load(lecture_id)
            if loaded:
                return loaded
            return self._state(lecture_id, "hold", reason="unknown_lecture")

    def _load(self, lecture_id):
        folder = self.root / lecture_id
        if not (folder / "report.json").exists():
            if (folder / "checkpoint.json").exists():
                return self._state(lecture_id, "pending")
            return None
        try:
            report = self._read_report(lecture_id)
            if report["status"] == "pending":
                return self._state(lecture_id, "hold", report["progress"], "interrupted")
            return self._state(lecture_id, report["status"], report["progress"],
                               report.get("reason"), report.get("coverage"))
        except (OSError, ValueError, KeyError, TypeError):
            return self._state(lecture_id, "hold", reason="report_invalid")

    def _read_report(self, lecture_id):
        folder = self.root / lecture_id
        report = json.loads((folder / "report.json").read_text(encoding="utf-8"))
        if (
            report["version"] != FORMAT_VERSION or report["lecture_id"] != lecture_id
            or report["status"] not in ("pending", "ready", "hold")
            or type(report["progress"]) is not int or not 0 <= report["progress"] <= 100
        ):
            raise ValueError("invalid report")
        if report["status"] == "ready":
            video_stat = (folder / "source.mp4").stat()
            if (
                report["progress"] != 100
                or report["coverage"]["full_duration_sampling"] is not True
                or report["coverage"]["text_characters"] > MAX_MODEL_CHARACTERS
                or report["coverage"]["text_bytes"] > MAX_MODEL_BYTES
                or video_stat.st_size != report["video_size"]
                or video_stat.st_mtime_ns != report["video_mtime_ns"]
                or _file_hash(folder / "text.txt") != report["sha256"]
                or _file_hash(folder / "timeline.json") != report["timeline_sha256"]
                or _file_hash(folder / "samples.jsonl") != report["samples_sha256"]
            ):
                raise ValueError("invalid evidence")
        return report

    def evidence(self, lecture_id, scope):
        state = self.status(lecture_id)
        if state["status"] != "ready":
            return self._state(state["lecture_id"], "hold", state["progress"],
                               state.get("reason", "not_ready"))
        if not isinstance(scope, str) or len(scope) > MAX_SCOPE_CHARACTERS:
            return self._state(lecture_id, "hold", reason="scope_mismatch")
        try:
            scope_hash = _digest(scope.encode("utf-8"))
        except UnicodeError:
            return self._state(lecture_id, "hold", reason="scope_mismatch")
        try:
            report = self._read_report(lecture_id)
            # Disk state is authoritative even when this process cached ready.
            # _read_report also accepts persisted holds for status()/start();
            # those reports must never grant access to the old text/hash.
            if report["status"] != "ready":
                return self._invalidate(lecture_id, "report_not_ready")
            if scope_hash != report["scope_sha256"]:
                return self._state(lecture_id, "hold", reason="scope_mismatch")
            text = (self.root / lecture_id / "text.txt").read_bytes().decode("utf-8")
            if _digest(text.encode("utf-8")) != report["sha256"]:
                raise ValueError("invalid evidence")
            if len(text) > MAX_MODEL_CHARACTERS:
                return self._invalidate(lecture_id, "model_input_limit")
            if len(text.encode("utf-8")) > MAX_MODEL_BYTES:
                return self._invalidate(lecture_id, "model_input_bytes_limit")
            return {"lecture_id": lecture_id, "status": "ready", "text": text,
                    "sha256": report["sha256"], "coverage": report["coverage"]}
        except (OSError, ValueError, KeyError, TypeError, UnicodeError):
            return self._invalidate(lecture_id, "report_invalid")

    def _invalidate(self, lecture_id, reason):
        state = self._state(lecture_id, "hold", reason=reason)
        with self._lock:
            self._remember(lecture_id, state)
        return dict(state)

    def _progress(self, lecture_id, value):
        with self._lock:
            self._states[lecture_id]["progress"] = min(99, max(
                self._states[lecture_id]["progress"], int(value)
            ))

    @staticmethod
    def _active(job):
        started = job["active_started"]
        return job["active_seconds"] + (time.monotonic() - started if started is not None else 0)

    def _check_budget(self, job):
        if self._active(job) > EXTRACTION_SECONDS:
            raise _Hold("extraction_timeout")

    @staticmethod
    def _subtitle_cues(path, index, language):
        try:
            raw = path.read_bytes()
            content = raw.decode(
                "utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
            )
        except UnicodeError:
            raise _Hold("subtitle_encoding") from None
        for cue in _parse_subtitles(content):
            yield dict(cue, origin=f"subtitle-{index:02d}", language=language)

    def _checkpoint(self, job):
        folder, data = self.root / job["id"], job["data"]
        if job.pop("cues_dirty", False):
            _atomic_json(folder / "cues.json", job["cues"])
            job["cues_hash"] = _file_hash(folder / "cues.json")
        downloads = dict(job["download_seconds"])
        key = job["download_key"]
        if job["download_started"] is not None:
            downloads[key] = downloads.get(key, 0) + time.monotonic() - job["download_started"]
        checkpoint = {
            "version": CHECKPOINT_VERSION, "format_version": FORMAT_VERSION,
            "lecture_id": job["id"],
            "scope_sha256": _digest(data["scope"].encode("utf-8")),
            "source_sha256": _digest(data["source"].encode("utf-8")),
            "inputs_sha256": _digest(_json_bytes({
                "tracks": data["tracks"], "duration": data["duration"],
                "subtitles": [{"source_sha256": _digest(item["source"].encode("utf-8")),
                               "language": item["language"]} for item in data["subtitles"]],
            })),
            "video": job["video"], "subtitles": job["subtitles"],
            "subtitle_languages": [item["language"] for item in data["subtitles"]],
            "cues_sha256": job["cues_hash"], "coverage": job["coverage"],
            "journal_offset": job["journal_offset"],
            "journal_sha256": job["journal_hash"].hexdigest(),
            "sample_count": len(job["samples"]), "cursor": job["runtime"].get("cursor"),
            "active_seconds": self._active(job), "download_seconds": downloads,
            "inflight": "extract" if job["active_started"] is not None else
                        key if job["download_started"] is not None else None,
            "saved_at": time.time(),
        }
        if job["runtime"].get("reused_from"):
            checkpoint["reused_from"] = job["runtime"]["reused_from"]
        checkpoint["integrity_sha256"] = _digest(_json_bytes(checkpoint))
        _atomic_json(folder / "checkpoint.json", checkpoint)

    def _prepare(self, job):
        folder, data = self.root / job["id"], job["data"]
        job.update(
            coverage=_coverage(data["duration"], len(data["subtitles"])),
            cues=[dict(cue, kind="subtitle", origin="textTracks") for cue in data["tracks"]],
            samples=[], runtime={}, video=None, subtitles=[],
            journal_offset=0, journal_hash=hashlib.sha256(), cues_dirty=True,
        )
        folder.mkdir(parents=True, exist_ok=True)
        if (folder / "checkpoint.json").exists():
            try:
                self._restore(job)
            except _Hold:
                if not (folder / ".reuse-rollback").is_dir():
                    raise
                self._rollback_reuse(job)
                self._restore(job)
            return
        if any(folder.iterdir()):
            raise _Hold("checkpoint_missing")
        (folder / "samples.jsonl").write_bytes(b"")
        self._save_text(folder, job["cues"], [], job["coverage"])
        self._checkpoint(job)

    def _restore(self, job, *, reuse_report=None, snapshot=None, allow_reuse_tail=False):
        """Validate before any write; an uncommitted/torn journal fails closed."""
        folder, data = self.root / job["id"], job["data"]
        journal_folder = snapshot if snapshot is not None else folder
        try:
            saved = json.loads((journal_folder / "checkpoint.json").read_text(encoding="utf-8"))
            checksum = saved.pop("integrity_sha256")
            inputs = {
                "tracks": data["tracks"], "duration": data["duration"],
                "subtitles": [{"source_sha256": _digest(item["source"].encode("utf-8")),
                               "language": item["language"]} for item in data["subtitles"]],
            }
            if (
                checksum != _digest(_json_bytes(saved))
                or saved["version"] != CHECKPOINT_VERSION
                or saved["format_version"] != FORMAT_VERSION
                or saved["lecture_id"] != job["id"]
                or not _ID.fullmatch(saved["inputs_sha256"])
                or saved["scope_sha256"] != _digest(data["scope"].encode("utf-8"))
                or saved["source_sha256"] != (
                    reuse_report["source_sha256"] if reuse_report is not None
                    else _digest(data["source"].encode("utf-8"))
                )
                # Normal resumes bind exact URLs. Donor subtitle URLs may be
                # renewed; raw hashes, parsed cues and languages are checked below.
                or ((reuse_report is None or not data["subtitles"])
                    and saved["inputs_sha256"] != _digest(_json_bytes(inputs)))
            ):
                raise ValueError("binding")
            cues = [dict(cue, kind="subtitle", origin="textTracks") for cue in data["tracks"]]
            subtitles = saved["subtitles"]
            if not isinstance(subtitles, list) or len(subtitles) > len(data["subtitles"]):
                raise ValueError("subtitles")
            for index, descriptor in enumerate(subtitles):
                path = folder / f"subtitle-{index:02d}.txt"
                if (path.stat().st_size > MAX_SUBTITLE_BYTES
                        or _file_hash(path) != descriptor["sha256"]):
                    raise ValueError("subtitle hash")
                cues.extend(self._subtitle_cues(path, index, data["subtitles"][index]["language"]))
            if (_file_hash(folder / "cues.json") != saved["cues_sha256"]
                    or (folder / "cues.json").read_bytes() != _json_bytes(cues)):
                raise ValueError("cues")
            if reuse_report is not None:
                languages = [item["language"] for item in data["subtitles"]]
                if "subtitle_languages" in saved:
                    if saved["subtitle_languages"] != languages:
                        raise ValueError("languages")
                elif any(not any(cue["origin"] == f"subtitle-{i:02d}" for cue in cues)
                         for i in range(len(languages))):
                    # Older checkpoints prove languages through their cues only.
                    # An empty legacy subtitle cannot establish its language.
                    raise ValueError("unknown language")
            video = saved["video"]
            if video is not None:
                path = folder / "source.mp4"
                if (not 0 < path.stat().st_size <= MAX_VIDEO_BYTES
                        or path.stat().st_size != video["size"]
                        or _file_hash(path) != video["sha256"]
                        or len(subtitles) != len(data["subtitles"])):
                    raise ValueError("video")
            raw = (journal_folder / "samples.jsonl").read_bytes()
            if allow_reuse_tail and len(raw) > saved["journal_offset"]:
                raw = raw[:saved["journal_offset"]]
            if (len(raw) != saved["journal_offset"] or _digest(raw) != saved["journal_sha256"]
                    or (raw and not raw.endswith(b"\n"))):
                raise ValueError("journal")
            samples = [json.loads(line) for line in raw.splitlines()]
            if len(samples) != saved["sample_count"]:
                raise ValueError("sample count")
            last_time, last_frame = -1, -1
            for sample in samples:
                at = _number(sample["start"])
                if (at <= last_time or type(sample["frame"]) is not int
                        or sample["frame"] <= last_frame
                        or not _ID.fullmatch(sample["frame_sha256"])
                        or type(sample["identical_frame_reused"]) is not bool):
                    raise ValueError("sample order")
                for line in sample["lines"]:
                    score = _number(line["score"])
                    if (not isinstance(line["text"], str) or not 0 <= score <= 1
                            or type(line["low_confidence"]) is not bool
                            or line["low_confidence"] != (score < LOW_CONFIDENCE)):
                        raise ValueError("sample line")
                last_time, last_frame = at, sample["frame"]
            cursor = saved["cursor"]
            if samples and (
                video is None or not isinstance(cursor, dict)
                or cursor["next_frame"] != last_frame + 1 or cursor["timestamp"] != last_time
            ):
                raise ValueError("cursor")
            if not samples and cursor is not None:
                raise ValueError("empty cursor")
            active = _number(saved["active_seconds"])
            downloads = {key: _number(value) for key, value in saved["download_seconds"].items()}
            if active < 0 or any(value < 0 for value in downloads.values()):
                raise ValueError("budget")
            inflight = saved["inflight"]
            if inflight is not None:
                # A crash in a native call cannot reveal its exact elapsed CPU
                # time. Charge wall time since the last durable commit, including
                # downtime, conservatively; never reset the budget after restart.
                elapsed = time.time() - _number(saved["saved_at"])
                if elapsed < 0:
                    raise ValueError("clock")
                if inflight == "extract":
                    active += elapsed
                elif inflight in ("source.mp4", *(
                    f"subtitle-{i:02d}.txt" for i in range(len(data["subtitles"]))
                )):
                    downloads[inflight] = downloads.get(inflight, 0) + elapsed
                else:
                    raise ValueError("inflight")
            coverage = saved["coverage"]
            if (set(coverage) != set(job["coverage"])
                    or coverage["declared_duration_seconds"] != data["duration"]
                    or coverage["video_sha256"] != (video["sha256"] if video else None)
                    or coverage["samples"] != len(samples)
                    or coverage["subtitle_sources_completed"] != len(subtitles)):
                raise ValueError("coverage")
            runtime = {"cursor": cursor}
            if "reused_from" in saved:
                if not isinstance(saved["reused_from"], str) or not _ID.fullmatch(saved["reused_from"]):
                    raise ValueError("reuse provenance")
                runtime["reused_from"] = saved["reused_from"]
            job.update(
                cues=cues, samples=samples, coverage=coverage, video=video,
                subtitles=subtitles, runtime=runtime, cues_dirty=False,
                cues_hash=saved["cues_sha256"], journal_offset=len(raw),
                journal_hash=hashlib.sha256(raw), active_seconds=active,
                download_seconds=downloads,
            )
        except (OSError, ValueError, KeyError, TypeError, AttributeError, _Hold):
            raise _Hold("checkpoint_invalid") from None

    def _reusable_samples(self, job):
        """Read-only donor validation; signed URLs never supply content identity."""
        data = job["data"]
        for folder in self.root.iterdir():
            if folder.name == job["id"] or not _ID.fullmatch(folder.name) or not folder.is_dir():
                continue
            try:
                metadata = json.loads((folder / "report.json").read_text(encoding="utf-8"))
                if (metadata["status"] != "ready"
                        or metadata["scope_sha256"] != _digest(data["scope"].encode("utf-8"))
                        or metadata["coverage"]["declared_duration_seconds"] != data["duration"]
                        or metadata["coverage"]["video_sha256"] != job["video"]["sha256"]):
                    continue
                report = self._read_report(folder.name)
                if (report["status"] != "ready"
                        or report["scope_sha256"] != _digest(data["scope"].encode("utf-8"))):
                    continue
                donor = {
                    "id": folder.name, "data": data, "cues": [
                        dict(cue, kind="subtitle", origin="textTracks") for cue in data["tracks"]
                    ], "coverage": _coverage(data["duration"], len(data["subtitles"])),
                }
                self._restore(donor, reuse_report=report)
                coverage = donor["coverage"]
                derived = {"text_characters", "text_bytes", "subtitle_cues", "ocr_intervals"}
                if (donor["video"] != job["video"] or donor["cues"] != job["cues"]
                        or donor["journal_hash"].hexdigest() != report["samples_sha256"]
                        or not donor["samples"]
                        or coverage["full_duration_sampling"] is not True
                        or {k: v for k, v in coverage.items() if k not in derived}
                        != {k: v for k, v in report["coverage"].items() if k not in derived}):
                    continue
                last = donor["samples"][-1]
                observed = _number(coverage["observed_duration_seconds"])
                fps = _number(coverage["metadata_fps"])
                if not 0 < observed <= MAX_DURATION + 0.5 or fps <= 0:
                    continue
                interval = 1 / fps
                if (not math.isfinite(interval)
                        or abs(observed - (last["start"] + interval)) > 1e-7
                        or abs(observed - data["duration"]) > max(0.05, min(0.5, interval))):
                    continue
                seconds = math.ceil(observed - 1e-7)
                samples = donor["samples"]
                if (coverage["sampled_seconds"] != seconds
                        or coverage["expected_sampled_seconds"] != seconds
                        or len(samples) not in (seconds, seconds + 1)
                        or any(math.floor(sample["start"] + 1e-7) != index
                               for index, sample in enumerate(samples[:seconds]))
                        or (len(samples) > seconds
                            and math.floor(last["start"] + 1e-7) != seconds - 1)):
                    continue
                cursor = {
                    "next_frame": coverage["decoded_frames"],
                    "last_bin": math.floor(last["start"] + 1e-7),
                    "timestamp": last["start"],
                    "timestamp_origin": coverage["timestamp_origin_seconds"],
                    "timestamps_valid": True,
                    "tail": len(donor["samples"]) > coverage["sampled_seconds"],
                }
                if (donor["runtime"]["cursor"] != cursor
                        or last["frame"] != coverage["decoded_frames"] - 1
                        or last["start"] != coverage["last_sample_seconds"]
                        or coverage["sampled_seconds"] != coverage["expected_sampled_seconds"]
                        or coverage["sampling_gaps"] != 0
                        or any(coverage[key] is not True for key in (
                            "end_of_stream", "frame_count_matches", "timing_matches", "duration_matches"
                        ))):
                    continue
                # _restore hashed the actual donor video, subtitles, cues and
                # journal; _read_report hashed every published text artifact.
                text, timeline, _ = _render(
                    donor["cues"], donor["samples"], coverage["observed_duration_seconds"]
                )
                if (_digest(text.encode("utf-8")) != report["sha256"]
                        or _digest(_json_bytes(timeline)) != report["timeline_sha256"]):
                    continue
                return folder.name, donor["samples"], cursor
            except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, _Hold):
                continue
        return None

    def _reuse_snapshot(self, job):
        """Retain a complete rollback point, published by one directory rename."""
        folder = self.root / job["id"]
        snapshot = folder / ".reuse-rollback"
        if snapshot.exists():
            self._read_reuse_snapshot(job)
            return
        staging = folder / ".reuse-rollback.next"
        staging.mkdir(exist_ok=True)
        files = {}
        for name in ("checkpoint.json", "samples.jsonl", "text.txt", "timeline.json"):
            raw = (folder / name).read_bytes()
            _atomic_bytes(staging / name, raw)
            files[name] = _digest(raw)
        manifest = {"lecture_id": job["id"], "files": files}
        manifest["integrity_sha256"] = _digest(_json_bytes(manifest))
        _atomic_json(staging / "manifest.json", manifest)
        os.replace(staging, snapshot)
        self._read_reuse_snapshot(job)

    def _read_reuse_snapshot(self, job):
        snapshot = self.root / job["id"] / ".reuse-rollback"
        try:
            manifest = json.loads((snapshot / "manifest.json").read_text(encoding="utf-8"))
            checksum = manifest.pop("integrity_sha256")
            if (checksum != _digest(_json_bytes(manifest)) or manifest["lecture_id"] != job["id"]
                    or set(manifest["files"]) != {
                        "checkpoint.json", "samples.jsonl", "text.txt", "timeline.json"
                    }):
                raise ValueError("snapshot")
            for name, expected in manifest["files"].items():
                if _file_hash(snapshot / name) != expected:
                    raise ValueError("snapshot artifact")
            restored = dict(job)
            self._restore(restored, snapshot=snapshot)
            return restored
        except (OSError, ValueError, KeyError, TypeError, AttributeError, _Hold):
            raise _Hold("reuse_snapshot_invalid") from None

    def _rollback_reuse(self, job):
        """Recover the latest committed prefix; retain rollback and torn bytes."""
        self._read_reuse_snapshot(job)
        folder = self.root / job["id"]
        snapshot = folder / ".reuse-rollback"
        restored = dict(job)
        self._restore(restored, allow_reuse_tail=True)
        raw = (folder / "samples.jsonl").read_bytes()
        committed = raw[:restored["journal_offset"]]
        if (len(committed) != restored["journal_offset"]
                or _digest(committed) != restored["journal_hash"].hexdigest()
                or not committed.startswith((snapshot / "samples.jsonl").read_bytes())):
            raise _Hold("checkpoint_invalid")
        # Verify everything above before replacing any current evidence.
        if raw != committed:
            _atomic_bytes(folder / (".reuse-uncommitted-" + _digest(raw) + ".jsonl"), raw)
            _atomic_bytes(folder / "samples.jsonl", committed)
        self._save_text(folder, restored["cues"], restored["samples"], restored["coverage"])
        restored["active_seconds"] = max(self._active(job), restored["active_seconds"])
        restored["active_started"] = None
        self._checkpoint(restored)

    def _download_asset(self, job, source, path, limit):
        """Yield at chunk boundaries; incomplete files are re-downloaded."""
        key = path.name
        while True:
            already = job["download_seconds"].get(key, 0.0)
            if already > DOWNLOAD_SECONDS:
                raise _Hold("download_budget_exceeded")
            job["download_key"], job["download_started"] = key, time.monotonic()
            paused = False

            def progress(received, total):
                if already + time.monotonic() - job["download_started"] > DOWNLOAD_SECONDS:
                    raise _Hold("download_budget_exceeded")
                if key == "source.mp4":
                    self._progress(job["id"], 5 + 30 * received / total if total else 5)
                if self._should_yield(job):
                    raise _Pause()

            try:
                self._checkpoint(job)
                _download(source, path, limit, progress)
            except _Pause:
                paused = True
            finally:
                job["download_seconds"][key] = already + time.monotonic() - job["download_started"]
                job["download_started"], job["download_key"] = None, None
            if job["download_seconds"][key] > DOWNLOAD_SECONDS:
                raise _Hold("download_budget_exceeded")
            if not paused:
                return
            self._checkpoint(job)
            yield

    def _get_ocr(self):
        if self._ocr is None:
            self._ocr = _make_ocr()
        return self._ocr

    def _work(self, lecture_id, data):
        folder = self.root / lecture_id
        job = self._jobs[lecture_id]
        reason = None
        try:
            self._prepare(job)
        except _Hold as exc:
            self._invalidate(lecture_id, exc.code)
            return
        coverage, cues, samples = job["coverage"], job["cues"], job["samples"]
        job["runtime"]["samples"] = samples
        try:
            for index in range(len(job["subtitles"]), len(data["subtitles"])):
                subtitle = data["subtitles"][index]
                destination = folder / f"subtitle-{index:02d}.txt"
                try:
                    yield from self._download_asset(job, subtitle["source"], destination, MAX_SUBTITLE_BYTES)
                except _Hold as exc:
                    if exc.code == "download_size_limit":
                        raise _Hold("subtitle_size_limit") from None
                    raise
                cues.extend(self._subtitle_cues(destination, index, subtitle["language"]))
                job["subtitles"].append({"sha256": _file_hash(destination)})
                coverage["subtitle_sources_completed"] += 1
                job["cues_dirty"] = True
                self._checkpoint(job)
                yield
            video = folder / "source.mp4"
            if job["video"] is None:
                yield from self._download_asset(job, data["source"], video, MAX_VIDEO_BYTES)
                coverage["video_sha256"] = _file_hash(video)
                job["video"] = {"sha256": coverage["video_sha256"], "size": video.stat().st_size}
                self._checkpoint(job)
                yield
            self._progress(lecture_id, 40)
            reusable = self._reusable_samples(job)
            if reusable is not None and len(reusable[1]) > len(samples):
                try:
                    self._reuse_snapshot(job)
                except Exception:
                    self._invalidate(lecture_id, "reuse_snapshot_invalid")
                    return
                job["reuse_active"] = True
                job["runtime"].update(
                    reusable_from=reusable[0], reusable_samples=reusable[1],
                    reusable_cursor=reusable[2],
                )

            def emit(sample):
                if (
                    not math.isfinite(sample["start"]) or sample["start"] < 0
                    or (samples and sample["start"] <= samples[-1]["start"])
                ):
                    raise _Hold("video_timing_unverified")
                encoded = _json_bytes(sample) + b"\n"
                with (folder / "samples.jsonl").open("ab") as journal:
                    journal.write(encoded)
                    journal.flush()
                    os.fsync(journal.fileno())
                samples.append(sample)
                job["journal_offset"] += len(encoded)
                job["journal_hash"].update(encoded)
                coverage["samples"] += 1
                coverage["last_sample_seconds"] = sample["start"]
                coverage["low_confidence_lines"] += sum(
                    line["low_confidence"] for line in sample["lines"]
                )
                coverage["unclear_samples"] += not any(
                    line["text"].strip() for line in sample["lines"]
                )
                coverage["identical_frame_reuses"] += sample["identical_frame_reused"]
                self._progress(lecture_id, 40 + 50 * min(sample["start"] / data["duration"], 1))
                self._checkpoint(job)

            emit.runtime = job["runtime"]
            emit.check_budget = lambda: self._check_budget(job)
            emit.get_ocr = self._get_ocr
            stream = None
            try:
                while True:
                    self._check_budget(job)
                    job["active_started"] = time.monotonic()
                    done = False
                    try:
                        self._checkpoint(job)
                        if stream is None:
                            stream = _extract(video, data["duration"], emit, coverage)
                        if stream is None:  # Original injectable synchronous API.
                            done = True
                        else:
                            try:
                                next(stream)
                            except StopIteration:
                                done = True
                    finally:
                        job["active_seconds"] = self._active(job)
                        job["active_started"] = None
                    self._check_budget(job)
                    self._checkpoint(job)
                    if done:
                        break
                    if self._should_yield(job):
                        self._save_text(folder, cues, samples, coverage)
                    yield
            finally:
                if stream is not None:
                    stream.close()
            if not coverage["full_duration_sampling"]:
                raise _Hold("coverage_incomplete")
            if any(cue["end"] > coverage["observed_duration_seconds"] + 1 for cue in cues):
                raise _Hold("subtitle_out_of_bounds")
        except _Hold as exc:
            reason = exc.code
        except (ImportError, ModuleNotFoundError):
            reason = "ocr_dependency_missing"
        except Exception:
            reason = "extraction_failed"
        if reason and job.get("reuse_active"):
            try:
                self._rollback_reuse(job)
            except Exception:
                reason = "storage_failed"
            self._invalidate(lecture_id, reason)
            return
        try:
            text = self._save_text(folder, cues, samples, coverage)
            if len(text) > MAX_MODEL_CHARACTERS:
                reason = reason or "model_input_limit"
            if len(text.encode("utf-8")) > MAX_MODEL_BYTES:
                reason = reason or "model_input_bytes_limit"
            if reason and job.get("reuse_active"):
                self._rollback_reuse(job)
                self._invalidate(lecture_id, reason)
                return
            # Failed extraction can leave an uncommitted in-memory cursor.
            # Keep the last durable boundary if failure reporting is interrupted.
            if reason is None or reason in RETRYABLE_HOLDS:
                self._checkpoint(job)
            with self._lock:
                progress = self._states[lecture_id]["progress"] if reason else 100
            report = {
                "version": FORMAT_VERSION, "lecture_id": lecture_id,
                "status": "hold" if reason else "ready", "progress": progress,
                "scope_sha256": _digest(data["scope"].encode("utf-8")),
                "source_sha256": _digest(data["source"].encode("utf-8")),
                "sha256": _digest(text.encode("utf-8")),
                "timeline_sha256": _file_hash(folder / "timeline.json"),
                "samples_sha256": _file_hash(folder / "samples.jsonl"),
                "coverage": coverage,
            }
            if job["runtime"].get("reused_from"):
                report["reused_from"] = job["runtime"]["reused_from"]
            if not reason:
                video_stat = (folder / "source.mp4").stat()
                report["video_size"] = video_stat.st_size
                report["video_mtime_ns"] = video_stat.st_mtime_ns
            if reason:
                report["reason"] = reason
            _atomic_json(folder / "report.json", report)
            state = self._state(lecture_id, report["status"], progress, reason, coverage)
        except Exception:
            if job.get("reuse_active"):
                try:
                    self._rollback_reuse(job)
                except Exception:
                    pass
            state = self._state(lecture_id, "hold", reason="storage_failed")
        with self._lock:
            self._remember(lecture_id, state)

    @staticmethod
    def _save_text(folder, cues, samples, coverage):
        text, timeline, intervals = _render(
            cues, samples, coverage["observed_duration_seconds"]
        )
        _atomic_bytes(folder / "text.txt", text.encode("utf-8"))
        _atomic_json(folder / "timeline.json", timeline)
        coverage.update(
            text_characters=len(text), text_bytes=len(text.encode("utf-8")),
            subtitle_cues=len(cues), ocr_intervals=intervals
        )
        return text
