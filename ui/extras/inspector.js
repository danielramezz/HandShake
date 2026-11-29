/*
 * Packet inspector: long-press (or right-click) a message and its bubble turns
 * over to show what really crossed the network for it.
 *
 *   FrameLog     keeps the last 200 raw frames, IN MEMORY ONLY (never saved).
 *                The transports hand over a copy of each frame; they behave the
 *                same whether or not anyone looks at it.
 *   Inspector    the gesture, the 3D turn and the drawing of the frames.
 *
 * After a page reload the raw frames are gone. Then the frame is rebuilt from
 * the saved message, and it is clearly labelled "Rebuilt".
 */

import { encode } from "../required/hsp.js";
import { el } from "../required/utils.js";

const MAX_FRAMES = 200;
const LONG_PRESS_MS = 450;
const MOVE_TOLERANCE_PX = 10; // more than this is a scroll, not a press
const TURN_MS = 420;          // same time as in inspector.css

const utf8 = new TextEncoder();
const byteLength = (s) => utf8.encode(s).length;

// -------------------------------------------------------------- frames ---

/** A frame: { key, dir: "out"|"in", proto: "ws"|"http", kind, text, at } */
class FrameLog {
  constructor() {
    this.frames = [];
  }

  add(frame) {
    this.frames.push({ ...frame, at: Date.now() });
    if (this.frames.length > MAX_FRAMES) this.frames.shift(); // forget the oldest
  }

  of(key) {
    return this.frames.filter((f) => f.key === key);
  }
}

const HTTP_NOTE = "The browser adds the other HTTP headers (host, cookie, content-length, …). A web page cannot read those.";

/** The frame a saved message must have had (used when it was not captured). */
function rebuild(m, mine, mode) {
  const enc = m.encrypted ? "aes-gcm" : "none";
  if (mine && m.via === "http") {
    const json = { client_msg_id: m.clientMsgId, to: m.to, body: m.body, encrypted: m.encrypted, sent_at: m.sentAt };
    return { dir: "out", proto: "http", kind: "POST", text: `POST /api/messages\ncontent-type: application/json\n\n${JSON.stringify(json)}` };
  }
  if (mine) {
    return { dir: "out", proto: "ws", kind: "SEND", text: encode("SEND", { "msg-id": m.clientMsgId, to: m.to, enc, "sent-at": m.sentAt }, m.body) };
  }
  // Received: shown in the form of the connection that is open now.
  if (mode === "http") {
    const json = { id: m.id, from: m.from, to: m.to, client_msg_id: m.clientMsgId, body: m.body, encrypted: m.encrypted, protocol: m.via, sent_at: m.sentAt, server_ts: m.serverTs };
    return { dir: "in", proto: "http", kind: "SSE event", text: `id: ${m.id}\nevent: message\ndata: ${JSON.stringify(json)}\n\n` };
  }
  return { dir: "in", proto: "ws", kind: "MSG", text: encode("MSG", {
    id: m.id, from: m.from, to: m.to, "msg-id": m.clientMsgId, enc, via: m.via, "sent-at": m.sentAt ?? "", "server-ts": m.serverTs,
  }, m.body) };
}

// ------------------------------------------------------------- drawing ---

/** One frame as text, with the invisible \r\n line ends of HSP made visible. */
function frameText(frame) {
  const pre = el("pre", {});
  const isHsp = frame.proto === "ws";
  const separator = isHsp ? "\r\n\r\n" : "\n\n";
  const split = frame.text.indexOf(separator);
  const head = split < 0 ? frame.text : frame.text.slice(0, split);
  const body = split < 0 ? "" : frame.text.slice(split + separator.length);
  const lineEnd = () => [isHsp ? el("i", { text: "\\r\\n" }) : null, "\n"];

  head.split(isHsp ? "\r\n" : "\n").forEach((line, i) => {
    const colon = line.indexOf(": ");
    if (i === 0 && colon < 0) pre.append(el("b", { text: line }));                 // start line
    else if (colon > 0) pre.append(el("span", { text: line.slice(0, colon + 2) }), line.slice(colon + 2));
    else pre.append(line);
    pre.append(...lineEnd().filter(Boolean));
  });
  if (split >= 0) pre.append(...lineEnd().filter(Boolean)); // the blank line that ends the headers
  pre.append(body);
  return pre;
}

function frameBlock(frame, captured) {
  const time = frame.at ? ` · ${new Date(frame.at).toLocaleTimeString([], { hour12: false })}.${String(frame.at % 1000).padStart(3, "0")}` : "";
  const name = frame.proto === "ws" ? "HSP/1.0 over WebSocket" : "HTTP";
  const exact = captured && !frame.parsed;
  const isPost = frame.proto === "http" && frame.kind !== "SSE event";
  const size = isPost ? `${byteLength(frame.text.split("\n\n")[1])}-byte body` : `${byteLength(frame.text)} bytes`;
  return el("section", { class: `wire-frame ${frame.proto}` },
    el("header", {},
      el("strong", { text: `${frame.dir === "out" ? "Sent →" : "← Received"} ${frame.kind}` }),
      el("small", { text: `${name} · ${size}${time}` }),
      el("small", { class: exact ? "" : "rebuilt",
        text: exact ? "Exactly as captured" : captured ? "Rebuilt from the parsed answer" : "Rebuilt from the saved message (not captured since this page was opened)" })),
    frameText(frame),
    isPost && frame.dir === "out" ? el("footer", { text: HTTP_NOTE }) : null);
}

// ----------------------------------------------------------- inspector ---

export class Inspector {
  /**
   * box         the scrolling list of message rows (each row has data-key)
   * getMessage  key -> saved message      getMode  () -> "ws" | "http"
   * getMe       () -> my username
   */
  constructor({ box, getMessage, getMode, getMe }) {
    Object.assign(this, { box, getMessage, getMode, getMe });
    this.log = new FrameLog();
    this.openRow = null;
    this.listenForLongPress();
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") this.close(); });
  }

  /** Called by the transports for every frame that belongs to a message. */
  record({ from, clientMsgId, ...frame }) {
    const key = `${from || this.getMe()}:${clientMsgId}`;
    this.log.add({ key, ...frame });
    if (this.openRow?.dataset.key === key) this.fill(this.openRow); // e.g. its ACK has just arrived
  }

  /** Long-press on touch screens, right-click with a mouse. */
  listenForLongPress() {
    let timer;
    let start;
    let swallowClick = false; // the finger lifting after a long-press must not also open the menu

    this.box.addEventListener("pointerdown", (e) => {
      const row = e.target.closest(".bubble")?.closest("[data-key]");
      swallowClick = false;
      if (!row || e.button !== 0) return;
      start = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => {
        swallowClick = true;
        this.open(row);
      }, LONG_PRESS_MS);
    });
    const cancel = () => clearTimeout(timer);
    this.box.addEventListener("pointermove", (e) => {
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > MOVE_TOLERANCE_PX) cancel();
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave", "scroll"]) this.box.addEventListener(type, cancel, { passive: true });
    this.box.addEventListener("click", (e) => {
      if (swallowClick) { e.stopPropagation(); e.preventDefault(); }
      swallowClick = false;
    }, true);
    // Android fires "contextmenu" for a long-press as well: open() ignores the second call.
    this.box.addEventListener("contextmenu", (e) => {
      const row = e.target.closest(".bubble")?.closest("[data-key]");
      if (!row) return;
      e.preventDefault();
      cancel();
      this.open(row);
    });
  }

  /** Open by message key (from the message menu). */
  openKey(key) {
    const row = [...this.box.children].find((r) => r.dataset.key === key);
    if (row) this.open(row);
  }

  /** Put the bubble on a two-sided card and turn it over. 3D exists only while a card is open. */
  open(row) {
    if (this.openRow === row) return;
    this.close();
    const bubble = row.querySelector(".bubble");
    if (!bubble) return;
    this.openRow = row;
    const card = el("div", { class: "flip-card" });
    const back = el("div", { class: "flip-back", role: "region", "aria-label": "Packet contents" });
    bubble.replaceWith(card);
    card.append(bubble, back);
    row.classList.add("inspecting");
    this.fill(row);
    void card.offsetWidth; // start from "not turned", so the turn is animated
    card.classList.add("turned");
    this.scrollIntoView(row);
  }

  fill(row) {
    const back = row.querySelector(".flip-back");
    const m = this.getMessage(row.dataset.key);
    if (!back || !m) return;
    const captured = this.log.of(row.dataset.key);
    const frames = captured.length ? captured : [rebuild(m, m.from === this.getMe(), this.getMode())];
    back.replaceChildren(
      ...frames.map((f) => frameBlock(f, captured.length > 0)),
      el("p", { class: "flip-note", text: m.encrypted ? "The body is AES-256-GCM ciphertext in base64: the server sees only this." : "Inside TLS on the network: only the two ends of this connection can read it." }),
      el("button", { type: "button", class: "btn small", text: "Turn back", onclick: () => this.close() }));
  }

  close() {
    const row = this.openRow;
    if (!row) return;
    this.openRow = null;
    const card = row.querySelector(".flip-card");
    if (!card) return;
    card.classList.remove("turned");
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    setTimeout(() => {
      if (this.openRow === row) return; // opened again meanwhile
      const bubble = card.querySelector(".bubble");
      if (bubble) card.replaceWith(bubble);
      row.classList.remove("inspecting");
    }, calm ? 0 : TURN_MS);
  }

  /** Scroll only the message list, and only as far as needed. */
  scrollIntoView(row) {
    const r = row.getBoundingClientRect();
    const b = this.box.getBoundingClientRect();
    const below = r.bottom - b.bottom + 14;
    const top = below > 0 ? Math.min(below, r.top - b.top - 14) : Math.min(0, r.top - b.top - 14);
    if (top) this.box.scrollBy({ top, behavior: "smooth" });
  }
}
