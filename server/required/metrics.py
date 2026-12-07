"""
Real-time server metrics for monitoring and debugging.

The protocol modules call record_in / record_out / record_message.
Once per second, tick() closes the current one-second "bucket" and
appends it to a 60-second history. That history gives the live
transmission rates (messages/s, bytes/s) shown on /dashboard.

A second, read-only feed (/api/metrics/packets) tells the dashboard about each
message as it happens, so it can draw moving packets. messaging.py reports:
sender, recipient, protocol, message id and size. NEVER the message body.

The dashboard has no login, and with --share it can be opened from the
Internet. Viewers coming through the tunnel therefore get "user 1", "user 2"
... instead of names, no phone IP addresses, and no event log.
"""

import asyncio
import json
import time
from collections import deque

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse

from ..extras import database, tunnel
from .hub import hub

router = APIRouter()

FEED_QUEUE_MAX = 200      # a dashboard that cannot keep up misses packets (they are only a drawing)
FEED_KEEPALIVE_S = 15


class Metrics:
    def __init__(self):
        self.started_at = time.time()
        self.total_messages = 0
        self.total_bytes_in = 0
        self.total_bytes_out = 0
        self.messages_by_protocol = {"ws": 0, "http": 0}
        self.duplicates_rejected = 0
        self.errors = 0
        self._bucket = self._empty_bucket()
        self.history = deque(maxlen=60)              # last 60 seconds
        self.processing_ms = deque(maxlen=500)       # recent SEND handling times
        self.events = deque(maxlen=80)               # human-readable log
        self.server_info: dict = {}                  # filled in by main.py
        self._watchers: set[asyncio.Queue] = set()   # one queue per open dashboard
        self._aliases: dict[str, str] = {}           # real name -> "user N" for Internet viewers

    @staticmethod
    def _empty_bucket() -> dict:
        return {"messages": 0, "bytes_in": 0, "bytes_out": 0}

    # ---- called by the protocol modules ----------------------------------
    def record_in(self, nbytes: int) -> None:
        self.total_bytes_in += nbytes
        self._bucket["bytes_in"] += nbytes

    def record_out(self, nbytes: int) -> None:
        self.total_bytes_out += nbytes
        self._bucket["bytes_out"] += nbytes

    def record_message(self, protocol: str, processing_ms: float, duplicate: bool) -> None:
        if duplicate:
            self.duplicates_rejected += 1
            return
        self.total_messages += 1
        self.messages_by_protocol[protocol] = self.messages_by_protocol.get(protocol, 0) + 1
        self._bucket["messages"] += 1
        self.processing_ms.append(processing_ms)

    def log(self, text: str) -> None:
        stamp = time.strftime("%H:%M:%S")
        self.events.append({"time": stamp, "text": text})
        print(f"[{stamp}] {text}", flush=True)

    @staticmethod
    def console(text: str) -> None:
        """Print to the server's terminal only (never to the dashboard, which
        people on the share link can see). Used for message bodies."""
        print(f"[{time.strftime('%H:%M:%S')}] {text}", flush=True)

    # ---- live packet feed for the dashboard ---------------------------------
    def packet(self, kind: str, sender: str, recipient: str, protocol: str | None,
               message_id: int, nbytes: int) -> None:
        """Called by messaging.py. kind: "message", "duplicate" or "receipt"."""
        event = {"kind": kind, "from": sender, "to": recipient, "protocol": protocol,
                 "id": message_id, "bytes": nbytes}
        for queue in self._watchers:
            if queue.qsize() < FEED_QUEUE_MAX:
                queue.put_nowait(event)

    def watch(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue()
        self._watchers.add(queue)
        return queue

    def unwatch(self, queue: asyncio.Queue) -> None:
        self._watchers.discard(queue)

    # ---- what viewers from the Internet may see ------------------------------
    def alias(self, username: str) -> str:
        return self._aliases.setdefault(username, f"user {len(self._aliases) + 1}")

    def hide_packet_names(self, event: dict) -> dict:
        return {**event, "from": self.alias(event["from"]), "to": self.alias(event["to"])}

    def hide_snapshot_names(self, snapshot: dict) -> dict:
        return {**snapshot,
                "online_users": [self.alias(name) for name in snapshot["online_users"]],
                "connection_list": [{**c, "username": self.alias(c["username"]), "client": "hidden"}
                                    for c in snapshot["connection_list"]],
                "events": []}   # the log texts contain names and addresses

    # ---- once per second ---------------------------------------------------
    def tick(self) -> None:
        self._bucket["t"] = time.strftime("%H:%M:%S")
        self.history.append(self._bucket)
        self._bucket = self._empty_bucket()

    def snapshot(self) -> dict:
        conns = hub.all_connections()
        times = sorted(self.processing_ms)
        last = self.history[-1] if self.history else self._empty_bucket()
        return {
            "uptime_s": round(time.time() - self.started_at),
            "server": self.server_info,
            "connections": {
                "total": len(conns),
                "ws": sum(1 for c in conns if c.protocol == "ws"),
                "sse": sum(1 for c in conns if c.protocol == "sse"),
            },
            "online_users": hub.online_usernames(),
            "messages": {
                "total_stored": database.count_messages(),
                "since_start": self.total_messages,
                "by_protocol": self.messages_by_protocol,
                "duplicates_rejected": self.duplicates_rejected,
            },
            "rates_now": {  # the last full second
                "messages_per_s": last["messages"],
                "bytes_in_per_s": last["bytes_in"],
                "bytes_out_per_s": last["bytes_out"],
            },
            "totals": {"bytes_in": self.total_bytes_in, "bytes_out": self.total_bytes_out},
            "processing_ms": {
                "avg": round(sum(times) / len(times), 3) if times else None,
                "p95": round(times[int(len(times) * 0.95) - 1], 3) if times else None,
            },
            "errors": self.errors,
            "history": list(self.history),
            "connection_list": [c.info() for c in conns],
            "events": list(self.events)[-30:],
        }


metrics = Metrics()


async def ticker() -> None:
    """Background task started by main.py."""
    while True:
        await asyncio.sleep(1)
        metrics.tick()


# ---------------------------------------------------------------- routes ---

SSE_HEADERS = {"Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform"}


def from_internet(request: Request) -> bool:
    """Did this viewer come through the --share tunnel?"""
    host, port = request.client or ("?", 0)
    return tunnel.real_client(host, port, request.headers)[2] == "internet"


def snapshot_for(request: Request) -> dict:
    snapshot = metrics.snapshot()
    return metrics.hide_snapshot_names(snapshot) if from_internet(request) else snapshot


@router.get("/api/metrics")
async def get_metrics(request: Request):
    """One snapshot as JSON (handy for debugging with a browser or curl)."""
    return snapshot_for(request)


@router.get("/api/metrics/stream")
async def stream_metrics(request: Request):
    """Push a fresh snapshot every second using Server-Sent Events."""
    async def events():
        while True:
            yield f"data: {json.dumps(snapshot_for(request))}\n\n"
            await asyncio.sleep(1)

    return StreamingResponse(events(), headers=SSE_HEADERS)


@router.get("/api/metrics/packets")
async def stream_packets(request: Request):
    """Push every message event the moment it happens (read-only, no bodies)."""
    hide = from_internet(request)

    async def events():
        queue = metrics.watch()
        try:
            yield "retry: 2000\n\n"
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=FEED_KEEPALIVE_S)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                yield f"data: {json.dumps(metrics.hide_packet_names(event) if hide else event)}\n\n"
        finally:
            metrics.unwatch(queue)

    return StreamingResponse(events(), headers=SSE_HEADERS)
