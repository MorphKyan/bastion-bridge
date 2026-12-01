# Runs before the versioned worker is available. The shell receives only this
# bootstrap and the attempt options. The worker is installed with echo disabled.
import base64
import hashlib
import json
import os
import signal
import stat
import sys
import termios
import time

nonce = sys.argv[1].encode()
version = sys.argv[2]
output = sys.stdout.buffer
deadline = None


def input_line(limit):
    if deadline is not None:
        signal.setitimer(signal.ITIMER_REAL, min(65, max(0.001, deadline - time.monotonic())))
    return sys.stdin.buffer.readline(limit)


def emit(kind, **fields):
    line = (b"D" + fields["data"] if kind is None else
            json.dumps(dict(type=kind, **fields), separators=(",", ":")).encode())
    output.write(b"\x1bP+AITERM1:" + nonce + b":" + line + b"\x1b\\")
    if kind is not None:
        output.flush()


def remote_worker():
    directory = os.path.expanduser("~/.aiterm-transfer")
    os.makedirs(directory, mode=0o700, exist_ok=True)
    info = os.lstat(directory)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise OSError("Unsafe helper directory")
    digest = version
    path = directory + "/worker-v1-" + digest + ".py"
    try:
        with open(path, "rb") as f:
            worker = f.read()
    except FileNotFoundError:
        worker = b""
    if hashlib.sha256(worker).hexdigest() != digest:
        emit("install")
        chunks = []
        while True:
            line = input_line(1026)
            if line.strip() == b"END":
                break
            if not line or len(chunks) >= 128:
                raise ValueError("Incomplete worker")
            chunks.append(base64.b64decode(line.strip(), validate=True))
        worker = b"".join(chunks)
        if hashlib.sha256(worker).hexdigest() != digest:
            raise ValueError("Invalid worker digest")
        temp = path + "." + nonce.decode()
        try:
            with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
                f.write(worker)
            os.replace(temp, path)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
    return worker


def timed_out(_signum, _frame):
    raise KeyboardInterrupt


settings = None
try:
    if sys.stdin.isatty():
        settings = termios.tcgetattr(0)
        mode = termios.tcgetattr(0)
        mode[0] = (mode[0] | termios.ICRNL) & ~(termios.INLCR | termios.IGNCR)
        mode[3] = (mode[3] | termios.ISIG) & ~(termios.ICANON | termios.ECHO | termios.ECHONL)
        mode[6][termios.VINTR] = b"\x03"
        mode[6][termios.VMIN] = 1
        mode[6][termios.VTIME] = 0
        termios.tcsetattr(0, termios.TCSANOW, mode)
        # The watchdog restores the tty if input stops or the daemon disappears.
        deadline = time.monotonic() + 550
        signal.signal(signal.SIGALRM, timed_out)
        signal.alarm(65)
    emit("configure")
    options = json.loads(input_line(32769))
    if len(sys.argv) == 4:
        with open(sys.argv[3], "rb") as f:
            worker = f.read()
    else:
        worker = remote_worker()
    namespace = {"input_line": input_line, "input_bytes": sys.stdin.buffer.read}
    exec(compile(worker, "<aiterm-worker>", "exec"), namespace)
    namespace["run"](options, emit)
except KeyboardInterrupt:
    pass
except Exception:
    emit("error", code="HELPER_FAILED")
finally:
    if settings is not None:
        signal.alarm(0)
        termios.tcsetattr(0, termios.TCSANOW, settings)
