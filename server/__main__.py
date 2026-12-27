"""일회성 기동 채널. 표준 출력은 호스트 제어 응답 전용이다."""
import argparse
import asyncio
import base64
import hmac
import json
import os
from pathlib import Path
import queue
import secrets
import socket
import sys
import threading

from server.storage.database import Database, StorageError


def respond(**fields):
    data = json.dumps({"v": 1, **fields}, separators=(",", ":")).encode("ascii")
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


def watch_pipe(messages, closed, finished):
    # 버퍼 선읽기를 피해야 EOF와 추가 한 바이트를 즉시 구별한다.
    line = bytearray()
    try:
        while len(line) < 4096:
            part = os.read(0, 1)
            if not part:
                break
            if part == b"\n":
                messages.put(bytes(line))
                # EOF를 기다리는 동안 기동 키 원문을 버퍼에 남기지 않는다.
                line[:] = b"\0" * len(line)
                os.read(0, 1)
                return
            line.extend(part)
        messages.put(None)
    except OSError:
        messages.put(None)
    finally:
        closed.set()
        if not finished.wait(2):
            os._exit(1)


def decode_key(text):
    raw = base64.b64decode(text + "=", altchars=b"-_", validate=True)
    if len(raw) != 32 or base64.urlsafe_b64encode(raw).rstrip(b"=").decode() != text:
        raise ValueError
    return raw


def handshake(line):
    from server.api.boundary import strict_json
    doc = strict_json(line)
    if (not isinstance(doc, dict) or set(doc) != {"v", "nonce", "host_token"}
            or type(doc["v"]) is not int or doc["v"] != 1):
        raise ValueError
    nonce = decode_key(doc["nonce"])
    if hmac.compare_digest(nonce, decode_key(doc["host_token"])):
        raise ValueError
    return nonce, doc["host_token"]


def listen():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        sock.setblocking(False)
        return sock
    except BaseException:
        sock.close()
        raise


async def run(db, sock, line, closed, announced, extra):
    import uvicorn
    from server.api.app import create_app
    from server.api.boundary import Session

    nonce, host_token = line
    del line
    session = Session(sock.getsockname()[1], secrets.token_urlsafe(32), host_token, closed)
    del host_token
    api = create_app(db, session, extra)
    config = uvicorn.Config(api, host="127.0.0.1", port=session.port, workers=1,
                            reload=False, loop="asyncio", http="h11", ws="none",
                            interface="asgi3", access_log=False, proxy_headers=False,
                            server_header=False, lifespan="on", log_level="critical",
                            timeout_graceful_shutdown=1)
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        while not task.done() and not closed.is_set():
            if server.started and not announced.is_set():
                payload = f"v1|{session.port}|{session.web}".encode("ascii")
                proof = hmac.digest(nonce, payload, "sha256").hex()
                del nonce, payload
                respond(ready=True, port=session.port, session_token=session.web, proof=proof)
                announced.set()
            await asyncio.sleep(0.02)
            if api.state.executions.needs_expiry():
                await asyncio.to_thread(api.state.executions.expire)
    finally:
        session.revoke()
        server.should_exit = True
        await task
        api.state.storage.diagnostic("shutdown")
    if not announced.is_set():
        raise RuntimeError


def main(extra=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-root", type=Path, required=True)
    root = parser.parse_args().data_root
    messages = queue.SimpleQueue()
    closed = threading.Event()
    finished = threading.Event()
    announced = threading.Event()
    watcher = threading.Thread(target=watch_pipe, args=(messages, closed, finished), daemon=True)
    watcher.start()
    failure = "INVALID_HANDSHAKE"
    try:
        keys = [handshake(messages.get(timeout=5))]
        if closed.is_set() or not root.is_absolute() or not root.is_dir():
            raise ValueError
        failure = "STARTUP_FAILED"
        from server.storage.files import validate_root
        program = Path(sys.executable).parent
        if (program.parent / "ArkFlow.exe").is_file():
            program = program.parent
        db = Database(validate_root(root, program))
        try:
            if closed.is_set():
                raise RuntimeError
            with listen() as sock:
                asyncio.run(run(db, sock, keys.pop(), closed, announced, extra))
        finally:
            db.close()
        return 0
    except Exception as exc:
        if isinstance(exc, StorageError):
            failure = exc.code
        if not announced.is_set():
            respond(ready=False, code=failure)
        print("로컬 엔진 기동 또는 종료 오류", failure, file=sys.stderr)
        return 1
    finally:
        finished.set()


if __name__ == "__main__":
    raise SystemExit(main())
