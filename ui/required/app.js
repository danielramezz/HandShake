/*
 * Handshake web client: the main controller.
 *
 *   api.js             REST calls (login, users)
 *   transport-ws.js    Protocol 1: HSP over WebSocket   } same interface,
 *   transport-http.js  Protocol 2: HTTP POST + SSE       } swappable at runtime
 *   store.js           local cache + outbox (no loss / no duplicates)
 *   crypto.js          AES-GCM end-to-end encryption
 *   motion.js          transmission effects (packets, ticks, ciphertext)
 *   inspector.js       long-press a message to see its raw packet
 *   wallpapers.js      backgrounds behind chats (and on the landing page)
 *   sound.js           message sound   ·   password.js   sign-up strength meter
 *   app.js (this)      state, UI rendering, event wiring
 */

import { api } from "./api.js";
import { WsTransport } from "./transport-ws.js";
import { HttpTransport } from "./transport-http.js";
import { Store, settings, messageKey } from "./store.js";
import * as e2ee from "../extras/crypto.js";          // extra: secret chats
import { $, el, icon, avatar, initials, AVATAR_STYLES, formatTime, dayLabel, shortStamp, uuid, lastSeenText, formatBytes } from "./utils.js";
import * as motion from "../extras/motion.js";         // extra: transmission effects
import { Inspector } from "../extras/inspector.js";    // extra: packet inspector
import { swipeable, closeSwipe, dragging } from "../extras/swipe.js"; // extra: swipe for actions
import { applyWallpaper, wallpaperPicker } from "../extras/wallpapers.js"; // extra: wallpapers
import { playPop } from "../extras/sound.js";          // extra: message sound
import { passwordStrength } from "../extras/password.js"; // extra: sign-up hint

const RETRY_MS = 4000;      // resend an un-ACKed message after this long
const FLUSH_EVERY_MS = 2000;
const TYPING_SHOW_MS = 4500; // how long "typing…" stays after the last signal
const TYPING_SEND_MS = 2500; // send at most one TYPING signal per 2.5 s
const APP_VERSION = "1.3";
const SESSION_HINT = "hs:signedIn"; // set while signed in on this browser (see boot)
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const state = {
  me: null,               // { username, display_name }
  users: new Map(),       // username -> { username, display_name, online }
  store: null,
  transport: null,
  status: "connecting",
  rtt: null,
  peer: null,             // username of the open chat
  plain: new Map(),       // messageKey -> decrypted text (null = failed)
  inFlight: new Map(),    // clientMsgId -> time of last send attempt
  sendStarted: new Map(), // clientMsgId -> performance.now() of last attempt
  sends: new Map(),       // clientMsgId -> how many times it was handed to the network
  codes: new Map(),       // "peer|password" -> safety code (shown on the lock badge)
  shown: new Set(),       // messages already on screen (only NEW ones are animated)
  syncing: true,          // true until SYNCED: no sounds/banners for old messages
  typing: new Map(),      // username -> time until which "typing…" is shown
  receiptsSent: { delivered: new Map(), read: new Map() }, // peer -> highest id reported
  unreadMarker: null,     // id after which the "unread messages" divider is drawn
  newBelow: 0,            // new messages that arrived while scrolled up
  lastTypingSent: 0,
  filter: "all",          // chat list tab: all | online | unread | secret
  deleting: new Set(),    // keys of my messages I asked the server to delete (for the toast)
};

// Users see the friendly name; the technical name appears only under Settings -> Advanced.
const MODE_NAME = { ws: "Fast", http: "Compatibility" };
const MODE_TECH = { ws: "HSP/1.0 over WebSocket", http: "HTTP + Server-Sent Events" };

// Opened through the remote-access link (python -m server.main --share)?
// The free Cloudflare tunnel buffers Server-Sent Events, so remote phones
// always use Fast mode (WebSocket), which the tunnel passes through untouched.
const REMOTE = location.hostname.endsWith(".trycloudflare.com");

// =================================================================== boot ===

applyAppearance();
boot();

async function boot() {
  try {
    // Never signed in on this browser: show the sign-in form at once, without
    // asking the server first (that question would only get "401 not signed in").
    if (!mayHaveSession()) throw new Error("no session");
    const { user } = await api.me();
    enterApp(user);
  } catch {
    showAuth();
  } finally {
    $("#boot").classList.add("gone");
  }
}

/** Remembers that this browser signed in (the session itself is the HttpOnly cookie). */
function mayHaveSession() {
  try { return localStorage.getItem(SESSION_HINT) === "1"; } catch { return true; } // storage blocked: ask the server
}
function rememberSession(on) {
  try { if (on) localStorage.setItem(SESSION_HINT, "1"); else localStorage.removeItem(SESSION_HINT); } catch { /* ignore */ }
}

// =================================================================== auth ===

let authMode = "login";

function showAuth() {
  $("#auth").hidden = false;
  $("#app").hidden = true;
  // Trusting our own certificate only matters for iPhones on the Wi-Fi (the remote link has a trusted one).
  // Everything else technical (secure connection, server address) is in Settings -> Advanced -> About.
  $("#cert-hint").hidden = !IS_IOS || location.protocol !== "https:" || REMOTE;
  try {
    if (sessionStorage.getItem("hs:expired")) {
      sessionStorage.removeItem("hs:expired");
      $("#auth-error").textContent = "Please sign in again. Your unsent messages are kept.";
    }
  } catch { /* storage blocked: just no hint */ }
  $("#auth-form [name=username]").focus();
}

/** "Don't have an account? Sign up" / "Already have an account? Sign in" */
function setAuthMode(mode) {
  authMode = mode;
  const register = mode === "register";
  $("#auth").classList.toggle("register", register);
  $("#auth-title").textContent = register ? "Create your account on" : "Welcome to";
  $("#auth-sub").textContent = register ? "No email or phone number needed." : "Chat with the people around you.";
  $("#auth-submit").textContent = register ? "Create account" : "Sign in";
  $("#switch-text").textContent = register ? "Already have an account?" : "Don't have an account?";
  $("#auth-switch").textContent = register ? "Sign in" : "Sign up";
  $("#auth-switch").dataset.mode = register ? "login" : "register";
  $("#auth-form [name=password]").autocomplete = register ? "new-password" : "current-password";
  $("#auth-error").textContent = "";
  document.querySelectorAll("#auth-form .field").forEach((f) => f.classList.remove("invalid"));
  $(register ? "#auth-form [name=display_name]" : "#auth-form [name=username]").focus();
}
$("#auth-switch").addEventListener("click", (e) => setAuthMode(e.currentTarget.dataset.mode));

// The eye shows or hides both password boxes (sign up has two).
$("#reveal").addEventListener("click", () => {
  const show = $("#auth-form [name=password]").type === "password";
  for (const input of document.querySelectorAll("#auth-form [name=password], #auth-form [name=confirm]")) input.type = show ? "text" : "password";
  $("#reveal").replaceChildren(icon(show ? "eye-off" : "eye"));
  $("#reveal").setAttribute("aria-label", show ? "Hide password" : "Show password");
});

$("#auth-form [name=password]").addEventListener("input", (e) => {
  const { score, label } = passwordStrength(e.target.value);
  $("#strength").dataset.score = score;
  $("#strength-label").textContent = label;
});

/** Same rules as the server (server/extras/auth.py), checked early for instant feedback. */
function validateAuth(username, displayName, password, confirm) {
  if (authMode === "register") {
    if (!displayName) return ["name-field", "Please enter a display name"];
    if (!/^[a-z0-9_]{3,20}$/.test(username)) return ["username-field", "Username: 3-20 characters, a-z, 0-9 or _"];
  }
  if (password.length < 6) return ["password-field", "Password must be at least 6 characters"];
  // Only on this phone: the server never sees the second copy.
  if (authMode === "register" && confirm !== password) return ["confirm-field", "The two passwords are not the same"];
  return null;
}

function authError(fieldId, text) {
  $("#auth-error").textContent = text;
  document.querySelectorAll("#auth-form .field").forEach((f) => f.classList.toggle("invalid", f.id === fieldId));
  const card = $("#auth-card");
  card.classList.remove("shake");
  void card.offsetWidth; // restart the animation
  card.classList.add("shake");
}

$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const username = String(form.get("username")).trim().toLowerCase();
  const password = String(form.get("password"));
  const displayName = String(form.get("display_name") || "").trim();
  const problem = validateAuth(username, displayName, password, String(form.get("confirm") || ""));
  if (problem) {
    authError(...problem);
    return;
  }
  document.querySelectorAll("#auth-form .field").forEach((f) => f.classList.remove("invalid"));
  const button = $("#auth-submit");
  button.disabled = true;
  button.classList.add("loading");
  $("#auth-error").textContent = "";
  try {
    const { user } = authMode === "register"
      ? await api.register(username, displayName, password)
      : await api.login(username, password);
    $("#auth").hidden = true;
    enterApp(user);
  } catch (err) {
    authError(err.status === 409 ? "username-field" : null, err.message);
  } finally {
    button.disabled = false;
    button.classList.remove("loading");
  }
});

// ============================================================ app start ===

async function enterApp(user) {
  rememberSession(true);
  state.me = user;
  state.store = new Store(user.username);
  $("#auth").hidden = true;
  $("#app").hidden = false;

  renderSkeletonList();
  await refreshUsers();
  startTransport(REMOTE ? "ws" : settings.protocol);
  renderChatList();
  renderMe();

  setInterval(flushOutbox, FLUSH_EVERY_MS);
  setInterval(() => { if (state.peer) renderPeerHeader(); }, 30000); // keep "last seen 5 min ago" fresh
  // The phone tells us when Wi-Fi comes back: reconnect immediately. If the
  // socket survived the blip, a ping proves it still works and we carry on.
  window.addEventListener("online", async () => {
    const t = state.transport;
    if (!t.ready) return t.kick();
    try {
      await t.ping();
      setStatus("online");
      state.inFlight.clear(); // anything sent during the outage may be lost: resend now
      flushOutbox();
    } catch { /* no answer: the heartbeat closes the socket and reconnects */ }
  });
  window.addEventListener("offline", () => setStatus("offline"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      state.transport.kick();
      markActiveChatRead();
    }
  });
}

/** My own avatar, top-left of the chat list (opens Settings like in most apps). */
function renderMe() {
  $("#me-button").replaceChildren(avatar(state.me));
}

async function refreshUsers() {
  try {
    const { users } = await api.users();
    state.users = new Map(users.map((u) => [u.username, u]));
  } catch (err) {
    if (err.status === 401) loginExpired();
  }
}

/** The server no longer knows our login: back to sign-in, keeping the outbox. */
function loginExpired() {
  if (state.expired) return;
  state.expired = true;
  if (state.transport) state.transport.stop();
  state.store.persistNow();
  try { sessionStorage.setItem("hs:expired", "1"); } catch { /* ignore */ }
  location.reload();
}

/** A connection attempt failed: is the server unreachable, or is our login gone? */
async function checkLogin() {
  try {
    await api.me();
  } catch (err) {
    if (err.status === 401) loginExpired();
  }
}

function startTransport(name) {
  if (state.transport) state.transport.stop();
  const handlers = {
    onStatus: setStatus,
    onMessage: handleMessage,
    onAck: handleAck,
    onReject: handleReject,
    onDeleted: handleDeleted,
    onDeleteFailed: (m, err) => toast(`Could not delete: ${err.message}`),
    onPresence: handlePresence,
    onReceipt: handleReceipt,
    onTyping: handleTyping,
    onSynced: handleSynced,
    onRtt: (ms) => { state.rtt = ms; renderConn(); if (state.peer) renderPeerHeader(); },
    onBlocked: fallBackToHttp,
    onConnectFailed: checkLogin,
    onLoginExpired: loginExpired,
    onSending: (clientMsgId) => {
      state.sendStarted.set(clientMsgId, performance.now()); // the ACK clock starts now
      state.store.markAttempted(clientMsgId);
      showSending(clientMsgId);
    },
    onRaw: (frame) => inspector.record(frame), // a copy of the raw frame, for the packet inspector
  };
  const Transport = name === "http" ? HttpTransport : WsTransport;
  state.transport = new Transport(handlers, () => state.store.lastId);
  state.inFlight.clear();
  state.receiptsSent = { delivered: new Map(), read: new Map() }; // re-report after reconnecting
  state.rtt = null;
  state.syncing = true;
  state.transport.start();
  renderConn();
}

/**
 * The WebSocket could never be opened. If plain HTTPS still works, the
 * server is fine and only WebSockets are blocked on this device, so switch
 * to Protocol 2. The saved choice stays "ws": a reload tries WebSocket again.
 */
async function fallBackToHttp() {
  try {
    await api.me();
  } catch {
    return; // the server itself is unreachable: keep retrying the WebSocket
  }
  if (state.transport.name !== "ws" || REMOTE) return;
  startTransport("http");
  toast("Live connections are blocked here, switched to Compatibility mode");
}

// ===================================================== protocol events ===

function setStatus(status) {
  state.status = status;
  if (status !== "online") state.syncing = true;
  renderConn();
}

/** A message arrived (live, or as part of an offline sync). */
function handleMessage(msg) {
  const mine = msg.from === state.me.username;
  // ackOnly: false = this id came through the receiving channel (see Store.lastId).
  const isNew = state.store.upsert({ ...msg, status: "sent", ackOnly: false });
  if (mine) {
    // Our own message came back from the server: it is confirmed.
    state.store.removeFromOutbox(msg.clientMsgId);
    showAnswered(msg.clientMsgId);
  } else {
    if (isNew) state.store.upsert({ ...state.store.get(messageKey(msg)), receivedAt: Date.now() });
    state.typing.delete(msg.from); // they stopped typing: the message is here
    if (!state.users.has(msg.from)) refreshUsers().then(renderChatList); // someone new registered
    if (isNew && !state.syncing && !msg.deleted) notifyIncoming(msg);
    scheduleReceipts(); // tell the sender it was delivered (or read)
  }
  scheduleRender();
}

/** A message was deleted for everyone (by its sender, maybe on another of my phones). */
function handleDeleted({ clientMsgId, from }) {
  const key = `${from}:${clientMsgId}`;
  state.plain.delete(key);                 // forget any decrypted copy too
  const changed = state.store.markDeleted(key);
  if (state.deleting.delete(key)) toast("Deleted for everyone");
  if (changed) scheduleRender();
}

/** The server confirmed it stored one of our messages. */
function handleAck(ack) {
  state.store.removeFromOutbox(ack.clientMsgId);
  state.inFlight.delete(ack.clientMsgId);
  const key = `${state.me.username}:${ack.clientMsgId}`;
  const msg = state.store.get(key);
  if (!msg) return;
  const started = state.sendStarted.get(ack.clientMsgId);
  state.store.upsert({
    ...msg,
    id: ack.id,
    serverTs: ack.serverTs,
    status: "sent",
    ackMs: started ? Math.round(performance.now() - started) : msg.ackMs,
    // Known only from the ACK until the copy arrives on the stream (Store.lastId).
    ackOnly: msg.ackOnly !== false,
  });
  showAnswered(ack.clientMsgId);
  scheduleRender();
}

/** The server refused one of our messages (invalid); stop retrying it. */
function handleReject({ clientMsgId, reason }) {
  state.store.removeFromOutbox(clientMsgId);
  const msg = state.store.get(`${state.me.username}:${clientMsgId}`);
  if (msg) state.store.upsert({ ...msg, status: "failed", error: reason });
  toast(`Message not sent: ${reason}`);
  showAnswered(clientMsgId);
  scheduleRender();
}

// ---- transmission effects: real network events shown on the message's row ---

const myRow = (clientMsgId) => rows.get(`${state.me.username}:${clientMsgId}`);

/** The transport hands a message to the network. The 2nd time is a retransmission. */
function showSending(clientMsgId) {
  const times = (state.sends.get(clientMsgId) || 0) + 1;
  state.sends.set(clientMsgId, times);
  const row = myRow(clientMsgId);
  if (row && times === 1) motion.outgoing(row, state.transport.name);
  if (row && times > 1) {
    motion.retransmitted(row, state.transport.name);
    scheduleRender(); // shows "sent again"
  }
}

/** The server answered (ACK, ERROR, or our own copy came back). */
function showAnswered(clientMsgId) {
  const row = myRow(clientMsgId);
  if (row) motion.acknowledged(row);
}

/** Someone came online / went offline / changed their name or colour. */
function handlePresence(presence) {
  const { type, ...card } = presence;
  if (card.username === state.me.username) {
    // My profile changed (maybe from my other device).
    Object.assign(state.me, { display_name: card.display_name, avatar_hue: card.avatar_hue });
    renderMe();
    return;
  }
  const user = state.users.get(card.username);
  if (user) {
    Object.assign(user, card);
    if (!card.online) state.typing.delete(card.username);
    scheduleRender();
  } else {
    refreshUsers().then(renderChatList);
  }
}

/** A friend received / read my messages up to some id: update the ticks. */
function handleReceipt({ from, delivered_up_to, read_up_to }) {
  const user = state.users.get(from);
  if (!user) return;
  const now = Date.now();
  for (const m of state.store.conversation(state.me.username, from)) {
    if (m.from !== state.me.username || !m.id) continue;
    const changes = {};
    if (m.id <= delivered_up_to && !m.deliveredAt) changes.deliveredAt = now;
    if (m.id <= read_up_to && !m.readAt) changes.readAt = now;
    if (Object.keys(changes).length) state.store.upsert({ ...m, ...changes });
  }
  user.delivered_up_to = Math.max(user.delivered_up_to || 0, delivered_up_to);
  user.read_up_to = Math.max(user.read_up_to || 0, read_up_to);
  scheduleRender();
}

function handleTyping({ from }) {
  state.typing.set(from, Date.now() + TYPING_SHOW_MS);
  scheduleRender();
  setTimeout(scheduleRender, TYPING_SHOW_MS + 50); // hide it again
}

const isTyping = (username) => (state.typing.get(username) || 0) > Date.now();

function handleSynced({ count }) {
  state.syncing = false;
  if (count > 0) toast(`Caught up on ${count} message${count === 1 ? "" : "s"}`);
  refreshUsers().then(scheduleRender); // fresh online statuses and receipts after a reconnect
  // New connection: anything sent on the old one may be lost, so resend
  // every un-ACKed message now instead of waiting for its retry timer.
  state.inFlight.clear();
  flushOutbox();
  scheduleReceipts();
}

// ============================================================ receipts out ===

/**
 * Tell each friend how far I got through their messages: "delivered" when the
 * messages are on this phone, "read" when their chat is open on screen (and
 * read receipts are on). Receipts are cumulative (one number per chat), so
 * sending the latest id covers every earlier message, like a cumulative ACK.
 */
let receiptTimer;
function scheduleReceipts() {
  clearTimeout(receiptTimer);
  receiptTimer = setTimeout(sendReceipts, 300);
}

function sendReceipts() {
  const t = state.transport;
  if (!t || !t.ready || !state.store) return;
  const me = state.me.username;
  for (const peer of state.users.keys()) {
    const latest = state.store.latestFrom(me, peer);
    if (!latest) continue;
    const reading = peer === state.peer && document.visibilityState === "visible" && settings.readReceipts;
    const type = reading ? "read" : "delivered";
    if ((state.receiptsSent[type].get(peer) || 0) >= latest) continue;
    if (t.sendReceipt(peer, type, latest)) {
      state.receiptsSent[type].set(peer, latest);
      state.receiptsSent.delivered.set(peer, Math.max(latest, state.receiptsSent.delivered.get(peer) || 0));
    }
  }
}

/** Where is my message? pending -> sent (server ACK) -> delivered -> read */
function deliveryState(m) {
  if (m.status === "failed") return "failed";
  if (m.status === "pending" || !m.id) return "pending";
  const peer = state.users.get(m.to);
  if (peer && m.id <= (peer.read_up_to || 0)) return "read";
  if (peer && m.id <= (peer.delivered_up_to || 0)) return "delivered";
  return "sent";
}

const STATUS_ICON = {
  pending: ["clock", "Sending…"],
  sent: ["check", "Sent"],
  delivered: ["checks", "Delivered"],
  read: ["checks", "Read"],
  failed: ["alert", "Not sent"],
};

/** fresh = the state has just changed on screen, so the tick draws itself. */
function statusIcon(s, fresh = false) {
  return el("span", { class: `status ${s} ${fresh ? "fresh" : ""}`, title: STATUS_ICON[s][1], role: "img", "aria-label": STATUS_ICON[s][1] },
    icon(STATUS_ICON[s][0], "icon tiny"));
}

// ======================================================== notifications ===

let notifTimer;
function notifyIncoming(msg) {
  const visible = document.visibilityState === "visible";
  if (settings.sounds) playPop();
  if (!settings.banners || (msg.from === state.peer && visible)) return;
  const user = state.users.get(msg.from) || { username: msg.from, display_name: msg.from };
  $("#notif-avatar").replaceChildren(avatar(user));
  $("#notif-name").textContent = user.display_name;
  $("#notif-text").textContent = previewText(msg, false);
  const banner = $("#notif");
  banner.dataset.user = msg.from;
  banner.hidden = false;
  requestAnimationFrame(() => banner.classList.add("show"));
  clearTimeout(notifTimer);
  notifTimer = setTimeout(hideBanner, 4000);
}

function hideBanner() {
  const banner = $("#notif");
  banner.classList.remove("show");
  setTimeout(() => { if (!banner.classList.contains("show")) banner.hidden = true; }, 300);
}

$("#notif").addEventListener("click", () => {
  hideBanner();
  openChat($("#notif").dataset.user);
});

// ================================================ sending + retransmit ===

/**
 * Send every message in the outbox that has no ACK yet.
 * Runs every 2 s and right after reconnecting. A message that was already
 * sent but not ACKed within RETRY_MS is sent AGAIN (retransmission). The
 * server recognises the repeated msg-id and does not store it twice.
 */
function flushOutbox() {
  const t = state.transport;
  if (!t || !t.ready) return;
  const now = Date.now();
  for (const pending of state.store.outbox) {
    const last = state.inFlight.get(pending.clientMsgId);
    if (last && now - last < RETRY_MS) continue;
    if (t.send(pending)) state.inFlight.set(pending.clientMsgId, now);
  }
}

async function sendCurrentText() {
  const input = $("#input");
  // Sent exactly as typed (spaces, tabs, quotes, backslashes, several lines);
  // only empty lines at the very start or end are dropped.
  const text = input.value.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
  const peer = state.peer;
  if (!text.trim() || !peer) return;
  input.value = "";
  autosize();
  input.focus();

  let body = text;
  let encrypted = false;
  const secret = state.store.secrets[peer];
  if (secret && e2ee.available) {
    const key = await e2ee.deriveKey(secret, state.me.username, peer);
    body = await e2ee.encryptText(key, text);
    encrypted = true;
  }

  const msg = {
    id: null,
    clientMsgId: uuid(),
    from: state.me.username,
    to: peer,
    body,
    encrypted,
    via: state.transport.name,
    sentAt: Date.now(),
    serverTs: null,
    status: "pending",
  };
  if (encrypted) state.plain.set(messageKey(msg), text);
  state.unreadMarker = null; // replying = I've seen the unread ones
  state.store.upsert(msg);
  state.store.addToOutbox(msg);  // saved BEFORE sending: survives a crash/reload
  render();
  if (encrypted) motion.scramble($(".text", myRow(msg.clientMsgId)), body); // the real ciphertext
  scrollToBottom(true);
  flushOutbox();
}

// ================================================================ render ===

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render() {
  renderChatList();
  renderConn();
  if (state.peer) renderConversation();
}

function renderConn() {
  const conn = $("#conn");
  const queued = state.store ? state.store.outbox.length : 0;
  const texts = {
    online: "Connected",
    connecting: "Connecting…",
    reconnecting: "Reconnecting…",
    offline: "Waiting for network",
  };
  let text = texts[state.status] || state.status;
  if (queued && state.status !== "online") text += ` · ${queued} queued`;
  conn.dataset.state = state.status;
  // Like WhatsApp: nothing to read when all is well (a small dot by the title),
  // a status bar only while something is wrong.
  const online = state.status === "online";
  $(".side-title").classList.toggle("live", online);
  $(".side-title").title = online ? "Connected" : text;
  conn.classList.toggle("quiet", online && !REMOTE && state.transport?.name !== "http");
  $(".conn-text", conn).textContent = text;
  // Only mention the mode when it is not the normal one.
  const notes = [];
  if (REMOTE) notes.push("remote");
  if (state.transport && state.transport.name === "http") notes.push("compatibility mode");
  $(".conn-proto", conn).textContent = notes.length ? `· ${notes.join(" · ")}` : "";

  // Banner inside the open chat: makes the outbox (queued messages) visible.
  const banner = $("#net-banner");
  banner.hidden = state.status === "online";
  banner.dataset.state = state.status;
  const queuedText = queued ? ` ${queued} message${queued === 1 ? "" : "s"} will send automatically.` : "";
  $("#net-banner-text").textContent = {
    offline: `No connection.${queuedText || " Messages you write will wait here."}`,
    reconnecting: `Reconnecting…${queuedText}`,
    connecting: "Connecting…",
  }[state.status] || "";
}

function previewText(msg, withYou = true) {
  if (!msg) return "No messages yet";
  if (msg.deleted) return msg.from === state.me.username ? "You deleted this message" : "This message was deleted";
  const mine = withYou && msg.from === state.me.username ? "You: " : "";
  if (msg.status === "failed") return "Not sent";
  if (msg.encrypted && !isDecrypted(msg)) return mine + "Secret message";
  return mine + (msg.encrypted ? state.plain.get(messageKey(msg)) : msg.body);
}

const isDecrypted = (msg) => typeof state.plain.get(messageKey(msg)) === "string";

// The tabs above the list. Each one is a plain question about real data.
const FILTERS = {
  all: () => true,
  online: (i) => i.user.online,
  unread: (i) => i.unread > 0,
  secret: (i) => Boolean(state.store.secrets[i.user.username]),
  archived: () => true,
};
const FILTER_EMPTY = {
  archived: ["Nothing archived", "Swipe a chat to the left to archive it."],
  online: ["Nobody else is online", "People appear here while their app is open."],
  unread: ["All caught up", "No unread messages."],
  secret: ["No secret chats yet", "Open a chat and tap the lock to start one."],
};

let listWaiting = false; // the list changed while a finger was dragging one of its rows

function renderChatList() {
  if (!state.store) return;
  if (dragging) { listWaiting = true; return; } // redraw after the swipe, not under the finger
  listWaiting = false;
  const me = state.me.username;
  const archived = state.store.archived;
  const query = $("#search").value.trim().toLowerCase();
  const everyone = [...state.users.values()]
    .map((u) => ({ user: u, last: state.store.lastMessageWith(me, u.username), unread: state.store.unreadCount(me, u.username) }));
  renderOnlineNow(everyone);
  const items = everyone
    .filter((i) => !query || i.user.username.includes(query) || i.user.display_name.toLowerCase().includes(query))
    // Archived chats only show in their own tab; every other tab leaves them out.
    .filter((i) => (state.filter === "archived") === archived.has(i.user.username))
    .filter(FILTERS[state.filter])
    .sort((a, b) => {
      const ta = a.last ? a.last.serverTs || a.last.sentAt : 0;
      const tb = b.last ? b.last.serverTs || b.last.sentAt : 0;
      return tb - ta || Number(b.user.online) - Number(a.user.online) || a.user.display_name.localeCompare(b.user.display_name);
    });

  // Unread total: on the back button (phones) and in the browser tab title (all chats, any tab).
  const totalUnread = everyone.reduce((sum, i) => sum + (i.user.username === state.peer ? 0 : i.unread), 0);

  // The "Archived" tab exists only while something is archived.
  const archivedTab = $('#tabs [data-filter="archived"]');
  archivedTab.hidden = !archived.size;
  archivedTab.textContent = `Archived ${archived.size || ""}`.trim();
  if (!archived.size && state.filter === "archived") { selectTab("all"); return; }
  $("#back-badge").hidden = !totalUnread;
  $("#back-badge").textContent = totalUnread > 99 ? "99+" : totalUnread;
  document.title = totalUnread ? `(${totalUnread}) Handshake` : "Handshake";

  const list = $("#chat-list");
  $("#list-h").textContent = { all: "Recent", online: "Online", unread: "Unread", secret: "Secret chats", archived: "Archived" }[state.filter];
  const wasOpen = list.querySelector(".chat-row.swiped")?.dataset.peer; // keep a swiped row open
  if (!items.length) {
    const [title, note] = query ? ["No match", "Try another name."]
      : FILTER_EMPTY[state.filter] || ["No one here yet", `Ask your teammates to open ${location.host} and create an account.`];
    list.replaceChildren(el("li", { class: "list-empty" }, el("strong", { text: title }), el("span", { text: note })));
    return;
  }

  list.replaceChildren(...items.map(({ user, last, unread }) => {
    const av = avatar(user);
    av.append(el("span", { class: `presence ${user.online ? "on" : ""}` }));
    return el("li", { class: "chat-row", dataset: { peer: user.username } },
      el("button", {
        class: `chat-item ${user.username === state.peer ? "active" : ""}`,
        onclick: () => openChat(user.username),
      },
      av,
      el("div", { class: "chat-item-body" },
        el("div", { class: "row" },
          el("span", { class: "name", dir: "auto" }, user.display_name,
            state.store.secrets[user.username] ? icon("lock", "icon") : null),
          last ? el("span", { class: "time", text: shortStamp(last.serverTs || last.sentAt) }) : null),
        el("div", { class: "row" },
          isTyping(user.username)
            ? el("span", { class: "preview typing", text: "typing…" })
            : el("span", { class: `preview ${last && last.status === "failed" ? "not-sent" : ""}` },
              last && last.from === me && !last.deleted ? statusIcon(deliveryState(last)) : null,
              last && last.encrypted && !last.deleted && !isDecrypted(last) ? icon("lock", "icon tiny") : null,
              el("span", { class: "preview-text", dir: "auto", text: previewText(last, false) })),
          unread ? el("span", { class: "badge-count", text: unread > 99 ? "99+" : String(unread) }) : null))));
  }));
  const again = wasOpen && list.querySelector(`.chat-row[data-peer="${CSS.escape(wasOpen)}"] .chat-item`);
  if (again) listSwipe.open(again, false);
}

// ------------------------------------------------- swipe a chat: archive / delete

const listSwipe = swipeable($("#list-scroll"), {
  find(target) {
    const row = target.closest(".chat-row");
    if (!row) return null;
    const peer = row.dataset.peer;
    const isArchived = state.store.archived.has(peer);
    row.querySelector(".swipe-actions")?.remove();
    const actions = el("div", { class: "swipe-actions", inert: true },
      el("button", { type: "button", class: "archive", onclick: () => { closeSwipe(false); archiveChat(peer, !isArchived); } },
        icon("archive"), isArchived ? "Unarchive" : "Archive"),
      el("button", { type: "button", class: "delete", onclick: () => { closeSwipe(false); deleteChat(peer); } },
        icon("trash"), "Delete"));
    row.append(actions);
    return { row, mover: row.querySelector(".chat-item"), actions, dir: -1, width: actions.offsetWidth };
  },
  onSettled: () => { if (listWaiting) renderChatList(); },
});
// With a mouse: right-click a chat to show the same buttons.
$("#list-scroll").addEventListener("contextmenu", (e) => {
  if (!e.target.closest(".chat-row")) return;
  e.preventDefault();
  listSwipe.open(e.target);
});

function archiveChat(peer, on) {
  state.store.setArchived(peer, on);
  const name = state.users.get(peer)?.display_name || peer;
  toast(on ? `${name} archived` : `${name} back in your chats`);
  renderChatList();
}

/** Delete a chat: its messages disappear from THIS phone ("delete for me" on all of them). */
async function deleteChat(peer) {
  const name = state.users.get(peer)?.display_name || peer;
  const ok = await confirmAction({
    title: `Delete your chat with ${name}?`,
    text: `Its messages disappear from this phone. ${name.split(" ")[0]} keeps their copy, and new messages will still arrive.`,
    ok: "Delete chat",
  });
  if (!ok) return;
  for (const m of state.store.conversation(state.me.username, peer)) {
    if (m.from === state.me.username && state.store.canCancel(m.clientMsgId)) {   // never sent: don't send it
      state.transport.cancel(m.clientMsgId);
      state.store.removeFromOutbox(m.clientMsgId);
    }
    if (m.status === "failed") state.store.removeFromOutbox(m.clientMsgId);
    state.store.hide(messageKey(m));
  }
  state.store.setArchived(peer, false);
  if (state.peer === peer) history.back(); // leave the (now empty) chat
  toast("Chat deleted");
  render();
}

/** A small "are you sure?" sheet. Resolves true only if the red button was pressed. */
function confirmAction({ title, text, ok }) {
  return new Promise((resolve) => {
    const dialog = $("#confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-text").textContent = text;
    $("#confirm-ok").textContent = ok;
    let answer = false;
    $("#confirm-ok").onclick = () => { answer = true; dialog.close(); };
    dialog.addEventListener("close", () => resolve(answer), { once: true });
    dialog.showModal();
  });
}

/** The round "online now" row above the list: real presence, tap to open the chat. */
function renderOnlineNow(everyone) {
  const online = everyone.filter((i) => i.user.online)
    .sort((a, b) => b.unread - a.unread || a.user.display_name.localeCompare(b.user.display_name));
  const row = $("#online-now");
  row.hidden = !online.length || Boolean($("#search").value.trim());
  row.replaceChildren(...online.map(({ user, unread }) => {
    const av = avatar(user);
    if (unread) av.append(el("span", { class: "count", text: unread > 99 ? "99+" : String(unread) }));
    return el("button", { type: "button", class: "online-person", onclick: () => openChat(user.username), "aria-label": `${user.display_name}, online` },
      av, el("span", { dir: "auto", text: user.display_name.split(" ")[0] }));
  }));
}

// tabs, search and the "+" button
function selectTab(filter) {
  state.filter = filter;
  document.querySelectorAll("#tabs [data-filter]").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.filter === filter)));
  $("#list-scroll").scrollTo({ top: 0 });
  renderChatList();
}
document.querySelectorAll("#tabs [data-filter]").forEach((tab) => tab.addEventListener("click", () => {
  selectTab(tab.dataset.filter);
}));
function toggleSearch(open = $("#search-box").hidden) {
  $("#search-box").hidden = !open;
  $("#search-btn").setAttribute("aria-expanded", String(open));
  if (open) $("#search").focus();
  else if ($("#search").value) { $("#search").value = ""; renderChatList(); }
}
$("#search-btn").addEventListener("click", () => toggleSearch());
$("#new-chat").addEventListener("click", () => toggleSearch(true));
$("#search").addEventListener("keydown", (e) => { if (e.key === "Escape") toggleSearch(false); });

// ---------------------------------------------------------- conversation ---

function openChat(username) {
  const wasOpen = Boolean(state.peer);
  if (username !== state.peer) {
    state.shown = new Set(); // no animation when a chat first opens
    rows.clear();            // the rows on screen belong to the previous chat
    // Remember where the unread messages start, to draw the divider there.
    const unread = state.store.unreadCount(state.me.username, username);
    state.unreadMarker = unread ? state.store.lastRead[username] || 0 : null;
    state.newBelow = 0;
  }
  state.peer = username;
  state.firstPaint = true;
  $("#empty-state").hidden = true;
  $("#convo").hidden = false;
  $("#app").classList.add("show-chat");
  // Let the phone's back button return to the list.
  if (!wasOpen) history.pushState({ chat: username }, "");
  render();
  scheduleReceipts();
  if (matchMedia("(min-width: 860px)").matches) $("#input").focus();
}

function closeChat() {
  state.peer = null;
  $("#app").classList.remove("show-chat");
  $("#convo").hidden = true;
  $("#empty-state").hidden = false;
  renderChatList();
}

window.addEventListener("popstate", () => { if (state.peer) closeChat(); });
$("#back").addEventListener("click", () => history.back());

const MODE_CHIP = { ws: "HSP · wss", http: "HTTP · SSE" };

function renderPeerHeader() {
  const user = state.users.get(state.peer) || { username: state.peer, display_name: state.peer };
  const av = avatar(user);
  av.append(el("span", { class: `presence ${user.online ? "on" : ""}` }));
  $("#peer-avatar").replaceChildren(av);
  $("#peer-name").textContent = user.display_name;
  const typing = isTyping(state.peer);
  // status chip: "online · 18 ms" uses the real round trip of our own connection
  const ms = roundTrip();
  const rtt = ms !== null ? ` · ${ms} ms` : "";
  $("#peer-status").textContent = typing ? "typing…" : user.online ? `online${rtt}` : lastSeenText(user);
  $("#peer-status").classList.toggle("on", Boolean(user.online) || typing);
  $("#peer-status").classList.toggle("typing", typing);
  $("#peer-mode").textContent = state.transport ? MODE_CHIP[state.transport.name] : "";
  $("#peer-mode").hidden = !state.transport || state.status !== "online";

  const lock = $("#lock-btn");
  const hasSecret = Boolean(state.store.secrets[state.peer]);
  lock.classList.toggle("on", hasSecret && e2ee.available);
  lock.disabled = !e2ee.available;
  lock.title = !e2ee.available ? "Secret chats need a secure connection" : hasSecret ? "Secret chat is on" : "Start a secret chat";
  lock.setAttribute("aria-label", lock.title);
  lock.replaceChildren(icon(hasSecret ? "lock" : "unlock"),
    hasSecret && e2ee.available ? el("span", { text: lockCode(state.peer) }) : "");
  $("#peer-secret").hidden = !(hasSecret && e2ee.available);
  // This chat's own wallpaper, or the one from Settings (behind the chat and its profile).
  const wallpaper = settings.chatWallpapers[state.peer] || settings.wallpaper;
  applyWallpaper($("#convo"), wallpaper);
  applyWallpaper($("#profile"), wallpaper);
  if ($("#profile").open) renderProfile();
}

/** Our real round trip in ms: the last heartbeat, else the last ACK in this chat. */
function roundTrip() {
  if (state.status !== "online") return null;
  if (state.rtt !== null) return Math.round(state.rtt);
  const acked = state.store.conversation(state.me.username, state.peer).filter((m) => m.ackMs != null);
  return acked.length ? acked[acked.length - 1].ackMs : null;
}

// A short chat (keyboard open, small phone): hide the big name, keep the bar.
new ResizeObserver(([entry]) => {
  $("#convo").classList.toggle("compact", entry.contentRect.height < 600);
}).observe($("#convo"));

// ---------------------------------------------------------------- profile ---

/** The other person's page: only facts the app really has. */
function renderProfile() {
  const peer = state.peer;
  if (!peer) return;
  const user = state.users.get(peer) || { username: peer, display_name: peer };
  const first = user.display_name.split(" ")[0];
  const messages = state.store.conversation(state.me.username, peer);
  const firstAt = messages.length ? messages[0].serverTs || messages[0].sentAt : null;
  const hasSecret = Boolean(state.store.secrets[peer]);

  $("#pf-mono").textContent = initials(user.display_name);
  $("#pf-name").textContent = user.display_name;
  $("#pf-avatar").replaceChildren(avatar(user));
  $("#pf-status").textContent = user.online ? "online now" : lastSeenText(user);
  $("#pf-status").classList.toggle("on", Boolean(user.online));
  $("#pf-handle").textContent = `@${user.username}` + (firstAt
    ? ` · first message ${new Date(firstAt).toLocaleDateString([], { day: "numeric", month: "short" })}` : " · no messages yet");
  const stats = [
    [String(messages.length), "Messages"],
    [roundTrip() !== null ? `${roundTrip()} ms` : "-", "Round trip"],
    [state.transport ? (state.transport.name === "ws" ? "HSP" : "HTTP") : "-", "Protocol"],
    [hasSecret && e2ee.available ? "On" : "Off", "Encrypted"],
  ];
  $("#pf-stats").replaceChildren(...stats.map(([value, label]) => el("div", {}, el("dt", { text: label }), el("dd", { text: value }))));

  const code = $("#pf-code");
  const button = $("#pf-secret");
  button.disabled = !e2ee.available;
  if (!e2ee.available) {
    $("#pf-claim").textContent = "Secret chats need a secure connection.";
    $("#pf-note").textContent = "Open Handshake over https:// to use end-to-end encryption.";
    code.hidden = true;
    button.textContent = "Secret chat unavailable";
  } else if (hasSecret) {
    $("#pf-claim").textContent = "Only you two can read this chat.";
    $("#pf-note").textContent = `Compare this code with the one on ${first}'s phone. If they match, nobody is in the middle.`;
    code.hidden = false;
    code.replaceChildren(...lockCode(peer).split(" ").map((part) => el("span", { text: part })));
    button.textContent = "Change chat password";
  } else {
    $("#pf-claim").textContent = "This chat is not secret yet.";
    $("#pf-note").textContent = `The server can read these messages. Agree on a chat password with ${first} in person to encrypt them end to end.`;
    code.hidden = true;
    button.textContent = "Turn on secret chat";
  }

  const own = settings.chatWallpapers[peer];
  $("#pf-walls").replaceChildren(wallpaperPicker(own || "default", (id) => {
    const all = { ...settings.chatWallpapers };
    if (id === "default") delete all[peer];
    else all[peer] = id;
    settings.chatWallpapers = all;
    renderPeerHeader(); // also redraws this page
  }, { id: "default", name: "Default", note: "use the wallpaper chosen in Settings" }));
}

function openProfile() {
  renderProfile();
  $("#profile").scrollTop = 0;
  $("#profile").showModal();
}
$("#peer-tab").addEventListener("click", openProfile);
$("#peer-tab").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openProfile(); }
});
$("#pf-secret").addEventListener("click", () => { $("#profile").close(); $("#lock-btn").click(); });
// the big initials lean with the pointer (3D, transform only)
$("#profile").addEventListener("pointermove", (e) => {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const r = $("#profile").getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width - 0.5;
  const y = (e.clientY - r.top) / r.height - 0.5;
  $("#pf-mono").style.transform = `perspective(700px) rotateY(${x * 14}deg) rotateX(${-y * 10}deg) translateZ(0)`;
});

/** The safety code for the lock badge. Computing it is async, so draw again when it is ready. */
function lockCode(peer) {
  const secret = state.store.secrets[peer];
  const cacheKey = `${peer}|${secret}`;
  if (state.codes.has(cacheKey)) return state.codes.get(cacheKey);
  e2ee.safetyCode(secret, state.me.username, peer).then((code) => {
    state.codes.set(cacheKey, code);
    if (state.peer === peer) renderPeerHeader();
  });
  return "---- ---- ----";
}

/*
 * Every line of the open chat (message, day, divider) keeps its own element
 * between renders. Rebuilding the list each time would restart animations,
 * close a turned-over packet and make long chats slow to update.
 */
const rows = new Map(); // key -> element

/** The element for this key; make() builds it only the first time. */
function keep(key, make) {
  if (!rows.has(key)) rows.set(key, make());
  return rows.get(key);
}

/** Make the box show exactly these elements in this order, touching only what changed. */
function showRows(box, nodes) {
  const wanted = new Set(nodes);
  for (const [key, node] of rows) if (!wanted.has(node)) rows.delete(key);
  for (const child of [...box.children]) if (!wanted.has(child)) child.remove();
  nodes.forEach((node, i) => {
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] || null);
  });
}

function renderConversation() {
  renderPeerHeader();
  const box = $("#messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const me = state.me.username;
  const messages = state.store.conversation(me, state.peer).slice(-400);

  // Count messages that arrive while the user is scrolled up (for the jump button).
  if (!state.firstPaint && !nearBottom) {
    state.newBelow += messages.filter((m) => m.from !== me && !state.shown.has(messageKey(m))).length;
  }

  const nodes = [];
  let divider = null;
  let lastDay = null;
  let prev = null;
  if (!messages.length) {
    if (state.syncing && state.status !== "offline") {
      nodes.push(...skeletonBubbles().map((bubble, i) => keep(`skeleton ${i}`, () => bubble))); // history may still be on its way
    } else {
      const name = (state.users.get(state.peer)?.display_name || state.peer).split(" ")[0];
      nodes.push(keep("empty", () => el("div", { class: "convo-empty" },
        icon("chat", "icon big"),
        el("p", { text: `No messages yet. Say hi to ${name}!` }))));
    }
  }
  for (const m of messages) {
    const stamp = m.serverTs || m.sentAt;
    const day = dayLabel(stamp);
    if (day !== lastDay) {
      nodes.push(keep(`day ${day}`, () => el("div", { class: "day", text: day })));
      lastDay = day;
      prev = null;
    }
    if (!divider && state.unreadMarker !== null && m.from !== me && m.id > state.unreadMarker) {
      const count = messages.filter((x) => x.from !== me && x.id > state.unreadMarker).length;
      divider = keep("unread", () => el("div", { class: "unread-divider" }, el("span")));
      $("span", divider).textContent = `${count} unread message${count === 1 ? "" : "s"}`;
      nodes.push(divider);
      prev = null;
    }
    const grouped = prev && prev.from === m.from && stamp - (prev.serverTs || prev.sentAt) < 180000;
    nodes.push(messageRow(m, m.from === me, Boolean(grouped)));
    prev = m;
  }
  if (isTyping(state.peer)) {
    nodes.push(keep("typing", () => el("div", { class: "msg theirs typing-bubble" }, el("div", { class: "bubble" }, el("span"), el("span"), el("span")))));
  }
  showRows(box, nodes);
  if (state.firstPaint) {
    // Opening a chat: jump to the first unread message, otherwise to the end.
    requestAnimationFrame(() => (divider ? divider.scrollIntoView({ block: "center" }) : box.scrollTo({ top: box.scrollHeight })));
  } else if (nearBottom) {
    scrollToBottom();
  }
  state.firstPaint = false;
  updateJumpButton();
  decryptVisible(messages);
  markActiveChatRead();
}

/** The row of one message: created once, then updated only where something changed. */
function messageRow(m, mine, grouped) {
  const key = messageKey(m);
  const row = keep(key, () => {
    const node = el("div", { class: `msg ${mine ? "mine" : "theirs"}`, dataset: { key } },
      // Tap a message: menu with Copy / Message info / Cancel sending.
      el("div", { class: "bubble", onclick: () => openMessageMenu(state.store.get(key), node.view.text) },
        el("div", { class: "text", dir: "auto" }), // dir=auto: Arabic is laid out right to left
        el("div", { class: "meta" })));
    const isNew = !state.shown.has(key) && !state.firstPaint;
    if (isNew) node.classList.add(mine ? "tx" : "rx");
    return node;
  });
  state.shown.add(key);
  updateRow(row, messageView(m, mine, grouped));
  return row;
}

/** Everything about a message that is visible on screen, as plain values. */
function messageView(m, mine, grouped) {
  if (m.deleted) {
    return { text: mine ? "You deleted this message" : "This message was deleted", deleted: true, locked: false,
      grouped, encrypted: false, time: formatTime(m.serverTs || m.sentAt), status: null, sends: 0, error: null };
  }
  let text = m.body;
  let locked = false;
  if (m.encrypted) {
    const plain = state.plain.get(messageKey(m));
    if (typeof plain === "string") text = plain;
    else {
      locked = true;
      if (plain === null) text = "Can't open this message: your chat passwords don't match";
      else text = state.store.secrets[state.peer] ? "Opening…" : "Secret message. Tap the lock above and enter your chat password.";
    }
  }
  return {
    text, locked, grouped,
    encrypted: Boolean(m.encrypted),
    time: formatTime(m.serverTs || m.sentAt),
    status: mine ? deliveryState(m) : null,
    sends: mine ? state.sends.get(m.clientMsgId) || 0 : 0,
    error: m.status === "failed" ? m.error || "rejected by the server" : null,
  };
}

function updateRow(row, view) {
  const old = row.view;
  if (old && JSON.stringify(old) === JSON.stringify(view)) return; // nothing changed
  row.view = view;

  row.classList.toggle("grouped", view.grouped);
  row.classList.toggle("failed", Boolean(view.error));
  row.classList.toggle("deleted", Boolean(view.deleted));

  const textEl = $(".text", row);
  if ((!old || old.text !== view.text) && !textEl.dataset.busy) { // busy = ciphertext effect is running
    textEl.classList.toggle("locked", view.locked);
    const mark = view.deleted ? icon("ban", "icon tiny inline") : view.locked ? icon("lock", "icon tiny inline") : null;
    textEl.replaceChildren(...(mark ? [mark] : []), view.text);
  }

  const justChanged = old && old.status !== view.status;
  $(".meta", row).replaceChildren(...[
    view.sends > 1 ? el("span", { class: "resent", text: view.sends > 2 ? `sent again ×${view.sends - 1}` : "sent again" }) : null,
    view.encrypted ? icon("lock", "icon tiny") : null,
    el("span", { text: view.time }),
    view.status ? statusIcon(view.status, justChanged) : null,
  ].filter(Boolean));

  $(".msg-error", row)?.remove();
  if (view.error) {
    row.append(el("div", { class: "msg-error", role: "alert" },
      icon("alert", "icon"),
      el("span", { text: `Not sent: ${view.error}` }),
      el("button", { type: "button", class: "retry", text: "Try again", onclick: () => retryMessage(row.dataset.key) })));
  }
}

/**
 * "Try again" on a message the server refused: it goes back into the outbox
 * with the SAME msg-id. The server never stored it, so this is not a duplicate.
 * (If the reason still holds, e.g. "too long", the server refuses it again.)
 */
function retryMessage(key) {
  const m = state.store.get(key);
  if (!m || m.status !== "failed") return;
  state.store.upsert({ ...m, status: "pending", error: null });
  state.store.addToOutbox(m);
  state.sends.delete(m.clientMsgId);
  render();
  flushOutbox();
}

// ------------------------------------------------------------ skeletons ---

function skeletonBubbles() {
  return [62, 40, 74, 52].map((w, i) => el("div", { class: `msg ${i % 2 ? "mine" : "theirs"} skeleton-msg` },
    el("div", { class: "bubble skeleton", style: `width:${w}vw;max-width:${w * 5}px` })));
}

function renderSkeletonList() {
  $("#chat-list").replaceChildren(...[0, 1, 2, 3].map(() => el("li", { class: "skeleton-item" },
    el("span", { class: "skeleton circle" }),
    el("span", { class: "skeleton-lines" }, el("span", { class: "skeleton line" }), el("span", { class: "skeleton line short" })))));
}

// ------------------------------------------------------ iPhone keyboard ---
// iOS Safari does not shrink the page when the keyboard opens, so the message
// box would hide behind it. visualViewport tells us the visible height; the app
// is sized to it, which keeps the composer just above the keyboard.
if (window.visualViewport) {
  const fitToVisibleArea = () => {
    document.documentElement.style.setProperty("--app-h", `${visualViewport.height}px`);
    if (visualViewport.offsetTop) window.scrollTo(0, 0);
  };
  visualViewport.addEventListener("resize", fitToVisibleArea);
  visualViewport.addEventListener("scroll", fitToVisibleArea);
  fitToVisibleArea();
}

/** Decrypt encrypted messages we have not decrypted yet, then re-render once. */
let decrypting = false;
async function decryptVisible(messages) {
  if (decrypting || !e2ee.available) return;
  const peer = state.peer;
  const secret = state.store.secrets[peer];
  if (!secret) return;
  const todo = messages.filter((m) => m.encrypted && !m.deleted && !state.plain.has(messageKey(m)));
  if (!todo.length) return;
  decrypting = true;
  try {
    const key = await e2ee.deriveKey(secret, state.me.username, peer);
    for (const m of todo) {
      try {
        state.plain.set(messageKey(m), await e2ee.decryptText(key, m.body));
      } catch {
        state.plain.set(messageKey(m), null); // wrong key or tampered
      }
    }
  } finally {
    decrypting = false;
  }
  scheduleRender();
}

function markActiveChatRead() {
  if (!state.peer || document.visibilityState !== "visible") return;
  const conv = state.store.conversation(state.me.username, state.peer);
  const maxId = conv.reduce((max, m) => (m.id > max ? m.id : max), 0);
  const before = state.store.unreadCount(state.me.username, state.peer);
  state.store.markRead(state.peer, maxId);
  if (before) renderChatList();
  scheduleReceipts();
}

// ------------------------------------------------------ jump to latest ---

function updateJumpButton() {
  const box = $("#messages");
  const away = box.scrollHeight - box.scrollTop - box.clientHeight > 300;
  if (!away) state.newBelow = 0;
  $("#jump").hidden = !away;
  $("#jump-count").hidden = !state.newBelow;
  $("#jump-count").textContent = state.newBelow;
}

$("#messages").addEventListener("scroll", updateJumpButton, { passive: true });
$("#jump").addEventListener("click", () => {
  state.newBelow = 0;
  scrollToBottom();
});

// --------------------------------------------------------- message menu ---

/** Long-press or right-click a bubble: it turns over and shows its raw frames. */
const inspector = new Inspector({
  box: $("#messages"),
  getMessage: (key) => state.store.get(key),
  getMode: () => state.transport.name,
  getMe: () => state.me.username,
});

let menuMessage = null;

function openMessageMenu(m, shownText, only = null) {
  closeSwipe(false);
  menuMessage = { m, text: shownText };
  const mine = m.from === state.me.username;
  const cancellable = mine && state.store.canCancel(m.clientMsgId);
  $("#menu-preview").replaceChildren(el("div", { class: `bubble ${mine ? "mine" : ""}`, dir: "auto", text: shownText }));
  const show = {
    copy: !m.deleted,
    info: !m.deleted,
    cancel: cancellable,
    // Delete for me: any message (a not-yet-sent one uses "Don't send" instead).
    "delete-me": !cancellable,
    // Delete for everyone: only my own messages the server has stored (they have an id).
    "delete-all": mine && Boolean(m.id) && !m.deleted && m.status !== "failed",
  };
  for (const [action, visible] of Object.entries(show)) {
    $(`#msg-menu [data-action="${action}"]`).hidden = !visible || (only !== null && !only.includes(action));
  }
  $('#msg-menu [data-action="packet"]').hidden = only !== null;
  $("#msg-menu").showModal();
}

$("#msg-menu").addEventListener("click", async (e) => {
  const action = e.target.closest("[data-action]")?.dataset.action;
  if (!action || !menuMessage) return;
  const { m, text } = menuMessage;
  $("#msg-menu").close();
  if (action === "copy") {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied");
    } catch {
      toast("Copy not allowed here");
    }
  } else if (action === "info") {
    showMessageInfo(m);
  } else if (action === "packet") {
    inspector.openKey(messageKey(m));
  } else if (action === "cancel") {
    // The connection may have come back while the menu was open.
    if (!state.store.canCancel(m.clientMsgId)) {
      toast("Too late, it is already on its way");
      return;
    }
    state.transport.cancel(m.clientMsgId);
    state.store.removeFromOutbox(m.clientMsgId);
    state.store.remove(messageKey(m));
    toast("Message won't be sent");
    render();
  } else if (action === "delete-me") {
    // Only this phone: the message stays on the server and on the other phone.
    if (m.status === "failed") state.store.removeFromOutbox(m.clientMsgId);
    state.store.hide(messageKey(m));
    toast("Deleted for you");
    render();
  } else if (action === "delete-all") {
    state.deleting.add(messageKey(m));
    if (!state.transport.deleteForEveryone(m)) {
      state.deleting.delete(messageKey(m));
      toast("No connection. Try again when you're back online.");
    }
  }
});

// ---------------------------------------------- swipe a message: info / delete / more

const messageSwipe = swipeable($("#messages"), {
  find(target) {
    const row = target.closest(".msg[data-key]");
    if (!row || row.classList.contains("inspecting") || !target.closest(".bubble")) return null;
    const m = state.store.get(row.dataset.key);
    if (!m) return null;
    const mine = m.from === state.me.username;
    const text = row.view?.text ?? m.body;
    row.querySelector(":scope > .swipe-actions")?.remove();
    const action = (cls, name, label, run) => el("button", { type: "button", class: cls, "aria-label": label, title: label,
      onclick: () => { closeSwipe(false); run(); } }, icon(name));
    const actions = el("div", { class: "swipe-actions", inert: true },
      m.deleted ? null : action("info", "info", "Message info", () => showMessageInfo(m)),
      action("delete", "trash", "Delete", () => openMessageMenu(m, text, ["delete-me", "delete-all", "cancel"])),
      action("more", "more", "More", () => openMessageMenu(m, text)));
    row.append(actions);
    // My bubbles (right side) slide left; theirs (left side) slide right: towards the empty side.
    return { row, mover: row, actions, dir: mine ? -1 : 1, width: actions.offsetWidth + 12 };
  },
});

/** The "Message info" sheet: the life of one message, step by step. */
function showMessageInfo(m) {
  const me = state.me.username;
  const mine = m.from === me;
  const peerName = state.users.get(mine ? m.to : m.from)?.display_name || (mine ? m.to : m.from);
  const s = mine ? deliveryState(m) : null;
  const at = (t) => (t ? `${dayLabel(t)}, ${formatTime(t)}` : null);
  const step = (done, iconName, title, detail) => el("li", { class: done ? "done" : "" },
    icon(iconName, "icon"), el("div", {}, el("strong", { text: title }), el("small", { text: detail || "-" })));

  const steps = mine ? [
    step(true, "send", "Written", at(m.sentAt)),
    step(Boolean(m.id), "check", "Sent", m.id ? at(m.serverTs) : "Waiting for a connection"),
    step(["delivered", "read"].includes(s), "checks", `Delivered to ${peerName}`,
      at(m.deliveredAt) || (["delivered", "read"].includes(s) ? "Yes" : "Not yet")),
    step(s === "read", "eye", `Read by ${peerName}`, at(m.readAt) || (s === "read" ? "Yes" : "Not yet")),
  ] : [
    step(true, "send", `Sent by ${peerName}`, at(m.sentAt)),
    step(true, "checks", "Received", at(m.receivedAt) || at(m.serverTs)),
  ];
  $("#info-timeline").replaceChildren(...steps);

  const wireBytes = new TextEncoder().encode(m.body).length;
  const rows = [
    ["Server message id", m.id ? `#${m.id}` : "not assigned yet"],
    ["Client message id", m.clientMsgId.slice(0, 8) + "…"],
    ["Protocol", m.via === "http" ? "HTTP POST + SSE" : "HSP/1.0 over WebSocket"],
    ["Server ACK", m.ackMs != null ? `after ${m.ackMs} ms` : mine ? "-" : "n/a"],
    ["Encryption", m.encrypted ? "AES-256-GCM (end-to-end)" : "TLS only (hop by hop)"],
    ["Body on the wire", formatBytes(wireBytes)],
  ];
  $("#info-grid").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })]));
  $("#msg-info").showModal();
}

function scrollToBottom(instant = false) {
  const box = $("#messages");
  requestAnimationFrame(() => box.scrollTo({ top: box.scrollHeight, behavior: instant ? "auto" : "smooth" }));
}

// ============================================================== composer ===

function autosize() {
  const input = $("#input");
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 140) + "px";
}

$("#input").addEventListener("input", () => {
  autosize();
  // Tell the other person I'm typing (throttled; never stored on the server).
  const now = Date.now();
  if (state.peer && $("#input").value.trim() && now - state.lastTypingSent > TYPING_SEND_MS) {
    state.lastTypingSent = now;
    state.transport.sendTyping(state.peer);
  }
});
$("#input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && settings.enterToSend) {
    e.preventDefault();
    sendCurrentText();
  }
});
$("#composer").addEventListener("submit", (e) => {
  e.preventDefault();
  sendCurrentText();
});
$("#search").addEventListener("input", renderChatList);

// ============================================================== settings ===

const AVATAR_CHOICES = [null, ...AVATAR_STYLES]; // null = automatic
let draftHue;

function renderSettings() {
  // profile
  if (draftHue === undefined) draftHue = state.me.avatar_hue ?? null;
  $("#profile-avatar").replaceChildren(avatar({ ...state.me, avatar_hue: draftHue, display_name: $("#profile-name").value || state.me.display_name }, "large"));
  $("#profile-username").textContent = `@${state.me.username}`;
  $("#hue-swatches").replaceChildren(...AVATAR_CHOICES.map((hue, i) => el("button", {
    type: "button",
    class: `swatch ${hue === draftHue ? "active" : ""}`,
    "aria-label": hue === null ? "Automatic avatar style" : `Avatar style ${i}`,
    onclick: () => { draftHue = hue; renderSettings(); updateSaveButton(); },
  }, avatar({ ...state.me, avatar_hue: hue }))));

  // connection
  document.querySelectorAll(".proto").forEach((b) => b.classList.toggle("active", b.dataset.proto === state.transport.name));
  $("#conn-detail").textContent = state.status === "online"
    ? `Connected to ${location.host} using ${MODE_TECH[state.transport.name]}${state.rtt !== null ? ` · round trip ${state.rtt.toFixed(0)} ms` : ""}`
    : `Not connected (${state.status})`;
  // Remote link: Compatibility (SSE) is buffered by the tunnel, so only Fast is offered.
  $('.proto[data-proto="http"]').disabled = REMOTE;
  if (REMOTE) $("#conn-detail").textContent += ". Compatibility mode only works on the same Wi-Fi.";
  $("#trust-row").hidden = REMOTE || location.protocol !== "https:";

  // preferences
  document.querySelectorAll("[data-pref]").forEach((input) => { input.checked = Boolean(settings[input.dataset.pref]); });
  document.querySelectorAll("[data-size]").forEach((b) => b.classList.toggle("active", b.dataset.size === settings.textSize));
  document.querySelectorAll("[data-theme-choice]").forEach((b) => b.classList.toggle("active", b.dataset.themeChoice === settings.theme));
  $("#wp-settings").replaceChildren(wallpaperPicker(settings.wallpaper, (id) => {
    settings.wallpaper = id;
    renderSettings();
    if (state.peer) renderPeerHeader();
  }));
  $("#intro-toggle").checked = !skipIntro();

  // install hint: iPhone/iPad in Safari, not already installed
  const ios = IS_IOS;
  const standalone = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  $("#install-section").hidden = !ios || standalone;

  // storage + about
  const cache = state.store.cacheInfo();
  $("#cache-info").textContent = `${cache.count} messages stored on this phone (${formatBytes(cache.bytes)}). They download again from the server.`;
  const about = [
    ["Version", `Handshake ${APP_VERSION}`],
    ["Server", REMOTE ? `${location.host} (remote, Cloudflare tunnel)` : location.host],
    ["Transport security", location.protocol === "https:" ? "TLS (HTTPS / WSS)" : "None (HTTP)"],
    ["Secret chats", e2ee.available ? "AES-256-GCM via Web Crypto" : "Unavailable (needs HTTPS)"],
    ["Running as", standalone ? "Installed app" : "Browser tab"],
  ];
  $("#about-grid").replaceChildren(...about.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })]));
}

function openSettings() {
  draftHue = undefined;
  $("#profile-name").value = state.me.display_name;
  renderSettings();
  updateSaveButton();
  $("#settings").showModal();
}

function updateSaveButton() {
  const name = $("#profile-name").value.trim();
  const changed = name !== state.me.display_name || draftHue !== (state.me.avatar_hue ?? null);
  $("#profile-save").disabled = !changed || !name;
}

$("#me-button").addEventListener("click", openSettings);

// ---------------------------------------------------------------- monitor ---

/** The dashboard in a frame over the chat: this page (and its connection) stays open. */
function openMonitor() {
  if ($("#settings").open) $("#settings").close();
  $("#monitor-frame").src = "/dashboard";
  $("#monitor").showModal();
}
$("#open-monitor").addEventListener("click", openMonitor);
$("#settings-monitor").addEventListener("click", (e) => { e.preventDefault(); openMonitor(); });
// Closed: unload the dashboard, so its live streams stop too.
$("#monitor").addEventListener("close", () => { $("#monitor-frame").src = "about:blank"; });
$("#conn").addEventListener("click", openSettings);
$("#profile-name").addEventListener("input", () => { updateSaveButton(); renderSettings(); });

$("#profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const { user } = await api.updateProfile($("#profile-name").value.trim(), draftHue);
    Object.assign(state.me, user);
    renderMe();
    updateSaveButton();
    $("#profile-error").textContent = "";
    toast("Profile updated");
  } catch (err) {
    $("#profile-error").textContent = err.message;
  }
});

/** The keyboard's return key: "send" when Enter sends, otherwise a normal new-line key. */
function updateEnterKey() {
  $("#input").enterKeyHint = settings.enterToSend ? "send" : "enter";
}
updateEnterKey();

document.querySelectorAll("[data-pref]").forEach((input) =>
  input.addEventListener("change", () => {
    settings[input.dataset.pref] = input.checked;
    if (input.dataset.pref === "enterToSend") updateEnterKey();
    if (input.dataset.pref === "readReceipts" && input.checked) scheduleReceipts();
  }));

document.querySelectorAll("[data-size]").forEach((button) =>
  button.addEventListener("click", () => {
    settings.textSize = button.dataset.size;
    applyAppearance();
    renderSettings();
  }));

// "Skip intro" on the landing page is remembered here (plain localStorage, see extras/landing.js).
function skipIntro() {
  try { return localStorage.getItem("hs:skipIntro") === "1"; } catch { return false; }
}
$("#intro-toggle").addEventListener("change", (e) => {
  try {
    if (e.target.checked) localStorage.removeItem("hs:skipIntro");
    else localStorage.setItem("hs:skipIntro", "1");
  } catch { /* storage blocked: nothing to remember */ }
});

$("#clear-cache").addEventListener("click", () => {
  // Proof that the server is the source of truth: wipe the local copy and
  // re-sync everything from message id 0.
  state.store.clearCache();
  state.plain.clear();
  state.shown = new Set();
  startTransport(state.transport.name);
  renderSettings();
  toast("Space freed, your chats are downloading again");
});

// Close a sheet with its X button, or by tapping the dimmed area OUTSIDE it.
// (A tap on empty space INSIDE the sheet also has the dialog as its target,
// so we check the tap position against the sheet's rectangle.)
document.querySelectorAll("dialog").forEach((dialog) => {
  dialog.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) return dialog.close();
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (outside) dialog.close();
  });
});

document.querySelectorAll(".proto").forEach((button) =>
  button.addEventListener("click", () => {
    const name = button.dataset.proto;
    if (name === state.transport.name) return;
    settings.protocol = name;
    startTransport(name);
    renderSettings();
    toast(`Switched to ${MODE_NAME[name]} mode`);
  }));

document.querySelectorAll("[data-theme-choice]").forEach((button) =>
  button.addEventListener("click", () => {
    settings.theme = button.dataset.themeChoice;
    applyAppearance();
    renderSettings();
  }));

/** Theme and text size are attributes on <html>; tokens.css and style.css do the rest. */
function applyAppearance() {
  const root = document.documentElement;
  if (settings.theme === "auto") delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
  root.dataset.textSize = settings.textSize;
  // The phone's status bar gets the colour of the page.
  $('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--bg").trim();
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyAppearance);

$("#ping-run").addEventListener("click", async () => {
  const button = $("#ping-run");
  const bars = $("#ping-bars");
  button.disabled = true;
  bars.replaceChildren();
  const results = [];
  for (let i = 0; i < 20; i++) {
    try {
      results.push(await state.transport.ping());
    } catch {
      results.push(null); // lost / timed out
    }
    const ok = results.filter((r) => r !== null);
    const max = Math.max(...ok, 1);
    bars.replaceChildren(...results.map((r) =>
      el("span", { class: r === null ? "lost" : "", style: `height:${r === null ? 100 : Math.max(8, (r / max) * 100)}%`, title: r === null ? "lost" : `${r.toFixed(1)} ms` })));
    if (ok.length) {
      const avg = ok.reduce((a, b) => a + b, 0) / ok.length;
      let jitter = 0;
      for (let j = 1; j < ok.length; j++) jitter += Math.abs(ok[j] - ok[j - 1]);
      jitter = ok.length > 1 ? jitter / (ok.length - 1) : 0;
      $("#ps-avg").textContent = `${avg.toFixed(1)} ms`;
      $("#ps-min").textContent = `${Math.min(...ok).toFixed(1)} ms`;
      $("#ps-max").textContent = `${Math.max(...ok).toFixed(1)} ms`;
      $("#ps-jit").textContent = `${jitter.toFixed(1)} ms`;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const lost = results.filter((r) => r === null).length;
  if (lost) toast(`${lost} of 20 checks got no answer`);
  button.disabled = false;
});

$("#logout").addEventListener("click", async () => {
  state.transport.stop();
  try { await api.logout(); } catch { /* ignore */ }
  rememberSession(false);
  state.store.clear();
  location.reload();
});

// ======================================================= encryption UI ===

$("#lock-btn").addEventListener("click", () => {
  const peer = state.peer;
  const user = state.users.get(peer);
  $("#secret-peer").textContent = user ? user.display_name : peer;
  $("#secret-input").value = state.store.secrets[peer] || "";
  $("#secret-remove").hidden = !state.store.secrets[peer];
  $("#secret-error").textContent = "";
  updateSafetyCode();
  $("#secret-dialog").showModal();
});

let safetyTimer;
async function updateSafetyCode() {
  const secret = $("#secret-input").value;
  $("#safety-code").textContent = secret.length >= 4
    ? await e2ee.safetyCode(secret, state.me.username, state.peer)
    : "---- ---- ----";
}
$("#secret-input").addEventListener("input", () => {
  clearTimeout(safetyTimer);
  safetyTimer = setTimeout(updateSafetyCode, 150);
});

function forgetFailedDecryptions() {
  for (const [key, value] of state.plain) if (value === null) state.plain.delete(key);
}

$("#secret-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const secret = $("#secret-input").value;
  if (secret.length < 4) {
    $("#secret-error").textContent = "Use at least 4 characters";
    return;
  }
  $("#secret-error").textContent = "";
  state.store.setSecret(state.peer, secret);
  forgetFailedDecryptions();
  $("#secret-dialog").close();
  toast("Secret chat is on");
  render();
});

$("#secret-remove").addEventListener("click", () => {
  state.store.setSecret(state.peer, null);
  $("#secret-dialog").close();
  toast("Secret chat is off for new messages");
  render();
});

// ================================================================= toast ===

let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}
