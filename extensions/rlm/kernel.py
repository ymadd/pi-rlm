#!/usr/bin/env python3
"""Persistent Python kernel for the pi `rlm` extension (see docs/rlm.md).

One long-lived process per pi session. The host (extensions/rlm/kernel.ts)
talks to it in JSON lines over two dedicated pipes, never over stdout:

    fd 3  host -> kernel   {"type": "exec", "id", "code", "max_output"}
                           {"type": "host_result", "id", "ok", "value" | "error"}
    fd 4  kernel -> host   {"type": "ready", "pid", "python"}
                           {"type": "result", "id", "status", "output", "omitted", "error", "duration_s"}
                           {"type": "host_call", "id", "name", "params"}
                           {"type": "host_cancel", "id"}

Execution semantics follow IPython: one persistent namespace, top-level
`await` on one persistent event loop, the value of a trailing expression is
displayed, stdout/stderr are captured per exec, and SIGINT interrupts the
running cell without losing the namespace.

Threads:
    main    the asyncio loop; cells run here, so SIGINT lands in user code
    reader  parses fd 3; queues execs, resolves host-call replies (this must
            not depend on the main thread, which may be blocked in a cell)
    writer  the only thread writing fd 4, so frames are never torn
    pump    forwards raw fd 1/2 output (subprocesses, C code) into the capture

Standard library only, Python >= 3.9.
"""

from __future__ import annotations

import ast
import asyncio
import builtins
import codecs
import collections
import contextvars
import inspect
import io
import itertools
import json
import linecache
import os
import queue
import select
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import types

KERNEL_FILE = os.path.abspath(__file__)
REQUEST_FD = 3
RESPONSE_FD = 4
DEFAULT_MAX_OUTPUT = 20000

# --------------------------------------------------------------------------- protocol out

_out_queue: "queue.SimpleQueue[bytes | None]" = queue.SimpleQueue()
_diag_fd = 2  # replaced by a dup of the original stderr before fds 1/2 are captured


def _send(message: dict) -> None:
    """Queue one frame for the host. Serializes in the caller, so a value that
    is not JSON-serializable raises where the user code can see it."""
    _out_queue.put((json.dumps(message) + "\n").encode("ascii"))


def _writer() -> None:
    while True:
        data = _out_queue.get()
        if data is None:
            return
        view = memoryview(data)
        try:
            while view:
                view = view[os.write(RESPONSE_FD, view):]
        except OSError:
            _shutdown()  # the host is gone


def _diag(text: str) -> None:
    """Kernel-internal diagnostics go to the real stderr, which the host keeps a tail of."""
    try:
        os.write(_diag_fd, text.encode("utf-8", "replace"))
    except OSError:
        pass


# --------------------------------------------------------------------------- output capture


class _Capture:
    """Output of the current exec: stdout, stderr, displayed value and traceback
    in arrival order. Keeps the first `limit` and the last `limit` characters and
    counts the rest, so a cell that prints gigabytes costs bounded memory."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._limit = DEFAULT_MAX_OUTPUT
        self._reset()

    def _reset(self) -> None:
        self._head: list[str] = []
        self._head_len = 0
        self._tail: "collections.deque[str]" = collections.deque()
        self._tail_len = 0
        self._total = 0

    def write(self, text: str) -> None:
        if not text:
            return
        with self._lock:
            self._total += len(text)
            room = self._limit - self._head_len
            if room > 0:
                part = text[:room]
                self._head.append(part)
                self._head_len += len(part)
                text = text[room:]
            if text:
                self._tail.append(text)
                self._tail_len += len(text)
                while self._tail_len - len(self._tail[0]) >= self._limit:
                    self._tail_len -= len(self._tail.popleft())

    def take(self, next_limit: int = DEFAULT_MAX_OUTPUT) -> "tuple[str, int]":
        """Return (kept text, number of omitted characters) and start over."""
        with self._lock:
            head = "".join(self._head)
            tail = "".join(self._tail)[-self._limit:] if self._tail else ""
            omitted = self._total - len(head) - len(tail)
            self._limit = max(1, int(next_limit))
            self._reset()
        return head + tail, omitted

    def set_limit(self, limit: int) -> None:
        with self._lock:
            self._limit = max(1, int(limit))


_capture = _Capture()


class _BinaryStream(io.RawIOBase):
    """`sys.stdout.buffer` for code that writes bytes."""

    def writable(self) -> bool:
        return True

    def write(self, data) -> int:  # type: ignore[override]
        raw = bytes(data)
        _capture.write(raw.decode("utf-8", "replace"))
        return len(raw)


class _Stream(io.TextIOBase):
    """sys.stdout / sys.stderr replacement that writes into the capture."""

    encoding = "utf-8"  # type: ignore[assignment]
    errors = "replace"  # type: ignore[assignment]

    def __init__(self, fd: int, name: str) -> None:
        super().__init__()
        self._fd = fd
        self.name = name
        self.buffer = _BinaryStream()

    def writable(self) -> bool:
        return True

    def isatty(self) -> bool:
        return False

    def fileno(self) -> int:
        return self._fd  # lets subprocess.run(..., stdout=sys.stdout) reach the fd pump

    def write(self, text: str) -> int:  # type: ignore[override]
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        _capture.write(text)
        return len(text)

    def flush(self) -> None:
        pass


_pump_fd = -1
_pump_lock = threading.Lock()
_pump_decoder = codecs.getincrementaldecoder("utf-8")("replace")


def _drain_fds() -> None:
    """Move whatever is waiting on the fd 1/2 pipe into the capture."""
    with _pump_lock:
        while True:
            try:
                data = os.read(_pump_fd, 1 << 16)
            except BlockingIOError:
                return
            except OSError:
                return
            if not data:
                return
            _capture.write(_pump_decoder.decode(data))


def _pump() -> None:
    while True:
        try:
            select.select([_pump_fd], [], [])
        except (OSError, ValueError):
            return
        _drain_fds()


def _setup_capture() -> None:
    """Point fds 1 and 2 at a pipe we read ourselves, so output written below
    Python (child processes, C extensions) is captured too, and install
    Python-level stdout/stderr that write straight into the capture."""
    global _pump_fd, _diag_fd
    _diag_fd = os.dup(2)
    os.set_inheritable(_diag_fd, False)
    read_end, write_end = os.pipe()
    os.dup2(write_end, 1)
    os.dup2(write_end, 2)
    os.close(write_end)
    os.set_blocking(read_end, False)
    _pump_fd = read_end
    sys.stdout = _Stream(1, "<stdout>")
    sys.stderr = _Stream(2, "<stderr>")
    sys.__stdout__ = sys.stdout  # type: ignore[misc]
    sys.__stderr__ = sys.stderr  # type: ignore[misc]
    threading.Thread(target=_pump, name="rlm-pump", daemon=True).start()


# --------------------------------------------------------------------------- host calls


class HostCallError(RuntimeError):
    """A host function failed, or the host does not know it."""


_call_ids = itertools.count(1)
_pending: "dict[int, object]" = {}  # call id -> deliver(reply message)
_pending_lock = threading.Lock()
# Id of the cell whose code is running. asyncio tasks copy the context when they are created, so a
# task a cell started still carries that cell's id after the cell ended; host calls send it along and
# the host treats calls from earlier cells as stale. Plain threads start with an empty context.
_cell_id: "contextvars.ContextVar[int | None]" = contextvars.ContextVar("rlm_cell_id", default=None)


def _call_message(call_id: int, name: str, params: dict) -> dict:
    message = {"type": "host_call", "id": call_id, "name": name, "params": params}
    cell = _cell_id.get()
    if cell is not None:
        message["cell"] = cell
    return message


def _unwrap(reply: dict):
    if reply.get("ok"):
        return reply.get("value")
    error = reply.get("error") or {}
    raise HostCallError(str(error.get("message") or "host call failed"))


def _finish_call(call_id: int, answered: bool) -> None:
    with _pending_lock:
        _pending.pop(call_id, None)
    if not answered:  # interrupted or cancelled while waiting: let the host abort the work
        try:
            _send({"type": "host_cancel", "id": call_id})
        except Exception:
            pass


def host_call(name: str, /, **params):
    """Call a host (TypeScript) function and block until it returns.

    Works from any thread. On the main thread it blocks the event loop like any
    synchronous call; use `await ahost_call(...)` to run several concurrently.
    """
    call_id = next(_call_ids)
    done = threading.Event()
    box: list = []

    def deliver(reply: dict) -> None:
        box.append(reply)
        done.set()

    with _pending_lock:
        _pending[call_id] = deliver
    try:
        _send(_call_message(call_id, name, params))
        done.wait()
    finally:
        _finish_call(call_id, bool(box))
    return _unwrap(box[0])


async def ahost_call(name: str, /, **params):
    """Async variant of host_call(); many may be in flight at once (asyncio.gather)."""
    loop = asyncio.get_running_loop()
    future = loop.create_future()
    call_id = next(_call_ids)
    answered = False

    def settle(reply: dict) -> None:
        if not future.done():
            future.set_result(reply)

    def deliver(reply: dict) -> None:
        loop.call_soon_threadsafe(settle, reply)

    with _pending_lock:
        _pending[call_id] = deliver
    try:
        _send(_call_message(call_id, name, params))
        reply = await future
        answered = True
    finally:
        _finish_call(call_id, answered)
    return _unwrap(reply)


def _resolve_host_reply(message: dict) -> None:
    with _pending_lock:
        deliver = _pending.get(message.get("id"))
    if deliver is not None:  # unknown id: the caller was interrupted and no longer waits
        deliver(message)  # type: ignore[operator]


# --------------------------------------------------------------------------- bash()

_children: "set[int]" = set()  # pids (= process group ids) of running bash() commands
_PREVIEW_CHARS = 4000


def _kill_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _preview(text: str, attr: str) -> str:
    if len(text) <= _PREVIEW_CHARS:
        return text
    half = _PREVIEW_CHARS // 2
    return f"{text[:half]}\n... [{len(text) - 2 * half} more chars; full text in .{attr}] ...\n{text[-half:]}"


class BashResult:
    """Result of bash(): .stdout, .stderr, .returncode, .timed_out, .duration.
    The repr shows the output (clipped), so `bash("ls")` as the last line of a
    cell prints like a terminal while the full text stays in the variable."""

    __slots__ = ("command", "stdout", "stderr", "returncode", "timed_out", "duration")

    def __init__(self, command: str, stdout: str, stderr: str, returncode: int, timed_out: bool, duration: float) -> None:
        self.command = command
        self.stdout = stdout
        self.stderr = stderr
        self.returncode = returncode
        self.timed_out = timed_out
        self.duration = duration

    @property
    def ok(self) -> bool:
        return self.returncode == 0 and not self.timed_out

    @property
    def output(self) -> str:
        """stdout followed by stderr."""
        return self.stdout + self.stderr

    def __bool__(self) -> bool:
        return self.ok

    def __repr__(self) -> str:
        status = f"timed out after {self.duration:.0f}s" if self.timed_out else f"returncode={self.returncode}"
        parts = [f"<BashResult {status} stdout={len(self.stdout)} chars stderr={len(self.stderr)} chars>"]
        if self.stdout:
            parts.append(_preview(self.stdout, "stdout").rstrip("\n"))
        if self.stderr:
            parts.append("--- stderr ---")
            parts.append(_preview(self.stderr, "stderr").rstrip("\n"))
        return "\n".join(parts)


_SHELL = shutil.which("bash") or "/bin/sh"


def bash(cmd: str, timeout: float = 300) -> BashResult:
    """Run `cmd` in a fresh shell process and return a BashResult.

    Shell state does not persist between calls; os.chdir() and os.environ do
    (the shell inherits them). On timeout the whole process group is killed and
    the result has timed_out=True. No stdin; output is captured, not printed.
    """
    if not isinstance(cmd, str):
        raise TypeError("bash() expects the command as a string")
    started = time.monotonic()
    proc = subprocess.Popen(
        [_SHELL, "-c", cmd],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,  # own process group: timeout/interrupt kills the whole tree
    )
    _children.add(proc.pid)
    timed_out = False
    try:
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_group(proc.pid)
            try:
                out, err = proc.communicate(timeout=5)
            except subprocess.TimeoutExpired as late:  # a detached grandchild still holds the pipes
                out, err = late.output or b"", late.stderr or b""
    except BaseException:  # KeyboardInterrupt from the host's interrupt, among others
        _kill_group(proc.pid)
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
        raise
    finally:
        _children.discard(proc.pid)
        for pipe in (proc.stdout, proc.stderr):
            try:
                if pipe:
                    pipe.close()
            except Exception:
                pass
    code = proc.returncode if proc.returncode is not None else -signal.SIGKILL
    return BashResult(
        cmd,
        (out or b"").decode("utf-8", "replace"),
        (err or b"").decode("utf-8", "replace"),
        code,
        timed_out,
        time.monotonic() - started,
    )


# --------------------------------------------------------------------------- cells


class _State:
    loop: "asyncio.AbstractEventLoop"
    queue: "asyncio.Queue[dict]"
    namespace: dict
    cell_task: "asyncio.Task | None" = None
    internal_tasks: "set[asyncio.Task]" = set()
    interruptible = False  # True only while user code of the current cell may be running
    interrupted = False  # the host asked to interrupt the current cell
    replied = True  # the current cell's result frame was sent


_state = _State()
_cell_numbers = itertools.count(1)
_COMPILE_FLAGS = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT


def _compile_cell(source: str, filename: str) -> "list[tuple[str, types.CodeType]]":
    """Compile a cell into code blocks; a trailing expression becomes its own
    `eval` block so its value can be displayed. A trailing `;` suppresses it."""
    # Registered first so a SyntaxError traceback can show the offending line.
    linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
    tree = ast.parse(source, filename, "exec")
    trailing = None
    if tree.body and isinstance(tree.body[-1], ast.Expr) and not source.rstrip().endswith(";"):
        trailing = ast.Expression(tree.body.pop().value)
    blocks = []
    # dont_inherit: this file's `from __future__ import annotations` must not leak into cells.
    if tree.body:
        blocks.append(("exec", compile(tree, filename, "exec", flags=_COMPILE_FLAGS, dont_inherit=True)))
    if trailing is not None:
        blocks.append(("eval", compile(trailing, filename, "eval", flags=_COMPILE_FLAGS, dont_inherit=True)))
    return blocks


def _display(value) -> None:
    if value is None:
        return
    builtins._ = value  # type: ignore[attr-defined]
    try:
        text = repr(value)
    except Exception as exc:  # a broken __repr__ must not fail the cell
        text = f"<{type(value).__name__} object; repr() raised {type(exc).__name__}: {exc}>"
    _drain_fds()
    _capture.write(text + "\n")


def _strip_kernel_frames(te: traceback.TracebackException) -> None:
    """Drop this file's frames from an exception and everything chained to it."""
    todo, seen = [te], set()
    while todo:
        item = todo.pop()
        if item is None or id(item) in seen:
            continue
        seen.add(id(item))
        item.stack = traceback.StackSummary.from_list([f for f in item.stack if f.filename != KERNEL_FILE])
        todo.append(item.__cause__)
        todo.append(item.__context__)
        todo.extend(getattr(item, "exceptions", None) or [])


def _format_exception(exc: BaseException, interrupted: bool, compiling: bool) -> str:
    te = traceback.TracebackException.from_exception(exc)
    _strip_kernel_frames(te)
    if compiling:
        te.stack = traceback.StackSummary.from_list([])  # a SyntaxError in the cell: only ast/compile frames
    if interrupted:
        # Show where the cell was when it stopped, down to its own code only (not the
        # stdlib internals it happened to be in), and name a cancelled `await` for what it is.
        frames = list(te.stack)
        while frames and not frames[-1].filename.startswith("<cell "):
            frames.pop()
        stack = traceback.StackSummary.from_list(frames)
        return "".join(["Traceback (most recent call last):\n", *stack.format(), "KeyboardInterrupt\n"])
    return "".join(te.format())


def _safe_str(exc: BaseException) -> str:
    try:
        return str(exc)
    except Exception:
        return "<str() failed>"


async def _run_cell(request: dict) -> None:
    _cell_id.set(request.get("id"))  # this task's own context; tasks the cell creates inherit it
    filename = f"<cell {next(_cell_numbers)}>"
    started = time.monotonic()
    failure: "BaseException | None" = None
    _state.interrupted = False
    _capture.set_limit(request.get("max_output") or DEFAULT_MAX_OUTPUT)
    signal.signal(signal.SIGINT, _on_sigint)  # a previous cell may have replaced it
    compiling = True
    try:
        blocks = _compile_cell(request.get("code") or "", filename)
        compiling = False
        _state.interruptible = True
        for kind, code in blocks:
            value = eval(code, _state.namespace)
            if code.co_flags & inspect.CO_COROUTINE:
                value = await value
            if kind == "eval":
                _display(value)
        _state.interruptible = False
    except BaseException as exc:  # includes KeyboardInterrupt, CancelledError, SystemExit
        _state.interruptible = False
        failure = exc

    status, error = "ok", None
    if failure is not None:
        interrupted = isinstance(failure, KeyboardInterrupt) or (
            _state.interrupted and isinstance(failure, asyncio.CancelledError)
        )
        status = "interrupted" if interrupted else "error"
        name = "KeyboardInterrupt" if interrupted else type(failure).__name__
        error = {"name": name, "message": "" if interrupted else _safe_str(failure)}
        try:
            text = _format_exception(failure, interrupted, compiling)
        except Exception as exc:
            text = f"{name}: {error['message']}\n(traceback formatting failed: {exc!r})\n"
        if isinstance(failure, SystemExit):
            text += "(SystemExit was caught; the kernel keeps running)\n"
        _drain_fds()
        _capture.write(text)
    _reply(request, status, error, started)


def _reply(request: dict, status: str, error: "dict | None", started: float) -> None:
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    _drain_fds()
    output, omitted = _capture.take()
    _state.replied = True
    _send({
        "type": "result",
        "id": request.get("id"),
        "status": status,
        "output": output,
        "omitted": omitted,
        "error": error,
        "duration_s": round(time.monotonic() - started, 3),
    })


def _on_sigint(signum, frame) -> None:
    """Interrupt the current cell. Synchronous code gets KeyboardInterrupt right
    where it is; a cell suspended at an `await` is cancelled. Outside a cell the
    signal is ignored, so a late interrupt cannot hit the kernel itself."""
    cell = _state.cell_task
    if cell is None or cell.done() or not _state.interruptible:
        return
    _state.interrupted = True
    current = asyncio.current_task(_state.loop)
    if current is cell:
        raise KeyboardInterrupt
    _state.loop.call_soon_threadsafe(cell.cancel)
    if current is not None and current not in _state.internal_tasks:
        # A background task of the user's is hogging the loop; stop it too.
        raise KeyboardInterrupt


async def _serve() -> None:
    """Run queued execs one at a time."""
    while True:
        request = await _state.queue.get()
        started = time.monotonic()
        _state.replied = False
        task = _state.loop.create_task(_run_cell(request))
        _state.cell_task = task
        await asyncio.wait([task])
        _state.cell_task = None
        _state.interruptible = False
        if not _state.replied:
            # An interrupt landed in the few lines of _run_cell outside its try block.
            if not task.cancelled():
                task.exception()  # mark retrieved
            _reply(request, "interrupted", {"name": "KeyboardInterrupt", "message": ""}, started)


# --------------------------------------------------------------------------- process lifecycle


def _shutdown(*_args) -> None:
    """Exit now, taking running bash() process groups along."""
    for pid in list(_children):
        _kill_group(pid)
    os._exit(0)


def _reader() -> None:
    try:
        with os.fdopen(REQUEST_FD, "rb") as requests:
            for line in requests:
                try:
                    message = json.loads(line)
                except ValueError:
                    _diag(f"rlm kernel: malformed request ignored: {line[:200]!r}\n")
                    continue
                kind = message.get("type")
                if kind == "exec":
                    _state.loop.call_soon_threadsafe(_state.queue.put_nowait, message)
                elif kind == "host_result":
                    _resolve_host_reply(message)
                elif kind == "shutdown":
                    break
    except Exception as exc:
        _diag(f"rlm kernel: reader failed: {exc!r}\n")
    _shutdown()  # EOF: the host closed the pipe or died


def _make_namespace() -> dict:
    """User code runs as `__main__` in a module of its own, apart from the kernel's globals."""
    kernel_module = sys.modules["__main__"]
    sys.modules["_rlm_kernel"] = kernel_module
    main = types.ModuleType("__main__")
    sys.modules["__main__"] = main
    namespace = main.__dict__
    namespace["__builtins__"] = builtins
    namespace.update(
        bash=bash,
        BashResult=BashResult,
        host_call=host_call,
        ahost_call=ahost_call,
        HostCallError=HostCallError,
    )
    return namespace


def main() -> None:
    for fd in (REQUEST_FD, RESPONSE_FD):
        os.set_inheritable(fd, False)  # children must not hold the protocol pipes
    threading.Thread(target=_writer, name="rlm-writer", daemon=True).start()
    _setup_capture()
    # Like an interactive interpreter: import from the cwd, not from the extension directory.
    here = os.path.dirname(KERNEL_FILE)
    sys.path[:] = [p for p in sys.path if p not in ("", here)]
    sys.path.insert(0, "")

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    _state.loop = loop
    _state.queue = asyncio.Queue()
    _state.namespace = _make_namespace()
    _state.internal_tasks = {loop.create_task(_serve())}

    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGINT})
    signal.signal(signal.SIGINT, _on_sigint)
    signal.signal(signal.SIGTERM, _shutdown)
    threading.Thread(target=_reader, name="rlm-reader", daemon=True).start()
    _send({"type": "ready", "pid": os.getpid(), "python": sys.version.split()[0]})

    while True:
        try:
            loop.run_forever()  # also returns if user code calls loop.stop()
        except KeyboardInterrupt:
            continue  # raised inside a user background task; the loop itself is fine
        except BaseException as exc:
            _diag(f"rlm kernel: event loop failed: {exc!r}\n")
            _shutdown()


if __name__ == "__main__":
    main()
