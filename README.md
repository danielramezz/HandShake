# Handshake

**Real-time chat for the people in the room: one laptop is the server, every phone is a client, and every message arrives once, in order, even after the Wi-Fi drops.**

**CSEN 503 · Winter 2026 · Daniel Ramez 64-2852**

![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-asyncio-009688?logo=fastapi&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-persistent-003B57?logo=sqlite&logoColor=white)
![No build step](https://img.shields.io/badge/client-plain%20HTML%20%2B%20JS-555)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.svg">
  <img alt="Architecture of Handshake: phones and a laptop browser on the same Wi-Fi talk to one Python server through two protocols (HSP/1.0 over WebSocket, HTTP + SSE); both protocols call the same messaging core, which stores messages in SQLite and pushes them through a hub with one queue per connection." src="docs/architecture-light.svg" width="100%">
</picture>

Handshake is a messaging app built for a networks course. It runs on **your own Wi-Fi**: the laptop serves a mobile web app, phones open it by scanning a QR code, and people chat in real time. It implements **two application-layer protocols** side by side (our own **HSP/1.0** and standard **HTTP + Server-Sent Events**), adds **accounts with a database** and **end-to-end encryption**, and proves the hard parts (no loss, no duplicates, instant resync) with tests.

> [!NOTE]
> **Design document (PDF, 3 pages):** [Handshake-Design-Document.pdf](Handshake-Design-Document.pdf) (source: `docs/design-document.html`). Step-by-step demo and phone setup: [docs/RUNNING.md](docs/RUNNING.md).

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [How a message travels](#how-a-message-travels)
- [The two protocols](#the-two-protocols)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [How to evaluate (grading walkthrough)](#how-to-evaluate-grading-walkthrough)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Project structure](#project-structure)
- [Deployment](#deployment)
- [Testing and performance](#testing-and-performance)
- [Known limits and roadmap](#known-limits-and-roadmap)
- [License](#license)

## Features

- **Join by QR code.** The server finds its own Wi-Fi address and prints a QR code; nobody types an IP or edits code.
- **Two protocols, one app.** Protocol A is **HSP/1.0** (ours) inside WebSocket frames; protocol B is **HTTP POST + Server-Sent Events**. Switch in *Settings → Advanced*; if WebSockets are blocked, the app falls back to B by itself.
- **No message loss.** The server sends an ACK only **after** the message is saved; the phone keeps unconfirmed messages in an **outbox** and resends them.
- **No duplicates.** Every message carries an id chosen by the phone; the database refuses the same id twice.
- **Instant resync.** A phone back from airplane mode says "I have everything up to message N" and gets the rest at once, without a refresh.
- **Resilient connections.** A heartbeat every 5 s; a phone that goes silent for 9 s is counted out, without disturbing anyone else.
- **Accounts and history.** Sign up, sign in on any device and see the full history, even after the server restarts.
- **Secret chats.** AES-256-GCM end-to-end encryption in the browser; the server stores, and logs, only ciphertext.
- **Live metrics.** `/dashboard` shows active connections per protocol, messages/s, bytes/s, round-trip time and every socket's IP:port.
- **A real chat UI.** Delivered and read ticks, typing indicator, delete for me / for everyone, archive and delete chats by swiping, light and dark themes.

## Architecture

The picture above is the whole system. Everything on the right runs in **one Python process** on the laptop, on one HTTPS port (8443). Each box is a real file:

- **Phones · `ui/app.html`.** The chat app, plain HTML + JavaScript served by the laptop (works with no internet). `ui/required/store.js` keeps a local copy of the chats and the **outbox**; `ui/extras/crypto.js` encrypts secret chats before anything leaves the phone. Two interchangeable transports, `transport-ws.js` and `transport-http.js`, expose the same functions (`start`, `send`, `ping`, `stop`), which is why the app can switch protocol while it runs.
- **`protocol_ws.py` (protocol A) and `protocol_http.py` (protocol B).** Translators only. They turn their wire format into a call to the core and the core's answers back into frames or HTTP responses. Keeping them thin means both protocols follow exactly the same rules.
- **`messaging.py` (the core).** The one place that decides what a message is: it validates it, **stores it first**, then hands it to the hub for delivery, and only then is the ACK sent. Delete-for-everyone, read receipts and typing also pass through here.
- **`hub.py`.** Knows every open connection. It gives **each socket its own queue and writer task**, so a slow or dead phone only blocks itself. It also tracks presence and "last seen".
- **`auth.py`.** Registration and sign-in. Passwords are stored as PBKDF2-SHA256 hashes; the session is a random token in an `HttpOnly` cookie that the browser attaches to every request and to the WebSocket upgrade.
- **SQLite (`handshake.db`, via `server/extras/database.py`).** Users, sessions, messages and receipts in one file. The `UNIQUE(sender, msg-id)` rule is what makes duplicates impossible.
- **`metrics.py` + `/dashboard`.** Counts connections, messages and bytes per second and streams a snapshot to the dashboard over SSE.
- **`network.py`.** Finds the laptop's LAN address, prints the QR code, and runs a small **local certificate authority** so phones can use HTTPS (iPhones refuse WebSockets without it, and browsers only allow encryption on secure pages).
- **cloudflared (optional, `share.bat`).** Opens an *outgoing* tunnel to Cloudflare so friends on other networks can join through a public HTTPS link. The graded demo uses the Wi-Fi only.

## How a message travels

```mermaid
sequenceDiagram
  autonumber
  actor A as Alice
  participant PA as Alice's phone
  participant WS as protocol_ws.py
  participant M as messaging.py
  participant DB as SQLite
  participant H as hub.py
  participant PB as Bob's phone
  A->>PA: types "hi" and taps send
  PA->>PA: save in outbox with msg-id (a UUID)
  PA->>WS: HSP/1.0 SEND (msg-id, to: bob)
  WS->>M: send_message()
  M->>DB: INSERT OR IGNORE
  DB-->>M: stored as id 42
  M->>H: deliver to Bob (and Alice's other devices)
  WS-->>PA: ACK (msg-id, id: 42, duplicate: no)
  PA->>PA: remove from outbox, show one tick
  H-->>PB: MSG id 42
  PB-->>WS: RECEIPT delivered up-to 42
  alt the ACK is lost (Wi-Fi drops)
    PA->>WS: SEND again after 4 s, same msg-id
    WS->>M: send_message()
    M->>DB: INSERT OR IGNORE
    DB-->>M: already stored, returns id 42
    WS-->>PA: ACK (id: 42, duplicate: yes)
    Note over M,PB: nothing is delivered twice
  end
```

This is application-level reliability in the style of **rdt 3.0**: a sequence id, an ACK, a timeout and a retransmission, with duplicate detection at the receiver. TCP already guarantees the bytes reach the laptop, but a TCP ACK does not mean "saved"; our ACK is sent only after the database commit, so when the phone sees it, the message is safe. Protocol B follows the same steps: the `POST` is the SEND, its `200 OK` is the ACK, and Bob receives an SSE event instead of an HSP `MSG`.

**Coming back from airplane mode.** Message ids only ever grow, so "the last id I have" is enough to resync, like a cumulative ACK:

```mermaid
sequenceDiagram
  autonumber
  participant PB as Bob's phone
  participant S as Server
  Note over PB: offline, the last id it has is 40
  PB->>S: reconnect, HELLO last-id 40
  S-->>PB: WELCOME
  S-->>PB: MSG 41, MSG 42 (everything after 40)
  S-->>PB: SYNCED count 2
  PB->>S: SEND whatever is still in the outbox
```

Protocol B does the same with `GET /api/stream?after=40`; if the stream breaks, the browser reconnects by itself and sends the `Last-Event-ID` header.

**Keeping connections honest.** A phone in airplane mode never closes its TCP connection; it just goes quiet. Both sides watch for that:

```mermaid
stateDiagram-v2
  [*] --> Connecting
  Connecting --> Syncing: socket open, HELLO sent
  Syncing --> Online: SYNCED received
  Online --> Reconnecting: no PONG in 4 s, or socket closed
  Reconnecting --> Connecting: wait 0.5 s up to 8 s, or the phone is back online
  Connecting --> Reconnecting: open failed
  state "Online (heartbeat: PING every 5 s)" as Online
```

The phone reconnects as soon as a heartbeat goes unanswered. On the server, any connection that sends nothing for 9 s (`SILENT_TIMEOUT_SECONDS`) is closed, so the active-connection count drops within about 10 s. Only that connection is removed; everyone else keeps chatting.

**What is stored.** One SQLite file, four tables:

```mermaid
erDiagram
  users ||--o{ sessions : "signs in with"
  users ||--o{ messages : "sends and receives"
  users ||--o{ receipts : "reports"
  users {
    int id PK
    text username UK
    text display_name
    text password_hash
    text salt
    real last_seen
  }
  sessions {
    text token PK
    int user_id FK
  }
  messages {
    int id PK
    int sender_id FK
    int recipient_id FK
    text client_msg_id
    text body
    int encrypted
    text protocol
    real server_ts
    real deleted_at
  }
  receipts {
    int reader_id PK
    int sender_id PK
    int delivered_up_to
    int read_up_to
  }
```

`messages` has `UNIQUE(sender_id, client_msg_id)`: that single rule turns every retransmission into a harmless no-op. `body` holds plaintext or, for a secret chat, base64 ciphertext. A deleted message keeps its row (so ids stay gap-free for resync) but its body is wiped. `receipts` stores one number per pair of people, "everything up to id N", the same idea as TCP's cumulative ACK.

## The two protocols

### Protocol A: HSP/1.0 (ours, inside WebSocket text frames)

It copies the shape of an HTTP message: a start line, `name: value` headers, a blank line, then the body.

```text
HSP/1.0 SEND\r\n
msg-id: 3f2a9c1e-7b4d-4e0a-9c61-2f8d1b0e5a77\r\n
to: bob\r\n
enc: none\r\n
content-length: 11\r\n
\r\n
Hello, Bob!
```

| Command | Direction | Key headers | Meaning |
|---|---|---|---|
| `HELLO` → `WELCOME` | phone → server → phone | `last-id` / `user` | Must be the first frame; asks for every message after `last-id` |
| `MSG` … `SYNCED` | server → phone | `id, from, to, msg-id, enc` / `count, last-id` | A delivered message (live or backlog); SYNCED ends the backlog |
| `SEND` → `ACK` | phone → server → phone | `msg-id, to, enc, sent-at` / `msg-id, id, duplicate` | A new message; ACK = stored in the database |
| `RECEIPT` | both ways | `to, type, up-to` / `from, delivered, read` | "I received / read everything up to id N" |
| `TYPING` | both ways | `to` / `from` | Temporary signal, forwarded but **never stored** |
| `DELETE` → `DELETED` | phone → server → both phones | `id` / `id, msg-id, from, to` | Delete my own message for everyone |
| `PRESENCE` | server → phone | `user, status, name, last-seen` | Someone came online, went offline or changed profile |
| `PING` / `PONG` | both ways | `t, rtt` | Heartbeat and round-trip time |
| `ERROR` | server → phone | `code, reason, msg-id` | HTTP-style codes: 400 bad frame, 404 no such user, 413 too long |
| `BYE` | phone → server | | Clean close |

**Rules.** `HELLO` comes first. ACK only after storing. A malformed frame gets `ERROR 400` and the session continues. Header values may not contain newlines. `content-length` must equal the body's UTF-8 byte count, checked on both sides (`server/required/hsp.py`, `ui/required/hsp.js`). WebSocket already marks message boundaries, so `content-length` is an integrity check, and it is what would let HSP run over a raw TCP byte stream.

### Protocol B: HTTP REST + Server-Sent Events (standard)

Plain HTTP can only answer, never start talking, so B uses two mechanisms: one **request per message** to send, and one **never-ending response** (SSE, `text/event-stream`) to receive. The `200 OK` of the `POST` is the ACK. Sends go out one at a time (stop-and-wait) so the server's ids keep the typing order.

### How A and B differ

| | A: HSP/1.0 over WebSocket | B: HTTP + SSE |
|---|---|---|
| Connection | one, open both ways (full duplex) | a request per send, plus a separate SSE stream |
| Cost per message | a few short text headers | full HTTP headers, cookie and JSON |
| Sending | pipelined, many messages in flight | stop-and-wait, one in flight |
| Measured delivery | 1.3 ms mean | 4.4 ms mean (about 3× slower) |
| Strength | fast; we define the syntax and rules | standard, easy to debug, passes proxies that block WebSockets |

Other application protocols are used for supporting jobs: HTTP for sign-in and static files (with conditional GET, so unchanged files answer `304 Not Modified`), and SSE for the dashboard.

## Tech stack

| Layer | Technology | Why |
|---|---|---|
| Server | Python 3.12, FastAPI + uvicorn (asyncio) | One event loop handles many sockets at once; WebSocket and streaming responses are built in |
| Protocol A transport | WebSocket (`uvicorn[standard]`, `websockets`) | One full-duplex TCP connection per phone, so the server can push instantly |
| Protocol B transport | HTTP POST + Server-Sent Events | Standard HTTP only; the browser's `EventSource` reconnects and resumes by itself |
| Storage | SQLite (`sqlite3`, WAL mode) | One file, real transactions, and a `UNIQUE` rule for duplicate protection |
| Security | TLS with a local CA (`cryptography`), PBKDF2 password hashes, Web Crypto AES-256-GCM | HTTPS for every hop on the Wi-Fi; encryption keys never leave the phones |
| Client | HTML, CSS and JavaScript modules, no framework, no build step | Served by the laptop itself, works with no internet |
| Joining | `qrcode` | Prints the join link as a QR code in the terminal |
| Tests and benchmarks | `pytest`, FastAPI `TestClient`, `httpx`, `websockets` | Protocol, reliability and performance checks against a real server |
| Remote access (optional) | Cloudflare quick tunnel (`cloudflared`) | Lets people outside the Wi-Fi join without opening router ports |

## Getting started

**Prerequisites:** a laptop with **Python 3.11 or newer**, and the laptop and all phones on the **same Wi-Fi** (or a phone hotspot). No internet is needed after the first install.

**1. Start the server.** The first run creates `.venv/` and installs `requirements.txt`.

```powershell
.\start.bat
```

```bash
./start.sh            # macOS / Linux
```

**2. Join from each phone.** The terminal prints the link, for example `https://192.168.1.23:8443`, plus a QR code. Scan it, tap the Handshake icon, and create an account.

**3. iPhones only, once per phone:** trust the server's certificate, otherwise iOS refuses the WebSocket. Open `https://<laptop-ip>:8443/ca.cer` in Safari, allow the profile, install it in *Settings*, then turn on *Handshake Local CA* under *General → About → Certificate Trust Settings*. Full walkthrough: [docs/RUNNING.md](docs/RUNNING.md).

> [!TIP]
> Phones can't reach the laptop? Allow Python in Windows Firewall on **both** Private and Public networks, turn off phone VPNs, and avoid networks with *client isolation* (many university and café Wi-Fis); a phone hotspot works.

<details>
<summary>Manual install (no start script)</summary>

```bash
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt     # on macOS / Linux: .venv/bin/python
.venv/Scripts/python -m server.main
```
</details>

## How to evaluate (grading walkthrough)

Each check below matches one grading item. You need the laptop running the server, `/dashboard` open on the laptop, the server terminal visible, and three phones (A, B, C) signed in to different accounts. Each phone shows a green dot next to **Chats** when it is connected.

> [!IMPORTANT]
> Set each phone's auto-lock to 10 minutes during the demo, because a locked phone drops its connection. On phones the return key adds a new line, so tap the send button to send.

| # | Grading item | What to do | What you should see |
|---|---|---|---|
| 1 | All clients connect | Open `/dashboard` on the laptop. | **Online users** and **Open sockets** show 3. Each socket is listed with its own client IP:port and protocol. |
| 2 | Several clients at once | A sends to B, B sends to A, and C sends to A, all at the same time. | Every message arrives on the right phone within a moment. A's chats with B and with C stay separate. |
| 3 | Real-time delivery | A sends to B. | B gets it at once. A's ticks go ✓ (stored on the server), then dim ✓✓ (delivered), then bright ✓✓ (read) when B opens the chat. While B types, A sees *typing…*. |
| 4 | Correct encapsulation | Tap a bubble, then **Info → Technical details**. Send emoji, Arabic, quotes and line breaks. | The message ID, ACK time, protocol and bytes on the wire are shown. The text arrives exactly as typed. Each frame is a start line, headers, a blank line and a body of `content-length` UTF-8 bytes ([frame format](#the-two-protocols)). |
| 5 | No message loss | Turn Wi-Fi off on B. A sends 3 messages. Turn B's Wi-Fi back on. | All 3 appear on B without a refresh, with a "Caught up on 3 messages" note. |
| 6 | No duplicates | With Wi-Fi off, B writes a message (clock icon, "1 queued"), then turns Wi-Fi on. | A receives it **exactly once**. If a retransmission reached the server, **Duplicates rejected** on the dashboard goes up and nothing is shown twice. |
| 7 | Graceful disconnect | Close the browser on C. | Within about 9 seconds the dashboard drops C's socket and logs "disconnected". A and B keep chatting, and C shows *last seen just now*. |
| 8 | Server metrics | Watch `/dashboard` while sending. | Live **Active connections**, **Messages stored**, **Messages / second**, **Bytes / second**, **Average round trip**, a packet animation for each message and ACK, and an event log. |
| 9 | Two protocols | On B open **Settings → Advanced → Connection mode → Compatibility**. | A (HSP over WebSocket) and B (HTTP POST + SSE) still chat both ways. The dashboard shows each socket's protocol. |
| 10 | Feature: registration with persistent storage | Sign up, sign out, and sign in on a second device. Try a wrong password. Then stop the server (`Ctrl+C`) and start it again. | The full history appears on the second device. A wrong password is refused. After the restart all accounts and messages are still there, and phones reconnect by themselves. Passwords are stored only as PBKDF2 hashes. |
| 11 | Feature: end-to-end encryption | In the A↔B chat tap the **lock** in the header. Both type the same chat password and compare the verification codes. Send a message. | The message reads normally on both phones. The server terminal prints `(ENCRYPTED aes-gcm)` and only base64 ciphertext for it. A wrong chat password cannot read it. |
| 12 | Tests and numbers | `.venv\Scripts\python -m pytest` | 37 passed. Benchmarks: see [Testing and performance](#testing-and-performance). |

The design document is [Handshake-Design-Document.pdf](Handshake-Design-Document.pdf) (3 pages). [docs/RUNNING.md](docs/RUNNING.md) has the setup steps and a troubleshooting table.

## Configuration

**Command-line options** (`python -m server.main …`, also accepted by `start.bat` and `start.sh`):

| Option | Default | Description |
|---|---|---|
| `--port N` | `8443` | Port to listen on |
| `--http` | off | Plain HTTP for debugging only; secret chats stop working on phones (browsers need HTTPS for encryption) |
| `--share` | off | Also open a public Cloudflare link (what `share.bat` does); `cloudflared` is downloaded into `local/tools/` the first time |

**Environment variable:**

| Variable | Required | Default | Description |
|---|---|---|---|
| `HANDSHAKE_DATA_DIR` | no | `local/data` | Folder for the SQLite database; tests and benchmarks point it elsewhere so the real database is never touched |

**Constants** in `server/config.py`:

| Name | Value | Meaning |
|---|---|---|
| `DEFAULT_PORT` | 8443 | HTTPS port the phones connect to |
| `SILENT_TIMEOUT_SECONDS` | 9 | A connection that sends nothing this long is closed (phones send a heartbeat every 5 s) |
| `SSE_KEEPALIVE_SECONDS` | 15 | Idle SSE streams get a comment line so routers keep the connection open |
| `MAX_BODY_CHARS` | 24000 | Longest accepted body (4000 typed characters, encrypted and base64) |
| `PASSWORD_ITERATIONS` | 200000 | PBKDF2 rounds for password hashing |
| `SESSION_COOKIE` | `hs_session` | Name of the login cookie |

Everything the laptop creates at run time lives in `local/` (database, certificates, downloaded tools) and is never uploaded to GitHub.

## API reference

<details open>
<summary><b>HTTP endpoints</b> (protocol B, sign-in and metrics)</summary>

| Method and path | Purpose |
|---|---|
| `POST /api/register` · `POST /api/login` · `POST /api/logout` | Accounts; sets or clears the session cookie |
| `GET /api/me` · `PATCH /api/me` · `GET /api/users` | Who am I, edit profile, list people |
| `POST /api/messages` | **Send** a message; the response is the ACK |
| `GET /api/stream?after=N` | **Receive**: one endless SSE response (`message`, `receipt`, `typing`, `deleted`, `presence`, `synced`) |
| `GET /api/messages?after=N` | Download history after id N |
| `DELETE /api/messages/{id}` | Delete my own message for everyone |
| `POST /api/receipts` · `POST /api/typing` · `POST /api/ping` | Read ticks, typing signal, heartbeat |
| `GET /api/metrics` · `GET /api/metrics/stream` · `GET /api/metrics/packets` | Metrics snapshot, live metrics (SSE), live packet feed (no message bodies) |
| `GET /ca.cer` · `GET /api/join` | The local CA certificate for phones; the join link and its QR code |
| `GET /` · `GET /app` · `GET /dashboard` | Landing page, chat app, metrics dashboard |
| `GET /ws` (WebSocket upgrade) | Protocol A |

</details>

**Example: sending over protocol B.**

```http
POST /api/messages
Content-Type: application/json
Cookie: hs_session=…

{"client_msg_id": "3f2a9c1e-7b4d-4e0a-9c61-2f8d1b0e5a77", "to": "bob", "body": "Hello, Bob!", "encrypted": false}
```

```json
{"ack": true, "client_msg_id": "3f2a9c1e-7b4d-4e0a-9c61-2f8d1b0e5a77", "id": 42, "server_ts": 1796650000000.0, "duplicate": false}
```

Bob's open stream then receives:

```text
id: 42
event: message
data: {"id": 42, "client_msg_id": "3f2a9c1e-…", "from": "alice", "to": "bob", "body": "Hello, Bob!", "encrypted": false, …}
```

## Project structure

The rule for every folder: `required/` is what the course specification asks for, `extras/` is our additional features. The same split exists on the server and in the phone app.

```text
handshake/
├── server/
│   ├── main.py              # start-up: routes, TLS, QR code, static files
│   ├── config.py            # every setting in one place
│   ├── required/
│   │   ├── network.py       # LAN address, QR code, local CA (network/link layer)
│   │   ├── hub.py           # open connections, one queue per socket
│   │   ├── hsp.py           # HSP/1.0 encode / decode (protocol A syntax)
│   │   ├── protocol_ws.py   # protocol A endpoint (/ws)
│   │   ├── protocol_http.py # protocol B endpoints (POST + SSE)
│   │   ├── messaging.py     # the core: check, store, ACK, deliver
│   │   └── metrics.py       # live statistics for /dashboard
│   └── extras/
│       ├── auth.py          # registration, sign-in, sessions
│       ├── database.py      # SQLite storage
│       └── tunnel.py        # optional Cloudflare link (--share)
├── ui/                      # the web app the laptop serves
│   ├── index.html           # landing page (/)
│   ├── app.html             # the chat (/app)
│   ├── dashboard.html       # metrics (/dashboard)
│   ├── required/            # app.js, api.js, store.js, hsp.js, transport-ws.js, transport-http.js …
│   ├── extras/              # crypto.js (E2EE), inspector.js (packet view), swipe.js, landing.js …
│   ├── css/ · img/
│   └── vendor/              # fonts and three.js, stored locally (works offline)
├── tests/                   # pytest: protocol, reliability, packet feed, pages, caching, tunnel
├── benchmarks/              # bench.py + results/ (the numbers in the design document)
├── docs/                    # RUNNING.md, design-document.html, architecture SVGs + generator
├── Handshake-Design-Document.pdf
├── start.bat · start.sh · share.bat
├── requirements.txt
└── LICENSE                  # all rights reserved
```

## Deployment

Handshake is meant to run where the people are: **one laptop on the same Wi-Fi as the phones**. The router's DHCP gives every device a private address in one subnet, phones reach the laptop directly through the access point, and the server listens on `0.0.0.0:8443` (every network card). If the laptop moves to another network, the server notices the new address at start-up and issues a new certificate from the same local CA, so phones stay trusted.

For people outside the Wi-Fi, `share.bat` adds a Cloudflare quick tunnel. A laptop behind NAT can't accept connections from the internet, but it can open an *outgoing* connection to Cloudflare, which forwards the public `https://…trycloudflare.com` link back down it. The free tunnel buffers SSE, so remote phones use protocol A.

## Testing and performance

```powershell
.venv\Scripts\python -m pytest                       # 37 tests: HSP syntax, delivery, duplicates, resync, timeouts, deletion …
.venv\Scripts\python -m benchmarks.bench latency     # metrics 1 and 2
.venv\Scripts\python -m benchmarks.bench scale       # metric 3 (add --protocol http for B)
.venv\Scripts\python -m benchmarks.bench crypto      # encryption vs plaintext
```

The benchmark runs the sender and the receiver in **one process**, so a single clock measures sender → server → receiver with no clock skew. Setup: TLS on, 100-character messages, server and clients on one laptop (raw results in `benchmarks/results/`).

| Metric | Setup | Result |
|---|---|---|
| 1. Latency (A) | 2 clients, 200 messages, one at a time | mean **1.3 ms**, p95 1.6 ms |
| 2. Protocol comparison (B) | same as 1 | mean **4.4 ms**, p95 5.1 ms (≈3.3× A) |
| 3. Scalability | 2 / 10 / 25 / 50 clients, 20 messages each, all at once | A: 32 / 152 / 377 / 758 ms, ≈1,160 msg/s · B: 7 / 33 / 83 / 164 ms, ≈230 msg/s |
| Encryption | 200 messages, protocol A | 1.66 vs 1.30 ms; 282 vs 207 bytes (+36 %) |

B is slower because every send is a full request/response with headers and a cookie, and delivery returns on another connection. With more clients the delay grows while throughput stays flat: each message is written to disk before its ACK (the price of "no loss"), so bursts wait in line. A pipelines its sends (more messages per second, a longer line); B waits for each ACK (a shorter wait, about 5× fewer messages per second). Wi-Fi numbers: run the same commands from a second laptop with `--server https://<server-ip>:8443`, near and far from the router.

## Known limits and roadmap

- **One server, one database file.** No replica: if the laptop's disk is lost, so is the history.
- **Secret chats need a shared password, agreed in person.** There is no key-exchange protocol and no forward secrecy; the server still sees who talks to whom, when, and the message size.
- **Accounts:** no password reset or account deletion; sessions last 30 days.
- **One-to-one chats only.** Group chats would need one copy (or one key) per member.
- **iPhones must trust the local CA once.** A device that hasn't sees a certificate warning and, on iOS, falls back to protocol B.

Next steps: group chats, a real key exchange (for example ECDH) for secret chats, and batching database commits for higher throughput.

## License

**All rights reserved.** © 2026 Daniel Ramez. The code is published here so it can be read and graded; it may not be used, copied, modified or redistributed without written permission. See [LICENSE](LICENSE).

The third-party files in `ui/vendor/` (Chivo fonts: SIL Open Font License; three.js: MIT) and the Lucide icons (ISC, `ui/img/LICENSE-lucide.txt`) keep their own licenses.
