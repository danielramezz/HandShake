"""
The dashboard's packet feed: it must report every message, never leak a
message body, and hide names from viewers that come through the tunnel.

Run:  python -m pytest
"""

import json

import pytest

from server.extras import tunnel
from server.required import hsp
from server.required.metrics import metrics
from tests.test_server import hello, new_id, phones, receive_until  # noqa: F401  (phones is a fixture)

SECRET_TEXT = "the body must never appear here"


@pytest.fixture()
def feed():
    """Events the dashboard would receive, as a list-like reader."""
    queue = metrics.watch()
    yield lambda: [queue.get_nowait() for _ in range(queue.qsize())]
    metrics.unwatch(queue)


def test_feed_reports_both_protocols_without_the_body(phones, feed):
    alice, bob = phones
    http = alice.post("/api/messages", json={"client_msg_id": new_id(), "to": "bob", "body": SECRET_TEXT}).json()
    with bob.websocket_connect("/ws") as ws:
        hello(ws)
        ws.send_text(hsp.encode("SEND", {"msg-id": new_id(), "to": "alice", "enc": "none"}, SECRET_TEXT))
        ack, _ = receive_until(ws, "ACK")

    events = feed()
    size = len(SECRET_TEXT.encode())
    assert events == [
        {"kind": "message", "from": "alice", "to": "bob", "protocol": "http", "id": http["id"], "bytes": size},
        {"kind": "message", "from": "bob", "to": "alice", "protocol": "ws", "id": int(ack["id"]), "bytes": size},
    ]
    assert SECRET_TEXT not in json.dumps(events)


def test_retransmission_and_receipt_are_reported(phones, feed):
    alice, bob = phones
    msg = {"client_msg_id": new_id(), "to": "bob", "body": "hi"}
    first = alice.post("/api/messages", json=msg).json()
    alice.post("/api/messages", json=msg)  # the same message again (its ACK was "lost")
    bob.post("/api/receipts", json={"to": "alice", "type": "read", "up_to": first["id"]})
    assert [e["kind"] for e in feed()] == ["message", "duplicate", "receipt"]


def test_internet_viewers_see_no_names_addresses_or_log(phones, monkeypatch):
    alice, bob = phones
    with bob.websocket_connect("/ws") as ws:
        hello(ws)
        assert "bob" in alice.get("/api/metrics").text  # on our own Wi-Fi: names are shown
        monkeypatch.setattr(tunnel, "real_client", lambda ip, port, headers: ("203.0.113.9", 0, "internet"))
        data = alice.get("/api/metrics").json()
    assert "bob" not in json.dumps([data["connection_list"], data["online_users"], data["events"]])
    assert data["connection_list"][0]["client"] == "hidden" and data["events"] == []
    # The same person keeps the same alias in the snapshot and in the feed.
    hidden = metrics.hide_packet_names({"kind": "message", "from": "bob", "to": "alice", "protocol": "ws", "id": 1, "bytes": 2})
    assert hidden["from"] == data["connection_list"][0]["username"] and "alice" not in hidden.values()


def test_a_slow_dashboard_cannot_grow_without_limit(feed):
    for i in range(500):
        metrics.packet("message", "a", "b", "ws", i, 1)
    assert len(feed()) == 200
