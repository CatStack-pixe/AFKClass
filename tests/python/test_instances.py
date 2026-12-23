# Tests for scripts/instances.py: isolation, port allocation and failure handling.

import argparse
import contextlib
import ctypes
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock, patch

SOURCE = Path(__file__).resolve().parents[2] / 'scripts' / 'instances.py'
SPEC = importlib.util.spec_from_file_location('afk_instances', SOURCE)
instances = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(instances)
CREATED = 133700000000000000


def launched(pid=4242):
    process = Mock(pid=pid)
    process.poll.return_value = None
    return process


def owner(pid=4242, created=CREATED, profile=r'C:\AFKClass\.instances\a\profile', parent=0):
    process = Mock(pid=pid)
    process.created.return_value = created
    process.image.return_value = r'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
    process.arguments.return_value = ['msedge.exe', '--user-data-dir=' + profile]
    process.parent.return_value = parent
    process.terminate.return_value = True
    return process


def args(*names, window_fix=True):
    return argparse.Namespace(
        names=list(names), url='https://mooc1.chaoxing.com/', no_window_fix=not window_fix
    )


class InstanceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        extension = root / 'extension'
        extension.mkdir()
        (extension / 'manifest.json').write_text('manifest', encoding='utf-8')
        (extension / 'bridge-config.json').write_text('secret', encoding='utf-8')
        for key, value in (('BASE', root / '.instances'), ('EXTENSION', extension),
                           ('port_is_free', lambda port: True),
                           ('_profile_owner', lambda profile: None),
                           ('_open_job', lambda name: contextlib.nullcontext(None)),
                           ('_launched_identity', lambda process, profile: CREATED)):
            patcher = patch.object(instances, key, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        # Any missed mock fails before touching actual process state.
        for key in ('_winapi',):
            patcher = patch.object(instances, key, side_effect=AssertionError('real process query'))
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_names_are_validated(self):
        for good in ('a', 'class-1', 'A_b', 'x' * 32):
            self.assertEqual(instances.check_name(good), good)
        for bad in ('', '-a', 'a b', '../x', 'a/b', 'x' * 33):
            with self.assertRaises(ValueError):
                instances.check_name(bad)

    def test_staging_isolates_paths_and_omits_bridge_token(self):
        first = instances.stage_instance('a')
        second = instances.stage_instance('b')
        for key in ('profile', 'extension', 'state', 'logs'):
            self.assertNotEqual(first[key], second[key])
            self.assertTrue(first[key].is_dir())
            self.assertIn(first['root'], first[key].parents)
        self.assertTrue((first['extension'] / 'manifest.json').is_file())
        self.assertFalse((first['extension'] / 'bridge-config.json').exists())

    def test_restaging_refreshes_extension_but_keeps_profile(self):
        paths = instances.stage_instance('a')
        (paths['extension'] / 'stale.js').write_text('old', encoding='utf-8')
        (paths['profile'] / 'Cookies').write_text('keep', encoding='utf-8')
        instances.stage_instance('a')
        self.assertFalse((paths['extension'] / 'stale.js').exists())
        self.assertTrue((paths['profile'] / 'Cookies').exists())

    def test_ports_are_unique_stable_and_in_range(self):
        ports = []
        for name in ('a', 'b', 'c'):
            port = instances.allocate_bridge_port(name)
            instances.save_record(name, {'bridge_port': port})
            ports.append(port)
        self.assertEqual(len(set(ports)), 3)
        self.assertNotIn(8765, ports)
        for port in ports:
            self.assertTrue(instances.BRIDGE_PORT_FIRST <= port <= instances.BRIDGE_PORT_LAST)
        self.assertEqual(instances.allocate_bridge_port('b'), ports[1])

    def test_busy_port_is_replaced_and_exhaustion_is_reported(self):
        first = instances.BRIDGE_PORT_FIRST
        instances.save_record('a', {'bridge_port': first})
        with patch.object(instances, 'port_is_free', side_effect=lambda port: port != first):
            self.assertEqual(instances.allocate_bridge_port('a'), first + 1)
        with patch.object(instances, 'port_is_free', return_value=False):
            with self.assertRaises(RuntimeError):
                instances.allocate_bridge_port('z')

    def test_start_records_isolated_instances_and_applies_window_fix(self):
        with patch.object(instances, 'pid_is_edge', return_value=False), \
                patch.object(instances, 'launch_edge', side_effect=[launched(), launched()]) as launch, \
                patch.object(instances, 'apply_window_fix') as fix:
            self.assertEqual(instances.cmd_start(args('a', 'b')), 0)
        self.assertEqual(launch.call_count, 2)
        self.assertEqual(fix.call_count, 2)
        a, b = instances.load_record('a'), instances.load_record('b')
        self.assertNotEqual(a['bridge_port'], b['bridge_port'])
        self.assertNotEqual(a['profile'], b['profile'])
        self.assertNotEqual(a['state'], b['state'])
        self.assertEqual(a['process_created'], CREATED)
        self.assertEqual(a['bridge'], 'port reserved only; bridge must be started separately')

    def test_start_can_skip_the_window_fix(self):
        with patch.object(instances, 'pid_is_edge', return_value=False), \
                patch.object(instances, 'launch_edge', return_value=launched(1)), \
                patch.object(instances, 'apply_window_fix') as fix:
            self.assertEqual(instances.cmd_start(args('a', window_fix=False)), 0)
        fix.assert_not_called()

    def test_start_failure_is_logged_and_other_instances_still_start(self):
        with patch.object(instances, 'pid_is_edge', return_value=False), \
                patch.object(instances, 'launch_edge', side_effect=[RuntimeError('no edge'), launched(7)]), \
                patch.object(instances, 'apply_window_fix') as fix:
            self.assertEqual(instances.cmd_start(args('a', 'b')), 1)
        self.assertIsNone(instances.load_record('a')['pid'])
        self.assertEqual(instances.load_record('a')['lifecycle'], 'starting')
        self.assertEqual(instances.load_record('b')['pid'], 7)
        fix.assert_called_once()
        log = (instances.instance_dir('a') / 'logs' / 'instances.log').read_text(encoding='utf-8')
        self.assertIn('start failed: no edge', log)

    def test_running_instance_is_not_restaged_or_relaunched(self):
        instances.save_record('a', {'pid': 99, 'bridge_port': instances.BRIDGE_PORT_FIRST})
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                patch.object(instances, 'launch_edge') as launch, \
                patch.object(instances, 'stage_instance') as stage, \
                patch.object(instances, 'apply_window_fix'):
            self.assertEqual(instances.cmd_start(args('a')), 0)
        launch.assert_not_called()
        stage.assert_not_called()

    def test_stop_clears_pid_and_reports_unknown_or_stuck_instances(self):
        instances.save_record('a', {'pid': 99, 'bridge_port': instances.BRIDGE_PORT_FIRST})
        instances.save_record('b', {'pid': 5, 'bridge_port': instances.BRIDGE_PORT_FIRST + 1})
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                patch.object(instances, 'stop_edge', return_value=True) as stop:
            self.assertEqual(instances.cmd_stop(args('a')), 0)
        stop.assert_called_once_with(99, instances.instance_paths('a')['profile'], None,
                                     survivors=[], save_survivors=ANY)
        self.assertIsNone(instances.load_record('a')['pid'])
        self.assertEqual(instances.cmd_stop(args('ghost')), 1)
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                patch.object(instances, 'stop_edge', return_value=False):
            self.assertEqual(instances.cmd_stop(args('b')), 1)
        self.assertEqual(instances.load_record('b')['pid'], 5)

    def test_status_lists_state_pid_and_reserved_port(self):
        instances.save_record('a', {'pid': 99, 'bridge_port': instances.BRIDGE_PORT_FIRST,
                                    'profile': 'P'})
        output = io.StringIO()
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                contextlib.redirect_stdout(output):
            self.assertEqual(instances.cmd_status(args()), 0)
        text = output.getvalue()
        self.assertIn('running', text)
        self.assertIn(str(instances.BRIDGE_PORT_FIRST), text)

    @unittest.skipUnless(os.name == 'nt', 'window fix is Windows only')
    def test_window_fix_never_raises_and_logs_failures(self):
        with patch.object(instances.subprocess, 'run', side_effect=OSError('boom')):
            self.assertFalse(instances.apply_window_fix('a', 4242, CREATED))
        failed = subprocess.CompletedProcess([], 3, stdout='', stderr='')
        with patch.object(instances.subprocess, 'run', return_value=failed):
            self.assertFalse(instances.apply_window_fix('a', 4242, CREATED))
        done = subprocess.CompletedProcess([], 0, stdout='[edge-window] Done', stderr='')
        with patch.object(instances.subprocess, 'run', return_value=done) as run:
            self.assertTrue(instances.apply_window_fix('a', 4242, CREATED))
        self.assertEqual(run.call_args.args[0][-4:], ['-EdgeProcessId', '4242', '-CreationTime', str(CREATED)])
        log = (instances.instance_dir('a') / 'logs' / 'instances.log').read_text(encoding='utf-8')
        self.assertIn('window fix could not run: boom', log)
        self.assertIn('window fix failed', log)
        self.assertIn('window fix applied', log)

    def test_helper_uses_required_window_calls_and_is_ascii(self):
        text = instances.HELPER.read_text(encoding='utf-8')
        for token in ('SetWindowPos', 'HWND_TOPMOST', 'SW_MAXIMIZE'):
            self.assertIn(token, text)
        self.assertTrue(text.isascii())

    def test_query_failure_preserves_record_and_blocks_stop(self):
        record = {'pid': 99, 'process_created': CREATED}
        instances.save_record('a', record)
        with patch.object(instances, 'pid_is_edge', side_effect=instances.ProcessQueryError('query failed')), \
                patch.object(instances, 'stop_edge') as stop, \
                patch.object(instances, 'save_record') as save:
            self.assertEqual(instances.cmd_stop(args('a')), 1)
        stop.assert_not_called()
        save.assert_not_called()
        self.assertEqual(instances.load_record('a'), record)

    def test_second_stop_query_failure_preserves_record(self):
        record = {'pid': 99, 'process_created': CREATED}
        instances.save_record('a', record)
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                patch.object(instances, 'stop_edge', side_effect=instances.ProcessQueryError('query failed')), \
                patch.object(instances, 'save_record') as save:
            self.assertEqual(instances.cmd_stop(args('a')), 1)
        save.assert_not_called()
        self.assertEqual(instances.load_record('a'), record)

    def test_query_failure_blocks_staging_and_launch(self):
        instances.save_record('a', {'pid': 99, 'process_created': CREATED})
        with patch.object(instances, 'pid_is_edge', side_effect=instances.ProcessQueryError('query failed')), \
                patch.object(instances, 'stage_instance') as stage, \
                patch.object(instances, 'launch_edge') as launch:
            self.assertEqual(instances.cmd_start(args('a')), 1)
        stage.assert_not_called()
        launch.assert_not_called()

    def test_status_query_failure_reports_error_instead_of_stopped(self):
        instances.save_record('a', {'pid': 99, 'process_created': CREATED})
        output = io.StringIO()
        with patch.object(instances, 'pid_is_edge', side_effect=instances.ProcessQueryError('query failed')), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(instances.cmd_status(args('a')), 1)
        self.assertIn('error', output.getvalue())
        self.assertNotIn('stopped', output.getvalue())

    def test_start_save_failure_rolls_back_only_the_new_process(self):
        process = launched(99)
        save_record = instances.save_record

        def fail_after_launch(name, record):
            if record['lifecycle'] == 'running':
                raise PermissionError('write failed')
            save_record(name, record)

        with patch.object(instances, 'pid_is_edge', return_value=False), \
                patch.object(instances, 'launch_edge', return_value=process), \
                patch.object(instances, 'save_record', side_effect=fail_after_launch), \
                patch.object(instances, 'stop_edge', return_value=True) as stop, \
                patch.object(instances, 'apply_window_fix') as fix:
            self.assertEqual(instances.cmd_start(args('a')), 1)
        stop.assert_called_once_with(99, instances.instance_paths('a')['profile'], CREATED)
        process.kill.assert_called_once_with()
        process.wait.assert_called_once_with(timeout=10)
        fix.assert_not_called()

    def test_identity_query_failure_rolls_back_retained_popen_handle(self):
        process = launched(99)
        with patch.object(instances, 'pid_is_edge', return_value=False), \
                patch.object(instances, 'launch_edge', return_value=process), \
                patch.object(instances, '_launched_identity',
                             side_effect=instances.ProcessQueryError('query failed')), \
                patch.object(instances, 'save_record') as save, \
                patch.object(instances, 'stop_edge') as stop:
            self.assertEqual(instances.cmd_start(args('a')), 1)
        save.assert_called_once_with('a', ANY)
        self.assertEqual(save.call_args.args[1]['lifecycle'], 'starting')
        stop.assert_not_called()
        process.kill.assert_called_once_with()
        process.wait.assert_called_once_with(timeout=10)

    def test_rollback_query_failure_still_cleans_original_handle(self):
        process = launched(99)
        with patch.object(instances, 'stop_edge', side_effect=instances.ProcessQueryError('query failed')):
            instances._rollback_launch('a', process, instances.instance_paths('a')['profile'], CREATED)
        process.kill.assert_called_once_with()
        process.wait.assert_called_once_with(timeout=10)

    def test_stop_save_failure_returns_one_and_preserves_old_record(self):
        record = {'pid': 99, 'process_created': CREATED}
        instances.save_record('a', record)
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                patch.object(instances, 'stop_edge', return_value=True), \
                patch.object(instances, 'save_record', side_effect=PermissionError('write failed')):
            self.assertEqual(instances.cmd_stop(args('a')), 1)
        self.assertEqual(instances.load_record('a'), record)

    def test_start_writes_recoverable_state_before_creating_edge(self):
        def interrupt_after_spawn(name, paths, url, *, job_name):
            record = instances.load_record(name)
            self.assertEqual(record['lifecycle'], 'starting')
            self.assertEqual(record['job_name'], job_name)
            self.assertIsNone(record['pid'])
            raise SystemExit(47)

        with patch.object(instances, 'launch_edge', side_effect=interrupt_after_spawn), \
                self.assertRaises(SystemExit):
            instances.cmd_start(args('a', window_fix=False))
        marker = instances.instance_paths('a')['extension'] / 'keep.js'
        marker.touch()
        with patch.object(instances, '_profile_owner', return_value=(99, CREATED)), \
                patch.object(instances, '_open_job', return_value=contextlib.nullcontext(1)), \
                patch.object(instances, '_job_active', return_value=True), \
                patch.object(instances, '_stop_job', return_value=True) as stop:
            self.assertEqual(instances.cmd_status(args('a')), 0)
            self.assertEqual(instances.cmd_start(args('a', window_fix=False)), 0)
            self.assertTrue(marker.is_file())
            self.assertEqual(instances.load_record('a')['pid'], 99)
            self.assertEqual(instances.cmd_stop(args('a')), 0)
            stop.assert_called_once_with(1)
        self.assertIsNone(instances.load_record('a')['pid'])

    def test_failed_descendant_stop_preserves_root_and_record_for_retry(self):
        for failure in (False, instances.ProcessQueryError('termination failed')):
            with self.subTest(failure=failure):
                root = owner(10)
                child = owner(20, CREATED + 1, parent=10)
                grandchild = owner(30, CREATED + 2, parent=20)
                processes = {10: root, 20: child, 30: grandchild}
                alive = set(processes)
                order = []
                record = {'pid': 10, 'process_created': CREATED}
                instances.save_record('a', record)

                def terminate(pid):
                    order.append(pid)
                    alive.remove(pid)
                    return True

                root.terminate.side_effect = lambda: terminate(10)
                child.terminate.side_effect = lambda: terminate(20)

                def terminate_grandchild():
                    if grandchild.terminate.call_count == 1:
                        if isinstance(failure, Exception):
                            raise failure
                        return failure
                    return terminate(30)

                grandchild.terminate.side_effect = terminate_grandchild

                @contextlib.contextmanager
                def open_process(pid, **options):
                    yield processes[pid] if pid in alive else None

                with patch.object(instances, '_open_process', side_effect=open_process), \
                        patch.object(instances, '_matches_instance', return_value=True), \
                        patch.object(instances, '_process_tree',
                                     return_value=[(30, 20), (20, 10)]):
                    self.assertEqual(instances.cmd_stop(args('a')), 1)
                    self.assertEqual(instances.load_record('a'), record)
                    root.terminate.assert_not_called()
                    child.terminate.assert_not_called()
                    self.assertEqual(alive, {10, 20, 30})
                    self.assertEqual(instances.cmd_stop(args('a')), 0)
                self.assertEqual(grandchild.terminate.call_count, 2)
                self.assertEqual(order, [30, 20, 10])
                self.assertEqual(alive, set())
                self.assertIsNone(instances.load_record('a')['pid'])

    def test_corrupt_or_unreadable_records_do_not_trigger_staging(self):
        path = instances.record_path('a')
        path.parent.mkdir(parents=True)
        path.write_text('{', encoding='utf-8')
        with patch.object(instances, 'stage_instance') as stage, \
                patch.object(instances, 'launch_edge') as launch:
            self.assertEqual(instances.cmd_start(args('a')), 1)
        stage.assert_not_called()
        launch.assert_not_called()
        with patch.object(Path, 'read_text', side_effect=PermissionError('read failed')):
            with self.assertRaises(RuntimeError):
                instances.load_record('a')


class ProcessIdentityTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(instances, '_winapi', side_effect=AssertionError('real process query'))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.profile = r'C:\AFKClass 中文 & space!\.instances\a\profile'

    def opened(self, process):
        return patch.object(instances, '_open_process', return_value=contextlib.nullcontext(process))

    def test_exact_profile_accepts_quoted_argument_values_and_windows_case(self):
        process = owner(profile=self.profile)
        with self.opened(process):
            self.assertTrue(instances.pid_is_edge(4242, self.profile.upper().replace('\\', '/'), CREATED))
        process.arguments.return_value = ['msedge.exe', '--user-data-dir', self.profile]
        self.assertTrue(instances._matches_instance(process, self.profile, CREATED))

    def test_profile_prefix_url_and_duplicate_switches_are_rejected(self):
        process = owner(profile=self.profile + '-backup')
        self.assertFalse(instances._matches_instance(process, self.profile, CREATED))
        for arguments in (
            ['msedge.exe', 'https://example.test/?profile=' + self.profile],
            ['msedge.exe', '--user-data-dir=' + self.profile, '--user-data-dir=' + self.profile],
            ['msedge.exe', '--', '--user-data-dir=' + self.profile],
            ['msedge.exe', '--type=renderer', '--user-data-dir=' + self.profile],
            ['msedge.exe', '--user-data-dir'],
        ):
            process.arguments.return_value = arguments
            self.assertFalse(instances._matches_instance(process, self.profile, CREATED), arguments)

    def test_reused_pid_never_terminates_or_enumerates_tree(self):
        process = owner(created=CREATED + 1, profile=self.profile)
        with self.opened(process), patch.object(instances, '_process_tree') as tree:
            self.assertTrue(instances.stop_edge(4242, self.profile, CREATED))
        tree.assert_not_called()
        process.terminate.assert_not_called()
        process.arguments.assert_not_called()

    def test_other_edge_profile_never_terminates(self):
        process = owner(profile=self.profile + '-backup')
        with self.opened(process), patch.object(instances, '_process_tree') as tree:
            self.assertTrue(instances.stop_edge(4242, self.profile, CREATED))
        process.terminate.assert_not_called()
        tree.assert_not_called()

    def test_legacy_live_record_fails_closed(self):
        process = owner(profile=self.profile)
        with self.opened(process), self.assertRaises(instances.ProcessQueryError):
            instances.stop_edge(4242, self.profile, None)
        process.terminate.assert_not_called()

    def test_confirmed_absent_pid_is_not_a_query_error(self):
        with self.opened(None):
            self.assertFalse(instances.pid_is_edge(4242, self.profile, CREATED))
            self.assertTrue(instances.stop_edge(4242, self.profile, CREATED))

    def test_query_errors_propagate_without_terminating(self):
        process = owner(profile=self.profile)
        process.arguments.side_effect = instances.ProcessQueryError('access denied')
        with self.opened(process), self.assertRaises(instances.ProcessQueryError):
            instances.stop_edge(4242, self.profile, CREATED)
        process.terminate.assert_not_called()

    def test_tree_retains_handles_and_rechecks_current_parent_and_creation(self):
        root = owner(10, profile=self.profile)
        child = owner(20, CREATED + 1, parent=10)
        grandchild = owner(30, CREATED + 2, parent=20)
        reused = owner(40, CREATED + 3, parent=999)
        old = owner(50, CREATED - 1, parent=10)
        processes = {10: root, 20: child, 30: grandchild, 40: reused, 50: old}
        opened, closed = set(), set()
        order = []

        @contextlib.contextmanager
        def open_process(pid, **options):
            opened.add(pid)
            try:
                yield processes[pid]
            finally:
                closed.add(pid)

        def terminate():
            self.assertEqual(opened, {10, 20, 30, 40, 50})
            self.assertEqual(closed, set())
            self.assertEqual(order, [30, 20])
            order.append(10)
            return True

        root.terminate.side_effect = terminate
        child.terminate.side_effect = lambda: order.append(20) or True
        grandchild.terminate.side_effect = lambda: order.append(30) or True
        with patch.object(instances, '_open_process', side_effect=open_process), \
                patch.object(instances, '_process_tree',
                             return_value=[(30, 20), (20, 10), (40, 10), (50, 10)]):
            self.assertTrue(instances.stop_edge(10, self.profile, CREATED))
        child.terminate.assert_called_once_with()
        grandchild.terminate.assert_called_once_with()
        reused.terminate.assert_not_called()
        old.terminate.assert_not_called()
        self.assertEqual(closed, opened)
        self.assertEqual(order, [30, 20, 10])

    def test_tree_query_failure_does_not_terminate_root(self):
        process = owner(profile=self.profile)
        with self.opened(process), \
                patch.object(instances, '_process_tree', side_effect=instances.ProcessQueryError('failed')), \
                self.assertRaises(instances.ProcessQueryError):
            instances.stop_edge(4242, self.profile, CREATED)
        process.terminate.assert_not_called()

    def test_tree_checked_again_handles_a_child_appearing_during_stop(self):
        root = owner(10, profile=self.profile)
        earlier = owner(20, CREATED + 1, parent=10)
        late = owner(30, CREATED + 2, parent=20)

        @contextlib.contextmanager
        def open_process(pid, **options):
            yield {10: root, 20: earlier, 30: late}[pid]

        with patch.object(instances, '_open_process', side_effect=open_process), \
                patch.object(instances, '_process_tree', side_effect=[
                    [(20, 10)], [(30, 20)], [], []
                ]):
            self.assertTrue(instances.stop_edge(10, self.profile, CREATED))
        earlier.terminate.assert_called_once_with()
        late.terminate.assert_called_once_with()
        root.terminate.assert_called_once_with()

    def test_new_identity_uses_retained_popen_liveness(self):
        process = owner(profile=self.profile)
        popen = launched()
        popen.poll.return_value = 0
        with self.opened(process), self.assertRaises(instances.ProcessQueryError):
            instances._launched_identity(popen, self.profile)

    @unittest.skipUnless(os.name == 'nt', 'Win32 error-state mock')
    def test_open_process_distinguishes_absence_from_access_denied(self):
        api = SimpleNamespace(kernel=Mock())
        api.kernel.OpenProcess.return_value = None
        with patch.object(instances, '_winapi', return_value=api):
            for error, missing in ((87, True), (5, False)):
                with patch.object(ctypes, 'get_last_error', return_value=error):
                    if missing:
                        with instances._open_process(4242) as process:
                            self.assertIsNone(process)
                    else:
                        with self.assertRaises(instances.ProcessQueryError):
                            with instances._open_process(4242):
                                self.fail('access denied accepted')

    def test_open_process_closes_handle_on_identity_error(self):
        api = SimpleNamespace(kernel=Mock())
        api.kernel.OpenProcess.return_value = 100
        api.kernel.WaitForSingleObject.return_value = 258
        with patch.object(instances, '_winapi', return_value=api):
            with self.assertRaises(instances.ProcessQueryError):
                with instances._open_process(4242):
                    raise instances.ProcessQueryError('query failed')
        api.kernel.CloseHandle.assert_called_once_with(100)

    def test_native_command_line_reads_only_the_peb_command_line(self):
        api = SimpleNamespace(kernel=Mock(), ntdll=Mock())
        api.kernel.IsWow64Process.return_value = True

        def basic_query(handle, kind, output, size, returned):
            self.assertEqual(kind, 0)
            output[1] = 0x1000
            return 0

        api.ntdll.NtQueryInformationProcess.side_effect = basic_query
        process = instances._WindowsProcess(api, 100, 4242)
        width = ctypes.sizeof(ctypes.c_void_p)
        text = 'msedge.exe "--user-data-dir=' + self.profile + '"'
        raw = text.encode('utf-16-le')
        descriptor = (len(raw).to_bytes(2, 'little') * 2).ljust(width, b'\0')
        descriptor += (0x3000).to_bytes(width, 'little')
        with patch.object(process, 'read',
                          side_effect=[(0x2000).to_bytes(width, 'little'), descriptor, raw]) as read, \
                patch.object(instances, '_command_line_arguments', return_value=['mock']) as parse:
            self.assertEqual(process.arguments(), ['mock'])
        self.assertEqual(read.call_args_list[0].args,
                         (0x1000 + (0x20 if width == 8 else 0x10), width))
        parse.assert_called_once_with(api, text)

    def test_command_line_parser_releases_native_buffer(self):
        api = SimpleNamespace(kernel=Mock(), shell=Mock())

        def parse(text, count):
            count._obj.value = 2
            return ['msedge.exe', '--user-data-dir=' + self.profile]

        api.shell.CommandLineToArgvW.side_effect = parse
        result = instances._command_line_arguments(api, 'mock command line')
        self.assertEqual(result, ['msedge.exe', '--user-data-dir=' + self.profile])
        api.kernel.LocalFree.assert_called_once()

    def test_termination_uses_the_retained_handle(self):
        api = SimpleNamespace(kernel=Mock())
        api.kernel.WaitForSingleObject.side_effect = [258, 0]
        api.kernel.TerminateProcess.return_value = True
        process = instances._WindowsProcess(api, 100, 4242)
        self.assertTrue(process.terminate())
        api.kernel.TerminateProcess.assert_called_once_with(100, 1)


class ManagerLockTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name) / '.instances'
        self.enterContext(patch.object(instances, 'BASE', self.base))
        self.enterContext(patch.object(
            instances, '_winapi', side_effect=AssertionError('real process query')
        ))

    @contextlib.contextmanager
    def external_lock(self):
        ready = self.base.parent / 'lock-ready'
        code = (
            "import importlib.util, pathlib, sys\n"
            "spec = importlib.util.spec_from_file_location('lock_fixture', sys.argv[1])\n"
            "module = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(module)\n"
            "module.BASE = pathlib.Path(sys.argv[2])\n"
            "with module._manager_lock():\n"
            "    pathlib.Path(sys.argv[3]).write_text('locked', encoding='utf-8')\n"
            "    sys.stdin.readline()\n"
        )
        process = subprocess.Popen(
            [sys.executable, '-X', 'utf8', '-B', '-c', code,
             str(SOURCE), str(self.base), str(ready)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding='utf-8',
        )
        try:
            deadline = time.monotonic() + 5
            while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(ready.exists(), 'external manager did not acquire lock')
            yield
        finally:
            try:
                output, error = process.communicate('\n', timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()
                raise
        self.assertEqual(process.returncode, 0, output + error)

    def test_other_process_lock_rejects_start_and_stop_without_touching_records(self):
        record = {'pid': 10, 'process_created': CREATED, 'bridge_port': 18765}
        instances.save_record('a', record)
        before = instances.record_path('a').read_bytes()
        with self.external_lock():
            with patch.object(instances, 'load_record') as load, \
                    patch.object(instances, 'stage_instance') as stage, \
                    patch.object(instances, 'launch_edge') as launch, \
                    patch.object(instances, 'stop_edge') as stop, \
                    patch.object(instances, 'save_record') as save, \
                    contextlib.redirect_stderr(io.StringIO()) as errors:
                # A global lock also rejects starting a different instance.
                self.assertEqual(instances.cmd_start(args('b')), 1)
                self.assertEqual(instances.cmd_stop(args('a')), 1)
            for operation in (load, stage, launch, stop, save):
                operation.assert_not_called()
            self.assertEqual(errors.getvalue().count('another instance manager'), 2)
            self.assertEqual(instances.record_path('a').read_bytes(), before)
            self.assertFalse(instances.instance_dir('b').exists())
        with patch.object(instances, 'pid_is_edge', return_value=True), \
                patch.object(instances, 'apply_window_fix'):
            self.assertEqual(instances.cmd_start(args('a')), 0)
        self.assertEqual(instances.load_record('a'), record)

    def test_manager_lock_releases_after_exception(self):
        with self.assertRaisesRegex(RuntimeError, 'fixture failure'):
            with instances._manager_lock():
                raise RuntimeError('fixture failure')
        # Acquisition by another OS process verifies release of the native lock.
        with self.external_lock():
            with self.assertRaisesRegex(RuntimeError, 'another instance manager'):
                with instances._manager_lock():
                    self.fail('competing lock was acquired')
        with instances._manager_lock():
            pass


class InteractiveMenuTests(unittest.TestCase):
    def run_menu(self, answers):
        output = io.StringIO()
        with patch("builtins.input", side_effect=answers), contextlib.redirect_stdout(output):
            result = instances.main(["--menu"])
        return result, output.getvalue()

    def test_menu_runs_an_operation_and_returns_to_menu(self):
        with patch.object(instances, "cmd_status", return_value=0) as status:
            result, output = self.run_menu(["3", "a b", "0"])
        self.assertEqual(result, 0)
        self.assertEqual(status.call_args.args[0].names, ["a", "b"])
        self.assertGreaterEqual(output.count("AFKClass 实例管理"), 2)

    def test_menu_requires_names_for_start_and_preserves_start_defaults(self):
        with patch.object(instances, "cmd_start", return_value=0) as start:
            result, output = self.run_menu(["1", "", "1", "a b", "0"])
        self.assertEqual(result, 0)
        start.assert_called_once()
        selected = start.call_args.args[0]
        self.assertEqual(selected.names, ["a", "b"])
        self.assertEqual(selected.url, instances.DEFAULT_URL)
        self.assertFalse(selected.no_window_fix)
        self.assertIn("至少输入一个", output)

    def test_menu_can_stop_all_and_displays_operation_failures(self):
        with patch.object(instances, "cmd_stop", return_value=1) as stop:
            result, output = self.run_menu(["2", "", "0"])
        self.assertEqual(result, 0)
        self.assertEqual(stop.call_args.args[0].names, [])
        self.assertIn("退出码 1", output)

    def test_menu_handles_invalid_choices_and_closed_input(self):
        result, output = self.run_menu(["invalid", EOFError()])
        self.assertEqual(result, 0)
        self.assertIn("请输入 0", output)

    def test_menu_survives_instance_directory_permission_errors(self):
        with patch.object(instances, "known_names", side_effect=PermissionError("access denied")):
            result, output = self.run_menu(["3", "", "0"])
        self.assertEqual(result, 0)
        self.assertIn("操作失败", output)
        self.assertIn("access denied", output)
        self.assertGreaterEqual(output.count("AFKClass 实例管理"), 2)


@unittest.skipUnless(os.name == "nt", "BAT entry is Windows only")
class BatchEntryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "AFKClass 中文 & space!"
        (self.root / "scripts").mkdir(parents=True)
        source = SOURCE.parents[1] / "instances.bat"
        self.batch = self.root / "instances.bat"
        shutil.copy2(source, self.batch)
        (self.root / "scripts/instances.py").write_text(
            "import json, os, sys\n"
            "print(json.dumps({'args': sys.argv[1:], 'utf8': os.environ.get('PYTHONUTF8'), "
            "'executable': sys.executable}, "
            "ensure_ascii=False))\n"
            "raise SystemExit(int(os.environ.get('AFK_TEST_EXIT', '0')))\n",
            encoding="utf-8",
        )
        self.environment = {
            **os.environ,
            "AFK_PYTHON": sys.executable,
            "AFK_TEST_EXIT": "0",
        }

    def call_batch(self, arguments):
        command = f'cmd.exe /d /s /c ""{self.batch}" {arguments}"'
        return subprocess.run(
            command, cwd=self.root.parent, env=self.environment,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=15,
        )

    def test_double_click_dispatches_interactive_menu(self):
        result = self.call_batch("")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout.strip())["args"], ["--menu"])

    def test_batch_preserves_quoted_arguments_from_another_working_directory(self):
        result = self.call_batch(
            'start class-1 class-2 --url "https://example.test/?a=1&b=2" --no-window-fix'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout.strip())
        self.assertEqual(output["args"], [
            "start", "class-1", "class-2", "--url",
            "https://example.test/?a=1&b=2", "--no-window-fix",
        ])
        self.assertEqual(output["utf8"], "1")

    def test_batch_returns_backend_exit_code(self):
        self.environment["AFK_TEST_EXIT"] = "17"
        result = self.call_batch("status")
        self.assertEqual(result.returncode, 17, result.stdout + result.stderr)

    def configure_probe(self):
        probe = self.root / "probe"
        probe.mkdir()
        (probe / "sitecustomize.py").write_text(
            "import os, pathlib, sys\n"
            "if sys.argv[0] == '-c':\n"
            "    value = os.environ.get('AFK_TEST_PROBE_EXIT')\n"
            "    if value is not None:\n"
            "        os._exit(int(value))\n"
            "    target = os.environ.get('AFK_TEST_OLD_VENV')\n"
            "    if target and pathlib.Path(sys.executable).parent.parent == pathlib.Path(target):\n"
            "        sys.version_info = (3, 11, 0)\n",
            encoding="utf-8",
        )
        self.environment["PYTHONPATH"] = str(probe)

    def test_automatic_old_venv_falls_back_to_another_interpreter(self):
        venv = self.root / ".venv"
        subprocess.run(
            [sys.executable, "-m", "venv", "--without-pip", str(venv)],
            check=True, capture_output=True, timeout=30,
        )
        self.configure_probe()
        self.environment.pop("AFK_PYTHON")
        self.environment["AFK_TEST_OLD_VENV"] = str(venv)
        self.environment["PATH"] = (
            str(Path(sys.executable).parent) + os.pathsep + os.environ.get("PATH", "")
        )
        result = self.call_batch("status")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        output = json.loads(result.stdout.strip())
        self.assertNotEqual(Path(output["executable"]).parent.parent, venv)

    def test_explicit_interpreter_probe_failure_does_not_fall_back(self):
        self.configure_probe()
        self.environment["AFK_TEST_PROBE_EXIT"] = "1"
        result = self.call_batch("status")
        self.assertEqual(result.returncode, 9009, result.stdout + result.stderr)
        self.assertIn("Python 3.12", result.stdout)
        self.assertNotIn('"args"', result.stdout)

    def test_negative_interpreter_exit_code_does_not_run_backend(self):
        self.configure_probe()
        self.environment["AFK_TEST_PROBE_EXIT"] = str(-1073741515)
        result = self.call_batch("status")
        self.assertEqual(result.returncode, 9009, result.stdout + result.stderr)
        self.assertNotIn('"args"', result.stdout)

    def test_environment_errorlevel_does_not_mask_backend_exit_code(self):
        self.environment["ERRORLEVEL"] = "0"
        self.environment["AFK_TEST_EXIT"] = "17"
        result = self.call_batch("status")
        self.assertEqual(result.returncode, 17, result.stdout + result.stderr)

    def test_missing_backend_has_a_clear_error(self):
        (self.root / "scripts/instances.py").unlink()
        result = self.call_batch("status")
        self.assertEqual(result.returncode, 2)
        self.assertIn("instances.py is missing", result.stdout)


if __name__ == '__main__':
    unittest.main()
