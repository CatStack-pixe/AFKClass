"""Start, stop and inspect isolated AFKClass Edge instances.

Each instance lives under .instances/<name>/ and owns its Edge profile, staged
extension copy, reserved bridge port, state directory and logs. Nothing mutable
is shared between instances.

    instances.bat start NAME [NAME ...] [--url URL] [--no-window-fix]
    instances.bat stop [NAME ...]
    instances.bat status [NAME ...]
    instances.bat                       Interactive menu
"""

import argparse
import ctypes
import json
import ntpath
import os
import re
import shutil
import socket
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager
from functools import lru_cache, wraps
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "extension"
HELPER = ROOT / "scripts" / "windows" / "edge-window.ps1"
BASE = ROOT / ".instances"
NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,31}")
BRIDGE_PORT_FIRST = 18765
BRIDGE_PORT_LAST = 18864
DEFAULT_URL = "https://mooc1.xuexitong.com/"


# === SECTION: records (instance paths, instance.json read/write) ===


def check_name(name):
    if not NAME_RE.fullmatch(name):
        raise ValueError(
            f"invalid instance name {name!r}: use 1-32 letters, digits, '_' or '-', "
            "starting with a letter or digit"
        )
    return name


def instance_dir(name):
    return BASE / check_name(name)


def record_path(name):
    return instance_dir(name) / "instance.json"


def load_record(name):
    try:
        record = json.loads(record_path(name).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as error:
        raise RuntimeError(f'could not read instance record for {name}') from error
    if not isinstance(record, dict):
        raise RuntimeError(f'invalid instance record for {name}')
    return record


def save_record(name, record):
    path = record_path(name)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def known_names():
    if not BASE.is_dir():
        return []
    return sorted(
        entry.name
        for entry in BASE.iterdir()
        if entry.is_dir()
        and NAME_RE.fullmatch(entry.name)
        and (entry / "instance.json").is_file()
    )


def selected_names(requested):
    """Validate requested names, or fall back to every known instance."""
    if not requested:
        return known_names()
    names = []
    for name in requested:
        check_name(name)
        if name not in names:
            names.append(name)
    return names


@contextmanager
def _manager_lock():
    """Exclude competing start/stop commands, including port reservations."""
    BASE.mkdir(parents=True, exist_ok=True)
    # Keep this file after unlocking: deleting it could create two lock objects.
    with open(BASE / '.manager.lock', 'a+b') as handle:
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b'\0')
            handle.flush()
        handle.seek(0)
        if os.name == 'nt':
            import msvcrt
            acquire = lambda: msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            release = lambda: msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            acquire = lambda: fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            release = lambda: fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        try:
            acquire()
        except OSError as error:
            raise RuntimeError('another instance manager operation is running') from error
        try:
            yield
        finally:
            handle.seek(0)
            release()


def _manager_operation(operation):
    @wraps(operation)
    def locked(args):
        try:
            with _manager_lock():
                return operation(args)
        except (OSError, RuntimeError) as error:
            print(f'error: {error}', file=sys.stderr)
            return 1
    return locked


# === SECTION: ports (allocation and conflict checks) ===


def port_is_free(port):
    """True when 127.0.0.1:<port> can be bound right now."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind(('127.0.0.1', port))
        except OSError:
            return False
    return True


def reserved_ports(skip=None):
    """Bridge ports recorded by every known instance except `skip`."""
    ports = set()
    for name in known_names():
        if name == skip:
            continue
        port = (load_record(name) or {}).get('bridge_port')
        if isinstance(port, int):
            ports.add(port)
    return ports


def allocate_bridge_port(name):
    """Return a stable, conflict-free bridge port for one instance.

    An instance keeps its recorded port across restarts. A new instance (or one
    whose port is now taken by another process) gets the first port in the
    dedicated range that no other instance has reserved and that is free now.
    """
    taken = reserved_ports(skip=name)
    current = (load_record(name) or {}).get('bridge_port')
    if isinstance(current, int) and current not in taken and port_is_free(current):
        return current
    for port in range(BRIDGE_PORT_FIRST, BRIDGE_PORT_LAST + 1):
        if port not in taken and port_is_free(port):
            return port
    raise RuntimeError(
        f'no free bridge port in {BRIDGE_PORT_FIRST}-{BRIDGE_PORT_LAST}; '
        'stop or remove unused instances'
    )


# === SECTION: staging (extension copy, per-instance directories) ===


def instance_paths(name):
    root = instance_dir(name)
    return {
        'root': root,
        'profile': root / 'profile',
        'extension': root / 'extension',
        'state': root / 'state',
        'logs': root / 'logs',
    }


def stage_instance(name):
    """Create the instance's private directories and refresh its extension copy.

    The staged copy never includes bridge-config.json, so no machine token or
    bridge port from the shared checkout leaks into an instance. Callers must
    not stage an instance whose Edge is still running.
    """
    paths = instance_paths(name)
    for key in ('profile', 'state', 'logs'):
        paths[key].mkdir(parents=True, exist_ok=True)
    staged = paths['extension']
    base = BASE.resolve()
    if staged.exists():
        if base not in staged.resolve().parents:
            raise RuntimeError(f'refusing to replace {staged}: outside {base}')
        shutil.rmtree(staged)
    shutil.copytree(
        EXTENSION,
        staged,
        ignore=shutil.ignore_patterns('bridge-config.json', '__pycache__'),
    )
    return paths


# === SECTION: processes (Edge launch, liveness, stop, window helper) ===

NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
DETACHED = getattr(subprocess, 'DETACHED_PROCESS', 0) | getattr(
    subprocess, 'CREATE_NEW_PROCESS_GROUP', 0
)
WINDOW_FIX_TIMEOUT_S = 30
WINDOW_FIX_RETRY_S = 2
WINDOW_FIX_REASONS = {
    1: 'Edge window not found',
    2: 'Edge window handle not valid',
    3: 'ShowWindow/SetWindowPos failed',
}


def log(name, message):
    """Print a timestamped line and append it to the instance's own log."""
    line = time.strftime('%Y-%m-%d %H:%M:%S') + ' [' + name + '] ' + message
    try:
        print(line, flush=True)
    except (OSError, UnicodeError):
        pass
    try:
        logs = instance_dir(name) / 'logs'
        logs.mkdir(parents=True, exist_ok=True)
        with open(logs / 'instances.log', 'a', encoding='utf-8') as handle:
            print(line, file=handle)
    except OSError:
        pass


def find_edge():
    """Locate msedge.exe, honoring AFK_EDGE_PATH when it is set."""
    override = os.environ.get('AFK_EDGE_PATH')
    if override:
        path = Path(override)
        return path if path.is_file() else None
    for variable in ('ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'):
        base = os.environ.get(variable)
        if base:
            path = Path(base) / 'Microsoft' / 'Edge' / 'Application' / 'msedge.exe'
            if path.is_file():
                return path
    return None


class ProcessQueryError(RuntimeError):
    """The process identity or exit state could not be established."""


class _FileTime(ctypes.Structure):
    _fields_ = [('low', ctypes.c_uint32), ('high', ctypes.c_uint32)]


class _ProcessEntry(ctypes.Structure):
    _fields_ = [
        ('size', ctypes.c_uint32), ('usage', ctypes.c_uint32),
        ('pid', ctypes.c_uint32), ('heap', ctypes.c_size_t),
        ('module', ctypes.c_uint32), ('threads', ctypes.c_uint32),
        ('parent', ctypes.c_uint32), ('priority', ctypes.c_int32),
        ('flags', ctypes.c_uint32), ('name', ctypes.c_wchar * 260),
    ]


@lru_cache(maxsize=1)
def _winapi():
    """Load the Windows API lazily; importing this module never queries processes."""
    if os.name != 'nt':
        raise ProcessQueryError('process queries require Windows')
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    ntdll = ctypes.WinDLL('ntdll')
    shell = ctypes.WinDLL('shell32', use_last_error=True)
    handle, dword, pointer = ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p
    signatures = [
        (kernel.OpenProcess, [dword, ctypes.c_int32, dword], handle),
        (kernel.CloseHandle, [handle], ctypes.c_int32),
        (kernel.WaitForSingleObject, [handle, dword], dword),
        (kernel.GetProcessTimes, [handle] + [pointer] * 4, ctypes.c_int32),
        (kernel.QueryFullProcessImageNameW,
         [handle, dword, ctypes.c_wchar_p, pointer], ctypes.c_int32),
        (kernel.IsWow64Process, [handle, pointer], ctypes.c_int32),
        (kernel.GetCurrentProcess, [], handle),
        (kernel.ReadProcessMemory,
         [handle, pointer, pointer, ctypes.c_size_t, pointer], ctypes.c_int32),
        (kernel.TerminateProcess, [handle, dword], ctypes.c_int32),
        (kernel.CreateToolhelp32Snapshot, [dword, dword], handle),
        (kernel.Process32FirstW, [handle, pointer], ctypes.c_int32),
        (kernel.Process32NextW, [handle, pointer], ctypes.c_int32),
        (kernel.LocalFree, [pointer], pointer),
        (ntdll.NtQueryInformationProcess,
         [handle, dword, pointer, dword, pointer], ctypes.c_int32),
        (shell.CommandLineToArgvW,
         [ctypes.c_wchar_p, pointer], ctypes.POINTER(ctypes.c_wchar_p)),
    ]
    for function, arguments, result in signatures:
        function.argtypes = arguments
        function.restype = result
    return SimpleNamespace(kernel=kernel, ntdll=ntdll, shell=shell)


def _api_error(operation):
    return ProcessQueryError(f'{operation} failed (Windows error {ctypes.get_last_error()})')


class _WindowsProcess:
    """An open process object, never a PID resolved again during termination."""

    def __init__(self, api, handle, pid):
        self.api, self.handle, self.pid = api, handle, pid

    def alive(self):
        result = self.api.kernel.WaitForSingleObject(self.handle, 0)
        if result == 0:
            return False
        if result == 258:  # WAIT_TIMEOUT
            return True
        raise _api_error('process exit query')

    def created(self):
        times = [_FileTime() for _ in range(4)]
        if not self.api.kernel.GetProcessTimes(
            self.handle, *(ctypes.byref(value) for value in times)
        ):
            raise _api_error('process creation query')
        return (times[0].high << 32) | times[0].low

    def image(self):
        buffer = ctypes.create_unicode_buffer(32768)
        size = ctypes.c_uint32(len(buffer))
        if not self.api.kernel.QueryFullProcessImageNameW(
            self.handle, 0, buffer, ctypes.byref(size)
        ):
            raise _api_error('process image query')
        return buffer.value

    def read(self, address, size):
        if not address or not 0 < size <= 65536:
            raise ProcessQueryError('invalid process command-line buffer')
        buffer = ctypes.create_string_buffer(size)
        read = ctypes.c_size_t()
        if not self.api.kernel.ReadProcessMemory(
            self.handle, address, buffer, size, ctypes.byref(read)
        ) or read.value != size:
            raise _api_error('process command-line read')
        return buffer.raw

    def basic_information(self):
        basic = (ctypes.c_void_p * 6)()
        status = self.api.ntdll.NtQueryInformationProcess(
            self.handle, 0, basic, ctypes.sizeof(basic), None
        )
        if status < 0:
            raise ProcessQueryError('process metadata query failed')
        return basic

    def parent(self):
        return self.basic_information()[5] or 0

    def arguments(self):
        # The PEB layouts differ between native 64-bit and WOW64 processes.
        wow = ctypes.c_int32()
        if not self.api.kernel.IsWow64Process(self.handle, ctypes.byref(wow)):
            raise _api_error('process architecture query')
        pointer_size = ctypes.sizeof(ctypes.c_void_p)
        if pointer_size == 4:
            own_wow = ctypes.c_int32()
            if not self.api.kernel.IsWow64Process(
                self.api.kernel.GetCurrentProcess(), ctypes.byref(own_wow)
            ):
                raise _api_error('Python architecture query')
            if own_wow.value and not wow.value:
                raise ProcessQueryError('64-bit Edge requires 64-bit Python for identity queries')
        if pointer_size == 8 and wow.value:
            peb = ctypes.c_size_t()
            status = self.api.ntdll.NtQueryInformationProcess(
                self.handle, 26, ctypes.byref(peb), ctypes.sizeof(peb), None
            )
            address, pointer_size = peb.value, 4
        else:
            # PROCESS_BASIC_INFORMATION: second pointer is PebBaseAddress.
            basic = self.basic_information()
            status = 0
            address = basic[1]
        if status < 0 or not address:
            raise ProcessQueryError('process command-line metadata query failed')
        parameters_offset = 0x20 if pointer_size == 8 else 0x10
        parameters = int.from_bytes(self.read(address + parameters_offset, pointer_size), 'little')
        command_offset = 0x70 if pointer_size == 8 else 0x40
        descriptor = self.read(parameters + command_offset, pointer_size * 2)
        length = int.from_bytes(descriptor[:2], 'little')
        maximum = int.from_bytes(descriptor[2:4], 'little')
        buffer = int.from_bytes(descriptor[pointer_size:], 'little')
        if not length or length % 2 or length > maximum:
            raise ProcessQueryError('invalid process command-line descriptor')
        try:
            text = self.read(buffer, length).decode('utf-16-le')
        except UnicodeError as error:
            raise ProcessQueryError('invalid process command-line encoding') from error
        return _command_line_arguments(self.api, text)

    def terminate(self):
        if self.alive() and not self.api.kernel.TerminateProcess(self.handle, 1):
            if self.alive():
                raise _api_error('process termination')
        result = self.api.kernel.WaitForSingleObject(self.handle, 10000)
        if result == 258:
            return False
        if result != 0:
            raise _api_error('process termination wait')
        return True


def _command_line_arguments(api, text):
    count = ctypes.c_int()
    arguments = api.shell.CommandLineToArgvW(text, ctypes.byref(count))
    if not arguments:
        raise _api_error('process command-line parsing')
    try:
        return [arguments[index] for index in range(count.value)]
    finally:
        api.kernel.LocalFree(arguments)


@contextmanager
def _open_process(pid, *, terminate=False, command_line=True):
    api = _winapi()
    # Request memory access only for the browser's command line, never descendants.
    rights = 0x0400 | 0x100000  # QUERY_INFORMATION | SYNCHRONIZE
    if command_line:
        rights |= 0x0010  # VM_READ
    if terminate:
        rights |= 0x0001
    handle = api.kernel.OpenProcess(rights, False, pid)
    if not handle:
        if ctypes.get_last_error() == 87:  # ERROR_INVALID_PARAMETER: PID absent
            yield None
            return
        raise _api_error('OpenProcess')
    try:
        process = _WindowsProcess(api, handle, pid)
        yield process if process.alive() else None
    finally:
        api.kernel.CloseHandle(handle)


def _profile_argument(arguments):
    values = []
    for index, argument in enumerate(arguments[1:], 1):
        if argument == '--':
            break
        if argument == '--type' or argument.startswith('--type='):
            return None  # A renderer/utility process is never the browser owner.
        if argument.startswith('--user-data-dir='):
            values.append(argument.split('=', 1)[1])
        elif argument == '--user-data-dir':
            values.append(arguments[index + 1] if index + 1 < len(arguments) else '')
    return values[0] if len(values) == 1 and values[0] else None


def _normal_profile(path):
    path = str(path)
    if not ntpath.isabs(path) or not ntpath.splitdrive(path)[0]:
        raise ProcessQueryError('instance profile must be an absolute Windows path')
    return ntpath.normcase(ntpath.normpath(path))


def _matches_instance(process, profile, created):
    if not isinstance(created, int) or isinstance(created, bool) or created <= 0:
        raise ProcessQueryError('running record lacks a valid process creation identity')
    if process.created() != created or ntpath.basename(process.image()).lower() != 'msedge.exe':
        return False
    actual = _profile_argument(process.arguments())
    return actual is not None and _normal_profile(actual) == _normal_profile(profile)


def pid_is_edge(pid, profile, created):
    """False means confirmed absent/mismatched; an uncertain query raises."""
    if pid is None:
        return False
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        raise ProcessQueryError('invalid recorded process id')
    with _open_process(pid) as process:
        return process is not None and _matches_instance(process, profile, created)


def _process_tree():
    api = _winapi()
    snapshot = api.kernel.CreateToolhelp32Snapshot(2, 0)
    if snapshot == ctypes.c_void_p(-1).value or not snapshot:
        raise _api_error('process tree snapshot')
    try:
        entry = _ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        entries = []
        found = api.kernel.Process32FirstW(snapshot, ctypes.byref(entry))
        while found:
            entries.append((entry.pid, entry.parent))
            found = api.kernel.Process32NextW(snapshot, ctypes.byref(entry))
        if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
            raise _api_error('process tree enumeration')
        return entries
    finally:
        api.kernel.CloseHandle(snapshot)


def launch_edge(name, paths, url):
    """Start Edge on the instance's private profile and staged extension.

    Returns the retained Popen object. Raises RuntimeError when Edge is missing
    or exits immediately.
    """
    edge = find_edge()
    if edge is None:
        raise RuntimeError('msedge.exe not found; set AFK_EDGE_PATH to its full path')
    command = [
        str(edge),
        '--user-data-dir=' + str(paths['profile']),
        '--load-extension=' + str(paths['extension']),
        '--disable-features=DisableLoadExtensionCommandLineSwitch',
        '--no-first-run',
        '--no-default-browser-check',
        '--new-window',
        url,
    ]
    with open(paths['logs'] / 'edge.log', 'ab') as output:
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=output,
            stderr=subprocess.STDOUT, creationflags=DETACHED, close_fds=True,
        )
    try:
        time.sleep(2)
        if process.poll() is not None:
            raise RuntimeError(f'Edge exited immediately with code {process.poll()}')
        return process
    except BaseException:
        if process.poll() is None:
            process.kill()  # Popen retains the original process handle on Windows.
            process.wait(timeout=10)
        raise


def stop_edge(pid, profile, created):
    """Stop a verified instance and descendants using retained process handles."""
    if pid is None:
        return True
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        raise ProcessQueryError('invalid recorded process id')
    with ExitStack() as stack:
        root = stack.enter_context(_open_process(pid, terminate=True))
        if root is None or not _matches_instance(root, profile, created):
            return True
        # Keep every checked parent and child handle open through termination.
        pending = _process_tree()
        processes = {pid: root}
        while pending:
            remaining = []
            added = False
            for child_pid, parent_pid in pending:
                if child_pid in processes or child_pid == parent_pid:
                    continue
                parent = processes.get(parent_pid)
                if parent is None:
                    remaining.append((child_pid, parent_pid))
                    continue
                child = stack.enter_context(_open_process(
                    child_pid, terminate=True, command_line=False
                ))
                if (child is not None and child.parent() == parent_pid
                        and child.created() >= parent.created()):
                    processes[child_pid] = child
                    added = True
            if not added:
                break
            pending = remaining
        # Parents enter the dictionary before their descendants. Keep every
        # unprocessed ancestor alive if a descendant fails, so stop can retry.
        for process in reversed(list(processes.values())):
            if not process.terminate():
                return False
        return True


def _launched_identity(process, profile):
    with _open_process(process.pid) as owner:
        if owner is None:
            raise ProcessQueryError('new Edge exited before identity verification')
        created = owner.created()
        if not _matches_instance(owner, profile, created) or process.poll() is not None:
            raise ProcessQueryError('new Edge process identity did not match the instance')
        return created


def _rollback_launch(name, process, profile, created):
    try:
        if created is not None and not stop_edge(process.pid, profile, created):
            log(name, 'startup rollback did not stop the complete process tree')
    except (OSError, RuntimeError) as error:
        log(name, f'startup rollback query failed: {error}')
    finally:
        # Even if querying fails, this handle still belongs to our own Popen.
        if process.poll() is None:
            try:
                process.kill()
                process.wait(timeout=10)
            except (OSError, subprocess.SubprocessError) as error:
                log(name, f'startup rollback failed for launched Edge: {error}')


def apply_window_fix(name, paths):
    """Best effort: maximize the instance's Edge window and make it topmost.

    Never raises and never blocks longer than WINDOW_FIX_TIMEOUT_S plus one
    helper run. Returns True on success; every failure is logged.
    """
    if os.name != 'nt':
        log(name, 'window fix skipped: Windows only')
        return False
    if not HELPER.is_file():
        log(name, f'window fix skipped: helper missing at {HELPER}')
        return False
    shell = shutil.which('powershell.exe')
    if shell is None:
        log(name, 'window fix skipped: powershell.exe not found on PATH')
        return False
    command = [
        shell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', str(HELPER), '-UserDataDir', str(paths['profile']),
    ]
    deadline = time.monotonic() + WINDOW_FIX_TIMEOUT_S
    attempt = 0
    while True:
        attempt += 1
        try:
            result = subprocess.run(
                command, capture_output=True, text=True, errors='replace',
                timeout=60, creationflags=NO_WINDOW,
            )
        except Exception as error:  # best effort: playback must not depend on this
            log(name, f'window fix could not run: {error}')
            return False
        output = ' '.join((result.stdout or '').split())
        if result.returncode == 0:
            log(name, f'window fix applied (attempt {attempt}): {output}')
            return True
        reason = WINDOW_FIX_REASONS.get(result.returncode, f'exit code {result.returncode}')
        retryable = result.returncode in (1, 2) and time.monotonic() < deadline
        if not retryable:
            detail = output or ' '.join((result.stderr or '').split())
            log(name, f'window fix failed after {attempt} attempt(s): {reason}. {detail}')
            return False
        time.sleep(WINDOW_FIX_RETRY_S)


# === SECTION: commands (start, stop, status) ===

def resolve_names(requested):
    try:
        return selected_names(requested)
    except ValueError as error:
        print(f'error: {error}', file=sys.stderr)
        return None


@_manager_operation
def cmd_start(args):
    names = resolve_names(args.names)
    if names is None:
        return 2
    BASE.mkdir(parents=True, exist_ok=True)
    failures = 0
    for name in names:
        process = None
        created = None
        committed = False
        try:
            record = load_record(name) or {}
            pid = record.get('pid')
            paths = instance_paths(name)
            if pid_is_edge(pid, paths['profile'], record.get('process_created')):
                port = record.get('bridge_port')
                log(name, f'already running (pid {pid}, reserved bridge port {port}); leaving it untouched')
            else:
                port = allocate_bridge_port(name)
                paths = stage_instance(name)
                process = launch_edge(name, paths, args.url)
                pid = process.pid
                created = _launched_identity(process, paths['profile'])
                save_record(name, {
                    'name': name,
                    'pid': pid,
                    'process_created': created,
                    'bridge_port': port,
                    'bridge': 'port reserved only; bridge must be started separately',
                    'url': args.url,
                    'started_at': time.strftime('%Y-%m-%dT%H:%M:%S'),
                    'profile': str(paths['profile']),
                    'extension': str(paths['extension']),
                    'state': str(paths['state']),
                    'logs': str(paths['logs']),
                })
                committed = True
                log(name, f'started Edge pid {pid}, reserved bridge port {port}')
        except (OSError, RuntimeError, ValueError) as error:
            failures += 1
            log(name, f'start failed: {error}')
            continue
        finally:
            if process is not None and not committed:
                _rollback_launch(name, process, paths['profile'], created)
        if not args.no_window_fix:
            apply_window_fix(name, paths)
    return 1 if failures else 0


@_manager_operation
def cmd_stop(args):
    names = resolve_names(args.names)
    if names is None:
        return 2
    if not names:
        print('no instances')
        return 0
    failures = 0
    for name in names:
        try:
            record = load_record(name)
            if record is None:
                print(f'[{name}] unknown instance', file=sys.stderr)
                failures += 1
                continue
            pid = record.get('pid')
            profile = instance_paths(name)['profile']
            created = record.get('process_created')
            was_running = pid_is_edge(pid, profile, created)
            if not stop_edge(pid, profile, created):
                failures += 1
                log(name, f'could not stop Edge pid {pid}')
                continue
            updated = dict(record, pid=None, stopped_at=time.strftime('%Y-%m-%dT%H:%M:%S'))
            save_record(name, updated)
            log(name, 'stopped' if was_running else 'was not running')
        except (OSError, RuntimeError, ValueError) as error:
            failures += 1
            log(name, f'stop failed: {error}')
    return 1 if failures else 0


def cmd_status(args):
    names = resolve_names(args.names)
    if names is None:
        return 2
    if not names:
        print('no instances')
        return 0
    row = '{:<18}{:<10}{:<9}{:<13}{}'
    print(row.format('NAME', 'STATE', 'PID', 'BRIDGE PORT', 'PROFILE'))
    missing = 0
    for name in names:
        try:
            record = load_record(name)
            pid = record.get('pid') if record else None
            running = record is not None and pid_is_edge(
                pid, instance_paths(name)['profile'], record.get('process_created')
            )
        except (OSError, RuntimeError, ValueError) as error:
            print(row.format(name, 'error', '-', '-', '-'))
            print(f'[{name}] status query failed: {error}', file=sys.stderr)
            missing += 1
            continue
        if record is None:
            print(row.format(name, 'unknown', '-', '-', '-'))
            missing += 1
            continue
        print(row.format(
            name,
            'running' if running else 'stopped',
            str(pid) if running else '-',
            str(record.get('bridge_port') or '-'),
            record.get('profile') or '-',
        ))
    return 1 if missing else 0


def interactive_menu():
    """Provide the double-click BAT entry with a persistent, text-only menu."""
    while True:
        print("\nAFKClass 实例管理")
        print("1. 启动实例")
        print("2. 停止实例")
        print("3. 查看实例状态")
        print("0. 退出")
        try:
            choice = input("请选择 [0-3]：").strip()
            if choice == "0":
                return 0
            if choice == "1":
                names = input("实例名称（空格分隔，例如 a b c）：").split()
                if not names:
                    print("请至少输入一个实例名称。")
                    continue
                result = cmd_start(argparse.Namespace(
                    names=names, url=DEFAULT_URL, no_window_fix=False
                ))
            elif choice in {"2", "3"}:
                names = input("实例名称（空格分隔，留空表示全部）：").split()
                result = (cmd_stop if choice == "2" else cmd_status)(
                    argparse.Namespace(names=names)
                )
            else:
                print("请输入 0、1、2 或 3。")
                continue
            if result:
                print(f"操作未全部完成（退出码 {result}），请查看上方提示。")
        except (EOFError, KeyboardInterrupt):
            print()
            return 0
        except (OSError, RuntimeError, ValueError) as error:
            print(f"操作失败：{error}")


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv == ["--menu"]:
        return interactive_menu()
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)
    start = sub.add_parser("start", help="create (if needed) and launch instances")
    start.add_argument("names", nargs="+", metavar="NAME")
    start.add_argument("--url", default=DEFAULT_URL, help="page to open in each instance")
    start.add_argument(
        "--no-window-fix",
        action="store_true",
        help="skip the maximize + always-on-top helper",
    )
    stop = sub.add_parser("stop", help="stop instances (all when no name is given)")
    stop.add_argument("names", nargs="*", metavar="NAME")
    status = sub.add_parser("status", help="show instances (all when no name is given)")
    status.add_argument("names", nargs="*", metavar="NAME")
    args = parser.parse_args(argv)
    return {"start": cmd_start, "stop": cmd_stop, "status": cmd_status}[args.command](args)


if __name__ == "__main__":
    raise SystemExit(main())
