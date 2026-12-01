// Geometry of the home page's dotted Earth. No DOM: everything here is plain numbers.
//
// The Earth is drawn on a large sphere seen from far away (an orthographic view), turned so that its edge
// arcs across the top of the canvas like a horizon; the canvas shows only the top of the disc. A real globe
// at that curvature would show only one band of the world (Europe to the Middle East), so the map is first
// shrunk toward a centre point, by about half and nearly evenly in both directions (shapes stay true), and
// then laid on the sphere: the Americas, Europe and Africa, and Asia, from the Arctic to southern Africa, all
// fit on the visible face at once. Screen y grows downward.

/** The dome's highest point, as a share of the canvas height. */
export const APEX = 0.2;
/** Where the dome meets the canvas sides on a wide canvas, as a share of the canvas height. */
export const SIDE = 0.92;
/**
 * The radius never drops below this many canvas heights. On a wide canvas the radius that meets APEX and
 * SIDE is far larger; on a phone it would make a small ball, and this floor keeps a horizon instead.
 */
export const MIN_RADIUS_PER_HEIGHT = 1.4;

/**
 * centreLat, centreLon: the point the map is shrunk toward; squeezeLat, squeezeLon: how much latitudes and
 * longitudes are pulled toward it; tilt: the (shrunk) latitude that faces the viewer, well south of what
 * shows, so that the band above it lies under the horizon.
 */
export const VIEW = Object.freeze({ centreLat: 20, centreLon: 12, squeezeLat: 0.55, squeezeLon: 0.5, tilt: -41 });

const RAD = Math.PI / 180;

/**
 * @typedef {{ cx: number, cy: number, r: number, width: number, height: number }} Layout
 * @typedef {{ centreLat: number, centreLon: number, squeezeLat: number, squeezeLon: number, tilt: number }} View
 */

/**
 * The dome for a canvas of this size (CSS pixels): its circle's centre and radius.
 * @param {number} width
 * @param {number} height
 * @returns {Layout}
 */
export function domeLayout(width, height) {
  const apex = APEX * height;
  const drop = (SIDE - APEX) * height;
  const half = width / 2;
  // The circle through the apex (half, apex) and the side points (0, SIDE × height) and (width, SIDE × height).
  const r = Math.max((half * half + drop * drop) / (2 * drop), MIN_RADIUS_PER_HEIGHT * height);
  return { cx: half, cy: apex + r, r, width, height };
}

/**
 * A point on the unit sphere in view space: x right, y up, z toward the viewer.
 * @param {number} lat
 * @param {number} lon
 * @param {View} view
 * @returns {[number, number, number]}
 */
function unit(lat, lon, view) {
  const fromCentre = ((((lon - view.centreLon) % 360) + 540) % 360) - 180;
  return sphere(view.centreLat + (lat - view.centreLat) * view.squeezeLat, fromCentre * view.squeezeLon, view.tilt);
}

/**
 * A point given by its shrunk latitude and its shrunk longitude from the centre meridian, in view space.
 * @param {number} latDeg
 * @param {number} lonDeg
 * @param {number} tiltDeg
 * @returns {[number, number, number]}
 */
function sphere(latDeg, lonDeg, tiltDeg) {
  const phi = latDeg * RAD;
  const lambda = lonDeg * RAD;
  const xe = Math.cos(phi) * Math.sin(lambda);
  const ye = Math.sin(phi);
  const ze = Math.cos(phi) * Math.cos(lambda);
  const tilt = tiltDeg * RAD;
  return [xe, ye * Math.cos(tilt) - ze * Math.sin(tilt), ye * Math.sin(tilt) + ze * Math.cos(tilt)];
}

/**
 * Where a place lands on the canvas. Visible when z > 0 (z is 1 facing the viewer, 0 on the dome's edge).
 * @param {number} lat
 * @param {number} lon
 * @param {Layout} layout
 * @param {View} [view]
 * @returns {{ x: number, y: number, z: number }}
 */
export function project(lat, lon, layout, view = VIEW) {
  const [x, y, z] = unit(lat, lon, view);
  return { x: layout.cx + layout.r * x, y: layout.cy - layout.r * y, z };
}

/**
 * The land dots: a lattice laid on the sphere itself, rows of equal (shrunk) latitude whose neighbours are
 * spacingPx apart where the sphere faces the viewer, kept where `isLand` says the real place under it is
 * land, on the visible face and inside the canvas.
 * @param {Layout} layout
 * @param {(lat: number, lon: number) => boolean} isLand
 * @param {number} spacingPx
 * @param {View} [view]
 * @returns {Float32Array} x, y, z for each dot
 */
export function lattice(layout, isLand, spacingPx, view = VIEW) {
  const out = [];
  const stepDeg = spacingPx / layout.r / RAD;
  // Only the shrunk band the world occupies has land under it.
  const top = view.centreLat + (90 - view.centreLat) * view.squeezeLat;
  const bottom = view.centreLat + (-90 - view.centreLat) * view.squeezeLat;
  const halfWidth = 180 * view.squeezeLon;
  for (let shrunkLat = bottom + stepDeg / 2; shrunkLat < top; ) {
    const lat = view.centreLat + (shrunkLat - view.centreLat) / view.squeezeLat;
    // Toward the horizon the surface is seen edge-on and rows close up on screen (by the cosine of the
    // row's angle from the point facing the viewer): spread them so their gap never drops below 60% of
    // spacingPx, or the dots would merge into streaks.
    const onScreen = Math.max(0.05, Math.cos((shrunkLat - view.tilt) * RAD));
    const rowStep = stepDeg * Math.max(1, 0.6 / onScreen);
    const cos = Math.cos(shrunkLat * RAD);
    const lonStep = stepDeg / Math.max(cos, 1e-6);
    // Symmetric about the centre meridian, so the rows look even.
    for (let shrunkLon = -Math.floor(halfWidth / lonStep) * lonStep; shrunkLon <= halfWidth; shrunkLon += lonStep) {
      const lon = view.centreLon + shrunkLon / view.squeezeLon;
      if (!isLand(lat, lon)) continue;
      const [x, y, z] = sphere(shrunkLat, shrunkLon, view.tilt);
      if (z <= 0) continue;
      const sx = layout.cx + layout.r * x;
      const sy = layout.cy - layout.r * y;
      if (sx < -2 || sx > layout.width + 2 || sy > layout.height + 2) continue;
      out.push(sx, sy, z);
    }
    shrunkLat += rowStep;
  }
  return Float32Array.from(out);
}

/**
 * The flight path between two places: their great circle, lifted off the surface (most in the middle,
 * more for longer hops), sampled at steps + 1 points.
 * @param {{ lat: number, lon: number }} a
 * @param {{ lat: number, lon: number }} b
 * @param {Layout} layout
 * @param {number} steps
 * @param {View} [view]
 * @returns {Float32Array} x, y for each sample
 */
export function arcPath(a, b, layout, steps, view = VIEW) {
  const p = unit(a.lat, a.lon, view);
  const q = unit(b.lat, b.lon, view);
  const angle = Math.acos(Math.min(1, Math.max(-1, p[0] * q[0] + p[1] * q[1] + p[2] * q[2])));
  const lift = 0.06 + 0.1 * (angle / Math.PI);
  const out = new Float32Array((steps + 1) * 2);
  const s = Math.sin(angle);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const wa = angle < 1e-6 ? 1 - t : Math.sin((1 - t) * angle) / s;
    const wb = angle < 1e-6 ? t : Math.sin(t * angle) / s;
    const k = 1 + lift * Math.sin(Math.PI * t);
    out[2 * i] = layout.cx + layout.r * (wa * p[0] + wb * q[0]) * k;
    out[2 * i + 1] = layout.cy - layout.r * (wa * p[1] + wb * q[1]) * k;
  }
  return out;
}
