"""
Optional remote access through a Cloudflare quick tunnel.

    python -m server.main --share          (or:  start.bat --share)

Why is this needed? (Lecture 8: NAT)
  The laptop only has a PRIVATE address (192.168.x.y) behind the Wi-Fi
  router's NAT. A phone on the Internet cannot open a connection to it:
  the router has no NAT-table entry telling it where to send that packet.

How the tunnel gets around NAT:
  1. `cloudflared` opens an OUTGOING connection from the laptop to Cloudflare.
     NAT allows outgoing connections, so this works on any network.
  2. Cloudflare gives us a public address: https://<random-words>.trycloudflare.com
  3. A remote phone connects to Cloudflare; Cloudflare forwards the request
     down the connection that is already open, to our server on port 8443.

Local Wi-Fi stays the default (and the demo mode): nothing here runs unless
--share is given. Secret chats stay end-to-end encrypted through the tunnel.
"""

import atexit
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Callable

WINDOWS_DOWNLOAD = ("https://github.com/cloudflare/cloudflared/releases/latest/download/"
                    "cloudflared-windows-amd64.exe")
# Not api.trycloudflare.com: that is Cloudflare's own service, and it appears in ERROR lines.
PUBLIC_URL_RE = re.compile(r"https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com")
CONNECTED_TEXT = "Registered tunnel connection"
MAX_TRIES = 5              # Cloudflare's free service sometimes does not answer the first time
RETRY_SECONDS = 5
DNS_SETTLE_SECONDS = 10     # the new name needs a moment to spread through DNS


def find_cloudflared(tools_dir: Path) -> str | None:
    """Find the cloudflared program; on Windows download it once if missing."""
    on_path = shutil.which("cloudflared")
    if on_path:
        return on_path
    local = tools_dir / ("cloudflared.exe" if sys.platform == "win32" else "cloudflared")
    if local.exists():
        return str(local)
    if sys.platform == "win32" and platform.machine().lower() in ("amd64", "x86_64"):
        print("  Downloading cloudflared from GitHub (one time only) ...", flush=True)
        tools_dir.mkdir(parents=True, exist_ok=True)
        _download(WINDOWS_DOWNLOAD, local)
        return str(local)
    return None


def _download(url: str, target: Path) -> None:
    """
    Prefer Windows' own curl.exe: it trusts the Windows certificate store, which
    matters when antivirus software (e.g. Avira) inspects HTTPS traffic.
    """
    partial = target.with_suffix(".part")   # renamed only when complete
    try:
        curl = shutil.which("curl.exe") or shutil.which("curl")
        if curl:
            subprocess.run([curl, "-L", "--fail", "-s", "-o", str(partial), url], check=True, timeout=300)
        else:
            urllib.request.urlretrieve(url, partial)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def start_tunnel(origin_url: str, tools_dir: Path, on_public_url: Callable[[str], None]):
    """
    Start `cloudflared tunnel --url <origin>` in the background (a thread).
    on_public_url(url) is called once, when the tunnel is really connected.
    If Cloudflare does not answer, we try again a few times.
    """
    try:
        exe = find_cloudflared(tools_dir)
    except Exception as exc:  # no internet, blocked download, ...: keep serving the Wi-Fi
        print(f"  Remote access unavailable (could not get cloudflared: {exc}). Wi-Fi mode still works.")
        return None
    if exe is None:
        print("  Remote access needs cloudflared. macOS: `brew install cloudflared`; "
              "other systems: https://github.com/cloudflare/cloudflared/releases")
        return None

    command = [exe, "tunnel", "--no-autoupdate", "--url", origin_url,
               "--no-tls-verify"]       # our certificate is self-signed (local CA)

    def keep_trying():
        for attempt in range(1, MAX_TRIES + 1):
            connected, last_error = run_once(command, on_public_url)
            if connected:
                print("  Remote access stopped. Restart with --share to get a new link.", flush=True)
                return
            print(f"  Remote access: try {attempt} of {MAX_TRIES} failed. {last_error}", flush=True)
            time.sleep(RETRY_SECONDS)
        print("  Remote access unavailable right now. Wi-Fi mode still works.", flush=True)

    thread = threading.Thread(target=keep_trying, daemon=True)
    thread.start()
    return thread


def run_once(command: list[str], on_public_url: Callable[[str], None]) -> tuple[bool, str]:
    """
    Run cloudflared until it ends. Returns (was it ever connected?, its last error line).
    The link is announced only when the tunnel is connected AND its name had time to spread
    through DNS: whoever asks too early gets "no such name", and the phone or the Wi-Fi
    router remembers that negative answer for a while (DNS caching).
    """
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, bufsize=1, encoding="utf-8", errors="replace")
    atexit.register(process.terminate)  # stop the tunnel when the server stops
    url, connected, last_error = None, False, ""
    for line in process.stdout:         # keep reading so the pipe never fills up
        match = PUBLIC_URL_RE.search(line)
        if match:
            url = match.group(0)
        if " ERR " in line or "failed to" in line:
            last_error = line.strip()
        if url and not connected and CONNECTED_TEXT in line:
            connected = True
            time.sleep(DNS_SETTLE_SECONDS)
            on_public_url(url)
    process.wait()
    return connected, last_error


def real_client(peer_ip: str, peer_port: int, headers) -> tuple[str, int, str]:
    """
    Who is really on the other end of a connection?
    Through the tunnel, our TCP peer is cloudflared on 127.0.0.1, and Cloudflare
    puts the real address in the CF-Connecting-IP header. We only believe that
    header when the connection really comes from the local tunnel process.
    Returns (ip, port, "internet" | "wifi").
    """
    forwarded = headers.get("cf-connecting-ip")
    if forwarded and peer_ip in ("127.0.0.1", "::1"):
        return forwarded, 0, "internet"
    return peer_ip, peer_port, "wifi"
