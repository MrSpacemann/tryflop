// The home page's hero picture: the dotted Earth, its towers and cities, and the trains of cubes between
// them. Two canvases: the base layer (drawn when the size or the tier changes) and the motion layer (drawn
// each frame, or once for the still frame).
import { arcPath, domeLayout, lattice } from './geo.js';
import { LAND_DATA } from './land-data.js';
import { landLookup } from './land.js';
import { CITIES, TIERS, TOWERS, visiblePlaces } from './places.js';
import { HERO_SEED, busiestMoment, createTrains } from './trains.js';
import { TOWER_HEIGHTS, drawBase, drawMotion, makeSprites, trainShapes } from './draw.js';

const ARC_STEPS = 32;
const DOT_SPACING = 6;
/** @type {((lat: number, lon: number) => boolean) | null} */
let land = null;

/**
 * @typedef {'high'|'medium'|'low'} Tier
 * @typedef {{ width: number, height: number, ratio: number }} Size
 * @typedef {{ build(size: Size, tier: Tier): void, frame(tMs: number): void, still(): void, setTier(tier: Tier): void }} Scene
 */

/**
 * @param {{ base: HTMLCanvasElement, motion: HTMLCanvasElement }} canvases
 * @returns {Scene & { pulse(): void }}
 */
export function createHero({ base, motion }) {
  const baseCtx = /** @type {CanvasRenderingContext2D} */ (base.getContext('2d'));
  const motionCtx = /** @type {CanvasRenderingContext2D} */ (motion.getContext('2d'));
  /** @type {Tier} */
  let tier = 'high';
  /** @type {Size | null} */
  let size = null;
  /** @type {any} */
  let scene = null;
  let lastT = 0;

  const prepare = () => {
    if (!size) return;
    const { width, height, ratio } = size;
    for (const c of [base, motion]) {
      c.width = Math.max(1, Math.round(width * ratio));
      c.height = Math.max(1, Math.round(height * ratio));
    }
    baseCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
    motionCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const layout = domeLayout(width, height);
    land ??= landLookup(LAND_DATA);
    const counts = TIERS[tier];
    const towerPlaces = visiblePlaces(TOWERS, layout, counts.towers);
    const cityPlaces = visiblePlaces(CITIES, layout, counts.cities);
    // Towers shrink on narrow screens (to 70% on a phone), and with distance (three sprite sizes by depth).
    const scale = Math.min(1, Math.max(0.7, width / 1100));
    const towers = towerPlaces.map((p) => {
      const sprite = p.z > 0.55 ? 2 : p.z > 0.3 ? 1 : 0;
      const h = TOWER_HEIGHTS[sprite] * scale;
      // The top face's middle: the rack's height plus half its isometric depth.
      return { x: p.x, y: p.y, z: p.z, height: h, top: h + h * 0.21 * 0.55, sprite };
    });
    const cities = cityPlaces.map((p) => ({ x: p.x, y: p.y, z: p.z }));
    const cache = new Map();
    /** @type {import('./draw.js').ArcLookup} */
    const arc = (fromTower, from, toTower, to) => {
      const key = `${fromTower ? 't' : 'c'}${from}>${toTower ? 't' : 'c'}${to}`;
      let path = cache.get(key);
      if (!path) {
        path = arcPath((fromTower ? towerPlaces : cityPlaces)[from], (toTower ? towerPlaces : cityPlaces)[to], layout, ARC_STEPS);
        cache.set(key, path);
      }
      return path;
    };
    const options = { seed: HERO_SEED, towers: towers.length, cities: cities.length, maxTrains: counts.maxTrains, meanGapMs: counts.meanGapMs };
    const film = () => createTrains(options);
    // The film starts at its busiest moment (for the towers this screen shows), so the first frame is
    // already full of trains, and it is the still frame too.
    const startAt = busiestMoment(options);
    scene = { layout, dots: lattice(layout, land, DOT_SPACING), towers, cities, sprites: makeSprites(ratio, scale), shapes: trainShapes(scale), arc, film, trains: film(), startAt, trails: tier !== 'low' };
    drawBase(baseCtx, scene);
  };

  return {
    build(next, nextTier) {
      size = next;
      tier = nextTier;
      prepare();
    },
    frame(tMs) {
      if (!scene) return;
      lastT = scene.startAt + tMs;
      drawMotion(motionCtx, { ...scene, jobs: scene.trains.at(lastT), tMs: lastT });
    },
    still() {
      if (!scene) return;
      drawMotion(motionCtx, { ...scene, jobs: scene.film().at(scene.startAt), tMs: scene.startAt });
    },
    setTier(next) {
      if (next === tier) return;
      tier = next;
      prepare();
    },
    pulse() {
      scene?.trains.fire(lastT);
    },
  };
}
