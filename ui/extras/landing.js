/*
 * Landing page ("/"): the opening animation, the live numbers, the 3D phone
 * that follows the pointer, and the zoom into the app when its icon is pressed.
 *
 * Everything shown is LIVE, from the same server the chat uses:
 *   /api/metrics          every 2 s: phones connected, round-trip times
 *   /api/metrics/packets  each message as it happens (sender, recipient,
 *                         protocol, size; never the text)
 *   localStorage          the unread count of whoever is signed in on this device
 *
 * Motion uses only transform and opacity. With "reduce motion" switched on,
 * nothing sways or zooms: the page fades into the app instead.
 */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const stage = $("#landing");
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const desk = matchMedia("(min-width: 900px)");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* blocked: fine */ } },
};

// ------------------------------------------------------------- wallpaper ---
// The one chosen in the app's Settings (dark ones only: the text here is white).
let wallpaper = "ember";
try {
  const chosen = JSON.parse(store.get("hs:wallpaper") || '"auto"');
  if (["carbon", "signal", "circuit", "night"].includes(chosen)) wallpaper = chosen;
} catch { /* keep Ember */ }
stage.style.setProperty("--wp", `var(--wp-${wallpaper})`);

// ------------------------------------------------------------ home screen ---
const tiles = (n, from = 0) => Array.from({ length: n }, (_, i) => `<span class="tile t${((i + from) % 3) + 1}" aria-hidden="true"></span>`).join("");
const ICON = `<a class="app-icon" href="/app" data-enter aria-label="Open Handshake">
  <span class="glyph"><img src="img/logo.png" alt="" width="50" height="50" style="width:100%;height:100%;border-radius:inherit"></span>
  <span class="badge" data-badge hidden></span>Handshake</a>`;
const LOCK = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#120d09" stroke-width="2.4"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>`;

for (const home of $$("[data-home]")) {
  const big = home.hasAttribute("data-big"); // the phone layout: the page itself is the home screen
  home.innerHTML = `
    ${big ? `<div class="top"><span class="wordmark"><img src="img/lockup.png" alt="Handshake" width="124" height="22"></span><a class="open" href="/app" data-skip>Skip intro</a></div>`
          : `<div class="statusbar"><span class="num" data-clock></span><svg viewBox="0 0 64 12" fill="#fff" aria-hidden="true"><rect x="0" y="7" width="3" height="5" rx="1"/><rect x="5" y="5" width="3" height="7" rx="1"/><rect x="10" y="3" width="3" height="9" rx="1"/><rect x="15" y="1" width="3" height="11" rx="1"/><rect x="38" y="1" width="22" height="10" rx="3" fill="none" stroke="#fff"/><rect x="40" y="3" width="15" height="6" rx="1.5"/><rect x="61" y="4" width="2" height="4" rx="1"/></svg></div>`}
    <div class="clock"><b class="num" data-clock></b><span data-date></span></div>
    <div class="note" data-note><span class="ic">${LOCK}</span><b data-note-title>Waiting for the first message</b><span class="tk" data-note-mark></span><span data-note-text>It appears here the moment it crosses the server</span></div>
    <div class="grid">${tiles(4)}${ICON}${tiles(3, 1)}</div>
    ${big ? `<div class="strip"><div><b class="num hot" data-phones>--</b><small>phones now</small></div><div><b class="num" data-rtt>--</b><small>ms round trip</small></div>
      <div class="events"><span class="last" data-last="0">waiting for messages…</span><span class="last" data-last="1"></span></div></div>` : ""}
    <div class="dock">${tiles(4, 2)}</div><div class="homebar" aria-hidden="true"></div>`;
}

function tickClock() {
  const now = new Date();
  for (const c of $$("[data-clock]")) c.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  for (const d of $$("[data-date]")) d.textContent = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}
tickClock();
setInterval(tickClock, 10000);

/** Unread messages of whoever is signed in on this device (the app keeps them in localStorage). */
function unreadCount() {
  let count = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const match = /^hs:(.+):messages$/.exec(localStorage.key(i));
      if (!match) continue;
      const me = match[1];
      const lastRead = JSON.parse(localStorage.getItem(`hs:${me}:lastRead`) || "{}");
      for (const m of JSON.parse(localStorage.getItem(localStorage.key(i)) || "[]")) {
        if (m.to === me && m.from !== me && m.id > (lastRead[m.from] || 0)) count++;
      }
    }
  } catch { /* storage blocked or old data: no badge */ }
  return count;
}
for (const badge of $$("[data-badge]")) {
  const n = unreadCount();
  badge.hidden = !n;
  badge.textContent = n > 99 ? "99+" : String(n);
  badge.closest("a").setAttribute("aria-label", n ? `Open Handshake, ${n} unread` : "Open Handshake");
}

// ------------------------------------------------------------ live numbers ---
const dial = $("#dial");
const TICKS = 60;
const RTT_FULL_MS = 20; // a full ring = 20 ms
if (dial) {
  const ns = "http://www.w3.org/2000/svg";
  for (const layer of ["base", "lit"]) {
    for (let i = 0; i < TICKS; i++) {
      const a = (i / TICKS) * 2 * Math.PI - Math.PI / 2;
      const long = i % 5 === 0;
      const line = document.createElementNS(ns, "line");
      const [r1, r2] = [long ? 64 : 68, 78];
      line.setAttribute("x1", (Math.cos(a) * r1).toFixed(1)); line.setAttribute("y1", (Math.sin(a) * r1).toFixed(1));
      line.setAttribute("x2", (Math.cos(a) * r2).toFixed(1)); line.setAttribute("y2", (Math.sin(a) * r2).toFixed(1));
      line.setAttribute("stroke", layer === "lit" ? "#ffffff" : "rgba(255,255,255,.16)");
      line.setAttribute("stroke-width", long ? 2 : 1.4); line.setAttribute("stroke-linecap", "round");
      if (layer === "lit") { line.style.opacity = 0; line.dataset.tick = i; }
      dial.append(line);
    }
  }
  const ring = document.createElementNS(ns, "circle");
  ring.setAttribute("r", 56); ring.setAttribute("fill", "none"); ring.setAttribute("stroke", "rgba(255,255,255,.25)");
  dial.append(ring);
}

function showMetrics(s) {
  const phones = s.connections.total;
  const rtts = s.connection_list.map((c) => c.rtt_ms).filter((v) => v !== null && v !== undefined).map(Number);
  const rtt = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : null;
  $("#phones").textContent = String(phones).padStart(2, "0");
  $("#phones-label").textContent = phones === 1 ? "phone connected now" : "phones connected now";
  for (const p of $$("[data-phones]")) p.textContent = String(phones).padStart(2, "0");
  for (const r of $$("[data-rtt]")) r.textContent = rtt === null ? "--" : rtt.toFixed(1);
  $("#rtt").textContent = rtt === null ? "--" : rtt.toFixed(1);
  $("#dial-box").setAttribute("aria-label", rtt === null ? "Average round trip: no phone has measured one yet" : `Average round trip ${rtt.toFixed(1)} milliseconds`);
  const lit = rtt === null ? 0 : Math.max(1, Math.min(TICKS, Math.round((rtt / RTT_FULL_MS) * TICKS)));
  for (const t of $$("[data-tick]", dial)) t.style.opacity = Number(t.dataset.tick) < lit ? 1 : 0;
}

async function poll() {
  if (document.hidden) return;
  try {
    const res = await fetch("/api/metrics", { cache: "no-store" });
    showMetrics(await res.json());
    $("#live").textContent = "live · /api/metrics";
    $("#live").classList.add("on");
  } catch {
    $("#live").textContent = "server not reachable";
    $("#live").classList.remove("on");
  }
}
poll();
setInterval(poll, 2000);

// ---------------------------------------------------------- live events ---
const lines = [];
const size = (b) => (b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`);

function describe(e) {
  const proto = e.kind === "receipt" ? "receipt" : e.protocol === "http" ? "HTTP" : "HSP";
  const mark = e.kind === "receipt" ? "✓✓" : e.kind === "duplicate" ? "sent again" : "✓";
  return { who: `${e.from} → ${e.to}`, proto, size: e.kind === "receipt" ? "" : size(e.bytes), mark };
}

function addEvent(e) {
  const d = describe(e);
  lines.unshift(d);
  lines.length = Math.min(lines.length, 4);
  $("#ticker").replaceChildren(...lines.map((l) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${escape(l.who)} · <${l.proto === "HTTP" ? 'span class="h"' : "b"}>${l.proto}</${l.proto === "HTTP" ? "span" : "b"}>${l.size ? ` · ${l.size}` : ""}</span><span>${l.mark}</span>`;
    return li;
  }));
  for (const [i, el] of $$("[data-last]").entries()) {
    const l = lines[Number(el.dataset.last)];
    el.textContent = l ? `${l.who} · ${l.proto}${l.size ? ` · ${l.size}` : ""} ${l.mark}` : "";
    if (i === 0 && !l) el.textContent = "waiting for messages…";
  }
  if (e.kind === "message") {
    for (const note of $$("[data-note]")) {
      $("[data-note-title]", note).textContent = d.who;
      $("[data-note-text]", note).textContent = `${d.size} over ${d.proto}, stored and ACKed`;
      $("[data-note-mark]", note).textContent = "✓";
      note.classList.remove("flash"); void note.offsetWidth; note.classList.add("flash");
    }
  }
}
const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
$("#ticker").innerHTML = `<li class="empty">waiting for the first message…</li>`;
const feed = new EventSource("/api/metrics/packets");
feed.onmessage = (m) => addEvent(JSON.parse(m.data));
feed.onerror = () => { if (feed.readyState === EventSource.CLOSED) feed.close(); }; // older server without the feed

// ------------------------------------------------------ "how it works" card ---
const SLIDES = [
  ["Protocol 1 · HSP/1.0", "Our own text protocol inside one WebSocket. Every message gets its own ACK.",
    `<svg width="200" height="100" viewBox="0 0 200 100" font-family="Chivo Mono, monospace" font-size="10"><text x="10" y="18" fill="#f5f5f5" font-weight="600">HSP/1.0 SEND</text><text x="10" y="34" fill="#8e8e93">to: bob</text><text x="10" y="50" fill="#8e8e93">content-length: 44</text><path d="M14 76h122" stroke="rgba(255,255,255,.25)"/><circle class="pkt" cx="20" cy="76" r="5" fill="#ffffff"/><circle class="ack" cx="20" cy="76" r="3.5" fill="#8e8e93"/><rect x="146" y="64" width="40" height="24" rx="4" fill="none" stroke="#8e8e93"/><text x="151" y="80" fill="#8e8e93">srv</text></svg>`],
  ["Protocol 2 · HTTP + SSE", "Sending is a POST (its answer is the ACK); receiving is one long event stream.",
    `<svg width="200" height="100" viewBox="0 0 200 100" font-family="Chivo Mono, monospace" font-size="10"><rect x="80" y="6" width="40" height="22" rx="4" fill="none" stroke="#8e8e93"/><text x="85" y="21" fill="#8e8e93">srv</text><path d="M70 92V34" stroke="rgba(255,255,255,.25)"/><circle class="up" cx="70" cy="92" r="4.5" fill="#ffffff"/><text x="20" y="72" fill="#8e8e93">POST</text><path d="M130 34v58" stroke="#4fb6c9" stroke-dasharray="4 5"/><g class="down"><circle cx="130" cy="50" r="3" fill="#4fb6c9"/><circle cx="130" cy="68" r="3" fill="#4fb6c9"/><circle cx="130" cy="86" r="3" fill="#4fb6c9"/></g><text x="140" y="72" fill="#8e8e93">SSE</text></svg>`],
  ["Extra 1 · Accounts + SQLite", "Passwords hashed with PBKDF2. Every message is in the database before its ACK.",
    `<svg width="200" height="100" viewBox="0 0 200 100" font-family="Chivo Mono, monospace" font-size="10"><rect x="24" y="10" width="152" height="80" rx="6" fill="none" stroke="rgba(255,255,255,.25)"/><text x="34" y="28" fill="#8e8e93">id  from   to</text><text x="34" y="46" fill="#8e8e93">41  alice  bob</text><text x="34" y="62" fill="#8e8e93">42  bob    alice</text><text class="row-new" x="34" y="78" fill="#ffffff">43  alice  bob  ✓</text></svg>`],
  ["Extra 2 · Secret chats", "AES-256-GCM in the browser. The server stores and forwards only ciphertext.",
    `<svg width="200" height="100" viewBox="0 0 200 100" font-family="Chivo Mono, monospace" font-size="12"><text class="plain" x="100" y="46" text-anchor="middle" fill="#f5f5f5">meet at the lab</text><text class="cipher" x="100" y="46" text-anchor="middle" fill="#ffffff">q8Zt1vK0+e3Lw2Q=</text><text x="100" y="74" text-anchor="middle" fill="#8e8e93" font-size="10">AES-256-GCM</text></svg>`],
];
let slide = 0;
$("#slides").innerHTML = SLIDES.map(([title, text, art], i) => `<div class="slide" role="group" aria-roledescription="slide" aria-label="${i + 1} of 4"><div class="art" aria-hidden="true">${art}</div><h3>${title}</h3><p>${text}</p></div>`).join("");
function showSlide(i) {
  slide = (i + SLIDES.length) % SLIDES.length;
  $$(".slide").forEach((s, j) => { s.classList.toggle("on", j === slide); s.inert = j !== slide; });
  $$("#pips i").forEach((p, j) => p.classList.toggle("on", j === slide));
  $("#slide-count").textContent = `[0${slide + 1} / 04]`;
}
showSlide(0);
$("#prev").addEventListener("click", () => showSlide(slide - 1));
$("#next").addEventListener("click", () => showSlide(slide + 1));
$$("[data-slide]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); showSlide(Number(a.dataset.slide)); $("#next").focus(); }));
let paused = false;
$("#how").addEventListener("pointerenter", () => { paused = true; });
$("#how").addEventListener("pointerleave", () => { paused = false; });
$("#how").addEventListener("focusin", () => { paused = true; });
$("#how").addEventListener("focusout", () => { paused = false; });
setInterval(() => { if (!paused && !calm.matches && !document.hidden) showSlide(slide + 1); }, 6000);

// ---------------------------------------- the phone: pointer tilt + hairlines ---
const tilt = $("#tilt");
const pointer = { x: 0, y: 0 };   // where the pointer is: -1 ... 1
const tilted = { x: 0, y: 0 };    // follows it smoothly
let entering = false;

stage.addEventListener("pointermove", (e) => {
  const r = stage.getBoundingClientRect();
  pointer.x = ((e.clientX - r.left) / r.width - 0.5) * 2;
  pointer.y = ((e.clientY - r.top) / r.height - 0.5) * 2;
}, { passive: true });
stage.addEventListener("pointerleave", () => { pointer.x = 0; pointer.y = 0; });
// Tilting a tablet does the same, where the browser allows it without asking.
if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission !== "function") {
  addEventListener("deviceorientation", (e) => {
    if (e.gamma === null) return;
    pointer.x = Math.max(-1, Math.min(1, e.gamma / 30));
    pointer.y = Math.max(-1, Math.min(1, (e.beta - 45) / 30));
  }, { passive: true });
}

const spots = $$("[data-spot]");
const hairs = $$("[data-line]");
const labels = $$("[data-callout]");

function frame() {
  if (desk.matches && !document.hidden && !entering) {
    if (!calm.matches) {
      tilted.x += (pointer.x - tilted.x) * 0.06;
      tilted.y += (pointer.y - tilted.y) * 0.06;
      tilt.style.transform = `rotateX(${(-tilted.y * 6).toFixed(2)}deg) rotateY(${(tilted.x * 9).toFixed(2)}deg)`;
    }
    // Read every position first, then write: one layout per frame, not six.
    const s = stage.getBoundingClientRect();
    const read = spots.map((spot, i) => [spot.getBoundingClientRect(), labels[i].getBoundingClientRect()]);
    read.forEach(([d, l], i) => {
      const dx = d.left + d.width / 2 - s.left, dy = d.top + d.height / 2 - s.top;
      const ax = (l.left > d.left ? l.left : l.right) - s.left, ay = l.bottom - s.top;
      const length = Math.hypot(dx - ax, dy - ay);
      hairs[i].style.transform = `translate(${ax}px, ${ay}px) rotate(${Math.atan2(dy - ay, dx - ax)}rad) scaleX(${(length / 100).toFixed(3)})`;
    });
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// --------------------------------------------------------- light dust ---
const dust = $("#dust");
if (dust && !calm.matches) {
  const ctx = dust.getContext("2d");
  const motes = Array.from({ length: 46 }, () => ({ x: Math.random(), y: Math.random(), r: 0.5 + Math.random() * 1.3, v: 0.00012 + Math.random() * 0.00025, a: 0.12 + Math.random() * 0.3 }));
  let last = 0;
  const resize = () => { dust.width = dust.clientWidth; dust.height = dust.clientHeight; };
  addEventListener("resize", resize);
  resize();
  (function draw(t) {
    requestAnimationFrame(draw);
    if (document.hidden || !desk.matches || entering || t - last < 33) return; // 30 fps is plenty for dust
    const dt = Math.min(64, t - last); last = t;
    ctx.clearRect(0, 0, dust.width, dust.height);
    for (const m of motes) {
      m.y -= m.v * dt; m.x += Math.sin((t / 4000) + m.r * 9) * 0.00005 * dt;
      if (m.y < -0.02) { m.y = 1.02; m.x = Math.random(); }
      ctx.globalAlpha = m.a;
      ctx.fillStyle = "#8e8e93";
      ctx.beginPath(); ctx.arc(m.x * dust.width, m.y * dust.height, m.r, 0, 6.283); ctx.fill();
    }
  })(0);
}

// ------------------------------------------------------- opening animation ---
const fontsReady = document.fonts ? Promise.race([document.fonts.ready, wait(500)]) : Promise.resolve();
fontsReady.then(() => requestAnimationFrame(() => requestAnimationFrame(() => stage.classList.add("ready"))));

// ------------------------------------------------- entry into the app ---
const veil = document.createElement("div");
veil.className = "veil";
document.body.append(veil);

/** Position of an element inside `ancestor`, before any 3D turning. */
function offsetIn(node, ancestor) {
  let x = 0, y = 0;
  while (node && node !== ancestor) { x += node.offsetLeft; y += node.offsetTop; node = node.offsetParent; }
  return { x, y };
}

/** The icon grows to fill the screen it is on (like opening an app on a phone). */
function growIcon(icon, container, fixed) {
  const glyph = $(".glyph", icon);
  const box = fixed ? glyph.getBoundingClientRect() : { ...offsetIn(glyph, container), width: glyph.offsetWidth, height: glyph.offsetHeight };
  const x = fixed ? box.left : box.x, y = fixed ? box.top : box.y;
  const W = fixed ? innerWidth : container.clientWidth, H = fixed ? innerHeight : container.clientHeight;
  const grow = document.createElement("div");
  grow.className = "expander";
  Object.assign(grow.style, { left: `${x}px`, top: `${y}px`, width: `${box.width}px`, height: `${box.height}px` });
  (fixed ? document.body : container).append(grow);
  void grow.offsetWidth; // start from the icon's own size
  grow.style.transform = `translate(${-x}px, ${-y}px) scale(${W / box.width}, ${H / box.height})`;
  grow.style.borderRadius = "2px";
  grow.classList.add("grow");
  return grow;
}

async function enter(event, icon) {
  event.preventDefault();
  if (entering) return;
  entering = true;
  const go = () => { location.href = "/app"; };
  if (calm.matches) { veil.classList.add("on"); await wait(150); return go(); }

  stage.classList.add("entering");
  icon.classList.add("pressed");
  await wait(90);
  icon.classList.remove("pressed");

  if (!desk.matches) {                 // phone: the icon expands into the app
    growIcon(icon, null, true);
    await wait(400);
    return go();
  }

  // desktop: the icon grows inside the 3D phone while the phone turns to face you ...
  const screen = $("#screen");
  growIcon(icon, screen, false);
  stage.classList.add("front", "zooming");
  $("#phone").style.transitionDuration = ".34s";
  tilt.style.transform = "none";
  await wait(350);
  // ... then the phone zooms until its screen fills the window.
  const r = screen.getBoundingClientRect();
  const t = tilt.getBoundingClientRect();
  const scale = Math.max(innerWidth / r.width, innerHeight / r.height) * 1.04;
  tilt.style.transformOrigin = `${r.left + r.width / 2 - t.left}px ${r.top + r.height / 2 - t.top}px`;
  tilt.style.transform = `translate(${innerWidth / 2 - (r.left + r.width / 2)}px, ${innerHeight / 2 - (r.top + r.height / 2)}px) scale(${scale})`;
  await wait(400);
  veil.classList.add("on");
  await wait(90);
  go();
}

for (const link of $$("[data-enter]")) {
  link.addEventListener("click", (e) => enter(e, link.classList.contains("app-icon") ? link : $(".hero .app-icon")));
}
for (const skip of $$("[data-skip]")) {
  skip.addEventListener("click", () => store.set("hs:skipIntro", "1")); // remembered; "/?intro" shows this page again
}

// Coming back with the browser's Back button: undo the zoom.
addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  entering = false;
  stage.classList.remove("entering", "front", "zooming");
  $("#phone").style.transitionDuration = "";
  tilt.style.transform = ""; tilt.style.transformOrigin = "";
  $$(".expander").forEach((x) => x.remove());
  veil.classList.remove("on");
});
