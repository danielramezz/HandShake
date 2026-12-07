/*
 * Protocol 2 client: HTTP REST (send) + Server-Sent Events (receive).
 * Same interface as WsTransport; see transport-ws.js.
 *
 * EventSource is the browser's built-in SSE client. If the stream breaks,
 * it reconnects by itself and sends "Last-Event-ID: <last message id>",
 * so the server knows where to resume.
 */

import { api } from "./api.js";

const HEARTBEAT_MS = 5000;     // the server closes a stream that is silent for 9 s
const RETRY_DELAY_MS = 1000; // pause before a failed message is sent again

/** Answers that mean "this message is wrong": sending it again cannot help. */
const PERMANENT_ERRORS = [400, 404, 413, 422];

/** Convert the server's JSON message into the app's message object. */
function messageFromJson(m) {
  return {
    id: m.id,
    clientMsgId: m.client_msg_id,
    from: m.from,
    to: m.to,
    body: m.body,
    encrypted: m.encrypted,
    via: m.protocol,
    sentAt: m.sent_at,
    serverTs: m.server_ts,
    deleted: Boolean(m.deleted),
  };
}

export class HttpTransport {
  constructor(handlers, getLastId) {
    this.name = "http";
    this.h = handlers;
    this.getLastId = getLastId;
    this.es = null;
    this.ready = false;
    this.stopped = true;
    this.retries = 0;
    this.lastRtt = null;
    // Messages go out ONE AT A TIME, in outbox order (stop-and-wait, like
    // rdt3.0): the next POST starts only after the previous one was ACKed.
    // Parallel POSTs can use different TCP connections and reach the server
    // out of order, which would give the messages ids in the wrong order.
    this.queue = [];
    this.sending = false;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  open() {
    clearTimeout(this.reconnectTimer);
    if (this.es) this.es.close();
    this.h.onStatus(this.retries ? "reconnecting" : "connecting");

    const es = new EventSource(`/api/stream?after=${this.getLastId()}`);
    this.es = es;

    es.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      // The browser removes the "id:/event:/data:" labels; they are always exactly these.
      this.h.onRaw?.({ from: m.from, clientMsgId: m.client_msg_id, dir: "in", proto: "http", kind: "SSE event",
        text: `id: ${e.lastEventId}\nevent: message\ndata: ${e.data}\n\n` });
      this.h.onMessage(messageFromJson(m));
    });
    es.addEventListener("deleted", (e) => {
      const d = JSON.parse(e.data);
      this.h.onRaw?.({ from: d.from, clientMsgId: d.client_msg_id, dir: "in", proto: "http", kind: "SSE event",
        text: `event: deleted\ndata: ${e.data}\n\n` });
      this.h.onDeleted({ id: d.id, clientMsgId: d.client_msg_id, from: d.from, to: d.to });
    });
    es.addEventListener("presence", (e) => this.h.onPresence(JSON.parse(e.data)));
    es.addEventListener("receipt", (e) => this.h.onReceipt(JSON.parse(e.data)));
    es.addEventListener("typing", (e) => this.h.onTyping(JSON.parse(e.data)));
    es.addEventListener("synced", (e) => {
      this.ready = true;
      this.retries = 0;
      this.h.onStatus("online");
      this.h.onSynced({ count: JSON.parse(e.data).count });
      clearInterval(this.heartbeat);
      // No answer to a ping = dead link. EventSource may not notice for minutes
      // on a silently dropped Wi-Fi connection, so reopen the stream ourselves.
      this.heartbeat = setInterval(() => this.ping().catch(() => {
        if (this.stopped || this.es !== es) return;
        this.ready = false;
        clearInterval(this.heartbeat);
        this.open();
      }), HEARTBEAT_MS);
    });
    es.onerror = () => {
      this.ready = false;
      clearInterval(this.heartbeat);
      if (this.stopped) return;
      this.h.onStatus("reconnecting");
      // CONNECTING = the browser is already retrying by itself.
      // CLOSED     = it gave up (e.g. an HTTP error), so we retry ourselves.
      if (es.readyState === EventSource.CLOSED) {
        this.h.onConnectFailed();
        const delay = Math.min(8000, 500 * 2 ** this.retries++);
        this.reconnectTimer = setTimeout(() => this.open(), delay);
      }
    };
  }

  send(p) {
    if (!this.ready) return false;
    if (!this.queue.some((q) => q.clientMsgId === p.clientMsgId)) this.queue.push(p);
    this.pump();
    return true;
  }

  /** Drop a message that is still waiting its turn ("Don't send"). */
  cancel(clientMsgId) {
    this.queue = this.queue.filter((q) => q.clientMsgId !== clientMsgId);
  }

  /** Send the queue, one message at a time, until it is empty or the link breaks. */
  async pump() {
    if (this.sending) return;
    this.sending = true;
    while (this.ready && this.queue.length) {
      const p = this.queue[0];
      if (await this.postOne(p)) this.cancel(p.clientMsgId); // finished: next message
      else await new Promise((r) => setTimeout(r, RETRY_DELAY_MS)); // same one again
    }
    // Link broken: forget the queue. The outbox still has every un-ACKed
    // message, and the app hands it over again after the next SYNCED.
    if (!this.ready) this.queue = [];
    this.sending = false;
  }

  /** One POST. true = finished (ACKed or refused), false = must be retried. */
  async postOne(p) {
    const payload = {
      client_msg_id: p.clientMsgId,
      to: p.to,
      body: p.body,
      encrypted: p.encrypted,
      sent_at: p.sentAt,
    };
    this.h.onSending(p.clientMsgId);
    this.h.onRaw?.({ clientMsgId: p.clientMsgId, dir: "out", proto: "http", kind: "POST",
      text: `POST /api/messages\ncontent-type: application/json\n\n${JSON.stringify(payload)}` });
    try {
      const ack = await api.postMessage(payload);
      this.h.onRaw?.({ clientMsgId: p.clientMsgId, dir: "in", proto: "http", kind: "200 OK (the ACK)", parsed: true,
        text: `200 OK\n\n${JSON.stringify(ack)}` });
      // The HTTP 200 response is the acknowledgement.
      this.h.onAck({ clientMsgId: ack.client_msg_id, id: ack.id, serverTs: ack.server_ts, duplicate: ack.duplicate });
      return true;
    } catch (err) {
      if (PERMANENT_ERRORS.includes(err.status)) {
        this.h.onReject({ clientMsgId: p.clientMsgId, code: err.status, reason: err.message });
        return true;
      }
      // 401 = the login expired. The message is fine: keep it, sign in again.
      if (err.status === 401 && !this.stopped) this.h.onLoginExpired();
      return false; // network error / timeout / 5xx: stays in the outbox
    }
  }

  /** "Delete for everyone": DELETE /api/messages/<id>. The 200 answer confirms it. */
  deleteForEveryone(m) {
    if (!this.ready) return false;
    this.h.onRaw?.({ clientMsgId: m.clientMsgId, dir: "out", proto: "http", kind: "DELETE", text: `DELETE /api/messages/${m.id}\n\n` });
    api.deleteMessage(m.id)
      .then((r) => {
        this.h.onRaw?.({ clientMsgId: m.clientMsgId, dir: "in", proto: "http", kind: "200 OK", parsed: true, text: `200 OK\n\n${JSON.stringify(r)}` });
        this.h.onDeleted({ id: r.id, clientMsgId: r.client_msg_id, from: m.from, to: m.to });
      })
      .catch((err) => this.h.onDeleteFailed?.(m, err));
    return true;
  }

  sendReceipt(to, type, upTo) {
    if (!this.ready) return false;
    api.receipt(to, type, upTo).catch(() => {}); // a lost receipt is re-sent with the next one
    return true;
  }

  sendTyping(to) {
    if (this.ready) api.typing(to).catch(() => {});
  }

  async ping() {
    const t = performance.now();
    await api.ping(t, this.lastRtt);
    this.lastRtt = performance.now() - t;
    this.h.onRtt(this.lastRtt);
    return this.lastRtt;
  }

  kick() {
    if (this.stopped || this.ready) return;
    this.retries = 0;
    this.open();
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    this.queue = [];
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeat);
    if (this.es) this.es.close();
    this.es = null;
  }
}
