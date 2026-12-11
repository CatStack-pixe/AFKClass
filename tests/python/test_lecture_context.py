"""Contract, real-short-video, OCR-failure and network-boundary regression tests.

Run from the workspace: python -B -m unittest discover -s course_assistant -p test_lecture_context.py
All generated files live under Temp; no real network or model download is used.
"""

from __future__ import annotations

import copy
import hashlib
import io
import json
import os
import shutil
import socket
import ssl
import tempfile
import threading
import time
import types
import unittest
import urllib.request
import urllib.response
from concurrent.futures import ThreadPoolExecutor
from email.message import Message
from enum import Enum
from pathlib import Path
from unittest import mock

import lecture_context as lc

try:
    import cv2
    import numpy as np
except ImportError:
    cv2 = np = None


TEMP = Path(__file__).resolve().parents[2] / ".tmp"
SOURCE = "https://s1.ananas.chaoxing.com/media/full.mp4?signature=PRIVATE_SOURCE_SIGNATURE"
SUBTITLE = "https://s1.ananas.chaoxing.com/media/full.vtt?signature=PRIVATE_TRACK_SIGNATURE"


def request(**changes):
    data = {
        "scope": "course/chapter/video",
        "source": SOURCE,
        "duration": 3,
        "tracks": [
            {"start": 1, "end": 2, "text": "middle subtitle"},
            {"start": 0, "end": 0.75, "text": "first subtitle"},
            {"start": 2, "end": 3, "text": "last subtitle"},
        ],
        "subtitles": [],
    }
    data.update(changes)
    return data


def result(text="frame text", score=0.95):
    if text is None:
        return types.SimpleNamespace(txts=None, scores=None, boxes=None)
    return types.SimpleNamespace(txts=(text,), scores=(score,))


def sequence_ocr(*items):
    return mock.Mock(side_effect=[result(*item) if isinstance(item, tuple) else result(item)
                                  for item in items])


class StoreCase(unittest.TestCase):
    def setUp(self):
        TEMP.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix="lecture-tests-", dir=TEMP)
        self.base = Path(self.temporary.name)
        self.stores = []

    def tearDown(self):
        for store in self.stores:
            store.close()
        self.temporary.cleanup()

    def store(self, root=None):
        store = lc.LectureStore(root or self.base / f"store-{len(self.stores)}")
        self.stores.append(store)
        return store

    def wait(self, store, lecture_id):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            state = store.status(lecture_id)
            self.assertGreaterEqual(state["progress"], 0)
            self.assertLessEqual(state["progress"], 100)
            if state["status"] != "pending":
                return state
            time.sleep(0.005)
        self.fail("lecture worker did not finish")

    def body(self, store, lecture_id):
        return (store.root / lecture_id / "text.txt").read_text(encoding="utf-8")

    def timeline(self, store, lecture_id):
        return json.loads((store.root / lecture_id / "timeline.json").read_text(encoding="utf-8"))

    @staticmethod
    def fake_download(source, destination, limit, progress=None):
        destination.write_bytes(b"local video fixture")
        if progress:
            progress(19, 19)

    @staticmethod
    def fake_extract(video, duration, emit, coverage):
        for index in range(3):
            emit({"start": float(index), "frame": index, "frame_sha256": str(index),
                  "lines": [{"text": f"OCR {index}", "score": 0.9, "low_confidence": False}],
                  "identical_frame_reused": False})
        coverage.update(
            full_duration_sampling=True, observed_duration_seconds=duration,
            sampled_seconds=3, expected_sampled_seconds=3,
            decoded_frames=3, metadata_frames=3, metadata_fps=1,
            frame_count_matches=True, timing_matches=True, duration_matches=True,
            end_of_stream=True, timestamp_origin_seconds=0,
        )

    def run_fake(self, data=None, store=None):
        store = store or self.store()
        with mock.patch.object(lc, "_download", side_effect=self.fake_download), \
                mock.patch.object(lc, "_extract", side_effect=self.fake_extract):
            initial = store.start(data or request())
            state = self.wait(store, initial["lecture_id"])
        return store, state


class ContractTests(StoreCase):
    def test_archive_limit_preserves_active_evidence_and_unmanaged_folders(self):
        store = self.store()
        pinned = "a" * 64
        expired = "b" * 64
        for name in (pinned, expired, "keep"):
            path = store.root / name
            path.mkdir()
            (path / "source.mp4").write_bytes(b"fixture")
        with mock.patch.object(lc, "MAX_LECTURE_ARCHIVE_BYTES", 7), \
                mock.patch.dict(store._jobs, {pinned: {}}):
            store._prune()
        self.assertEqual({path.name for path in store.root.iterdir()}, {pinned, "keep"})

    def test_download_timeout_resumes_checkpoint_after_restart(self):
        directory = self.base / "retry"
        with self.store(directory) as first:
            with mock.patch.object(lc, "_download", side_effect=lc._Hold("download_timeout")):
                lecture_id = first.start(request())["lecture_id"]
                self.assertEqual(self.wait(first, lecture_id)["reason"], "download_timeout")
        second = self.store(directory)
        self.assertEqual(second.status(lecture_id)["reason"], "download_timeout")
        _, ready = self.run_fake(store=second)
        self.assertEqual(ready["lecture_id"], lecture_id)
        self.assertEqual(ready["status"], "ready")

    def test_legacy_material_without_checkpoint_is_preserved_before_any_new_work(self):
        for files in (
            {"text.txt": b"old recognized words", "timeline.json": b"[{\"old\":true}]"},
            {"subtitle-00.txt": b"old complete subtitle"},
            {"text.txt": b"sole surviving transcript"},
            {"samples.jsonl": b"old sample journal"},
            {"unknown-old-evidence.dat": b"preserve unfamiliar legacy material"},
        ):
            with self.subTest(files=tuple(files)):
                store = self.store()
                lecture_id = store._normalize(request())[1]
                folder = store.root / lecture_id
                folder.mkdir()
                for name, data in files.items():
                    (folder / name).write_bytes(data)
                with mock.patch.object(lc, "_download") as download, \
                        mock.patch.object(lc, "_extract") as extract:
                    result = self.wait(store, store.start(request())["lecture_id"])
                self.assertEqual(result["status"], "hold")
                self.assertEqual(result["reason"], "checkpoint_missing")
                self.assertEqual({p.name: p.read_bytes() for p in folder.iterdir()}, files)
                download.assert_not_called()
                extract.assert_not_called()

    def test_actual_api_full_text_chronology_hash_and_private_status(self):
        store, state = self.run_fake()
        self.assertEqual(state["status"], "ready", state)
        lecture_id = state["lecture_id"]
        self.assertRegex(lecture_id, r"^[0-9a-f]{64}$")
        evidence = store.evidence(lecture_id, request()["scope"])
        self.assertEqual(evidence["status"], "ready")
        text = evidence["text"]
        self.assertLess(text.index("first subtitle"), text.index("middle subtitle"))
        self.assertLess(text.index("middle subtitle"), text.index("last subtitle"))
        for word in ["first subtitle", "middle subtitle", "last subtitle", "OCR 0", "OCR 1", "OCR 2"]:
            self.assertIn(word, text)
        self.assertEqual(evidence["sha256"], hashlib.sha256(text.encode()).hexdigest())
        self.assertEqual(text, self.body(store, lecture_id))
        self.assertEqual(state["coverage"], evidence["coverage"])
        self.assertFalse(state["coverage"]["frame_by_frame"])
        self.assertEqual(state["coverage"]["recognition_accuracy"], "unverified")
        self.assertNotIn("text", state)
        self.assertNotIn("source", state)
        self.assertNotIn("PRIVATE_", json.dumps(state))
        for path in (store.root / lecture_id).iterdir():
            self.assertNotIn(b"PRIVATE_SOURCE_SIGNATURE", path.read_bytes())

    def test_scope_binding_and_nonready_and_path_traversal(self):
        store, state = self.run_fake()
        rejected = store.evidence(state["lecture_id"], "a different course")
        self.assertEqual(rejected["status"], "hold")
        self.assertEqual(rejected["reason"], "scope_mismatch")
        self.assertNotIn("text", rejected)
        for invalid_scope in [None, "\ud800", "s" * (lc.MAX_SCOPE_CHARACTERS + 1)]:
            self.assertEqual(store.evidence(state["lecture_id"], invalid_scope)["reason"],
                             "scope_mismatch")
        self.assertEqual(store.evidence(state["lecture_id"], request()["scope"])["status"], "ready")
        for invalid in ["../report", "", "A" * 64, None, []]:
            self.assertEqual(store.status(invalid)["reason"], "invalid_lecture_id")
            self.assertEqual(store.evidence(invalid, "any")["status"], "hold")
        self.assertEqual(store.status("e" * 64)["reason"], "unknown_lecture")

    def test_restart_reads_complete_report_without_network_or_ocr(self):
        store, state = self.run_fake()
        lecture_id = state["lecture_id"]
        expected = store.evidence(lecture_id, request()["scope"])
        store.close()
        other = self.store(store.root)
        with mock.patch.object(lc, "_download", side_effect=AssertionError("network used")), \
                mock.patch.object(lc, "_extract", side_effect=AssertionError("extract used")):
            self.assertEqual(other.status(lecture_id)["status"], "ready")
            self.assertEqual(other.start(request())["status"], "ready")
            self.assertEqual(other.evidence(lecture_id, request()["scope"]), expected)

    def test_identity_binds_all_evidence_inputs(self):
        store = self.store()
        values = [request()]
        for field, value in [
            ("scope", "other/scope"), ("source", SOURCE + "2"), ("duration", 3.1),
        ]:
            values.append(request(**{field: value}))
        for key, value in [("text", "changed"), ("start", 0.9), ("end", 2.1)]:
            data = request()
            data["tracks"][0][key] = value
            values.append(data)
        for source, language in [(SUBTITLE, "zh"), (SUBTITLE + "2", "zh"), (SUBTITLE, "en")]:
            values.append(request(subtitles=[{"source": source, "language": language}]))
        with mock.patch.object(lc, "_download", side_effect=self.fake_download), \
                mock.patch.object(lc, "_extract", side_effect=self.fake_extract):
            identities = [store.start(value)["lecture_id"] for value in values]
            store.close()
        self.assertEqual(len(set(identities)), len(identities))

    def test_concurrent_start_is_idempotent_and_uses_own_single_worker(self):
        store = self.store()
        entered, release = threading.Event(), threading.Event()
        worker_names = []

        def download(*args, **kwargs):
            worker_names.append(threading.current_thread().name)
            entered.set()
            if not release.wait(5):
                raise AssertionError("test gate timed out")
            return self.fake_download(*args, **kwargs)

        with mock.patch.object(lc, "_download", side_effect=download) as network, \
                mock.patch.object(lc, "_extract", side_effect=self.fake_extract) as extract:
            with ThreadPoolExecutor(max_workers=12, thread_name_prefix="solver-fixture") as callers:
                states = list(callers.map(lambda _: store.start(request()), range(40)))
            self.assertTrue(entered.wait(2))
            self.assertEqual(len({value["lecture_id"] for value in states}), 1)
            self.assertTrue(all(value["status"] == "pending" for value in states))
            self.assertEqual(store.evidence(states[0]["lecture_id"], request()["scope"])["reason"],
                             "not_ready")
            release.set()
            self.assertEqual(self.wait(store, states[0]["lecture_id"])["status"], "ready")
            self.assertEqual(network.call_count, 1)
            self.assertEqual(extract.call_count, 1)
            self.assertTrue(all(name.startswith("lecture-ocr") for name in worker_names))

    def test_input_snapshot_and_returned_coverage_are_not_mutable_store_state(self):
        store = self.store()
        entered, release = threading.Event(), threading.Event()
        data = request()

        def download(*args, **kwargs):
            entered.set()
            release.wait(5)
            return self.fake_download(*args, **kwargs)

        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_extract", side_effect=self.fake_extract):
            initial = store.start(data)
            self.assertTrue(entered.wait(2))
            data["tracks"][0]["text"] = "mutated after start"
            data["scope"] = "mutated scope"
            release.set()
            state = self.wait(store, initial["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertIn("middle subtitle", store.evidence(initial["lecture_id"], request()["scope"])["text"])
        state["coverage"]["limitations"].clear()
        self.assertTrue(store.status(initial["lecture_id"])["coverage"]["limitations"])

    def test_corrupt_body_timeline_and_sample_journal_are_held_after_restart(self):
        for name in ("text.txt", "timeline.json", "samples.jsonl", "source.mp4"):
            with self.subTest(name=name):
                store, state = self.run_fake(store=self.store(self.base / name))
                path = store.root / state["lecture_id"] / name
                path.write_bytes(path.read_bytes() + b"tampered")
                self.assertEqual(store.evidence(state["lecture_id"], request()["scope"])["reason"],
                                 "report_invalid")
                restarted = self.store(store.root)
                self.assertEqual(restarted.status(state["lecture_id"])["reason"], "report_invalid")

    def test_character_limit_preserves_more_than_one_million_characters(self):
        original = "whole OCR " + "字" * 1_000_001 + " COMPLETE_END"
        extract = self.fake_extract

        def oversized_ocr(video, duration, emit, coverage):
            def replace_first(sample):
                if sample["frame"] == 0:
                    sample["lines"][0]["text"] = original
                emit(sample)
            extract(video, duration, replace_first, coverage)

        self.fake_extract = oversized_ocr
        store, state = self.run_fake()
        self.assertEqual(state["status"], "hold")
        self.assertEqual(state["reason"], "model_input_limit")
        self.assertIn(original, self.body(store, state["lecture_id"]))
        self.assertNotIn("text", store.evidence(state["lecture_id"], request()["scope"]))

    def test_duration_limit_holds_before_scheduling(self):
        data = request(duration=lc.MAX_DURATION + 1)
        store = self.store()
        with mock.patch.object(lc, "_download") as download:
            state = store.start(data)
        self.assertEqual(state["reason"], "duration_limit")
        self.assertEqual(data["tracks"][-1]["text"], "last subtitle")
        download.assert_not_called()

    def test_entry_limits_accept_boundaries_and_hold_overflow_before_worker(self):
        store = self.store()
        cue = {"start": 0, "end": 1, "text": ""}
        text_cue = dict(cue, text="t" * lc.MAX_CUE_CHARACTERS)
        subtitle = {"source": SUBTITLE, "language": "zh"}
        prefix = "https://ananas.chaoxing.com/a.mp4?q="
        max_url = prefix + "x" * (lc.MAX_URL_CHARACTERS - len(prefix))
        valid = [
            request(scope="s" * lc.MAX_SCOPE_CHARACTERS),
            request(source=max_url),
            request(tracks=[cue] * lc.MAX_TRACKS),
            request(tracks=[text_cue]),
            request(tracks=[text_cue] * 50),
            request(subtitles=[subtitle] * lc.MAX_SUBTITLES),
            request(subtitles=[dict(subtitle, language="l" * lc.MAX_LANGUAGE_CHARACTERS)]),
            request(duration=lc.MAX_DURATION),
        ]
        for index, data in enumerate(valid):
            with self.subTest(boundary=index):
                _, identity = store._normalize(data)
                self.assertRegex(identity, r"^[0-9a-f]{64}$")
        invalid = [
            (request(scope="s" * (lc.MAX_SCOPE_CHARACTERS + 1)), "scope_limit"),
            (request(source=max_url + "x"), "source_url_limit"),
            (request(tracks=[cue] * (lc.MAX_TRACKS + 1)), "track_count_limit"),
            (request(tracks=[dict(cue, text="t" * (lc.MAX_CUE_CHARACTERS + 1))]),
             "cue_text_limit"),
            (request(tracks=[text_cue] * 50 + [dict(cue, text="x")]), "track_text_limit"),
            (request(subtitles=[subtitle] * (lc.MAX_SUBTITLES + 1)), "subtitle_count_limit"),
            (request(subtitles=[dict(subtitle, language="l" * (lc.MAX_LANGUAGE_CHARACTERS + 1))]),
             "subtitle_language_limit"),
            (request(subtitles=[dict(subtitle, source=max_url + "x")]), "source_url_limit"),
            (request(duration=lc.MAX_DURATION + 0.01), "duration_limit"),
        ]
        with mock.patch.object(store._executor, "submit") as submit:
            for data, reason in invalid:
                with self.subTest(reason=reason):
                    state = store.start(data)
                    self.assertEqual(state["status"], "hold")
                    self.assertEqual(state["reason"], reason)
            submit.assert_not_called()

    def test_utf8_body_byte_budget_holds_without_truncation(self):
        with mock.patch.object(lc, "MAX_MODEL_BYTES", 32):
            store, state = self.run_fake()
        self.assertEqual(state["reason"], "model_input_bytes_limit")
        self.assertIn("last subtitle", self.body(store, state["lecture_id"]))
        self.assertIn("OCR 2", self.body(store, state["lecture_id"]))

    def test_disk_revocation_blocks_cached_ready_and_invalidates_memory(self):
        # FINAL-01: keep the original text/hash, but revoke the disk report.
        for status, full in [("hold", False), ("pending", False), ("ready", False)]:
            with self.subTest(disk_status=status):
                store, state = self.run_fake()
                lecture_id = state["lecture_id"]
                path = store.root / lecture_id / "report.json"
                report = json.loads(path.read_text(encoding="utf-8"))
                original_hash = report["sha256"]
                report["status"] = status
                report["coverage"]["full_duration_sampling"] = full
                path.write_text(json.dumps(report), encoding="utf-8")
                evidence = store.evidence(lecture_id, request()["scope"])
                self.assertEqual(evidence["status"], "hold")
                self.assertNotIn("text", evidence)
                self.assertNotIn("sha256", evidence)
                self.assertEqual(store.status(lecture_id)["status"], "hold")
                self.assertEqual(store.start(request())["status"], "hold")
                self.assertEqual(hashlib.sha256(
                    (store.root / lecture_id / "text.txt").read_bytes()
                ).hexdigest(), original_hash)

    def test_invalid_requests_return_fixed_codes_and_no_payload(self):
        store = self.store()
        for data in [None, [], request(scope=""), request(duration=True),
                     request(duration=float("nan")), request(duration=10**1000),
                     request(tracks=[{"start": 1, "end": 0, "text": "private"}]),
                     request(tracks=[{"start": 0, "end": 8, "text": "private"}])]:
            with self.subTest(data_type=type(data).__name__):
                value = store.start(data)
                self.assertEqual(value["status"], "hold")
                self.assertRegex(value["reason"], r"^[a-z_]+$")
                self.assertNotIn("private", json.dumps(value))
        with self.assertRaises(ValueError):
            lc.LectureStore(self.base / "unused", workers=2)

    def test_network_exception_text_never_escapes(self):
        store = self.store()
        with mock.patch.object(lc, "_download", side_effect=RuntimeError(SOURCE)):
            state = self.wait(store, store.start(request())["lecture_id"])
        self.assertEqual(state["reason"], "extraction_failed")
        self.assertIn("last subtitle", self.body(store, state["lecture_id"]))
        for path in (store.root / state["lecture_id"]).iterdir():
            self.assertNotIn(b"PRIVATE_SOURCE_SIGNATURE", path.read_bytes())


@unittest.skipIf(cv2 is None, "local cv2/numpy are required for short-video tests")
class VideoTests(StoreCase):
    def make_video(self, count=12, fps=4):
        path = self.base / "short.mp4"
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (64, 48))
        self.assertTrue(writer.isOpened())
        try:
            for index in range(count):
                writer.write(np.full((48, 64, 3), 15 + index * 16, dtype=np.uint8))
        finally:
            writer.release()
        return path

    def run_video(self, engine, data=None, capture=None):
        video = self.make_video()
        store = self.store()

        def download(source, destination, limit, progress=None):
            destination.write_bytes(video.read_bytes())

        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            if capture is not None:
                with mock.patch.object(cv2, "VideoCapture", return_value=capture):
                    state = self.wait(store, store.start(data or request())["lecture_id"])
            else:
                state = self.wait(store, store.start(data or request())["lecture_id"])
        return store, state

    def test_real_short_mp4_covers_each_second_and_actual_last_frame(self):
        engine = sequence_ocr("start", "second", "third", "ACTUAL_TAIL")
        store, state = self.run_video(engine)
        self.assertEqual(state["status"], "ready", state)
        evidence = store.evidence(state["lecture_id"], request()["scope"])
        self.assertIn("ACTUAL_TAIL", evidence["text"])
        coverage = evidence["coverage"]
        self.assertEqual(coverage["decoded_frames"], 12)
        self.assertEqual(coverage["sampled_seconds"], 3)
        self.assertEqual(coverage["expected_sampled_seconds"], 3)
        self.assertEqual(coverage["samples"], 4)
        self.assertAlmostEqual(coverage["last_sample_seconds"], 2.75)
        self.assertAlmostEqual(coverage["observed_duration_seconds"], 3)
        self.assertTrue(coverage["full_duration_sampling"])
        self.assertTrue(coverage["end_of_stream"])
        self.assertEqual(engine.call_count, 4)

    def test_repeats_low_scores_and_reappearing_lines_are_retained(self):
        engine = sequence_ocr(("same", 0.95), ("same", 0.01),
                              ("different", 0.9), ("same", 0.0))
        store, state = self.run_video(engine)
        self.assertEqual(state["status"], "ready", state)
        text = self.body(store, state["lecture_id"])
        self.assertEqual(text.count("same"), 2)
        self.assertIn("[LOW_CONFIDENCE score=0.010000]", text)
        self.assertIn("[LOW_CONFIDENCE score=0.000000]", text)
        intervals = [item for item in self.timeline(store, state["lecture_id"]) if item["kind"] == "ocr"]
        self.assertEqual(len(intervals), 3)
        self.assertEqual(intervals[0]["samples"], 2)
        self.assertEqual(intervals[0]["end"], 2)
        self.assertEqual(intervals[-1]["end"], 3)
        self.assertEqual(state["coverage"]["low_confidence_lines"], 2)

    def test_blank_or_unreadable_is_explicit_and_breaks_repeat_compression(self):
        engine = sequence_ocr("same", None, "same", None)
        store, state = self.run_video(engine, request(tracks=[]))
        self.assertEqual(state["status"], "ready", state)
        text = self.body(store, state["lecture_id"])
        self.assertEqual(text.count("same"), 2)
        self.assertEqual(text.count("BLANK_OR_UNREADABLE"), 2)
        self.assertEqual(state["coverage"]["unclear_samples"], 2)
        self.assertEqual(state["coverage"]["subtitle_cues"], 0)

    def test_ocr_exception_keeps_prior_ocr_and_all_subtitles(self):
        engine = mock.Mock(side_effect=[result("retained before failure"), RuntimeError(SOURCE)])
        store, state = self.run_video(engine)
        self.assertEqual(state["status"], "hold")
        text = self.body(store, state["lecture_id"])
        self.assertIn("retained before failure", text)
        self.assertIn("last subtitle", text)
        self.assertNotIn("PRIVATE_SOURCE_SIGNATURE", text)

    def test_invalid_rapidocr_result_holds_instead_of_silently_zipping(self):
        engine = mock.Mock(return_value=types.SimpleNamespace(txts=("one", "lost"), scores=(0.9,)))
        store, state = self.run_video(engine)
        self.assertEqual(state["reason"], "ocr_result_invalid")

    def test_declared_duration_does_not_truncate_actual_video(self):
        engine = sequence_ocr("start", "second", "third", "tail beyond declared duration")
        store, state = self.run_video(engine, request(duration=1, tracks=[]))
        self.assertEqual(state["reason"], "duration_mismatch")
        self.assertIn("tail beyond declared duration", self.body(store, state["lecture_id"]))
        report = json.loads((store.root / state["lecture_id"] / "report.json").read_bytes())
        self.assertEqual(report["coverage"]["decoded_frames"], 12)

    class Capture:
        def __init__(self, count=12, reported=12, fail=None, zero_times=False,
                     same_frames=False, fps=4):
            self.count, self.reported, self.fail = count, reported, fail
            self.zero_times, self.same_frames, self.fps = zero_times, same_frames, fps
            self.index, self.released = -1, False

        def isOpened(self):
            return True

        def get(self, prop):
            if prop == cv2.CAP_PROP_FPS:
                return self.fps
            if prop == cv2.CAP_PROP_FRAME_COUNT:
                return self.reported
            if prop == cv2.CAP_PROP_POS_MSEC:
                return 0 if self.zero_times else self.index * 1000 / self.fps
            return 0

        def grab(self):
            self.index += 1
            return self.index < self.count

        def retrieve(self):
            if self.index == self.fail:
                return False, None
            value = 0 if self.same_frames else self.index
            return True, np.full((4, 4, 3), value, dtype=np.uint8)

        def release(self):
            self.released = True

    def test_inaccurate_frame_metadata_never_truncates_or_claims_ready(self):
        for reported in [8, 16]:
            with self.subTest(reported=reported):
                capture = self.Capture(reported=reported)
                engine = sequence_ocr("start", "middle", "late", "tail")
                store, state = self.run_video(engine, capture=capture)
                self.assertEqual(state["reason"], "frame_count_mismatch")
                self.assertIn("tail", self.body(store, state["lecture_id"]))
                self.assertTrue(capture.released)

    def test_frame_failure_between_sample_boundaries_is_hold(self):
        capture = self.Capture(fail=1)
        store, state = self.run_video(mock.Mock(return_value=result("first frame")), capture=capture)
        self.assertEqual(state["reason"], "frame_read_failed")
        self.assertIn("first frame", self.body(store, state["lecture_id"]))
        self.assertTrue(capture.released)

    def test_missing_presentation_timestamps_are_not_claimed_verified(self):
        capture = self.Capture(zero_times=True)
        store, state = self.run_video(mock.Mock(return_value=result("retained")), capture=capture)
        self.assertEqual(state["reason"], "video_timing_unverified")
        self.assertIn("retained", self.body(store, state["lecture_id"]))

    def test_only_exact_identical_frames_skip_ocr(self):
        capture = self.Capture(same_frames=True)
        engine = mock.Mock(return_value=result("identical frame"))
        _, state = self.run_video(engine, capture=capture)
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 1)
        self.assertEqual(state["coverage"]["identical_frame_reuses"], 3)

    def test_sparse_frames_expose_unsampled_seconds(self):
        capture = self.Capture(count=2, reported=2, fps=0.5)
        store, state = self.run_video(mock.Mock(return_value=result()), request(duration=4),
                                      capture=capture)
        self.assertEqual(state["reason"], "sampling_gap")
        self.assertIn("frame text", self.body(store, state["lecture_id"]))

    def test_extraction_wall_clock_limit_is_hold_with_prior_subtitles(self):
        with mock.patch.object(lc, "EXTRACTION_SECONDS", -1):
            store, state = self.run_video(mock.Mock(return_value=result()))
        self.assertEqual(state["reason"], "extraction_timeout")
        self.assertIn("last subtitle", self.body(store, state["lecture_id"]))


@unittest.skipIf(cv2 is None, "local cv2/numpy are required for reuse tests")
class ReuseTests(StoreCase):
    def ready_donor(self, data=None, root=None, subtitle_bytes=None):
        data = data or request()
        video = VideoTests.make_video(self)
        store = self.store(root)
        self.video_bytes = video.read_bytes()

        def download(source, destination, limit, progress=None):
            if destination.name.startswith("subtitle-"):
                destination.write_bytes(
                    subtitle_bytes if subtitle_bytes is not None else
                    b"WEBVTT\n\n00:00.000 --> 00:03.000\ncomplete remote cue\n"
                )
            else:
                destination.write_bytes(self.video_bytes)

        self.download = download
        engine = sequence_ocr("donor start", ("donor middle", 0.2), None, "donor tail")
        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            state = self.wait(store, store.start(data)["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 4)
        store.close()
        return store, state["lecture_id"]

    def test_signed_source_change_reuses_verified_ready_samples_without_ocr(self):
        old, old_id = self.ready_donor()
        data = request(source=SOURCE + "&renewed=1")
        resumed = self.store(old.root)
        with mock.patch.object(lc, "_download", side_effect=self.download) as download, \
                mock.patch.object(lc, "_make_ocr", side_effect=AssertionError("duplicate OCR")) as ocr:
            state = self.wait(resumed, resumed.start(data)["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        ocr.assert_not_called()
        self.assertEqual(download.call_count, 1)
        new_id = state["lecture_id"]
        self.assertNotEqual(new_id, old_id)
        self.assertEqual(self.body(resumed, new_id), self.body(old, old_id))
        coverage = state["coverage"]
        self.assertEqual(coverage["decoded_frames"], 12)
        self.assertEqual(coverage["samples"], 4)
        self.assertEqual(coverage["last_sample_seconds"], 2.75)
        self.assertTrue(coverage["end_of_stream"])
        for name in ("report.json", "checkpoint.json"):
            saved = json.loads((resumed.root / new_id / name).read_text(encoding="utf-8"))
            self.assertEqual(saved["source_sha256"], lc._digest(data["source"].encode("utf-8")))
            self.assertEqual(saved["reused_from"], old_id)

    def park_partial(self, data=None):
        """Stop an isolated new ID before introducing any ready donor."""
        data = data or request(source=SOURCE + "&renewed=1")
        store = self.store()
        entered, release = threading.Event(), threading.Event()

        def recognize(frame):
            entered.set()
            self.assertTrue(release.wait(5))
            return result("authoritative partial OCR")

        with mock.patch.object(lc, "_download", side_effect=self.download), \
                mock.patch.object(lc, "_make_ocr", return_value=recognize):
            lecture_id = store.start(data)["lecture_id"]
            self.assertTrue(entered.wait(3))
            store.close(wait=False)
            release.set()
            store.close()
        folder = store.root / lecture_id
        self.assertEqual(json.loads((folder / "checkpoint.json").read_bytes())["sample_count"], 1)
        return store, lecture_id, folder

    def copy_donor(self, old, old_id, root):
        shutil.copytree(old.root / old_id, root / old_id)

    def test_changed_scope_video_duration_or_cue_inputs_never_reuse(self):
        donor_data = request(subtitles=[{"source": SUBTITLE, "language": "zh"}])
        old, old_id = self.ready_donor(donor_data)
        changes = [
            ("scope", {"scope": "another course/chapter/video"}),
            ("video", {}),
            ("duration", {"duration": 3.4}),
            ("track-text", {"tracks": [dict(cue, text="different") for cue in donor_data["tracks"]]}),
            ("track-time", {"tracks": [dict(cue, start=0.1) for cue in donor_data["tracks"]]}),
            ("subtitle-text", {}),
            ("subtitle-time", {}),
            ("language", {"subtitles": [{"source": SUBTITLE, "language": "en"}]}),
            ("subtitle-count", {"subtitles": []}),
        ]
        for label, change in changes:
            with self.subTest(change=label):
                root = self.base / label
                root.mkdir()
                self.copy_donor(old, old_id, root)
                store = self.store(root)
                data = dict(donor_data, source=SOURCE + "&case=" + label, **change)

                def download(source, destination, limit, progress=None):
                    self.download(source, destination, limit, progress)
                    if label == "video" and destination.name == "source.mp4":
                        # A different valid file with the same duration/frame layout.
                        destination.write_bytes(self.video_bytes + b"different bytes")
                    elif label == "subtitle-text" and destination.name.startswith("subtitle-"):
                        destination.write_bytes(
                            b"WEBVTT\n\n00:00.000 --> 00:03.000\ndifferent remote cue\n"
                        )
                    elif label == "subtitle-time" and destination.name.startswith("subtitle-"):
                        destination.write_bytes(
                            b"WEBVTT\n\n00:00.100 --> 00:03.000\ncomplete remote cue\n"
                        )

                engine = mock.Mock(return_value=result("fresh OCR"))
                with mock.patch.object(lc, "_download", side_effect=download), \
                        mock.patch.object(lc, "_make_ocr", return_value=engine):
                    state = self.wait(store, store.start(data)["lecture_id"])
                self.assertEqual(engine.call_count, 4, state)
                report = json.loads((root / state["lecture_id"] / "report.json").read_bytes())
                self.assertNotIn("reused_from", report)
                self.assertIn("fresh OCR", self.body(store, state["lecture_id"]))
                if label == "duration":
                    self.assertEqual(state["reason"], "duration_mismatch")
                else:
                    self.assertEqual(state["status"], "ready", state)

    def test_resigned_subtitle_url_and_equivalent_encoding_reuse_with_current_binding(self):
        old_data = request(subtitles=[{"source": SUBTITLE, "language": "zh"}])
        old, old_id = self.ready_donor(old_data)
        data = request(source=SOURCE + "&renewed=1", subtitles=[
            {"source": SUBTITLE + "&renewed=1", "language": "zh"}
        ])
        store = self.store(old.root)

        def download(source, destination, limit, progress=None):
            if destination.name.startswith("subtitle-"):
                destination.write_bytes(
                    "1\r\n00:00:00,000 --> 00:00:03,000\r\ncomplete remote cue\r\n".encode("utf-16")
                )
            else:
                self.download(source, destination, limit, progress)

        with mock.patch.object(lc, "_download", side_effect=download) as network, \
                mock.patch.object(lc, "_make_ocr", side_effect=AssertionError("duplicate OCR")) as ocr:
            state = self.wait(store, store.start(data)["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(network.call_count, 2)
        ocr.assert_not_called()
        self.assertEqual(self.body(store, state["lecture_id"]), self.body(old, old_id))
        checkpoint = json.loads((store.root / state["lecture_id"] / "checkpoint.json").read_bytes())
        expected_inputs = {
            "tracks": store._normalize(data)[0]["tracks"], "duration": 3.0,
            "subtitles": [{"source_sha256": lc._digest(data["subtitles"][0]["source"].encode()),
                           "language": "zh"}],
        }
        self.assertEqual(checkpoint["inputs_sha256"], lc._digest(lc._json_bytes(expected_inputs)))

    def test_damaged_or_incomplete_donor_is_skipped_without_modifying_it(self):
        data = request(subtitles=[{"source": SUBTITLE, "language": "zh"}])
        old, old_id = self.ready_donor(data)
        cases = [
            "text.txt", "timeline.json", "samples.jsonl", "cues.json", "subtitle-00.txt",
            "checkpoint.json", "report.json", "video-same-stat", "hold", "failed",
            "incomplete", "missing-checkpoint", "render-text", "render-timeline", "cursor",
        ]
        for damage in cases:
            with self.subTest(damage=damage):
                root = self.base / ("bad-" + damage)
                root.mkdir()
                self.copy_donor(old, old_id, root)
                folder = root / old_id
                report_path = folder / "report.json"
                if damage in ("hold", "failed", "incomplete"):
                    report = json.loads(report_path.read_bytes())
                    if damage == "incomplete":
                        report["coverage"]["full_duration_sampling"] = False
                    else:
                        report["status"] = "hold" if damage == "hold" else "failed"
                    report_path.write_bytes(lc._json_bytes(report))
                elif damage == "video-same-stat":
                    path = folder / "source.mp4"
                    stat = path.stat()
                    raw = path.read_bytes()
                    path.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
                    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
                    self.assertEqual(path.stat().st_size, stat.st_size)
                    self.assertEqual(path.stat().st_mtime_ns, stat.st_mtime_ns)
                elif damage == "missing-checkpoint":
                    (folder / "checkpoint.json").unlink()
                elif damage == "cursor":
                    path = folder / "checkpoint.json"
                    saved = json.loads(path.read_bytes())
                    saved["cursor"]["timestamp_origin"] = 123
                    del saved["integrity_sha256"]
                    saved["integrity_sha256"] = lc._digest(lc._json_bytes(saved))
                    path.write_bytes(lc._json_bytes(saved))
                elif damage.startswith("render-"):
                    name = "text.txt" if damage == "render-text" else "timeline.json"
                    path = folder / name
                    path.write_bytes(b"not derived from the journal")
                    report = json.loads(report_path.read_bytes())
                    report["sha256" if name == "text.txt" else "timeline_sha256"] = lc._file_hash(path)
                    report_path.write_bytes(lc._json_bytes(report))
                else:
                    path = folder / damage
                    path.write_bytes(path.read_bytes() + b"tampered")
                original = {file.name: file.read_bytes() for file in folder.iterdir() if file.is_file()}
                store = self.store(root)
                engine = mock.Mock(return_value=result("fresh OCR"))
                with mock.patch.object(lc, "_download", side_effect=self.download), \
                        mock.patch.object(lc, "_make_ocr", return_value=engine):
                    state = self.wait(store, store.start(dict(data, source=SOURCE + "&new=1"))["lecture_id"])
                self.assertEqual(state["status"], "ready", state)
                self.assertEqual(engine.call_count, 4)
                self.assertEqual(
                    {file.name: file.read_bytes() for file in folder.iterdir() if file.is_file()}, original
                )

    def test_valid_partial_keeps_its_ocr_prefix_and_reuses_remaining_samples(self):
        old, old_id = self.ready_donor()
        partial, lecture_id, folder = self.park_partial()
        prefix = (folder / "samples.jsonl").read_bytes()
        original = {name: (folder / name).read_bytes() for name in
                    ("checkpoint.json", "samples.jsonl", "text.txt", "timeline.json")}
        self.copy_donor(old, old_id, partial.root)
        resumed = self.store(partial.root)
        with mock.patch.object(lc, "_download", side_effect=AssertionError("redownload")) as download, \
                mock.patch.object(lc, "_make_ocr", side_effect=AssertionError("duplicate OCR")) as ocr:
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(state["lecture_id"], lecture_id)
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(prefix))
        text = self.body(resumed, lecture_id)
        self.assertIn("authoritative partial OCR", text)
        self.assertNotIn("donor start", text)
        self.assertIn("donor tail", text)
        self.assertEqual(state["coverage"]["low_confidence_lines"], 1)
        self.assertEqual(state["coverage"]["unclear_samples"], 1)
        for name, raw in original.items():
            self.assertEqual((folder / ".reuse-rollback" / name).read_bytes(), raw)

    def test_corrupt_partial_checkpoint_is_held_before_reuse_or_writes(self):
        old, old_id = self.ready_donor()
        partial, _, folder = self.park_partial()
        self.copy_donor(old, old_id, partial.root)
        path = folder / "samples.jsonl"
        path.write_bytes(path.read_bytes() + b"torn")
        original = {file.name: file.read_bytes() for file in folder.iterdir()}
        resumed = self.store(partial.root)
        with mock.patch.object(lc, "_download") as download, mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["reason"], "checkpoint_invalid")
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertEqual({file.name: file.read_bytes() for file in folder.iterdir()}, original)

    def test_reuse_preserves_full_decode_and_tail_failure_gates_and_rolls_back(self):
        old, old_id = self.ready_donor()
        for failure in ("frame-count", "between-samples", "tail"):
            with self.subTest(failure=failure):
                partial, _, folder = self.park_partial()
                prefix = (folder / "samples.jsonl").read_bytes()
                self.copy_donor(old, old_id, partial.root)
                real_capture = cv2.VideoCapture
                retrieved = []

                def capture(path):
                    decoder = real_capture(path)

                    def retrieve():
                        retrieved.append(len(retrieved))
                        if ((failure == "between-samples" and len(retrieved) == 2)
                                or (failure == "tail" and len(retrieved) == 12)):
                            return False, None
                        return decoder.retrieve()

                    return types.SimpleNamespace(
                        isOpened=decoder.isOpened, grab=decoder.grab, retrieve=retrieve,
                        release=decoder.release, get=lambda prop: decoder.get(prop) + (
                            1 if failure == "frame-count" and prop == cv2.CAP_PROP_FRAME_COUNT else 0
                        ),
                    )

                resumed = self.store(partial.root)
                with mock.patch.object(lc, "_download") as download, \
                        mock.patch.object(lc, "_make_ocr") as ocr, \
                        mock.patch.object(cv2, "VideoCapture", side_effect=capture):
                    state = self.wait(resumed, resumed.start(request(
                        source=SOURCE + "&renewed=1"))["lecture_id"])
                self.assertEqual(state["reason"], "frame_count_mismatch" if failure == "frame-count"
                                 else "frame_read_failed")
                self.assertEqual(len(retrieved), 2 if failure == "between-samples" else 12)
                download.assert_not_called()
                ocr.assert_not_called()
                self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(prefix))
                self.assertEqual(
                    json.loads((folder / "checkpoint.json").read_bytes())["sample_count"],
                    {"frame-count": 4, "between-samples": 1, "tail": 3}[failure],
                )
                self.assertEqual((folder / ".reuse-rollback" / "samples.jsonl").read_bytes(), prefix)
                self.assertFalse((folder / "report.json").exists())

    def interrupted_reuse(self, crash=False, interrupt_at=2):
        old, old_id = self.ready_donor()
        partial, lecture_id, folder = self.park_partial()
        original = {name: (folder / name).read_bytes() for name in
                    ("samples.jsonl", "text.txt", "timeline.json")}
        self.copy_donor(old, old_id, partial.root)
        resumed = self.store(partial.root)
        real_atomic = lc._atomic_json
        interrupted = threading.Event()

        class SimulatedCrash(BaseException):
            pass

        def atomic(path, value):
            if (path == folder / "checkpoint.json" and value["sample_count"] == interrupt_at
                    and not interrupted.is_set()):
                interrupted.set()
                if crash:
                    raise SimulatedCrash()
                raise OSError("injected checkpoint replacement failure")
            return real_atomic(path, value)

        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr, \
                mock.patch.object(lc, "_atomic_json", side_effect=atomic):
            resumed.start(request(source=SOURCE + "&renewed=1"))
            if crash:
                self.assertTrue(interrupted.wait(3))
                resumed.close()
                state = resumed.status(lecture_id)
            else:
                state = self.wait(resumed, lecture_id)
        self.assertTrue(interrupted.is_set())
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertFalse((folder / "report.json").exists())
        return resumed, lecture_id, folder, original, state

    def test_failed_reuse_commit_rolls_back_and_retry_uses_the_valid_partial(self):
        stopped, lecture_id, folder, original, state = self.interrupted_reuse()
        self.assertEqual(state["status"], "hold")
        for name, raw in original.items():
            self.assertEqual((folder / name).read_bytes(), raw)
        saved = json.loads((folder / "checkpoint.json").read_bytes())
        self.assertEqual(saved["sample_count"], 1)
        resumed = self.store(stopped.root)
        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(original["samples.jsonl"]))
        self.assertEqual(state["coverage"]["samples"], 4)
        self.assertEqual(lecture_id, state["lecture_id"])

    def test_crash_between_journal_and_checkpoint_recovers_verified_snapshot(self):
        stopped, lecture_id, folder, original, state = self.interrupted_reuse(crash=True)
        self.assertEqual(state["status"], "pending")
        saved = json.loads((folder / "checkpoint.json").read_bytes())
        self.assertEqual(saved["sample_count"], 1)
        self.assertGreater((folder / "samples.jsonl").stat().st_size, saved["journal_offset"])
        resumed = self.store(stopped.root)
        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(original["samples.jsonl"]))
        self.assertEqual(state["coverage"]["samples"], 4)
        last = json.loads((folder / "checkpoint.json").read_bytes())
        self.assertGreaterEqual(last["active_seconds"], saved["active_seconds"])
        self.assertEqual(last["coverage"], json.loads((folder / "report.json").read_bytes())["coverage"])
        self.assertEqual(resumed.evidence(lecture_id, request()["scope"])["status"], "ready")

    def test_corrupt_rollback_snapshot_after_crash_fails_before_any_write(self):
        stopped, _, folder, _, _ = self.interrupted_reuse(crash=True)
        path = folder / ".reuse-rollback" / "samples.jsonl"
        path.write_bytes(path.read_bytes() + b"damaged backup")
        original = {str(file.relative_to(folder)): file.read_bytes()
                    for file in folder.rglob("*") if file.is_file()}
        resumed = self.store(stopped.root)
        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["status"], "hold")
        self.assertEqual(state["reason"], "reuse_snapshot_invalid")
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertEqual({str(file.relative_to(folder)): file.read_bytes()
                          for file in folder.rglob("*") if file.is_file()}, original)

    def test_gracefully_paused_reuse_replays_its_own_checkpoint_without_ocr(self):
        old, old_id = self.ready_donor()
        partial, lecture_id, folder = self.park_partial()
        self.copy_donor(old, old_id, partial.root)
        resumed = self.store(partial.root)
        real_atomic = lc._atomic_json
        entered, release = threading.Event(), threading.Event()

        def atomic(path, value):
            real_atomic(path, value)
            if (path == folder / "checkpoint.json" and value["sample_count"] == 2
                    and not entered.is_set()):
                entered.set()
                self.assertTrue(release.wait(5))

        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr, \
                mock.patch.object(lc, "_atomic_json", side_effect=atomic):
            resumed.start(request(source=SOURCE + "&renewed=1"))
            self.assertTrue(entered.wait(3))
            resumed.close(wait=False)
            release.set()
            resumed.close()
        download.assert_not_called()
        ocr.assert_not_called()
        prefix = (folder / "samples.jsonl").read_bytes()
        checkpoint = json.loads((folder / "checkpoint.json").read_bytes())
        self.assertEqual(checkpoint["sample_count"], 2)
        self.assertEqual(checkpoint["reused_from"], old_id)
        self.assertIsNone(checkpoint["inflight"])
        final = self.store(partial.root)
        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(final, final.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(lecture_id, state["lecture_id"])
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(prefix))
        self.assertIn("authoritative partial OCR", self.body(final, lecture_id))

    def test_legacy_checkpoint_proves_nonempty_subtitle_language_from_cues(self):
        data = request(subtitles=[{"source": SUBTITLE, "language": "zh"}])
        old, old_id = self.ready_donor(data)
        path = old.root / old_id / "checkpoint.json"
        saved = json.loads(path.read_bytes())
        del saved["subtitle_languages"]
        # Older writers published text after their last checkpoint.
        for key in ("text_characters", "text_bytes", "subtitle_cues", "ocr_intervals"):
            saved["coverage"][key] = 0
        del saved["integrity_sha256"]
        saved["integrity_sha256"] = lc._digest(lc._json_bytes(saved))
        path.write_bytes(lc._json_bytes(saved))
        store = self.store(old.root)
        with mock.patch.object(lc, "_download", side_effect=self.download), \
                mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(store, store.start(dict(data, source=SOURCE + "&new=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        ocr.assert_not_called()

    def test_empty_subtitle_requires_proof_of_matching_language(self):
        data = request(subtitles=[{"source": SUBTITLE, "language": "zh"}])
        old, old_id = self.ready_donor(data, subtitle_bytes=b"WEBVTT\n\n")
        for legacy, language in ((False, "zh"), (False, "en"), (True, "zh")):
            with self.subTest(legacy=legacy, language=language):
                root = self.base / f"empty-{legacy}-{language}"
                root.mkdir()
                self.copy_donor(old, old_id, root)
                if legacy:
                    path = root / old_id / "checkpoint.json"
                    saved = json.loads(path.read_bytes())
                    del saved["subtitle_languages"]
                    del saved["integrity_sha256"]
                    saved["integrity_sha256"] = lc._digest(lc._json_bytes(saved))
                    path.write_bytes(lc._json_bytes(saved))
                store = self.store(root)
                engine = mock.Mock(return_value=result("fresh OCR"))
                with mock.patch.object(lc, "_download", side_effect=self.download), \
                        mock.patch.object(lc, "_make_ocr", return_value=engine):
                    state = self.wait(store, store.start(dict(
                        data, source=SOURCE + "&new=1",
                        subtitles=[{"source": SUBTITLE, "language": language}]
                    ))["lecture_id"])
                self.assertEqual(state["status"], "ready", state)
                self.assertEqual(engine.call_count, 0 if not legacy and language == "zh" else 4)

    def test_actual_donor_report_must_still_be_ready_and_in_scope_after_initial_lookup(self):
        old, old_id = self.ready_donor()
        for change in ({"status": "hold"}, {"scope_sha256": "0" * 64}):
            with self.subTest(change=change):
                root = self.base / next(iter(change))
                root.mkdir()
                self.copy_donor(old, old_id, root)
                store = self.store(root)
                read_report = store._read_report

                def read(lecture_id):
                    report = read_report(lecture_id)
                    return dict(report, **change) if lecture_id == old_id else report

                engine = mock.Mock(return_value=result("fresh OCR"))
                with mock.patch.object(lc, "_download", side_effect=self.download), \
                        mock.patch.object(lc, "_make_ocr", return_value=engine), \
                        mock.patch.object(store, "_read_report", side_effect=read):
                    state = self.wait(store, store.start(request(source=SOURCE + "&new=1"))["lecture_id"])
                self.assertEqual(state["status"], "ready", state)
                self.assertEqual(engine.call_count, 4)
                self.assertNotIn("reused_from", json.loads(
                    (root / state["lecture_id"] / "report.json").read_bytes()
                ))

    def test_later_crash_preserves_newer_committed_prefix_without_donor(self):
        stopped, lecture_id, folder, _, _ = self.interrupted_reuse(crash=True, interrupt_at=3)
        checkpoint = json.loads((folder / "checkpoint.json").read_bytes())
        self.assertEqual(checkpoint["sample_count"], 2)
        torn = (folder / "samples.jsonl").read_bytes()
        committed = torn[:checkpoint["journal_offset"]]
        donor_id = checkpoint["reused_from"]
        (stopped.root / donor_id).rename(stopped.root / "removed-donor")
        # An old rollback point must not charge known paused time or erase
        # the newer, valid checkpoint and the donor text already committed there.
        checkpoint.update(inflight=None, saved_at=time.time() - 100_000)
        del checkpoint["integrity_sha256"]
        checkpoint["integrity_sha256"] = lc._digest(lc._json_bytes(checkpoint))
        (folder / "checkpoint.json").write_bytes(lc._json_bytes(checkpoint))
        snapshot = folder / ".reuse-rollback"
        original = json.loads((snapshot / "checkpoint.json").read_bytes())
        original["saved_at"] = time.time() - 100_000
        del original["integrity_sha256"]
        original["integrity_sha256"] = lc._digest(lc._json_bytes(original))
        (snapshot / "checkpoint.json").write_bytes(lc._json_bytes(original))
        manifest = json.loads((snapshot / "manifest.json").read_bytes())
        manifest["files"]["checkpoint.json"] = lc._file_hash(snapshot / "checkpoint.json")
        del manifest["integrity_sha256"]
        manifest["integrity_sha256"] = lc._digest(lc._json_bytes(manifest))
        (snapshot / "manifest.json").write_bytes(lc._json_bytes(manifest))
        resumed = self.store(stopped.root)
        engine = sequence_ocr("new third", "new tail")
        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        download.assert_not_called()
        self.assertEqual(engine.call_count, 2)
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(committed))
        self.assertEqual((folder / (".reuse-uncommitted-" + lc._digest(torn) + ".jsonl")).read_bytes(), torn)
        self.assertIn("donor middle", self.body(resumed, lecture_id))
        self.assertIn("new tail", self.body(resumed, lecture_id))
        self.assertLess(json.loads((folder / "checkpoint.json").read_bytes())["active_seconds"], 30)

    def test_invalid_current_checkpoint_is_not_replaced_by_older_rollback_snapshot(self):
        stopped, _, folder, _, _ = self.interrupted_reuse(crash=True, interrupt_at=3)
        path = folder / "checkpoint.json"
        path.write_bytes(path.read_bytes() + b"corrupt binding")
        original = {str(file.relative_to(folder)): file.read_bytes()
                    for file in folder.rglob("*") if file.is_file()}
        resumed = self.store(stopped.root)
        with mock.patch.object(lc, "_download") as download, \
                mock.patch.object(lc, "_make_ocr") as ocr:
            state = self.wait(resumed, resumed.start(request(source=SOURCE + "&renewed=1"))["lecture_id"])
        self.assertEqual(state["reason"], "checkpoint_invalid")
        download.assert_not_called()
        ocr.assert_not_called()
        self.assertEqual({str(file.relative_to(folder)): file.read_bytes()
                          for file in folder.rglob("*") if file.is_file()}, original)


@unittest.skipIf(cv2 is None, "local cv2/numpy are required for reuse integrity tests")
class ReuseIntegrityTests(StoreCase):
    ready_donor = ReuseTests.ready_donor

    @staticmethod
    def save_checkpoint(path, checkpoint):
        checkpoint.pop("integrity_sha256", None)
        checkpoint["integrity_sha256"] = lc._digest(lc._json_bytes(checkpoint))
        path.write_bytes(lc._json_bytes(checkpoint))

    def test_missing_sample_bin_in_self_consistent_donor_falls_back_to_fresh_ocr(self):
        data = request(tracks=[])
        video = VideoTests.make_video(self, count=3, fps=1)
        video_bytes = video.read_bytes()

        def download(source, destination, limit, progress=None):
            destination.write_bytes(video_bytes)

        donor = self.store()
        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_make_ocr", return_value=mock.Mock(return_value=result("donor"))):
            donor_id = donor.start(data)["lecture_id"]
            self.assertEqual(self.wait(donor, donor_id)["status"], "ready")
        donor.close()
        folder = donor.root / donor_id
        samples = [json.loads(line) for line in (folder / "samples.jsonl").read_bytes().splitlines()]
        samples.pop(1)
        raw = b"".join(lc._json_bytes(sample) + b"\n" for sample in samples)
        report = json.loads((folder / "report.json").read_bytes())
        checkpoint = json.loads((folder / "checkpoint.json").read_bytes())
        text, timeline, intervals = lc._render([], samples, 3.0)
        (folder / "samples.jsonl").write_bytes(raw)
        (folder / "text.txt").write_bytes(text.encode())
        (folder / "timeline.json").write_bytes(lc._json_bytes(timeline))
        coverage = report["coverage"]
        coverage.update(samples=2, text_characters=len(text), text_bytes=len(text.encode()),
                        ocr_intervals=intervals)
        checkpoint.update(sample_count=2, journal_offset=len(raw),
                          journal_sha256=lc._digest(raw), coverage=coverage)
        self.save_checkpoint(folder / "checkpoint.json", checkpoint)
        report.update(sha256=lc._digest(text.encode()),
                      timeline_sha256=lc._digest(lc._json_bytes(timeline)),
                      samples_sha256=lc._digest(raw))
        (folder / "report.json").write_bytes(lc._json_bytes(report))
        before = {path.name: path.read_bytes() for path in folder.iterdir() if path.is_file()}
        current = self.store(donor.root)
        engine = mock.Mock(return_value=result("fresh"))
        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            state = self.wait(current, current.start(dict(data, source=SOURCE + "&gap=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 3)
        self.assertNotIn("reused_from", json.loads(
            (current.root / state["lecture_id"] / "report.json").read_bytes()))
        self.assertEqual(before, {path.name: path.read_bytes() for path in folder.iterdir() if path.is_file()})

    def test_overflowing_donor_duration_falls_back_to_fresh_ocr(self):
        old, old_id = self.ready_donor()
        folder = old.root / old_id
        report = json.loads((folder / "report.json").read_bytes())
        checkpoint = json.loads((folder / "checkpoint.json").read_bytes())
        report["coverage"]["observed_duration_seconds"] = 1e308
        checkpoint["coverage"]["observed_duration_seconds"] = 1e308
        self.save_checkpoint(folder / "checkpoint.json", checkpoint)
        (folder / "report.json").write_bytes(lc._json_bytes(report))
        current = self.store(old.root)
        engine = mock.Mock(return_value=result("fresh"))
        with mock.patch.object(lc, "_download", side_effect=self.download), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            state = self.wait(current, current.start(request(source=SOURCE + "&overflow=1"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 4)
        self.assertNotIn("reused_from", json.loads(
            (current.root / state["lecture_id"] / "report.json").read_bytes()))

    def test_append_failure_and_report_crash_preserve_committed_cursor_for_restart(self):
        class Crash(BaseException):
            pass

        video_bytes = VideoTests.make_video(self, count=6, fps=2).read_bytes()
        store = self.store()
        data = request(source=SOURCE + "&append-open-failure=1")
        real_open, real_atomic = Path.open, lc._atomic_json
        attempts = 0
        crashed = threading.Event()

        def open_file(path, mode="r", *args, **kwargs):
            nonlocal attempts
            if path.name == "samples.jsonl" and mode == "ab" and path.parent.parent == store.root:
                attempts += 1
                if attempts == 3:
                    raise OSError("synthetic append-open failure before writing")
            return real_open(path, mode, *args, **kwargs)

        def atomic(path, value):
            if path.name == "report.json" and path.parent.parent == store.root:
                crashed.set()
                raise Crash()
            return real_atomic(path, value)

        def download(source, destination, limit, progress=None):
            destination.write_bytes(video_bytes)

        with mock.patch.object(Path, "open", autospec=True, side_effect=open_file), \
                mock.patch.object(lc, "_atomic_json", side_effect=atomic), \
                mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_make_ocr", return_value=mock.Mock(return_value=result("committed"))):
            lecture_id = store.start(data)["lecture_id"]
            self.assertTrue(crashed.wait(5))
            store.close()
        folder = store.root / lecture_id
        raw = (folder / "samples.jsonl").read_bytes()
        checkpoint = json.loads((folder / "checkpoint.json").read_bytes())
        self.assertEqual(checkpoint["sample_count"], 2)
        self.assertEqual(checkpoint["cursor"]["next_frame"], 3)
        self.assertEqual(checkpoint["journal_offset"], len(raw))
        self.assertEqual(checkpoint["journal_sha256"], lc._digest(raw))
        self.assertFalse((folder / "report.json").exists())
        resumed = self.store(store.root)
        engine = mock.Mock(return_value=result("resumed"))
        with mock.patch.object(lc, "_download", side_effect=AssertionError("unexpected redownload")), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            state = self.wait(resumed, resumed.start(data)["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 2)
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(raw))


@unittest.skipIf(cv2 is None, "local cv2/numpy are required for scheduling tests")
class SchedulingTests(StoreCase):
    def setUp(self):
        super().setUp()
        self.videos = {}
        for label, base in [("A", 10), ("B", 90), ("C", 170)]:
            path = self.base / f"{label}.mp4"
            writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), 4, (64, 48))
            self.assertTrue(writer.isOpened())
            for index in range(8):
                writer.write(np.full((48, 64, 3), base + index * 4, dtype=np.uint8))
            writer.release()
            self.videos[label] = path.read_bytes()

    @staticmethod
    def data(label="A", purpose="prefetch", subtitles=False):
        return request(
            source=SOURCE + "&job=" + label, duration=2, tracks=[
                {"start": 0, "end": 2, "text": "complete caller subtitle"}
            ],
            subtitles=[{"source": SUBTITLE, "language": "zh"}] if subtitles else [],
            purpose=purpose,
        )

    def download(self, source, destination, limit, progress=None):
        if destination.name.startswith("subtitle-"):
            destination.write_bytes(b"WEBVTT\n\n00:00.000 --> 00:02.000\nwhole remote cue\n")
        else:
            destination.write_bytes(self.videos[source.rsplit("&job=", 1)[1]])
        if progress:
            progress(destination.stat().st_size, destination.stat().st_size)

    @staticmethod
    def label(frame):
        value = float(frame.mean())
        return "A" if value < 70 else "B" if value < 150 else "C"

    def parked(self, subtitles=False, clock=None, stop_at=1):
        """Gracefully stop at a committed real-video sample."""
        entered, release = threading.Event(), threading.Event()
        store = self.store()
        calls = []

        def recognize(frame):
            calls.append(round(float(frame.mean())))
            if len(calls) == stop_at:
                entered.set()
                self.assertTrue(release.wait(5))
            if clock:
                clock["offset"] += 1
            return result("first accepted OCR" if len(calls) == 1 else f"accepted OCR {len(calls)}")

        with mock.patch.object(lc, "_download", side_effect=self.download), \
                mock.patch.object(lc, "_make_ocr", return_value=recognize):
            state = store.start(self.data(subtitles=subtitles))
            self.assertTrue(entered.wait(3))
            store.close(wait=False)
            release.set()
            store.close(wait=True)
        self.assertEqual(len(calls), stop_at)
        self.assertEqual(store.status(state["lecture_id"])["status"], "pending")
        folder = store.root / state["lecture_id"]
        checkpoint = json.loads((folder / "checkpoint.json").read_text(encoding="utf-8"))
        self.assertEqual(checkpoint["sample_count"], stop_at)
        self.assertIsNone(checkpoint["inflight"])
        self.assertFalse((folder / "report.json").exists())
        return store, state["lecture_id"], folder

    def test_running_prefetch_yields_after_sample_and_demand_overtakes_backlog(self):
        store = self.store()
        entered, release = threading.Event(), threading.Event()
        events, threads = [], set()
        active, peak = 0, 0

        def recognize(frame):
            nonlocal active, peak
            label = self.label(frame)
            active += 1
            peak = max(peak, active)
            threads.add(threading.current_thread().name)
            try:
                events.append(label)
                if len(events) == 1:
                    entered.set()
                    self.assertTrue(release.wait(5))
                return result(f"{label} frame {round(float(frame.mean()))}")
            finally:
                active -= 1

        with mock.patch.object(lc, "_download", side_effect=self.download) as network, \
                mock.patch.object(lc, "_make_ocr", return_value=recognize) as models:
            a = store.start(self.data("A"))
            self.assertTrue(entered.wait(3))
            b = store.start(self.data("B"))
            c = store.start(self.data("C", "question"))
            for _ in range(12):
                self.assertEqual(store.start(self.data("C", "prefetch"))["lecture_id"],
                                 c["lecture_id"])
            self.assertEqual(len(store._jobs), 3)
            self.assertEqual(store.evidence(a["lecture_id"], request()["scope"])["status"], "hold")
            release.set()
            states = [self.wait(store, value["lecture_id"]) for value in [c, a, b]]
            self.assertTrue(all(value["status"] == "ready" for value in states), states)
            self.assertEqual(models.call_count, 1)
            self.assertEqual(network.call_count, 3)
        self.assertEqual(events, ["A", "C", "C", "C", "A", "A", "B", "B", "B"])
        self.assertEqual(peak, 1)
        self.assertEqual(len(threads), 1)
        journal = (store.root / a["lecture_id"] / "samples.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(line)["frame"] for line in journal], [0, 4, 7])
        self.assertEqual(store.evidence(a["lecture_id"], request()["scope"])["coverage"]["samples"], 3)

    def test_same_id_queued_promotion_and_active_promotion_do_not_duplicate_work(self):
        store = self.store()
        entered, release = threading.Event(), threading.Event()
        events = []

        def recognize(frame):
            events.append(self.label(frame))
            if len(events) == 1:
                entered.set()
                self.assertTrue(release.wait(5))
            return result(f"sample {len(events)}")

        with mock.patch.object(lc, "_download", side_effect=self.download), \
                mock.patch.object(lc, "_make_ocr", return_value=recognize):
            a = store.start(self.data("A"))
            self.assertTrue(entered.wait(3))
            b = store.start(self.data("B"))
            c = store.start(self.data("C"))
            # Active A and queued C are both promoted, without changing IDs.
            self.assertEqual(store.start(self.data("A", "question"))["lecture_id"], a["lecture_id"])
            self.assertEqual(store.start(self.data("C", "question"))["lecture_id"], c["lecture_id"])
            self.assertEqual(store.start(self.data("C", "prefetch"))["lecture_id"], c["lecture_id"])
            release.set()
            for value in [a, b, c]:
                self.assertEqual(self.wait(store, value["lecture_id"])["status"], "ready")
        self.assertEqual(events, ["A"] * 3 + ["C"] * 3 + ["B"] * 3)
        self.assertEqual(store.start(self.data("A", "invalid"))["reason"], "invalid_purpose")
        self.assertEqual(store.start({key: value for key, value in self.data("A").items()
                                      if key != "purpose"})["lecture_id"], a["lecture_id"])

    def test_stopped_store_recovers_full_subtitles_video_and_journal_without_reocr(self):
        old, lecture_id, folder = self.parked(subtitles=True)
        prefix = (folder / "samples.jsonl").read_bytes()
        video_hash = hashlib.sha256((folder / "source.mp4").read_bytes()).hexdigest()
        resumed = self.store(old.root)
        self.assertEqual(resumed.status(lecture_id)["status"], "pending")
        engine = mock.Mock(side_effect=[result("second OCR"), result("last OCR")])
        with mock.patch.object(lc, "_download", side_effect=AssertionError("redownload")), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            self.assertEqual(resumed.start(self.data(subtitles=True, purpose="question"))["lecture_id"],
                             lecture_id)
            state = self.wait(resumed, lecture_id)
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 2)
        text = resumed.evidence(lecture_id, request()["scope"])["text"]
        for expected in ["complete caller subtitle", "whole remote cue",
                         "first accepted OCR", "second OCR", "last OCR"]:
            self.assertIn(expected, text)
        self.assertEqual(text.count("first accepted OCR"), 1)
        self.assertTrue((folder / "samples.jsonl").read_bytes().startswith(prefix))
        self.assertEqual(hashlib.sha256((folder / "source.mp4").read_bytes()).hexdigest(), video_hash)
        self.assertTrue(state["coverage"]["full_duration_sampling"])
        for path in folder.iterdir():
            self.assertNotIn(b"PRIVATE_SOURCE_SIGNATURE", path.read_bytes())
            self.assertNotIn(b"PRIVATE_TRACK_SIGNATURE", path.read_bytes())

    def test_inflight_crash_snapshot_recovers_only_committed_prefix(self):
        entered, release = threading.Event(), threading.Event()
        calls = 0

        def recognize(frame):
            nonlocal calls
            calls += 1
            if calls == 2:
                entered.set()
                self.assertTrue(release.wait(5))
            return result("committed first" if calls == 1 else "uncommitted second")

        old = self.store()
        with mock.patch.object(lc, "_download", side_effect=self.download), \
                mock.patch.object(lc, "_make_ocr", return_value=recognize):
            initial = old.start(self.data())
            self.assertTrue(entered.wait(3))
            clone_root = self.base / "crash-copy"
            folder = old.root / initial["lecture_id"]
            cloned = clone_root / initial["lecture_id"]
            shutil.copytree(folder, cloned)
            checkpoint = json.loads((cloned / "checkpoint.json").read_text())
            self.assertEqual(checkpoint["inflight"], "extract")
            self.assertEqual(checkpoint["sample_count"], 1)
            old.close(wait=False)
            release.set()
            old.close()
        restarted = self.store(clone_root)
        engine = mock.Mock(side_effect=[result("second recovered"), result("tail recovered")])
        with mock.patch.object(lc, "_download", side_effect=AssertionError("redownload")), \
                mock.patch.object(lc, "_make_ocr", return_value=engine):
            state = self.wait(restarted, restarted.start(self.data(purpose="question"))["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertEqual(engine.call_count, 2)
        self.assertIn("committed first", self.body(restarted, state["lecture_id"]))
        self.assertNotIn("uncommitted second", self.body(restarted, state["lecture_id"]))

    def test_committed_tail_recovers_without_any_ocr_and_still_verifies_eof(self):
        old, lecture_id, folder = self.parked(stop_at=3)
        prefix = (folder / "samples.jsonl").read_bytes()
        checkpoint = json.loads((folder / "checkpoint.json").read_text())
        self.assertTrue(checkpoint["cursor"]["tail"])
        self.assertFalse(checkpoint["coverage"]["full_duration_sampling"])
        resumed = self.store(old.root)
        with mock.patch.object(lc, "_download", side_effect=AssertionError("redownload")), \
                mock.patch.object(lc, "_make_ocr", side_effect=AssertionError("repeated OCR")):
            state = self.wait(resumed, resumed.start(self.data())["lecture_id"])
        self.assertEqual(state["status"], "ready", state)
        self.assertTrue(state["coverage"]["end_of_stream"])
        self.assertTrue(state["coverage"]["frame_count_matches"])
        self.assertEqual((folder / "samples.jsonl").read_bytes(), prefix)

    def test_resume_keeps_final_frame_count_gate_after_replaying_the_prefix(self):
        old, lecture_id, folder = self.parked()
        real_capture = cv2.VideoCapture

        def inaccurate_capture(path):
            capture = real_capture(path)
            return types.SimpleNamespace(
                isOpened=capture.isOpened, grab=capture.grab, retrieve=capture.retrieve,
                release=capture.release,
                get=lambda prop: capture.get(prop) + 1 if prop == cv2.CAP_PROP_FRAME_COUNT
                else capture.get(prop),
            )

        resumed = self.store(old.root)
        engine = mock.Mock(side_effect=[result("second OCR"), result("tail OCR")])
        with mock.patch.object(lc, "_download"), \
                mock.patch.object(lc, "_make_ocr", return_value=engine), \
                mock.patch.object(cv2, "VideoCapture", side_effect=inaccurate_capture):
            state = self.wait(resumed, resumed.start(self.data())["lecture_id"])
        self.assertEqual(state["reason"], "frame_count_mismatch")
        self.assertIn("first accepted OCR", self.body(resumed, lecture_id))
        self.assertIn("tail OCR", self.body(resumed, lecture_id))

    def test_corrupt_checkpoint_assets_or_foreign_identity_hold_without_overwriting(self):
        old, lecture_id, folder = self.parked(subtitles=True)
        for name in ["checkpoint.json", "source.mp4", "samples.jsonl", "cues.json",
                     "subtitle-00.txt", "foreign-identity"]:
            with self.subTest(damage=name):
                root = self.base / f"corrupt-{name}"
                data = self.data(subtitles=True)
                destination_id = lecture_id
                if name == "foreign-identity":
                    data = dict(data, scope="foreign scope")
                    destination_id = old._normalize(data)[1]
                copied = root / destination_id
                shutil.copytree(folder, copied)
                path = copied / ("checkpoint.json" if name == "foreign-identity" else name)
                if name != "foreign-identity":
                    path.write_bytes(path.read_bytes() + b"damaged")
                original = {file.name: file.read_bytes() for file in copied.iterdir()}
                restarted = self.store(root)
                with mock.patch.object(lc, "_download") as download, \
                        mock.patch.object(lc, "_make_ocr") as engine:
                    state = self.wait(restarted, restarted.start(data)["lecture_id"])
                self.assertEqual(state["reason"], "checkpoint_invalid")
                self.assertEqual(state["status"], "hold")
                download.assert_not_called()
                engine.assert_not_called()
                self.assertEqual({file.name: file.read_bytes() for file in copied.iterdir()}, original)

    def test_replay_verifies_decoded_cursor_before_any_new_ocr(self):
        old, lecture_id, folder = self.parked()
        path = folder / "checkpoint.json"
        checkpoint = json.loads(path.read_text())
        checkpoint["cursor"]["timestamp_origin"] = 123.0
        del checkpoint["integrity_sha256"]
        checkpoint["integrity_sha256"] = lc._digest(lc._json_bytes(checkpoint))
        path.write_bytes(lc._json_bytes(checkpoint))
        restarted = self.store(old.root)
        with mock.patch.object(lc, "_download"), mock.patch.object(lc, "_make_ocr") as engine:
            state = self.wait(restarted, restarted.start(self.data())["lecture_id"])
        self.assertEqual(state["reason"], "checkpoint_alignment_failed")
        engine.assert_not_called()
        self.assertIn("first accepted OCR", self.body(restarted, lecture_id))

    def test_active_budget_accumulates_across_restart_but_excludes_parked_time(self):
        real_monotonic = time.monotonic
        clock = {"offset": 0.0}
        with mock.patch.object(lc.time, "monotonic", side_effect=lambda: real_monotonic() + clock["offset"]), \
                mock.patch.object(lc, "EXTRACTION_SECONDS", 2.5):
            old, lecture_id, folder = self.parked(clock=clock)
            first = json.loads((folder / "checkpoint.json").read_text())
            self.assertGreaterEqual(first["active_seconds"], 1.0)
            # Downtime of a gracefully parked job is not active computation.
            clock["offset"] += 100
            restarted = self.store(old.root)

            def recognize(frame):
                clock["offset"] += 1
                return result("retained after budget")

            with mock.patch.object(lc, "_download"), \
                    mock.patch.object(lc, "_make_ocr", return_value=recognize):
                state = self.wait(restarted, restarted.start(self.data())["lecture_id"])
        self.assertEqual(state["reason"], "extraction_timeout")
        last = json.loads((folder / "checkpoint.json").read_text())
        self.assertGreaterEqual(last["active_seconds"], 3.0)
        self.assertLess(last["active_seconds"], 10)
        self.assertIn("first accepted OCR", self.body(restarted, lecture_id))
        self.assertIn("retained after budget", self.body(restarted, lecture_id))
        self.assertEqual(restarted.evidence(lecture_id, request()["scope"])["status"], "hold")

    def test_partial_download_yields_and_restarts_without_discarding_other_evidence(self):
        store = self.store()
        entered, release = threading.Event(), threading.Event()
        attempts, order = [], []
        first = True

        def download(source, destination, limit, progress=None):
            nonlocal first
            label = source.rsplit("&job=", 1)[1]
            attempts.append(label)
            if label == "A" and first:
                first = False
                destination.write_bytes(self.videos["A"][:32])
                entered.set()
                self.assertTrue(release.wait(5))
                progress(32, len(self.videos["A"]))
                self.fail("partial prefetch should have yielded")
            self.download(source, destination, limit, progress)

        def recognize(frame):
            label = self.label(frame)
            order.append(label)
            return result("all text " + label)

        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_make_ocr", return_value=recognize):
            a = store.start(self.data())
            self.assertTrue(entered.wait(3))
            c = store.start(self.data("C", "question"))
            release.set()
            self.assertEqual(self.wait(store, c["lecture_id"])["status"], "ready")
            self.assertEqual(self.wait(store, a["lecture_id"])["status"], "ready")
        self.assertEqual(attempts, ["A", "C", "A"])
        self.assertEqual(order, ["C"] * 3 + ["A"] * 3)
        self.assertIn("complete caller subtitle", self.body(store, a["lecture_id"]))


class SubtitleTests(StoreCase):
    VTT = ("WEBVTT\n\nNOTE metadata\nignored note\n\n"
           "cue-2\n00:01.000 --> 00:02.000 align:start\n"
           "second line\n<script>inert text</script>\n\n"
           "00:00.000 --> 00:00.500\nfirst line\n\n"
           "00:02.000 --> 00:03.000\nlast remote cue\n")
    SRT = ("1\r\n00:00:00,000 --> 00:00:00,500\r\n中文 first\r\n\r\n"
           "2\r\n00:00:02,000 --> 00:00:03,000\r\n中文 last\r\n")

    def run_subtitles(self, contents, data=None):
        data = data or request(subtitles=[
            {"source": SUBTITLE + str(index), "language": "zh"} for index in range(len(contents))
        ])
        store = self.store()

        def download(source, destination, limit, progress=None):
            if destination.name.startswith("subtitle-"):
                index = int(destination.stem.split("-")[1])
                value = contents[index]
                destination.write_bytes(value.encode("utf-8") if isinstance(value, str) else value)
                self.assertEqual(limit, lc.MAX_SUBTITLE_BYTES)
            else:
                self.fake_download(source, destination, limit, progress)

        with mock.patch.object(lc, "_download", side_effect=download), \
                mock.patch.object(lc, "_extract", side_effect=self.fake_extract):
            state = self.wait(store, store.start(data)["lecture_id"])
        return store, state

    def test_complete_vtt_srt_and_existing_cues_merge_chronologically(self):
        store, state = self.run_subtitles([self.VTT, self.SRT])
        self.assertEqual(state["status"], "ready", state)
        text = self.body(store, state["lecture_id"])
        for expected in ["first line", "last remote cue", "second line", "<script>inert text</script>",
                         "中文 first", "中文 last", "last subtitle", "OCR 2"]:
            self.assertIn(expected, text)
        self.assertLess(text.index("first line"), text.index("second line"))
        self.assertLess(text.index("second line"), text.index("last remote cue"))
        self.assertEqual(state["coverage"]["subtitle_sources_completed"], 2)
        self.assertEqual(state["coverage"]["subtitle_cues"], 8)
        for path in (store.root / state["lecture_id"]).iterdir():
            self.assertNotIn(b"PRIVATE_TRACK_SIGNATURE", path.read_bytes())

    def test_subtitle_utf8_and_utf16_boms(self):
        for encoded in [self.SRT.encode("utf-8-sig"), self.SRT.encode("utf-16")]:
            with self.subTest(bom=encoded[:3]):
                store, state = self.run_subtitles([encoded])
                self.assertEqual(state["status"], "ready", state)
                self.assertIn("中文 last", self.body(store, state["lecture_id"]))

    def test_malformed_subtitle_retains_all_preceding_cues_and_raw_file(self):
        content = self.VTT + "\n\nbroken timing\nthis is not a cue\n"
        store, state = self.run_subtitles([content])
        self.assertEqual(state["reason"], "subtitle_parse_failed")
        self.assertIn("last remote cue", self.body(store, state["lecture_id"]))
        self.assertEqual((store.root / state["lecture_id"] / "subtitle-00.txt").read_text(
            encoding="utf-8"), content)

    def test_more_than_16_sources_is_explicit_hold_without_download(self):
        data = request(subtitles=[{"source": SUBTITLE + str(index), "language": "zh"}
                                  for index in range(17)])
        store = self.store()
        with mock.patch.object(lc, "_download") as download:
            state = store.start(data)
        self.assertEqual(state["reason"], "subtitle_count_limit")
        self.assertEqual(data["tracks"][-1]["text"], "last subtitle")
        download.assert_not_called()

    def test_subtitle_size_failure_holds_and_retains_previous_full_subtitle(self):
        store = self.store()
        data = request(subtitles=[{"source": SUBTITLE + str(index), "language": "zh"}
                                  for index in range(2)])

        def download(source, destination, limit, progress=None):
            if destination.name == "subtitle-00.txt":
                destination.write_text(self.VTT, encoding="utf-8")
            else:
                raise lc._Hold("download_size_limit")

        with mock.patch.object(lc, "_download", side_effect=download):
            state = self.wait(store, store.start(data)["lecture_id"])
        self.assertEqual(state["reason"], "subtitle_size_limit")
        self.assertIn("last remote cue", self.body(store, state["lecture_id"]))

    def test_out_of_bounds_remote_cue_is_preserved_and_held(self):
        store, state = self.run_subtitles(["WEBVTT\n\n00:10.000 --> 00:11.000\nlate text\n"])
        self.assertEqual(state["reason"], "subtitle_out_of_bounds")
        self.assertIn("late text", self.body(store, state["lecture_id"]))

    def test_invalid_subtitle_url_is_rejected_before_scheduling(self):
        for source in ["http://chaoxing.com/sub.vtt", "https://evil.test/sub.vtt"]:
            value = self.store().start(request(subtitles=[{"source": source, "language": "zh"}]))
            self.assertEqual(value["reason"], "source_not_allowed")

    def test_parser_rejects_unparsed_content_invalid_times_and_missing_vtt_separator(self):
        for content in [
            "WEBVTT\n00:00.000 --> 00:01.000\nlost cue",
            "1\n00:70:00,000 --> 00:70:01,000\nbad minute",
            "1\n00:00:02,000 --> 00:00:01,000\nreverse time",
            self.SRT + "\n\nunparsed payload",
        ]:
            with self.subTest(content=content[:30]):
                with self.assertRaises(lc._Hold):
                    list(lc._parse_subtitles(content))


class NetworkTests(StoreCase):
    def test_strict_https_actual_domain_boundary_and_no_credentials(self):
        for url in [
            "http://chaoxing.com/a.mp4", "https://localhost/a.mp4",
            "https://127.0.0.1/a.mp4", "https://[::1]/a.mp4",
            "https://chaoxing.com.evil.test/a.mp4", "https://evilchaoxing.com/a.mp4",
            "https://chaoxing.com@evil.test/a.mp4", "https://u:p@chaoxing.com/a.mp4",
            "https://chaoxing.com:444/a.mp4", "https://chaoxing.com./a.mp4",
            "https://chaoxing.com/a.mp4\nX: y", "file:///C:/a.mp4",
            "https://chaoxing.com\\@evil.test/a.mp4", "https://chaoxing.com/a#fragment",
        ]:
            with self.subTest(url=url):
                with self.assertRaises(lc._Hold):
                    lc._validate_url(url)
        for url in [SOURCE, SUBTITLE, "https://chaoxing.com/a.mp4",
                    "https://ANANAS.CHAOXING.COM:443/a.mp4"]:
            self.assertTrue(lc._validate_url(url))

    def test_platform_video_cdn_accepts_only_confirmed_https_media_hosts(self):
        for host in ("s1.cldisk.com", "s2.cldisk.com"):
            self.assertEqual(lc._validate_url("https://" + host + "/video/sd.mp4?signature=fixture"), host)
        for source in (
            "http://s2.cldisk.com/video.mp4", "https://cldisk.com/video.mp4",
            "https://s2.cldisk.com.evil.test/video.mp4", "https://evils2.cldisk.com/video.mp4",
            "https://s2.cldisk.com@evil.test/video.mp4", "https://u:p@s2.cldisk.com/video.mp4",
            "https://s2.cldisk.com:444/video.mp4", "https://s2.cldisk.com./video.mp4",
        ):
            with self.subTest(source=source), self.assertRaises(lc._Hold):
                lc._validate_url(source)

    def test_dns_checks_all_answers_and_rejects_private_mapped_and_multicast(self):
        for address in ["127.0.0.1", "10.0.0.1", "172.16.1.1", "192.168.1.1",
                        "169.254.169.254", "::1", "fc00::1", "ff02::1", "224.0.0.1",
                        "::ffff:127.0.0.1"]:
            family = socket.AF_INET6 if ":" in address else socket.AF_INET
            answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443)),
                       (family, socket.SOCK_STREAM, 6, "", (address, 443))]
            with self.subTest(address=address), \
                    mock.patch.object(socket, "getaddrinfo", return_value=answers):
                with self.assertRaises(lc._Hold) as caught:
                    lc._public_addresses("chaoxing.com")
                self.assertEqual(caught.exception.code, "source_not_public")

    def test_pins_validated_address_and_uses_original_host_for_tls(self):
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))]
        context, raw = mock.Mock(), mock.Mock()
        connection = lc._PublicHTTPSConnection("s1.ananas.chaoxing.com", timeout=9,
                                               context=ssl.create_default_context())
        self.assertTrue(connection._context.check_hostname)
        self.assertEqual(connection._context.verify_mode, ssl.CERT_REQUIRED)
        connection._context = context
        with mock.patch.object(socket, "getaddrinfo", return_value=answers) as resolve, \
                mock.patch.object(socket, "socket", return_value=raw):
            connection.connect()
        resolve.assert_called_once()
        raw.connect.assert_called_once_with(("8.8.8.8", 443))
        context.wrap_socket.assert_called_once_with(raw, server_hostname="s1.ananas.chaoxing.com")

    def test_dns_stall_has_a_timeout_without_blocking_the_worker(self):
        release = threading.Event()

        def resolve(*args, **kwargs):
            release.wait(2)
            return []

        try:
            with mock.patch.object(socket, "getaddrinfo", side_effect=resolve), \
                    mock.patch.object(lc, "SOCKET_TIMEOUT", 0.01):
                started = time.monotonic()
                with self.assertRaises(lc._Hold) as caught:
                    lc._public_addresses("chaoxing.com")
                self.assertEqual(caught.exception.code, "download_timeout")
                self.assertLess(time.monotonic() - started, 1)
        finally:
            release.set()

    def download_chain(self, responses, limit=100, source=SOURCE):
        calls = []
        destination = self.base / "download.bin"

        def https_open(handler, req):
            calls.append(req.full_url)
            self.assertIsNone(req.get_header("Cookie"))
            self.assertIsNone(req.get_header("Authorization"))
            self.assertIsNone(req.get_header("Proxy-authorization"))
            code, headers, body = (responses(req, len(calls)) if callable(responses)
                                   else responses[len(calls) - 1])
            message = Message()
            for name, value in headers.items():
                message[name] = value
            reply = urllib.response.addinfourl(io.BytesIO(body), message, req.full_url, code)
            reply.msg = "test response"
            return reply

        with mock.patch.object(lc._PublicHTTPSHandler, "https_open", new=https_open):
            lc._download(source, destination, limit)
        return destination, calls

    def test_platform_cdn_accepts_direct_and_redirected_media_with_course_referrer(self):
        cdn = "https://s2.cldisk.com/video/fixture.mp4"
        for redirected in (False, True):
            def resource(req, count):
                if redirected and count == 1:
                    return 302, {"Location": cdn}, b""
                if (req.get_header("Referer") != "https://mooc1.chaoxing.com/" or
                        "Mozilla/" not in req.get_header("User-agent", "")):
                    return 403, {}, b"missing platform request context"
                return 200, {"Content-Length": "10", "Content-Type": "video/mp4"}, b"full-video"

            with self.subTest(redirected=redirected):
                path, calls = self.download_chain(resource, source=SOURCE if redirected else cdn)
                self.assertEqual(path.read_bytes(), b"full-video")
                self.assertEqual(calls[-1], cdn)
                self.assertEqual(len(calls), 2 if redirected else 1)

    def test_real_urllib_redirect_path_rejects_outside_host_before_next_request(self):
        for target in ["http://chaoxing.com/a", "https://evil.test/a", "https://127.0.0.1/a"]:
            with self.subTest(target=target):
                with self.assertRaises(lc._Hold) as caught:
                    self.download_chain([(302, {"Location": target}, b"")])
                self.assertEqual(caught.exception.code, "source_not_allowed")

    def test_allowed_relative_redirect_streams_full_body_without_authentication(self):
        path, calls = self.download_chain([
            (302, {"Location": "/real.mp4"}, b""),
            (200, {"Content-Length": "6"}, b"abcdef"),
        ])
        self.assertEqual(path.read_bytes(), b"abcdef")
        self.assertEqual(calls, [SOURCE, "https://s1.ananas.chaoxing.com/real.mp4"])

    def test_redirect_count_is_bounded(self):
        chain = [(302, {"Location": f"/redirect-{index}"}, b"") for index in range(20)]
        with self.assertRaises((lc._Hold, urllib.error.HTTPError)):
            self.download_chain(chain)

    def test_byte_limit_with_and_without_content_length(self):
        for headers in [{}, {"Content-Length": "101"}]:
            with self.subTest(headers=headers):
                with self.assertRaises(lc._Hold) as caught:
                    self.download_chain([(200, headers, b"x" * 101)], limit=100)
                self.assertEqual(caught.exception.code, "download_size_limit")
                path = self.base / "download.bin"
                if path.exists():
                    self.assertLessEqual(path.stat().st_size, 100)

    def test_actual_one_megabyte_subtitle_limit_is_enforced(self):
        with self.assertRaises(lc._Hold) as caught:
            self.download_chain([(200, {}, b"x" * (lc.MAX_SUBTITLE_BYTES + 1))],
                                limit=lc.MAX_SUBTITLE_BYTES, source=SUBTITLE)
        self.assertEqual(caught.exception.code, "download_size_limit")

    def test_incomplete_encoded_and_partial_http_responses_hold(self):
        for code, headers, body in [
            (200, {"Content-Length": "20"}, b"short"),
            (200, {"Content-Encoding": "gzip"}, b"gzip"),
            (206, {"Content-Range": "bytes 0-4/20"}, b"short"),
            (200, {}, b""),
        ]:
            with self.subTest(code=code, headers=headers), self.assertRaises(lc._Hold):
                self.download_chain([(code, headers, body)])

    def test_download_deadline_and_no_ambient_proxy_or_cookie_handlers(self):
        with mock.patch.object(lc, "DOWNLOAD_SECONDS", -1):
            with self.assertRaises(lc._Hold) as caught:
                self.download_chain([(200, {}, b"full")])
        self.assertEqual(caught.exception.code, "download_budget_exceeded")
        real_build = urllib.request.build_opener
        captured = []

        def build(*handlers):
            captured.extend(handlers)
            return real_build(*handlers)

        with mock.patch.object(lc.urllib.request, "build_opener", side_effect=build):
            self.download_chain([(200, {}, b"full")])
        proxy = next(item for item in captured if isinstance(item, urllib.request.ProxyHandler))
        self.assertEqual(proxy.proxies, {})
        self.assertFalse(any(isinstance(item, urllib.request.HTTPCookieProcessor)
                             for item in captured))


class TlsTrustTests(StoreCase):
    def test_supplemented_trust_keeps_certificate_and_hostname_verification(self):
        context = lc._tls_context()
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)
        self.assertGreater(context.cert_store_stats()["x509_ca"], 0)

    def test_missing_supplemental_trust_bundle_fails_closed(self):
        import certifi
        with mock.patch.object(certifi, "where", return_value=str(self.base / "absent-ca.pem")):
            with self.assertRaises(OSError):
                lc._tls_context()


class OcrConfigurationTests(StoreCase):
    def test_exact_wheel_api_models_cpu_threads_and_zero_score_threshold(self):
        package = self.base / "rapidocr"
        models = package / "models"
        models.mkdir(parents=True)
        for name in ["PP-OCRv6_det_small.onnx", "PP-OCRv6_rec_small.onnx",
                     "ch_ppocr_mobile_v2.0_cls_mobile.onnx"]:
            (models / name).write_bytes(b"model fixture")
        fake = types.ModuleType("rapidocr")
        fake.__file__ = str(package / "__init__.py")
        fake.RapidOCR = mock.Mock()
        fake.EngineType = Enum("EngineType", {"ONNXRUNTIME": "onnxruntime"})
        version = types.ModuleType("rapidocr._version")
        version.__version__ = "3.10.0"
        with mock.patch.dict("sys.modules", {"rapidocr": fake, "rapidocr._version": version}):
            lc._make_ocr()
        params = fake.RapidOCR.call_args.kwargs["params"]
        self.assertEqual(params["Global.text_score"], 0.0)
        self.assertEqual(params["EngineConfig.onnxruntime.intra_op_num_threads"], 2)
        self.assertEqual(params["EngineConfig.onnxruntime.inter_op_num_threads"], 2)
        for provider in ("cuda", "dml", "cann", "coreml"):
            self.assertFalse(params["EngineConfig.onnxruntime.use_" + provider])
        for task in ("Det", "Cls", "Rec"):
            self.assertTrue(Path(params[task + ".model_path"]).is_file())
            self.assertIs(params[task + ".engine_type"], fake.EngineType.ONNXRUNTIME)


if __name__ == "__main__":
    unittest.main()
