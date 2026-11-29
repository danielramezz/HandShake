/*
 * Network Observatory, 3D version (three.js, MIT licence, stored in ui/vendor/).
 * Only /dashboard loads this file; the chat itself never uses WebGL.
 * Same interface as observatory-2d.js: build, draw, project, setColors, dispose.
 *
 * The scene: a server block on a ring-marked floor, sockets around it, and one
 * hanging cable per socket. The camera drifts slowly; the mouse tilts it a bit.
 */

import * as THREE from "../vendor/three/three.module.min.js";
import { calm, isHttp } from "./observatory.js";

const RADIUS = 5;          // distance of the sockets from the server
const CABLE_HEIGHT = 1.3;  // how far a cable rises above the straight line
const DASHES = 11;         // an HTTP cable is drawn as this many pieces

export async function create3d(box, firstColors, onLost) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); // throws when there is no WebGL
  renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  box.replaceChildren(renderer.domElement);
  renderer.domElement.addEventListener("webglcontextlost", onLost, { once: true });

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  let colors = firstColors;
  let world = new THREE.Group();     // everything that is rebuilt when someone joins or leaves
  let packets = [];                  // reused spheres: creating objects every frame would stutter
  let serverBlock = null;
  const curves = new Map();          // socket id -> its cable
  scene.add(world);

  function resize() {
    const w = box.clientWidth || 1;
    const h = box.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(box);
  resize();

  // ---- camera: slow orbit + mouse tilt -----------------------------------
  const mouse = { x: 0, y: 0 };
  const tilt = { x: 0, y: 0 };       // follows the mouse smoothly
  function onMouse(e) {
    const r = box.getBoundingClientRect();
    mouse.x = ((e.clientX - r.left) / r.width - 0.5) * 2;
    mouse.y = ((e.clientY - r.top) / r.height - 0.5) * 2;
  }
  box.parentElement.addEventListener("pointermove", onMouse, { passive: true });

  function moveCamera(now) {
    const still = calm.matches;
    tilt.x += ((still ? 0 : mouse.x) - tilt.x) * 0.05;
    tilt.y += ((still ? 0 : mouse.y) - tilt.y) * 0.05;
    const angle = (still ? 0 : now * 0.00004) + tilt.x * 0.35;
    const distance = 15.5 * Math.max(1, 1.35 / camera.aspect); // further away on a tall phone screen
    const height = 0.72 + tilt.y * 0.12;                     // radians above the floor
    camera.position.set(Math.sin(angle) * Math.cos(height) * distance, Math.sin(height) * distance, Math.cos(angle) * Math.cos(height) * distance);
    camera.lookAt(0, 0, 0);
  }

  // ---- building ----------------------------------------------------------
  const flat = (color, extra = {}) => new THREE.MeshBasicMaterial({ color, ...extra });
  const mesh = (geometry, material, parent = world) => {
    const m = new THREE.Mesh(geometry, material);
    parent.add(m);
    return m;
  };
  const socketPoint = (s) => new THREE.Vector3(Math.cos(s.angle) * RADIUS, 0, Math.sin(s.angle) * RADIUS);

  function cable(socket) {
    const end = socketPoint(socket);
    const middle = end.clone().multiplyScalar(0.5).setY(CABLE_HEIGHT);
    const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, 0.6, 0), middle, end.clone().setY(0.12));
    curves.set(socket.id, curve);
    const material = flat(isHttp(socket) ? colors.http : colors.hsp);
    if (!isHttp(socket)) return mesh(new THREE.TubeGeometry(curve, 40, 0.035, 6), material); // HSP: solid
    for (let i = 0; i < DASHES; i++) {                                                       // HTTP: dashed
      const piece = new THREE.CatmullRomCurve3([0, 0.3, 0.6].map((k) => curve.getPoint((i + k) / DASHES)));
      mesh(new THREE.TubeGeometry(piece, 4, 0.035, 6), material);
    }
    return null;
  }

  function jack(socket) {
    const group = new THREE.Group();
    group.position.copy(socketPoint(socket)).setY(0.06);
    world.add(group);
    mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.1, 32), flat(colors.bg), group);
    const ring = mesh(new THREE.TorusGeometry(0.36, 0.06, 8, 40), flat(colors.text), group);
    ring.rotation.x = Math.PI / 2;
    mesh(new THREE.SphereGeometry(0.13, 16, 12), flat(colors.text), group).position.y = 0.06;
  }

  function floor() {
    for (const r of [2, 3.5, RADIUS, 6.5]) {
      const points = new THREE.EllipseCurve(0, 0, r, r).getPoints(90).map((p) => new THREE.Vector3(p.x, 0, p.y));
      world.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points),
        new THREE.LineBasicMaterial({ color: colors.muted, transparent: true, opacity: r === RADIUS ? 0.5 : 0.22 })));
    }
  }

  function server() {
    const block = new THREE.Group();
    const geometry = new THREE.BoxGeometry(1.2, 1.2, 1.2);
    mesh(geometry, flat(colors.text), block);
    // light edges, so the block reads as a box and not as a flat shape
    block.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry), new THREE.LineBasicMaterial({ color: colors.bg })));
    for (const y of [-0.25, 0, 0.25]) { // slots, like a rack server
      mesh(new THREE.BoxGeometry(0.8, 0.06, 1.22), flat(colors.bg), block).position.y = y;
      mesh(new THREE.BoxGeometry(1.22, 0.06, 0.8), flat(colors.bg), block).position.y = y;
    }
    block.position.y = 0.6;
    world.add(block);
    serverBlock = block;
  }

  /** Free the graphics memory of everything that is thrown away. */
  function clear() {
    world.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    scene.remove(world);
    packets = [];
    curves.clear();
    world = new THREE.Group();
    scene.add(world);
  }

  function build(sockets) {
    clear();
    floor();
    server();
    for (const s of sockets) { cable(s); jack(s); }
  }
  build([]);

  // ---- every frame ---------------------------------------------------------
  function draw(flying, now, storing) {
    moveCamera(now);
    serverBlock.scale.setScalar(storing ? 1.15 : 1);
    while (packets.length < flying.length) packets.push(mesh(new THREE.SphereGeometry(0.16, 16, 12), flat(colors.hsp)));
    packets.forEach((sphere, i) => {
      const p = flying[i];
      const curve = p && curves.get(p.socket.id);
      sphere.visible = Boolean(curve);
      if (!curve) return;
      curve.getPoint(p.t, sphere.position);
      sphere.scale.setScalar(p.size);
      sphere.material.color.set(isHttp(p.socket) ? colors.http : colors.hsp);
    });
    renderer.render(scene, camera);
  }

  const point = new THREE.Vector3();
  function project(socket) { // 3D position -> pixels, for the HTML labels
    point.copy(socketPoint(socket)).project(camera);
    const x = ((point.x + 1) / 2) * box.clientWidth;
    const y = ((1 - point.y) / 2) * box.clientHeight;
    return { x, y, above: y < box.clientHeight * 0.5 };
  }

  return {
    name: "3d",
    build,
    draw,
    project,
    setColors: (c) => { colors = c; },
    dispose: () => {
      observer.disconnect();
      box.parentElement.removeEventListener("pointermove", onMouse);
      clear();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
