"""AITerm v1 sequential file-transfer peer, used on both ends."""
import base64
import hashlib
import json
import os
import stat
import uuid

CHECKPOINT = 4 * 1024 * 1024
LINE = 768
EMPTY = hashlib.sha256(b"").hexdigest()


class Failure(Exception):
    pass


def require(condition, code="PROTOCOL_ERROR"):
    if not condition:
        raise Failure(code)


def sync_parent(path):
    fd = os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(path, value):
    temp = path + "." + uuid.uuid4().hex
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
            json.dump(value, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, path)
        sync_parent(path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def regular(path, flags=os.O_RDONLY):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Failure("NOT_REGULAR_FILE")
    return os.fdopen(fd, "r+b" if flags & os.O_RDWR else "rb")


def identity(f):
    s = os.fstat(f.fileno())
    # Strings preserve nanosecond timestamps and inode numbers in the JS relay.
    return [str(v) for v in (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_mode)]


def prefix(f, count):
    sha = hashlib.sha256()
    while count:
        block = f.read(min(count, 1024 * 1024))
        require(block, "CHECKPOINT_MISMATCH")
        sha.update(block)
        count -= len(block)
    return sha


def read():
    line = input_line(8193)
    require(0 < len(line) <= 8192 and line.endswith(b"\n"))
    if line.startswith(b"D"):
        return base64.b64decode(line[1:].rstrip(b"\r\n"), validate=True)
    return json.loads(line)


def expect(kind):
    frame = read()
    require(isinstance(frame, dict) and frame.get("type") == kind)
    return frame


def send_source(path, batch, emit):
    command = read()
    if command.get("type") == "skip":
        return
    require(command.get("type") == "open")
    with regular(path) as f:
        source = identity(f)
        total = int(source[2])
        emit("meta", source=source, size=total, mode=int(source[5]) & 0o111)
        start = expect("start")
        offset = start["offset"]
        require(0 <= offset <= total)
        sha = prefix(f, offset)
        require(sha.hexdigest() == start["sha256"], "CHECKPOINT_MISMATCH")
        require(identity(f) == source, "SOURCE_CHANGED")
        emit("started", offset=offset)
        while offset < total:
            expect("next")
            # A batch never crosses a checkpoint boundary.
            size = min(batch, total - offset, CHECKPOINT - offset % CHECKPOINT)
            block = f.read(size)
            require(len(block) == size and identity(f) == source, "SOURCE_CHANGED")
            sha.update(block)
            offset += size
            for i in range(0, size, LINE):
                emit(None, data=base64.b64encode(block[i:i + LINE]))
            emit("batch", offset=offset)
        expect("finish")
        require(identity(f) == source, "SOURCE_CHANGED")
        emit("digest", sha256=sha.hexdigest())


def inode(f):
    s = os.fstat(f.fileno())
    return [s.st_dev, s.st_ino]


def verify_target(path, record):
    with regular(path) as f:
        require(inode(f) == record["inode"], "TARGET_EXISTS")
        require(
            os.fstat(f.fileno()).st_size == record["size"]
            and prefix(f, record["size"]).hexdigest() == record["sha256"],
            "CHECKSUM_MISMATCH",
        )


def receive_target(path, transfer, batch, emit, binary):
    part = os.path.join(os.path.dirname(path), ".aiterm-" + transfer + ".part")
    journal = part + ".json"
    record = None
    try:
        with regular(journal) as f:
            record = json.load(f)
    except FileNotFoundError:
        pass
    if record is not None:
        require(record["target"] == path, "TRANSFER_CONFLICT")
        if record["state"] in ("prepared", "done"):
            try:
                verify_target(path, record)
            except FileNotFoundError:
                require(record["state"] == "prepared", "COMMITTED_TARGET_MISSING")
            else:
                finish_target(part, journal, record, emit)
                return

    require(not os.path.lexists(path), "TARGET_EXISTS")
    emit("available")
    meta = expect("meta")
    total = meta["size"]
    require(isinstance(total, int) and total >= 0 and 0 <= meta["mode"] <= 0o111)
    if record is None:
        # A crash before the first journal cannot have confirmed any bytes.
        with regular(part, os.O_RDWR | os.O_CREAT) as f:
            require(os.fstat(f.fileno()).st_size == 0, "CHECKPOINT_MISMATCH")
            os.fsync(f.fileno())
            record = dict(
                target=path, source=meta["source"], size=total, offset=0,
                sha256=EMPTY, inode=inode(f), mode=meta["mode"], state="receiving",
            )
            save(journal, record)
    require(record["source"] == meta["source"] and record["size"] == total, "SOURCE_CHANGED")
    with regular(part, os.O_RDWR) as f:
        require(inode(f) == record["inode"], "CHECKPOINT_MISMATCH")
        offset = record["offset"]
        sha = prefix(f, offset)
        require(sha.hexdigest() == record["sha256"], "CHECKPOINT_MISMATCH")
        f.truncate(offset)
        emit("resume", offset=offset, sha256=sha.hexdigest())
        while offset < total:
            size = min(batch, total - offset, CHECKPOINT - offset % CHECKPOINT)
            if binary:
                chunk = expect("chunk")
                block = input_bytes(size)
                require(len(block) == size and hashlib.sha256(block).hexdigest() == chunk["sha256"],
                        "CHECKSUM_MISMATCH")
                sha.update(block)
                f.write(block)
            else:
                received = 0
                while received < size:
                    block = read()
                    require(isinstance(block, bytes) and 0 < len(block) <= min(LINE, size - received))
                    previous = received
                    received += len(block)
                    sha.update(block)
                    f.write(block)
                    if received // 65536 != previous // 65536 and received < size:
                        emit("receiving")
                require(expect("batch")["offset"] == offset + size)
            offset += size
            if offset % CHECKPOINT == 0 or offset == total:
                f.flush()
                os.fsync(f.fileno())
                record.update(offset=offset, sha256=sha.hexdigest())
                save(journal, record)
            emit("ack", offset=offset, checkpoint=record["offset"])
        commit = expect("commit")
        require(sha.hexdigest() == commit["sha256"], "CHECKSUM_MISMATCH")
        os.fchmod(f.fileno(), 0o600 | record["mode"])
        os.fsync(f.fileno())
        record.update(state="prepared")
        save(journal, record)
        os.link(part, path, follow_symlinks=False)
        sync_parent(path)
        finish_target(part, journal, record, emit)


def finish_target(part, journal, record, emit):
    if record["state"] != "done":
        record.update(state="done")
        save(journal, record)
    try:
        os.unlink(part)
    except FileNotFoundError:
        pass
    sync_parent(part)
    emit("done", size=record["size"], sha256=record["sha256"])


def run(options, emit):
    try:
        emit("ready")
        if options["send"]:
            send_source(options["path"], options["batch"], emit)
        else:
            receive_target(options["path"], options["id"], options["batch"], emit, options.get("binary"))
    except Failure as error:
        emit("error", code=str(error))
    except FileExistsError:
        emit("error", code="TARGET_EXISTS")
    except FileNotFoundError:
        emit("error", code="FILE_NOT_FOUND")
    except (ValueError, KeyError, TypeError):
        emit("error", code="PROTOCOL_ERROR")
    except OSError:
        emit("error", code="FILE_IO_ERROR")
