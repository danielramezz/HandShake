/*
 * Swipe to reveal actions (extra), like the phone apps people know.
 *
 * Drag a row sideways and its action buttons appear; let go past about half
 * the buttons' width and the row stays open, otherwise it springs back.
 * Only one row is open at a time; a tap anywhere else, scrolling, or Esc closes it.
 *
 * Works with fingers and with a mouse (Pointer Events). A mostly vertical drag
 * is left to the browser, so scrolling the list still feels normal.
 * Only `transform` and `opacity` change while dragging (smooth on phones).
 *
 *   swipeable(box, {
 *     find(target)  -> { row, mover, actions, dir } | null
 *                      row: the element that gets the "open" class
 *                      mover: what slides; actions: the buttons (built here, fresh each time)
 *                      dir: -1 = slides left, +1 = slides right
 *   })
 */

const DECIDE_PX = 8;       // movement before we know if this is a swipe or a scroll
const OPEN_SHARE = 0.45;   // let go past this share of the buttons' width: stays open

let openNow = null;        // { row, mover, actions, close }: the one open row on the whole page

/** Close whatever row is open (also used when the list is drawn again). */
export function closeSwipe(animate = true) {
  openNow?.close(animate);
}

/** True while a finger is dragging a row (the app then waits before redrawing that list). */
export let dragging = false;

export function swipeable(box, { find, onSettled = () => {} }) {
  let drag = null;          // the row being dragged
  let justSwiped = false;   // the click that ends a swipe must not also "tap" the row

  function place(parts, offset, animate) {
    const { mover, actions, dir, width } = parts;
    const t = animate ? "transform .28s var(--ease-out), opacity .2s" : "none";
    mover.style.transition = t;
    actions.style.transition = animate ? "opacity .2s" : "none";
    mover.style.transform = offset ? `translateX(${dir * offset}px)` : "";
    actions.style.opacity = String(Math.min(1, offset / width));
  }

  function open(parts, animate = true) {
    if (openNow && openNow.row !== parts.row) openNow.close(animate);
    place(parts, parts.width, animate);
    parts.row.classList.add("swiped");
    parts.actions.inert = false;
    openNow = {
      ...parts,
      close(animate = true) {
        place(parts, 0, animate);
        parts.row.classList.remove("swiped");
        parts.actions.inert = true;
        if (openNow?.row === parts.row) openNow = null;
      },
    };
  }

  box.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (openNow && !openNow.row.contains(e.target)) openNow.close(true);   // a tap elsewhere closes
    if (e.target.closest(".swipe-actions")) return;                          // pressing a button
    const parts = find(e.target);
    if (!parts) return;
    drag = { parts, x: e.clientX, y: e.clientY, id: e.pointerId, swiping: false,
             base: openNow?.row === parts.row ? parts.width : 0 };
  });

  box.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.swiping) {
      if (Math.abs(dy) > DECIDE_PX && Math.abs(dy) > Math.abs(dx)) { drag = null; return; }  // a scroll
      if (Math.abs(dx) < DECIDE_PX) return;
      drag.swiping = true;
      dragging = true;
      drag.parts.row.classList.add("swiping");
      try { box.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    }
    const { dir, width } = drag.parts;
    let offset = drag.base + dir * dx;               // how far towards "open"
    if (offset < 0) offset = 0;
    if (offset > width) offset = width + (offset - width) * 0.25;   // a bit of rubber band
    drag.offset = offset;
    place(drag.parts, offset, false);
  });

  function end() {
    if (!drag) return;
    const { parts, swiping, offset = 0 } = drag;
    drag = null;
    if (!swiping) return;
    dragging = false;
    justSwiped = true;
    setTimeout(() => { justSwiped = false; }, 0);
    parts.row.classList.remove("swiping");
    if (offset > parts.width * OPEN_SHARE) open(parts);
    else if (openNow?.row === parts.row) openNow.close(true);
    else place(parts, 0, true);
    onSettled();
  }
  box.addEventListener("pointerup", end);
  box.addEventListener("pointercancel", end);

  // The click that ends a swipe is not a tap on the row.
  box.addEventListener("click", (e) => {
    if (justSwiped) { e.stopPropagation(); e.preventDefault(); justSwiped = false; }
  }, true);
  box.addEventListener("scroll", () => closeSwipe(true), { passive: true });

  // open(target, false): open without animation (a row that was open before the list was drawn again)
  return { open: (target, animate = true) => { const parts = find(target); if (parts) open(parts, animate); } };
}

document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSwipe(true); });
// A tap anywhere outside the open row closes it (header, dock, the other list ...).
document.addEventListener("pointerdown", (e) => {
  if (openNow && !openNow.row.contains(e.target)) openNow.close(true);
}, true);
