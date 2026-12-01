// The "How it works" scenes, drawn with the hero's own racks, cubes and arcs on a slice of the dotted Earth:
// request (a city's pulse reaches a tower), compute (the tower works, cubes stack above it) and deliver (the
// cubes fly back to the city). Each is a loop of a few seconds; its still frame is its key moment.
import { along, centred, cube, easeOut, flash, line, litTower, makeSprites, stand, surface, trail, trainShapes, TOWER_HEIGHTS } from './draw.js';
import { glide, landing, measure, queueAt, trainCubes, trainSpan } from './stream.js';

export const STORY_LOOP_MS = 4000;
/** The moment each scene's still frame shows. */
export const STORY_KEY_MS = Object.freeze({ request: 1150, compute: 2400, deliver: 1600 });

const clamp01 = (/** @type {number} */ x) => Math.min(1, Math.max(0, x));
/** How far t is through [a, b], from 0 to 1. */
const through = (/** @type {number} */ t, /** @type {number} */ a, /** @type {number} */ b) => clamp01((t - a) / (b - a));

/**
 * What a scene shows at a moment: a request pulse's progress, the tower's light, how much each of the four
 * cubes waiting on the tower shows (0 to 1, lowest first), a train's progress, and a request's arrival
 * (each 0 to 1, or null when not happening). A deliver train lands by itself (stream.js).
 * @param {'request'|'compute'|'deliver'} kind
 * @param {number} tMs
 * @returns {{ pulse: number|null, lit: number, stack: number[], train: number|null, arrive: number|null }}
 */
export function storyTimeline(kind, tMs) {
  const t = ((tMs % STORY_LOOP_MS) + STORY_LOOP_MS) % STORY_LOOP_MS;
  if (kind === 'request') {
    const pulse = t >= 400 && t < 1900 ? through(t, 400, 1900) : null;
    const lit = t < 1900 ? 0 : t < 2300 ? through(t, 1900, 2300) : t < 3300 ? 1 - 0.4 * through(t, 2300, 3300) : 0.6 * (1 - through(t, 3300, 3900));
    return { pulse, lit, stack: [0, 0, 0, 0], train: null, arrive: t >= 1900 && t < 2500 ? through(t, 1900, 2500) : null };
  }
  if (kind === 'compute') {
    const lit = t < 800 ? 0.3 + 0.7 * through(t, 0, 800) : t < 3400 ? 1 : 1 - 0.7 * through(t, 3400, 4000);
    // One cube every 450 ms from 800 ms, each fading in over 150 ms; all fade out from 3,350 ms.
    const out = 1 - through(t, 3350, 3600);
    return { pulse: null, lit, stack: [0, 1, 2, 3].map((i) => through(t, 800 + 450 * i, 950 + 450 * i) * out), train: null, arrive: null };
  }
  // Deliver: the column fades in as the loop starts, then leaves as the train (from 600 ms).
  const trainAt = t >= 600 && t < 2600 ? through(t, 600, 2600) : null;
  const lit = t < 600 ? 0.8 : 0.8 * (1 - through(t, 600, 1200));
  const waiting = t < 600 ? through(t, 0, 200) : 0;
  return { pulse: null, lit, stack: [waiting, waiting, waiting, waiting], train: trainAt, arrive: null };
}

/**
 * A lifted curve from a to b, sampled like the hero's arcs (x, y pairs).
 * @param {[number, number]} a @param {[number, number]} b @param {number} lift
 */
function curve(a, b, lift) {
  const steps = 32;
  const out = new Float32Array((steps + 1) * 2);
  const cx = (a[0] + b[0]) / 2;
  const cy = Math.min(a[1], b[1]) - lift;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    out[2 * i] = (1 - t) * (1 - t) * a[0] + 2 * (1 - t) * t * cx + t * t * b[0];
    out[2 * i + 1] = (1 - t) * (1 - t) * a[1] + 2 * (1 - t) * t * cy + t * t * b[1];
  }
  return out;
}

/** The slice of dotted Earth behind every scene: a curved horizon low in the frame, dots on its surface. */
function earthSlice(/** @type {number} */ w, /** @type {number} */ h, /** @type {number} */ ratio) {
  const { canvas, ctx } = surface(w, h, ratio);
  const r = h * 2.4;
  const cx = w / 2;
  const cy = h * 0.5 + r;
  const halo = ctx.createRadialGradient(cx, cy, r * 0.98, cx, cy, r * 1.06);
  halo.addColorStop(0, 'rgba(0, 180, 216, 0)');
  halo.addColorStop(0.3, 'rgba(90, 222, 242, 0.45)');
  halo.addColorStop(1, 'rgba(0, 180, 216, 0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, w, h);
  const disc = ctx.createLinearGradient(0, h * 0.5, 0, h);
  disc.addColorStop(0, '#11274f');
  disc.addColorStop(0.25, '#0b1838');
  disc.addColorStop(1, '#0a1430');
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = disc;
  ctx.fill();
  ctx.beginPath();
  for (let y = h * 0.5 + 6; y < h; y += 6) {
    for (let x = 4; x < w; x += 7) {
      if (Math.hypot(x - cx, y - cy) > r - 3) continue;
      const size = 1 + (y - h * 0.5) / h;
      ctx.rect(x - size / 2, y - size / 2, size, size);
    }
  }
  ctx.fillStyle = 'rgba(70, 212, 240, 0.45)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(170, 240, 252, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  return canvas;
}

/**
 * @param {'request'|'compute'|'deliver'} kind
 * @param {HTMLCanvasElement} canvas
 * @returns {import('./hero.js').Scene}
 */
export function createStoryScene(kind, canvas) {
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  /** @type {any} */
  let scene = null;

  const draw = (/** @type {number} */ tMs) => {
    if (!scene) return;
    const { w, h, background, sprites, shape, tower, city, path } = scene;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(background, 0, 0, w, h);
    const s = storyTimeline(kind, tMs);
    if (city) centred(ctx, sprites.city, city[0], city[1], 16, 16);
    centred(ctx, sprites.glow, tower.x, tower.y, tower.height * 2.6, tower.height * 1.1);
    stand(ctx, sprites.tower[tower.sprite], tower.x, tower.y);
    litTower(ctx, tower, sprites, s.lit);
    if (kind === 'request' && city) {
      if (s.pulse !== null) {
        line(ctx, path, 0.55, 0, tower.top);
        const [x, y] = along(path, easeOut(s.pulse), 0, tower.top);
        ctx.globalCompositeOperation = 'lighter';
        centred(ctx, sprites.glow, x, y, 22, 22);
        ctx.globalCompositeOperation = 'source-over';
        centred(ctx, sprites.city, x, y, 11, 11);
      }
      if (s.arrive !== null) flash(ctx, tower.x, tower.y - tower.top, s.arrive);
    } else {
      // The column the train leaves from: the same place and spacing as the train's waiting cubes.
      queueAt(tower.x, tower.y - tower.top - sprites.seat, shape.count, shape).forEach((c, i) => cube(ctx, sprites, c.x, c.y, s.stack[i]));
      if (kind === 'deliver' && city && s.train !== null) {
        const riseA = tower.top + sprites.seat;
        const m = measure(path, riseA, 0);
        const head = glide(s.train) * trainSpan(m, shape);
        line(ctx, path, 0.75, riseA, 0);
        trail(ctx, m, head, shape);
        for (const c of trainCubes(m, head, shape)) cube(ctx, sprites, c.x, c.y, c.alpha);
        const down = landing(m, head, shape);
        if (down > 0) flash(ctx, city[0], city[1], down);
      }
    }
  };

  return {
    build(size) {
      const { width: w, height: h, ratio } = size;
      canvas.width = Math.max(1, Math.round(w * ratio));
      canvas.height = Math.max(1, Math.round(h * ratio));
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const scale = Math.min(1.25, Math.max(0.8, w / 340));
      const sprites = makeSprites(ratio, scale * (kind === 'compute' ? 1.35 : 1));
      const shape = trainShapes(scale * (kind === 'compute' ? 1.35 : 1)).fade;
      const towerAt = kind === 'request' ? [0.7, 0.78] : kind === 'compute' ? [0.5, 0.86] : [0.3, 0.78];
      const height = TOWER_HEIGHTS[2] * scale * (kind === 'compute' ? 1.35 : 1);
      const tower = { x: w * towerAt[0], y: h * towerAt[1], z: 1, height, top: height + height * 0.21 * 0.55, sprite: 2 };
      /** @type {[number, number] | null} */
      const city = kind === 'request' ? [w * 0.24, h * 0.8] : kind === 'deliver' ? [w * 0.76, h * 0.8] : null;
      const path = city === null ? new Float32Array(4)
        : kind === 'request' ? curve(city, [tower.x, tower.y], h * 0.3) : curve([tower.x, tower.y], city, h * 0.3);
      scene = { w, h, background: earthSlice(w, h, ratio), sprites, shape, tower, city, path };
    },
    frame: draw,
    still() { draw(STORY_KEY_MS[kind]); },
    setTier() {},
  };
}
