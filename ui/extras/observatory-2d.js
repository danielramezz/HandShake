/*
 * Network Observatory, flat version: an ordinary 2D canvas.
 * Used when the device has no WebGL, or with /dashboard?2d.
 * Same interface as observatory-3d.js: build, draw, project, setColors, dispose.
 */

import { calm, isHttp } from "./observatory.js";

export function create2d(box, firstColors) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  box.replaceChildren(canvas);
  let colors = firstColors;
  let sockets = [];
  let width = 1;
  let height = 1;
  let turn = 0; // a very slow swing, so the picture feels alive

  function resize() {
    const ratio = Math.min(2, devicePixelRatio || 1);
    width = box.clientWidth || 1;
    height = box.clientHeight || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }
  const observer = new ResizeObserver(resize);
  observer.observe(box);
  resize();

  const center = () => ({ x: width / 2, y: height / 2 });
  function position(socket) {
    const a = socket.angle + turn;
    return { x: width / 2 + Math.cos(a) * Math.min(width * 0.36, 360), y: height / 2 + Math.sin(a) * height * 0.3 };
  }

  function line(a, b, color, dashed) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash(dashed ? [7, 6] : []);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function circle(p, radius, fill, stroke) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, 2 * Math.PI);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 2.5; ctx.stroke(); }
  }

  function draw(packets, now, storing) {
    turn = calm.matches ? 0 : Math.sin(now / 9000) * 0.12;
    ctx.clearRect(0, 0, width, height);
    const server = center();
    for (const s of sockets) line(server, position(s), isHttp(s) ? colors.http : colors.hsp, isHttp(s));
    for (const p of packets) {
      const end = position(p.socket);
      circle({ x: server.x + (end.x - server.x) * p.t, y: server.y + (end.y - server.y) * p.t },
        6 * p.size, isHttp(p.socket) ? colors.http : colors.hsp);
    }
    for (const s of sockets) {
      circle(position(s), 11, colors.bg, colors.text);
      circle(position(s), 4, colors.text);
    }
    const half = storing ? 30 : 26; // the server grows a little when it stores for an offline user
    ctx.fillStyle = colors.text;
    ctx.fillRect(server.x - half, server.y - half, half * 2, half * 2);
    ctx.fillStyle = colors.bg;
    ctx.font = "600 11px 'Chivo Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText("SERVER", server.x, server.y + 4);
  }

  return {
    name: "2d",
    build: (list) => { sockets = list; },
    draw,
    project: (socket) => { const p = position(socket); return { ...p, above: p.y < height / 2 }; },
    setColors: (c) => { colors = c; },
    dispose: () => { observer.disconnect(); canvas.remove(); },
  };
}
