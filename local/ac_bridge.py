"""Owns the local (LAN) connections to the ACs on behalf of the Homebridge plugin.

One JSON object per line. On stdin:
    {"type": "config", "certificate": path, "key": path, "devices": [{"id", "host"}]}
    {"type": "write", "seq": n, "id": id, "href": "/power/vs/0", "body": {...}}
On stdout:
    {"type": "state", "id", "href", "rep"}
    {"type": "link", "id", "online", "reason"}
    {"type": "result", "seq", "ok", "error"}

An AC serves a single local client, so this process is the only one that may
talk to them. It exits when stdin closes, which frees them if the plugin dies.

Connections are made on demand: a write opens one and keeps it while the AC is
in use, and a short refresh reads the state now and then. A session held open
all the time made an office AC drop off SmartThings (2026-12-27).
"""
import json
import queue
import signal
import sys
import threading
import time

import cbor2
from smartthings_local.protocol.auth import CertificateAuth
from smartthings_local.protocol.dtls_session import ConnectCancellation, DtlsCoapSession
from smartthings_local.protocol.ocf_discovery import discover_ocf_secure_ports

HREFS = (
    "/power/vs/0",
    "/mode/vs/0",
    "/temperature/current/0",
    "/temperature/desired/0",
    "/mode/convenient/vs/0",
    "/wind/strength/vs/0",
    "/wind/direction/vs/0",
    "/humidity/vs/0",
    "/option/autoclean/vs/0",
)
OPTIONAL_MODE = "/mode/convenient/vs/0"
OPTIONS = "x.com.samsung.da.options"

DEFAULT_PORT = 49155
# A fixed source port per AC: reconnecting from the same one makes the AC drop
# the previous session instead of keeping a dead peer around. Above Linux's
# ephemeral range, so nothing else is holding it.
LOCAL_PORT_BASE = 61000

CONNECT_TIMEOUT_S = 12.0
# An AC in use sometimes goes silent on its session but answers a new one, so
# give up on it early enough to reconnect and repeat a command within the 10 s
# HomeKit waits.
REQUEST_TIMEOUT_S = 4.0
WRITE_DEADLINE_S = 9.0
REFUSED_RETRY_S = 1.0
RATE_LIMIT_RPS = 3.0
# While a session is open, changes arrive by OBSERVE. The slow one-resource-at-a-
# time poll proves the link is alive and covers the pushes the AC skips.
# Never poll /device/0: reading it in a loop has crashed the Wi-Fi of some ACs.
POLL_INTERVAL_S = 10.0
SETTLE_S = 2.0
RECONNECT_S = 0.5
# A session stays open this long after the last write, so a run of presses is instant.
IDLE_S = 300.0
# Without writes, connect this often to read the state, then close at once.
REFRESH_INTERVAL_S = 600.0
RETRY_MIN_S = 5.0
RETRY_MAX_S = 600.0

_stdout_lock = threading.Lock()


def emit(**message):
    with _stdout_lock:
        sys.stdout.write(json.dumps(message, default=repr) + "\n")
        sys.stdout.flush()


def segments(href):
    return [part for part in href.split("/") if part]


def merge(old, new):
    """Notifications may carry only the changed keys, and only the changed option tokens."""
    merged = {**old, **new}
    if isinstance(old.get(OPTIONS), list) and isinstance(new.get(OPTIONS), list):
        tokens = {str(token).split("_", 1)[0]: token for token in old[OPTIONS]}
        tokens.update({str(token).split("_", 1)[0]: token for token in new[OPTIONS]})
        merged[OPTIONS] = list(tokens.values())
    return merged


class Ac(threading.Thread):
    def __init__(self, device_id, host, auth):
        super().__init__(daemon=True, name=f"ac-{host}")
        self.device_id = device_id
        self.host = host
        self.auth = auth
        self.online = None
        self.port = None
        self.serving = False
        self.cancel = ConnectCancellation()
        self.stopping = threading.Event()
        self.wanted = threading.Event()
        self.writes = queue.Queue()
        self.unanswered = None
        self.state = {}
        self.state_lock = threading.Lock()

    def stop(self):
        self.stopping.set()
        self.cancel.set()
        self.wanted.set()
        self.writes.put(None)

    def submit(self, message):
        message["deadline"] = time.monotonic() + WRITE_DEADLINE_S
        self.writes.put(message)
        self.wanted.set()

    def busy(self):
        return bool(self.unanswered) or not self.writes.empty()

    def apply(self, href, rep):
        if not isinstance(rep, dict):
            return
        with self.state_lock:
            merged = merge(self.state.get(href, {}), rep)
            if merged == self.state.get(href):
                return
            self.state[href] = merged
        emit(type="state", id=self.device_id, href=href, rep=merged)

    def on_notification(self, href, payload):
        try:
            self.apply(href, cbor2.loads(payload))
        except Exception as error:  # a bad notification must not kill the reader
            print(f"{self.host} {href}: unreadable notification: {error}", file=sys.stderr)

    def set_online(self, online, reason=""):
        if online == self.online:
            return
        self.online = online
        emit(type="link", id=self.device_id, online=online, reason=reason)

    def run(self):
        delay = RETRY_MIN_S
        refresh_at = 0.0
        retried = False
        while not self.stopping.is_set():
            self.wanted.wait(max(0.0, refresh_at - time.monotonic()))
            if self.stopping.is_set():
                break
            self.wanted.clear()
            self.serving = False
            try:
                session = self.connect()
                try:
                    self.serve(session)
                finally:
                    session.close()
                delay = RETRY_MIN_S
                retried = False
                refresh_at = time.monotonic() + REFRESH_INTERVAL_S
            except Exception as error:
                if self.stopping.is_set():
                    break
                reason = f"{type(error).__name__}: {error}"
                print(f"{self.host}: {reason}", file=sys.stderr, flush=True)
                if self.serving and not self.busy():
                    # Dropped while idle: the next write or refresh connects again.
                    refresh_at = time.monotonic() + REFRESH_INTERVAL_S
                    continue
                if (self.serving or self.busy()) and not retried:
                    # Try once more before telling HomeKit that the AC is gone.
                    retried = True
                    self.stopping.wait(RECONNECT_S)
                    self.wanted.set()
                    continue
                retried = False
                self.set_online(False, reason)
                self.fail_queued_writes()
                refresh_at = time.monotonic() + delay
                delay = min(delay * 2, RETRY_MAX_S)
        self.fail_queued_writes()

    def connect(self):
        if self.port is None:
            found = discover_ocf_secure_ports(self.host, timeout=4.0)
            ports = list(getattr(found, "ports", None) or (found[0] if isinstance(found, tuple) else []))
            self.port = int(ports[0]) if ports else DEFAULT_PORT
        session = DtlsCoapSession(
            self.host, self.port, auth=self.auth,
            on_notification=self.on_notification, rate_limit_rps=RATE_LIMIT_RPS,
            local_port=LOCAL_PORT_BASE + int(self.host.rsplit(".", 1)[1]))
        try:
            session.connect(timeout=CONNECT_TIMEOUT_S, cancel=self.cancel)
            session.start_reader()
        except BaseException:
            session.abort()
            # The port may have changed: look it up again next time.
            self.port = None
            raise
        return session

    def read(self, session, href):
        code, body = session.get(segments(href), timeout=REQUEST_TIMEOUT_S)
        if code >> 5 == 2 and body:
            self.apply(href, cbor2.loads(body))
            return True
        return False

    def serve(self, session):
        in_use = self.busy()
        # Commands first: reading and subscribing to everything takes seconds.
        if self.unanswered:
            message, self.unanswered = self.unanswered, None
            self.write(session, message)
        while True:
            try:
                message = self.writes.get_nowait()
            except queue.Empty:
                break
            if message is None:
                return
            self.write(session, message)
        hrefs = [href for href in HREFS if self.read(session, href)]
        if "/power/vs/0" not in hrefs:
            raise RuntimeError("the AC did not report its power state")
        self.serving = True
        self.set_online(True)
        if not in_use and not self.busy():
            # Only a refresh: close straight away.
            return
        for href in hrefs:
            session.subscribe(segments(href))

        turn = 0
        written = set()
        refresh_at = None
        idle_at = time.monotonic() + IDLE_S
        while not self.stopping.is_set():
            now = time.monotonic()
            if refresh_at is None and now >= idle_at:
                return
            wait = min(POLL_INTERVAL_S, idle_at - now) if refresh_at is None else max(0.0, refresh_at - now)
            try:
                message = self.writes.get(timeout=wait)
            except queue.Empty:
                message = None
            if self.stopping.is_set():
                return
            if message is not None:
                self.write(session, message)
                # The AC pushes what a command changed elsewhere, but not always the resource
                # written to, and it can quietly keep the old value.
                written.update((message["href"], OPTIONAL_MODE))
                refresh_at = time.monotonic() + SETTLE_S
                idle_at = time.monotonic() + IDLE_S
            elif refresh_at is not None:
                refresh_at = None
                for href in written.intersection(hrefs):
                    self.read(session, href)
                written.clear()
            else:
                self.read(session, hrefs[turn % len(hrefs)])
                turn += 1

    def write(self, session, message):
        seq = message["seq"]
        href = message["href"]
        if time.monotonic() > message["deadline"]:
            # HomeKit has already told the user it failed; running it now would be a surprise.
            emit(type="result", seq=seq, ok=False, error="no answer from the AC in time")
            return
        try:
            code = self.post(session, message)
            if code >> 5 == 5:
                # Busy, typically right after a mode change.
                self.stopping.wait(REFUSED_RETRY_S)
                code = self.post(session, message)
            refused = code >> 5 != 2 and not self.already(session, href, message["body"])
        except Exception as error:
            # Every write sets an absolute value, so repeating it on a new session is safe.
            if "retried" not in message:
                message["retried"] = True
                self.unanswered = message
            else:
                emit(type="result", seq=seq, ok=False, error=f"{type(error).__name__}: {error}")
            raise
        if refused:
            emit(type="result", seq=seq, ok=False, refused=True, error=f"refused with {code >> 5}.{code & 31:02d}")
            return
        self.apply(href, message["body"])
        emit(type="result", seq=seq, ok=True)

    def post(self, session, message):
        code, _ = session.post(
            segments(message["href"]), cbor2.dumps(message["body"]), timeout=REQUEST_TIMEOUT_S)
        return code

    def already(self, session, href, body):
        """These ACs refuse a write that changes nothing, such as the mode they are already in."""
        self.read(session, href)
        with self.state_lock:
            state = self.state.get(href, {})
            return merge(state, body) == state

    def fail_queued_writes(self):
        if self.unanswered:
            emit(type="result", seq=self.unanswered["seq"], ok=False, error="no answer from the AC")
            self.unanswered = None
        while True:
            try:
                message = self.writes.get_nowait()
            except queue.Empty:
                return
            if message is not None:
                emit(type="result", seq=message["seq"], ok=False, error="offline")


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    acs = {}
    try:
        for line in sys.stdin:
            message = json.loads(line)
            if message["type"] == "config":
                auth = CertificateAuth.from_files(message["certificate"], message["key"])
                for device in message["devices"]:
                    ac = acs[device["id"]] = Ac(device["id"], device["host"], auth)
                    ac.start()
            elif message["type"] == "write":
                acs[message["id"]].submit(message)
    finally:
        for ac in acs.values():
            ac.stop()
        for ac in acs.values():
            ac.join(timeout=5)


if __name__ == "__main__":
    main()
