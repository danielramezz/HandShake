/*
 * Transmission effects: what the network is doing, shown on the message itself.
 *
 *   outgoing(row, protocol)   the message was handed to the network  -> a packet leaves
 *   acknowledged(row)         the server's ACK arrived               -> a small packet returns
 *   retransmitted(row, ...)   it had to be sent again                -> one orange pulse
 *   scramble(textEl, base64)  secret chat: plain -> ciphertext -> plain
 *
 * Every effect is started by a REAL event from the transport (app.js calls
 * these), never by a timer that only pretends. The drawing itself is CSS
 * (style.css, "transmission effects"); here we only add and remove classes.
 * Users who asked their phone for less motion see the final state at once.
 */

const calm = matchMedia("(prefers-reduced-motion: reduce)");

/** Remove and re-add a class, so its CSS animation starts from the beginning. */
function restart(node, cls) {
  node.classList.remove(cls);
  void node.offsetWidth; // makes the browser notice the removal
  node.classList.add(cls);
}

/** The line under a message (created the first time it is needed). */
function traceOf(row, protocol) {
  let trace = row.querySelector(".trace");
  if (!trace) {
    trace = document.createElement("span");
    trace.append(document.createElement("i")); // the moving packet
    row.append(trace);
  }
  if (protocol) trace.className = `trace ${protocol}`; // ws = solid, http = dashed
  return trace;
}

/** A packet leaves along the line. The line stays open until the ACK. */
export function outgoing(row, protocol) {
  const trace = traceOf(row, protocol);
  trace.classList.add("open");
  restart(trace, "out");
}

/** The ACK comes back along the line, then the line closes. */
export function acknowledged(row) {
  const trace = row.querySelector(".trace");
  if (!trace) return;
  trace.classList.remove("out");
  restart(trace, "back");
  setTimeout(() => trace.remove(), calm.matches ? 0 : 900);
  setTimeout(() => trace.classList.remove("open"), calm.matches ? 0 : 380);
}

/** The same message goes out again: pulse the bubble, send another packet. */
export function retransmitted(row, protocol) {
  restart(row, "again");
  outgoing(row, protocol);
}

/**
 * Secret chat: the text turns into its own ciphertext and back, left to right.
 * `base64` is the real encrypted body that goes on the wire.
 */
export function scramble(textEl, base64) {
  if (calm.matches) return;
  const plain = textEl.textContent;
  const HALF_MS = 300;                               // plain -> cipher, then cipher -> plain
  const cipher = base64.slice(0, plain.length);      // same length, so the bubble keeps its size
  const start = performance.now();
  // Lock the size: base64 letters have other widths than the real text.
  const { width, height } = textEl.getBoundingClientRect();
  Object.assign(textEl.style, { width: `${width}px`, height: `${height}px`, flex: "none" });
  textEl.classList.add("scrambling");
  textEl.dataset.busy = "1";                         // tells app.js not to touch the text now

  function frame(now) {
    const t = now - start;
    if (t >= 2 * HALF_MS || !textEl.isConnected) {
      textEl.textContent = plain;
      textEl.classList.remove("scrambling");
      textEl.removeAttribute("style");
      delete textEl.dataset.busy;
      return;
    }
    const n = Math.floor(((t % HALF_MS) / HALF_MS) * plain.length);
    textEl.textContent = t < HALF_MS
      ? cipher.slice(0, n) + plain.slice(n)
      : plain.slice(0, n) + cipher.slice(n);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
