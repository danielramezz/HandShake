"""
Remote access (--share): the public link must be a real tunnel address, shown
only once the tunnel is connected. A fake "cloudflared" prints the lines.

Run:  python -m pytest
"""

import sys

import pytest

from server.extras import tunnel

ERROR_LINE = ('failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": '
              'context deadline exceeded')
LINK = "https://some-random-words.trycloudflare.com"


@pytest.fixture(autouse=True)
def no_waiting(monkeypatch):
    monkeypatch.setattr(tunnel, "RETRY_SECONDS", 0)
    monkeypatch.setattr(tunnel, "DNS_SETTLE_SECONDS", 0)


def run_fake(*lines):
    """Run a fake cloudflared that prints these lines and ends."""
    links = []
    program = "\n".join(f"print({line!r})" for line in lines)
    result = tunnel.run_once([sys.executable, "-c", program], links.append)
    return links, result


def test_error_line_is_not_mistaken_for_the_public_link():
    links, (connected, error) = run_fake(ERROR_LINE)
    assert links == [] and not connected and "deadline" in error


def test_link_is_announced_only_when_connected():
    assert run_fake(f"INF |  {LINK}  |")[0] == []
    links, (connected, _) = run_fake(f"INF |  {LINK}  |", "INF Registered tunnel connection connIndex=0")
    assert links == [LINK] and connected


def test_failed_start_is_tried_again(monkeypatch):
    answers = [(False, ERROR_LINE), (False, ERROR_LINE), (True, "")]
    tries = []
    monkeypatch.setattr(tunnel, "find_cloudflared", lambda tools_dir: "cloudflared")
    monkeypatch.setattr(tunnel, "run_once", lambda command, callback: tries.append(1) or answers[len(tries) - 1])
    tunnel.start_tunnel("https://localhost:1", None, lambda url: None).join(5)
    assert len(tries) == 3
