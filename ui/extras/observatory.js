/*
 * Network Observatory: the live picture on /dashboard.
 *
 *   observatory.js (this)   WHAT to show: sockets, packets in flight, labels
 *   observatory-3d.js       draws it with three.js (WebGL)
 *   observatory-2d.js       draws the same thing on a flat canvas, when the
 *                           device has no WebGL (or with /dashboard?2d)
 *
 * The server is the node in the middle. Every open socket is a node around it:
 * one node = one TCP connection = one 4-tuple. Every message event from
 * /api/metrics/packets becomes moving packets. The events are real; only the
 * travel time is stretched, because a real one takes a few milliseconds.
 */

import { el } from "../required/utils.js";
import { create2d } from "./observatory-2d.js";

const LEG_MS = 750;        // how long one packet needs for one line
const SMALL = 0.5;         // ACKs and receipts are smaller packets
const MAX_FLIGHTS = 300;   // a message flood must not slow the page down

export const calm = matchMedia("(prefers-reduced-motion: reduce)");

/** Colours of the current theme (tokens.css). */
function themeColors() {
  const css = getComputedStyle(document.documentElement);
  const get = (name) => css.getPropertyValue(name).trim();
  return { bg: get("--bg"), text: get("--text"), muted: get("--muted"), hsp: get("--hsp"), http: get("--http") };
}

/** The dashboard says "sse" for the HTTP protocol's socket. Solid line = HSP, dashed = HTTP. */
export const isHttp = (socket) => socket.protocol === "sse";

export async function createObservatory(stage) {
  const sockets = new Map();   // connection id -> { id, username, client, protocol, angle }
  let flights = [];            // { socket, inward, size, start }
  let stored = 0;              // time of the last message that nobody was online to receive
  const labels = stage.querySelector(".obs-labels");
  const canvasBox = stage.querySelector(".obs-canvas");

  // ---- sockets ---------------------------------------------------------

  /** Called once per second with the server's list of open connections. */
  function setSockets(connections) {
    const list = [...connections].sort((a, b) => a.id - b.id); // a stable order, oldest first
    const ids = list.map((c) => c.id).join();
    if (ids === [...sockets.keys()].join()) return; // nobody joined or left
    sockets.clear();
    list.forEach((c, i) => sockets.set(c.id, { ...c, angle: (i / list.length) * 2 * Math.PI - Math.PI / 2 + 0.4 }));
    flights = flights.filter((f) => sockets.has(f.socket.id));
    labels.replaceChildren(...list.map((c) => el("div", { class: `obs-label ${isHttp(c) ? "http" : ""}`, dataset: { id: c.id } },
      el("strong", { text: c.username, dir: "auto" }),
      el("span", { text: c.client }),
      el("small", { text: isHttp(c) ? "HTTP" : "HSP/1.0" }))));
    renderer.build([...sockets.values()]);
  }

  // ---- packets ---------------------------------------------------------

  function fly(socket, inward, size, delay = 0) {
    if (flights.length < MAX_FLIGHTS) flights.push({ socket, inward, size, start: performance.now() + delay });
  }

  /** The socket a message most likely came from: same user, same protocol, newest. */
  function sourceOf(username, protocol) {
    const own = [...sockets.values()].filter((s) => s.username === username);
    const wanted = own.filter((s) => protocol === null || isHttp(s) === (protocol === "http"));
    return (wanted.length ? wanted : own).at(-1);
  }

  /** One event from the feed: { kind, from, to, protocol, id, bytes }. */
  function packet(event) {
    const source = sourceOf(event.from, event.protocol);
    const receivers = [...sockets.values()].filter((s) => s.username === event.to);
    if (event.kind === "receipt") {             // "delivered"/"read": reader -> server -> sender
      if (source) fly(source, true, SMALL);
      receivers.forEach((s) => fly(s, false, SMALL, LEG_MS));
      return;
    }
    const size = 1 + Math.min(0.6, event.bytes / 3000); // bigger messages are drawn a little bigger
    if (source) {
      fly(source, true, size);                  // SEND / POST
      fly(source, false, SMALL, LEG_MS);        // ACK (sent after the database commit)
    }
    if (event.kind === "duplicate") return;     // a retransmission: ACKed again, not delivered again
    receivers.forEach((s) => fly(s, false, size, LEG_MS));
    if (!receivers.length) stored = performance.now() + LEG_MS; // offline: it waits in the database
  }

  /** Packets that are on a line right now, with their position t (0 = server end, 1 = socket end). */
  function visible(now) {
    flights = flights.filter((f) => now - f.start < LEG_MS);
    return flights.filter((f) => now >= f.start).map((f) => {
      const u = (now - f.start) / LEG_MS;
      const eased = calm.matches ? 0.5 : u * u * (3 - 2 * u); // less motion: a still dot on the line
      return { socket: f.socket, size: f.size, t: f.inward ? 1 - eased : eased };
    });
  }

  // ---- drawing loop ----------------------------------------------------

  async function makeRenderer() {
    if (!new URLSearchParams(location.search).has("2d")) {
      try {
        const { create3d } = await import("./observatory-3d.js"); // loads three.js only here
        return await create3d(canvasBox, themeColors(), () => switchTo2d());
      } catch (err) {
        console.info("Observatory: no WebGL, using the 2D drawing.", err.message);
      }
    }
    return create2d(canvasBox, themeColors());
  }

  function switchTo2d() { // the graphics driver gave up (e.g. low memory on a phone)
    renderer.dispose();
    renderer = create2d(canvasBox, themeColors());
    renderer.build([...sockets.values()]);
  }

  let renderer = await makeRenderer();
  stage.dataset.renderer = renderer.name;

  function frame(now) {
    renderer.draw(visible(now), now, now - stored < 900 && now >= stored);
    for (const label of labels.children) {
      const socket = sockets.get(Number(label.dataset.id));
      if (!socket) continue;
      const p = renderer.project(socket);
      // Labels sit on the outer side of their node and never leave the stage.
      const x = Math.max(label.offsetWidth / 2 + 6, Math.min(canvasBox.clientWidth - label.offsetWidth / 2 - 6, p.x));
      const wanted = p.above ? p.y - label.offsetHeight - 16 : p.y + 16;
      const y = Math.max(4, Math.min(canvasBox.clientHeight - label.offsetHeight - 4, wanted));
      label.style.transform = `translate(${x}px, ${y}px) translateX(-50%)`;
    }
    if (onScreen) requestAnimationFrame(frame);
  }

  // Nothing is drawn while the picture is scrolled away (saves battery).
  let onScreen = false;
  new IntersectionObserver(([entry]) => {
    const start = entry.isIntersecting && !onScreen;
    onScreen = entry.isIntersecting;
    if (start) requestAnimationFrame(frame);
  }).observe(stage);

  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    renderer.setColors(themeColors());
    renderer.build([...sockets.values()]);
  });

  return { setSockets, packet };
}
