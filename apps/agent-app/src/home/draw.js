// Drawing for the home page's picture, on Canvas 2D: sprites (drawn once per size and pixel ratio), the base
// layer (the dark Earth, its rim and dots, the towers' bodies: redrawn only when the size changes) and the
// motion layer (pulses, lit towers, trains of cubes: drawn every frame). Coordinates are CSS pixels; every
// context is scaled by the pixel ratio once, so shapes stay sharp.
import { glide, landing, measure, pointAt, queueAt, trainCubes, trainSpan } from './stream.js';
import { phaseAt } from './trains.js';

/**
 * @typedef {{ canvas: HTMLCanvasElement, w: number, h: number }} Sprite
 * @typedef {{ x: number, y: number, z: number, height: number, top: number, sprite: number }} TowerSpot
 * @typedef {{ x: number, y: number, z: number }} CitySpot
 * @typedef {{ tower: Sprite[], towerLit: Sprite[], cube: Sprite, glow: Sprite, city: Sprite, seat: number }} Sprites
 * (seat: how far above a tower's top a cube's centre sits for the cube to rest on it, in CSS px)
 * @typedef {{ fade: import('./stream.js').TrainShape, stack: import('./stream.js').TrainShape }} Shapes
 */

/** Tower heights in CSS px for the three sprite sizes (far, middle, near). */
export const TOWER_HEIGHTS = Object.freeze([28, 38, 50]);
/** A cube's size unit at scale 1: it is drawn 1.8 units wide and 1.5 units tall. */
const CUBE = 7;

/**
 * A canvas of w × h CSS px at this pixel ratio, its context already scaled.
 * @param {number} w @param {number} h @param {number} ratio
 */
export function surface(w, h, ratio) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(w * ratio));
  canvas.height = Math.max(1, Math.ceil(h * ratio));
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { canvas, ctx };
}

/** @param {CanvasRenderingContext2D} ctx @param {number[][]} points */
function poly(ctx, points) {
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i][0], points[i][1]);
  ctx.closePath();
}

/**
 * One upright isometric server rack, its front-bottom corner at (cx, by): dark navy sides with rows of
 * lights and a top that glows when the rack is working.
 * @param {CanvasRenderingContext2D} ctx @param {number} cx @param {number} by @param {number} height @param {boolean} lit
 */
function rack(ctx, cx, by, height, lit) {
  const half = height * 0.21;
  const dy = half * 0.55;
  const fb = [cx, by];
  const lb = [cx - half, by - dy];
  const rb = [cx + half, by - dy];
  const ft = [cx, by - height];
  const lt = [cx - half, by - dy - height];
  const rt = [cx + half, by - dy - height];
  const bt = [cx, by - 2 * dy - height];
  const left = ctx.createLinearGradient(0, by - height, 0, by);
  left.addColorStop(0, lit ? '#1f4378' : '#172a52');
  left.addColorStop(1, lit ? '#112b58' : '#0c1633');
  poly(ctx, [fb, lb, lt, ft]);
  ctx.fillStyle = left;
  ctx.fill();
  const right = ctx.createLinearGradient(0, by - height, 0, by);
  right.addColorStop(0, lit ? '#2b5c96' : '#213a6c');
  right.addColorStop(1, lit ? '#173a70' : '#111e42');
  poly(ctx, [fb, rb, rt, ft]);
  ctx.fillStyle = right;
  ctx.fill();
  poly(ctx, [ft, lt, bt, rt]);
  ctx.fillStyle = lit ? '#c6f6ff' : '#2a4d7c';
  ctx.fill();
  // Rack units: short rows of lights on both sides, following the faces' slope.
  const rows = Math.max(4, Math.round(height / 4.5));
  ctx.lineWidth = 1;
  ctx.setLineDash([1.6, 1.2]);
  ctx.strokeStyle = lit ? 'rgba(175, 246, 255, 0.95)' : 'rgba(127, 220, 239, 0.42)';
  ctx.beginPath();
  for (let i = 1; i <= rows; i += 1) {
    const up = (height * (i - 0.35)) / rows;
    ctx.moveTo(cx - 1, by - up - 0.55);
    ctx.lineTo(cx - half + 1, by - dy - up + 0.55);
    ctx.moveTo(cx + 1, by - up - 0.55);
    ctx.lineTo(cx + half - 1, by - dy - up + 0.55);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = lit ? 'rgba(210, 250, 255, 0.95)' : 'rgba(127, 220, 239, 0.5)';
  ctx.lineWidth = 0.75;
  poly(ctx, [ft, lt, bt, rt]);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(fb[0], fb[1]);
  ctx.lineTo(ft[0], ft[1]);
  ctx.stroke();
}

/**
 * A small cluster of two racks, the shorter one behind and to the right. Its anchor (the main rack's
 * front-bottom corner) is at (w / 2, h - 2) of the sprite.
 * @param {number} height @param {number} ratio @param {boolean} lit
 * @returns {Sprite}
 */
function rackSprite(height, ratio, lit) {
  const half = height * 0.21;
  const w = Math.ceil(half * 4.2 + 8);
  const h = Math.ceil(height + half * 2 + 8);
  const { canvas, ctx } = surface(w, h, ratio);
  const cx = w / 2;
  const by = h - 2;
  rack(ctx, cx + half * 1.05, by - half * 0.55, height * 0.68, lit);
  rack(ctx, cx, by, height, lit);
  return { canvas, w, h };
}

/** A small isometric cube, bright cyan, of size unit s. @param {number} ratio @param {number} s @returns {Sprite} */
function cubeSprite(ratio, s) {
  const w = Math.ceil(s * 2 + 2);
  const h = w;
  const { canvas, ctx } = surface(w, h, ratio);
  const cx = w / 2;
  const cy = h / 2;
  const top = [[cx, cy - s * 0.55], [cx - s * 0.9, cy - s * 0.1], [cx, cy + s * 0.35], [cx + s * 0.9, cy - s * 0.1]];
  const leftFace = [[cx - s * 0.9, cy - s * 0.1], [cx, cy + s * 0.35], [cx, cy + s * 0.95], [cx - s * 0.9, cy + s * 0.5]];
  const rightFace = [[cx + s * 0.9, cy - s * 0.1], [cx, cy + s * 0.35], [cx, cy + s * 0.95], [cx + s * 0.9, cy + s * 0.5]];
  poly(ctx, leftFace);
  ctx.fillStyle = '#2bbcdc';
  ctx.fill();
  poly(ctx, rightFace);
  ctx.fillStyle = '#0f8eb2';
  ctx.fill();
  poly(ctx, top);
  ctx.fillStyle = '#d2f7ff';
  ctx.fill();
  ctx.strokeStyle = 'rgba(235, 252, 255, 0.7)';
  ctx.lineWidth = 0.5;
  poly(ctx, top);
  ctx.stroke();
  return { canvas, w, h };
}

/** A soft round glow, cyan at its heart. @param {number} ratio @returns {Sprite} */
function glowSprite(ratio) {
  const size = 64;
  const { canvas, ctx } = surface(size, size, ratio);
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(120, 230, 250, 0.9)');
  g.addColorStop(0.25, 'rgba(0, 180, 216, 0.45)');
  g.addColorStop(1, 'rgba(0, 180, 216, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return { canvas, w: size, h: size };
}

/** A city: a bright point in a small halo. @param {number} ratio @returns {Sprite} */
function citySprite(ratio) {
  const size = 18;
  const { canvas, ctx } = surface(size, size, ratio);
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(235, 252, 255, 1)');
  g.addColorStop(0.18, 'rgba(160, 240, 255, 0.95)');
  g.addColorStop(0.45, 'rgba(0, 180, 216, 0.3)');
  g.addColorStop(1, 'rgba(0, 180, 216, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return { canvas, w: size, h: size };
}

/**
 * Every sprite the picture uses, at this pixel ratio, towers and cubes scaled by `scale` (smaller on narrow
 * screens).
 * @param {number} ratio @param {number} [scale] @returns {Sprites}
 */
export function makeSprites(ratio, scale = 1) {
  return {
    tower: TOWER_HEIGHTS.map((h) => rackSprite(h * scale, ratio, false)),
    towerLit: TOWER_HEIGHTS.map((h) => rackSprite(h * scale, ratio, true)),
    cube: cubeSprite(ratio, CUBE * scale),
    glow: glowSprite(ratio),
    city: citySprite(ratio),
    seat: CUBE * scale * 0.95,
  };
}

/**
 * How a train looks at this scale (stream.js): four cubes, a clear gap between them in flight and in the
 * column they wait in. `fade` lands in a city; `stack` lands on a tower that sends it on.
 * @param {number} scale @returns {Shapes}
 */
export function trainShapes(scale) {
  const shape = { count: 4, gap: 20 * scale, step: 13 * scale, settle: 9 * scale };
  return { fade: { ...shape, land: 'fade' }, stack: { ...shape, land: 'stack' } };
}

/** When cube i of a tower's column appears during the work (p from 0 to 1), as 0 → 1. @param {number} p @param {number} i */
const appears = (p, i) => Math.min(1, Math.max(0, (p - 0.1 - 0.2 * i) / 0.12));

/**
 * Draws a sprite centred on x, with its bottom at y, scaled.
 * @param {CanvasRenderingContext2D} ctx @param {Sprite} s @param {number} x @param {number} y @param {number} [scale]
 */
export function stand(ctx, s, x, y, scale = 1) {
  ctx.drawImage(s.canvas, x - (s.w * scale) / 2, y - (s.h - 2) * scale, s.w * scale, s.h * scale);
}

/** @param {CanvasRenderingContext2D} ctx @param {Sprite} s @param {number} x @param {number} y @param {number} w @param {number} h */
export function centred(ctx, s, x, y, w, h) {
  ctx.drawImage(s.canvas, x - w / 2, y - h / 2, w, h);
}

/**
 * The base layer: the atmosphere's glow, the dark disc, the land dots, the bright rim, the cities and the
 * towers at rest.
 * @param {CanvasRenderingContext2D} ctx
 * @param {{ layout: import('./geo.js').Layout, dots: Float32Array, towers: TowerSpot[], cities: CitySpot[], sprites: Sprites }} scene
 */
export function drawBase(ctx, { layout, dots, towers, cities, sprites }) {
  const { cx, cy, r, width, height } = layout;
  ctx.clearRect(0, 0, width, height);
  // The atmosphere: a glow just outside the edge.
  const halo = ctx.createRadialGradient(cx, cy, r * 0.97, cx, cy, r * 1.09);
  halo.addColorStop(0, 'rgba(0, 180, 216, 0)');
  halo.addColorStop(0.27, 'rgba(90, 222, 242, 0.55)');
  halo.addColorStop(0.42, 'rgba(0, 180, 216, 0.22)');
  halo.addColorStop(1, 'rgba(0, 180, 216, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 1.09, 0, Math.PI * 2);
  ctx.fill();
  // The dark Earth, a little lighter toward its edge.
  const disc = ctx.createRadialGradient(cx, cy, r * 0.55, cx, cy, r);
  disc.addColorStop(0, '#0a1430');
  disc.addColorStop(0.82, '#0b1838');
  disc.addColorStop(0.96, '#10264f');
  disc.addColorStop(1, '#173d6e');
  ctx.fillStyle = disc;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // Land: square dots, smaller and dimmer toward the edge, batched by brightness.
  const buckets = 6;
  for (let b = 0; b < buckets; b += 1) {
    ctx.beginPath();
    for (let i = 0; i < dots.length; i += 3) {
      const z = dots[i + 2];
      const level = Math.min(buckets - 1, Math.floor(Math.sqrt(z) * buckets));
      if (level !== b) continue;
      const size = 1.2 + 1.0 * z;
      ctx.rect(dots[i] - size / 2, dots[i + 1] - size / 2, size, size);
    }
    ctx.fillStyle = `rgba(70, 212, 240, ${(0.34 + (0.66 * (b + 0.5)) / buckets).toFixed(3)})`;
    ctx.fill();
  }
  // The rim: a thin bright line over a wider soft one.
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(0, 180, 216, 0.35)';
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(170, 240, 252, 0.95)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  for (const c of cities) centred(ctx, sprites.city, c.x, c.y, 12, 12);
  for (const t of towers) {
    centred(ctx, sprites.glow, t.x, t.y, t.height * 2.6, t.height * 1.1);
    stand(ctx, sprites.tower[t.sprite], t.x, t.y);
  }
}

export const easeOut = (/** @type {number} */ p) => 1 - (1 - p) ** 3;
/** A rise-and-fall envelope over a phase (0 at both ends, 1 in the middle stretch). */
const envelope = (/** @type {number} */ p) => Math.min(1, p / 0.15, (1 - p) / 0.15);

/**
 * A point a share p of the way along a sampled path, lifted by `rise` CSS px that runs from riseA at the
 * start to riseB at the end (a train leaves from a tower's top, not its foot).
 * @param {Float32Array} path @param {number} p @param {number} riseA @param {number} riseB
 * @returns {[number, number]}
 */
export function along(path, p, riseA, riseB) {
  const n = path.length / 2 - 1;
  const f = Math.min(n, Math.max(0, p * n));
  const i = Math.min(n - 1, Math.floor(f));
  const k = f - i;
  return [
    path[2 * i] + (path[2 * i + 2] - path[2 * i]) * k,
    path[2 * i + 1] + (path[2 * i + 3] - path[2 * i + 1]) * k - (riseA + (riseB - riseA) * p),
  ];
}

/**
 * The path between two spots, as computed when the scene was built.
 * @typedef {(fromTower: boolean, from: number, toTower: boolean, to: number) => Float32Array} ArcLookup
 */

/**
 * The motion layer at scene time tMs.
 * @param {CanvasRenderingContext2D} ctx
 * @param {{ layout: import('./geo.js').Layout, jobs: import('./trains.js').Job[], tMs: number, towers: TowerSpot[],
 *   cities: CitySpot[], sprites: Sprites, shapes: Shapes, arc: ArcLookup, trails: boolean }} scene
 */
export function drawMotion(ctx, { layout, jobs, tMs, towers, cities, sprites, shapes, arc, trails }) {
  ctx.clearRect(0, 0, layout.width, layout.height);
  for (const job of jobs) {
    const phase = phaseAt(job, tMs);
    if (!phase) continue;
    const tower = towers[job.tower];
    const city = cities[job.city];
    if (!tower || !city) continue;
    if (phase === 'request') {
      const p = (tMs - job.start) / (job.requestEnd - job.start);
      const path = arc(false, job.city, true, job.tower);
      line(ctx, path, 0.45 * envelope(p), 0, tower.top);
      const [x, y] = along(path, easeOut(p), 0, tower.top);
      ctx.globalCompositeOperation = 'lighter';
      centred(ctx, sprites.glow, x, y, 18, 18);
      ctx.globalCompositeOperation = 'source-over';
      centred(ctx, sprites.city, x, y, 9, 9);
    } else if (phase === 'compute') {
      // The tower lights up and stays lit into the train's start; its cubes appear one by one, lowest
      // first, in the column the train leaves from.
      const p = (tMs - job.requestEnd) / (job.computeEnd - job.requestEnd);
      litTower(ctx, tower, sprites, Math.min(1, p / 0.15));
      const column = queueAt(tower.x, tower.y - tower.top - sprites.seat, shapes.fade.count, shapes.fade);
      column.forEach((c, i) => cube(ctx, sprites, c.x, c.y, appears(p, i)));
    } else {
      const fromRelay = phase === 'deliver' && job.relay !== null;
      const fromIdx = fromRelay ? /** @type {number} */ (job.relay) : job.tower;
      const from = towers[fromIdx];
      if (!from) continue;
      const toTower = phase === 'relay';
      const to = toTower ? towers[/** @type {number} */ (job.relay)] : city;
      if (!to) continue;
      const a = phase === 'relay' ? job.computeEnd : job.relayEnd;
      const b = phase === 'relay' ? job.relayEnd : job.end;
      const p = (tMs - a) / (b - a);
      const path = arc(true, fromIdx, toTower, toTower ? /** @type {number} */ (job.relay) : job.city);
      const riseA = from.top + sprites.seat;
      const riseB = toTower ? /** @type {TowerSpot} */ (to).top + sprites.seat : 0;
      const shape = toTower ? shapes.stack : shapes.fade;
      const m = measure(path, riseA, riseB);
      const head = glide(p) * trainSpan(m, shape);
      const down = landing(m, head, shape);
      litTower(ctx, from, sprites, Math.max(0, 1 - p * 3));
      if (toTower && down > 0) litTower(ctx, /** @type {TowerSpot} */ (to), sprites, down);
      line(ctx, path, 0.75 * envelope(p), riseA, riseB);
      if (trails) trail(ctx, m, head, shape);
      for (const c of trainCubes(m, head, shape)) cube(ctx, sprites, c.x, c.y, c.alpha);
      if (!toTower && down > 0) flash(ctx, to.x, to.y, down);
    }
  }
}

/** @param {CanvasRenderingContext2D} ctx @param {TowerSpot} t @param {Sprites} sprites @param {number} alpha */
export function litTower(ctx, t, sprites, alpha) {
  if (alpha <= 0.01) return;
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = 'lighter';
  centred(ctx, sprites.glow, t.x, t.y - t.top / 2, t.height * 2.6, t.height * 2.6);
  ctx.globalCompositeOperation = 'source-over';
  stand(ctx, sprites.towerLit[t.sprite], t.x, t.y);
  ctx.globalAlpha = 1;
}

/** @param {CanvasRenderingContext2D} ctx @param {Sprites} sprites @param {number} x @param {number} y @param {number} alpha */
export function cube(ctx, sprites, x, y, alpha) {
  if (alpha <= 0.01) return;
  const glow = sprites.cube.w * 1.36;
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = 'lighter';
  centred(ctx, sprites.glow, x, y, glow, glow);
  ctx.globalCompositeOperation = 'source-over';
  centred(ctx, sprites.cube, x, y, sprites.cube.w, sprites.cube.h);
  ctx.globalAlpha = 1;
}

/** The arc itself, faint. @param {CanvasRenderingContext2D} ctx @param {Float32Array} path @param {number} alpha @param {number} riseA @param {number} riseB */
export function line(ctx, path, alpha, riseA, riseB) {
  if (alpha <= 0.01) return;
  ctx.beginPath();
  const n = path.length / 2;
  for (let i = 0; i < n; i += 1) {
    const [x, y] = along(path, i / (n - 1), riseA, riseB);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  // A soft wide glow under a thin bright core.
  ctx.strokeStyle = `rgba(0, 180, 216, ${(alpha * 0.22).toFixed(3)})`;
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.strokeStyle = `rgba(150, 236, 252, ${alpha.toFixed(3)})`;
  ctx.lineWidth = 1.3;
  ctx.stroke();
}

/**
 * A soft bright line along the stretch of arc a train covers, fading out behind its last cube: the stream
 * the cubes ride on.
 * @param {CanvasRenderingContext2D} ctx @param {import('./stream.js').Measured} m @param {number} head
 * @param {import('./stream.js').TrainShape} shape
 */
export function trail(ctx, m, head, shape) {
  const to = Math.min(m.length, head);
  const from = Math.max(0, head - (shape.count - 0.4) * shape.gap);
  if (to - from < 2) return;
  const [tx, ty] = pointAt(m, from);
  const [hx, hy] = pointAt(m, to);
  const g = ctx.createLinearGradient(tx, ty, hx, hy);
  g.addColorStop(0, 'rgba(0, 180, 216, 0)');
  g.addColorStop(1, 'rgba(150, 236, 252, 0.7)');
  ctx.beginPath();
  for (let i = 0; i <= 12; i += 1) {
    const [x, y] = pointAt(m, from + ((to - from) * i) / 12);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = g;
  ctx.lineWidth = 2;
  ctx.stroke();
}

/** A ring that opens where a train lands. @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} q */
export function flash(ctx, x, y, q) {
  ctx.beginPath();
  ctx.arc(x, y, 3 + q * 12, 0, Math.PI * 2);
  ctx.strokeStyle = `rgba(160, 240, 255, ${(0.9 * (1 - q)).toFixed(3)})`;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}
