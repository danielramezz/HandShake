/*
 * Wallpapers: six original backgrounds, made only from CSS gradients and a
 * shared film grain (the values live in css/tokens.css as --wp-<id>).
 * Used behind chats (the top of every chat sits on its wallpaper), on the
 * profile page and on the landing page's home screen.
 * The ids never change (they are saved in settings); only names and looks do.
 */

import { el } from "../required/utils.js";

export const WALLPAPERS = [
  { id: "auto", name: "Automatic", note: "Ember" },
  { id: "ember", name: "Ember", note: "deep red, like an old photo" },
  { id: "carbon", name: "Print", note: "black and white" },
  { id: "signal", name: "Lagoon", note: "deep teal" },
  { id: "circuit", name: "Violet", note: "night violet" },
  { id: "night", name: "Night", note: "OLED black" },
  { id: "dune", name: "Dune", note: "warm sand at dusk" },
];

/** Show wallpaper `id` behind `target` ("auto" = the default, Ember). */
export function applyWallpaper(target, id) {
  if (id && id !== "auto" && WALLPAPERS.some((w) => w.id === id)) target.style.setProperty("--chat-wp", `var(--wp-${id})`);
  else target.style.removeProperty("--chat-wp");
}

/** A row of small previews; `onPick(id)` runs when one is chosen. */
export function wallpaperPicker(selected, onPick, extra = null) {
  const options = extra ? [extra, ...WALLPAPERS.filter((w) => w.id !== "auto")] : WALLPAPERS;
  return el("div", { class: "wp-picker", role: "radiogroup", "aria-label": "Wallpaper" },
    ...options.map((w) => el("button", {
      type: "button", role: "radio", "aria-checked": String(w.id === selected), class: "wp-choice", title: w.note,
      onclick: () => onPick(w.id),
    },
    el("i", { style: w.id === "auto" || w.id === "default" ? "" : `background: var(--wp-${w.id})`, class: w.id === "auto" || w.id === "default" ? "auto" : "" }),
    el("span", { text: w.name }))));
}
