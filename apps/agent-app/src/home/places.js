// Where the home page's picture puts its server towers and the cities that send them requests. Real places,
// spread over the continents the dome shows; the picture never names them, and they say nothing about
// where Flop's miners actually are. The order matters: a screen shows the first towers that fit on it,
// so the first five are the ones a phone sees, spread apart.
import { project } from './geo.js';

/** @typedef {{ lat: number, lon: number }} Place */

/** @type {readonly Place[]} */
export const TOWERS = Object.freeze([
  { lat: 51.51, lon: -0.13 }, // London
  { lat: 6.52, lon: 3.38 }, // Lagos
  { lat: -1.29, lon: 36.82 }, // Nairobi
  { lat: 55.76, lon: 37.62 }, // Moscow
  { lat: 25.2, lon: 55.27 }, // Dubai
  { lat: -4.44, lon: 15.27 }, // Kinshasa
  { lat: 19.08, lon: 72.88 }, // Mumbai
  { lat: 43.65, lon: -79.38 }, // Toronto
  { lat: 43.24, lon: 76.89 }, // Almaty
  { lat: 33.57, lon: -7.59 }, // Casablanca
]);

/** @type {readonly Place[]} */
export const CITIES = Object.freeze([
  { lat: 48.86, lon: 2.35 }, // Paris
  { lat: 30.04, lon: 31.24 }, // Cairo
  { lat: 28.61, lon: 77.21 }, // Delhi
  { lat: 5.6, lon: -0.19 }, // Accra
  { lat: 52.23, lon: 21.01 }, // Warsaw
  { lat: 24.71, lon: 46.68 }, // Riyadh
  { lat: 9.03, lon: 38.74 }, // Addis Ababa
  { lat: 41.88, lon: -87.63 }, // Chicago
  { lat: 23.81, lon: 90.41 }, // Dhaka
  { lat: -8.84, lon: 13.23 }, // Luanda
  { lat: 40.42, lon: -3.7 }, // Madrid
  { lat: 35.69, lon: 51.39 }, // Tehran
]);

/**
 * How much of the picture each quality tier draws. A job lasts about 4.5 s, so a new one every meanGapMs
 * keeps about 70% of maxTrains in flight: busy, with room for a real block's extra train.
 */
export const TIERS = Object.freeze({
  high: Object.freeze({ towers: 10, cities: 12, maxTrains: 8, meanGapMs: 800 }),
  medium: Object.freeze({ towers: 7, cities: 9, maxTrains: 5, meanGapMs: 1250 }),
  low: Object.freeze({ towers: 5, cities: 6, maxTrains: 3, meanGapMs: 2000 }),
});

/**
 * The tier a screen starts at: by its width, or the lowest when the browser asks to save data.
 * @param {{ width: number, saveData: boolean }} screen
 * @returns {'high'|'medium'|'low'}
 */
export function tierFor({ width, saveData }) {
  if (saveData || width <= 480) return 'low';
  if (width <= 768) return 'medium';
  return 'high';
}

/**
 * The first `count` places that this dome shows well: on the visible face, away from its edge, inside the
 * canvas with a margin. Each comes with its canvas position and depth.
 * @param {readonly Place[]} places
 * @param {import('./geo.js').Layout} layout
 * @param {number} count
 * @returns {Array<Place & { x: number, y: number, z: number }>}
 */
export function visiblePlaces(places, layout, count) {
  const out = [];
  for (const p of places) {
    if (out.length >= count) break;
    const q = project(p.lat, p.lon, layout);
    const inside = q.x > 24 && q.x < layout.width - 24 && q.y > layout.cy - layout.r + 12 && q.y < layout.height - 12;
    if (q.z > 0.05 && inside) out.push({ ...p, ...q });
  }
  return out;
}
