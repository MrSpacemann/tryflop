// The home page's dotted Earth: the dome's layout, the projection, the dot lattice, lifted arcs, the places.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APEX, MIN_RADIUS_PER_HEIGHT, SIDE, VIEW, arcPath, domeLayout, lattice, project } from '../src/home/geo.js';
import { CITIES, TIERS, TOWERS, tierFor, visiblePlaces } from '../src/home/places.js';
import { LAND_DATA } from '../src/home/land-data.js';
import { landLookup } from '../src/home/land.js';

const isLand = landLookup(LAND_DATA);
const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} is not within ${tolerance} of ${b}`);

test('the dome\'s highest point sits APEX of the way down the canvas, at every size', () => {
  for (const [w, h] of [[1440, 420], [390, 300], [2560, 520], [320, 280], [900, 700]]) {
    const l = domeLayout(w, h);
    near(l.cy - l.r, APEX * h, 0.5, `${w}x${h} apex`);
    near(l.cx, w / 2, 0.001, `${w}x${h} centre`);
  }
});

test('on a wide canvas the dome meets the canvas sides SIDE of the way down', () => {
  for (const [w, h] of [[1440, 420], [2560, 520]]) {
    const l = domeLayout(w, h);
    const yAtSide = l.cy - Math.sqrt(l.r * l.r - (w / 2) * (w / 2));
    near(yAtSide, SIDE * h, 0.5, `${w}x${h} side`);
  }
});

test('on a narrow canvas the radius keeps its floor, so the dome stays a horizon wider than the canvas', () => {
  for (const [w, h] of [[390, 300], [320, 280], [360, 360]]) {
    const l = domeLayout(w, h);
    assert.ok(l.r >= MIN_RADIUS_PER_HEIGHT * h - 0.001, `${w}x${h}: r ${l.r}`);
    assert.ok(2 * l.r > w * 1.5, `${w}x${h}: the dome (${2 * l.r} px across) must be much wider than the canvas`);
  }
});

test('unshrunk and tilted by 30°, the point 30° south faces the viewer, 60° north tops the dome, the far side hides', () => {
  const l = domeLayout(1440, 420);
  const plain = { centreLat: 0, centreLon: 12, squeezeLat: 1, squeezeLon: 1, tilt: -30 };
  const facing = project(-30, 12, l, plain);
  near(facing.x, l.cx, 1e-6, 'facing x');
  near(facing.y, l.cy, 1e-6, 'facing y');
  near(facing.z, 1, 1e-9, 'facing z');
  const top = project(60, 12, l, plain);
  near(top.x, l.cx, 1e-6, 'top x');
  near(top.y, l.cy - l.r, 1e-6, 'top y');
  near(top.z, 0, 1e-9, 'top z');
  assert.ok(project(30, 12 + 180, l, plain).z < 0, 'the antipode is behind the globe');
  const east = project(-30, 12 + 10, l, plain);
  assert.ok(east.x > l.cx, 'east is to the right');
});

test('the map is shrunk toward its centre point by VIEW.squeezeLat and VIEW.squeezeLon', () => {
  const l = domeLayout(1440, 420);
  const unshrunk = { ...VIEW, squeezeLat: 1, squeezeLon: 1 };
  const plain = project(VIEW.centreLat + 10, VIEW.centreLon + 20, l, unshrunk);
  const shrunk = project(VIEW.centreLat + 10 / VIEW.squeezeLat, VIEW.centreLon + 20 / VIEW.squeezeLon, l);
  near(shrunk.x, plain.x, 1e-6, 'x');
  near(shrunk.y, plain.y, 1e-6, 'y');
});

test('the lattice holds only visible land, dots spacingPx apart along a row near the centre column', () => {
  const l = domeLayout(1440, 420);
  const dots = lattice(l, isLand, 6);
  assert.ok(dots.length > 3 * 1000, `only ${dots.length / 3} dots`);
  for (let i = 0; i < dots.length; i += 3) assert.ok(dots[i + 2] > 0, `dot ${i / 3} is on the far side`);
  // Only land gets a dot: no land, no dots; all land, far more dots.
  assert.equal(lattice(l, () => false, 6).length, 0);
  assert.ok(lattice(l, () => true, 6).length > dots.length * 1.5);
  // Horizontal neighbours (same row: same y within half a pixel) close to the centre column.
  const row = [];
  const target = l.cy - l.r * 0.8;
  for (let i = 0; i < dots.length; i += 3) if (Math.abs(dots[i + 1] - target) < 3 && Math.abs(dots[i] - l.cx) < 120) row.push([dots[i], dots[i + 1]]);
  assert.ok(row.length >= 4, 'no dots near the centre column');
  row.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const gaps = [];
  for (let i = 1; i < row.length; i += 1) if (Math.abs(row[i][1] - row[i - 1][1]) < 0.5) gaps.push(row[i][0] - row[i - 1][0]);
  const smallest = Math.min(...gaps.filter((g) => g > 0.5));
  near(smallest, 6, 0.9, 'horizontal spacing');
});

test('an arc starts and ends on its two places and rises above the surface between them', () => {
  const l = domeLayout(1440, 420);
  for (const [a, b] of [[TOWERS[0], TOWERS[1]], [TOWERS[2], CITIES[3]], [CITIES[0], TOWERS[4]]]) {
    const path = arcPath(a, b, l, 24);
    const pa = project(a.lat, a.lon, l);
    const pb = project(b.lat, b.lon, l);
    near(path[0], pa.x, 0.5, 'start x');
    near(path[1], pa.y, 0.5, 'start y');
    near(path[path.length - 2], pb.x, 0.5, 'end x');
    near(path[path.length - 1], pb.y, 0.5, 'end y');
    assert.equal(path.length, 2 * 25, 'steps + 1 samples of x, y');
    const middleY = path[2 * 12 + 1];
    assert.ok(middleY < Math.min(pa.y, pb.y), 'the middle of the arc is higher on screen than both ends');
  }
});

test('every tower and city is on land and on the visible face of a desktop dome', () => {
  const l = domeLayout(1440, 420);
  for (const p of [...TOWERS, ...CITIES]) {
    assert.ok(isLand(p.lat, p.lon), `${p.lat},${p.lon} is not land in the raster`);
    const q = project(p.lat, p.lon, l);
    assert.ok(q.z > 0.05, `${p.lat},${p.lon} is not on the visible face (z ${q.z})`);
    assert.ok(q.x > 24 && q.x < 1440 - 24 && q.y > l.cy - l.r + 12 && q.y < 420 - 12, `${p.lat},${p.lon} falls outside the canvas (${q.x}, ${q.y})`);
  }
});

test('a phone shows enough towers for its tier, and they stay apart', () => {
  const l = domeLayout(360, 300);
  for (const tier of ['low', 'medium']) {
    const shown = visiblePlaces(TOWERS, l, TIERS[tier].towers);
    assert.ok(shown.length >= 5, `${tier}: only ${shown.length} towers on a 360 px phone`);
    for (let i = 0; i < shown.length; i += 1) {
      for (let j = i + 1; j < shown.length; j += 1) {
        const d = Math.hypot(shown[i].x - shown[j].x, shown[i].y - shown[j].y);
        assert.ok(d >= 28, `${tier}: two towers ${d.toFixed(1)} px apart`);
      }
    }
  }
});

test('visiblePlaces keeps the first places that fit, in order, with their positions', () => {
  const l = domeLayout(1440, 420);
  const shown = visiblePlaces(TOWERS, l, 3);
  assert.deepEqual(shown.map((p) => [p.lat, p.lon]), TOWERS.slice(0, 3).map((p) => [p.lat, p.lon]));
  const q = project(TOWERS[0].lat, TOWERS[0].lon, l);
  near(shown[0].x, q.x, 1e-9, 'x');
  // A place behind the globe never shows.
  assert.equal(visiblePlaces([{ lat: -30, lon: -168 }], l, 1).length, 0);
});

test('the tier follows the width, and Save-Data asks for the lowest', () => {
  assert.equal(tierFor({ width: 1440, saveData: false }), 'high');
  assert.equal(tierFor({ width: 769, saveData: false }), 'high');
  assert.equal(tierFor({ width: 768, saveData: false }), 'medium');
  assert.equal(tierFor({ width: 481, saveData: false }), 'medium');
  assert.equal(tierFor({ width: 480, saveData: false }), 'low');
  assert.equal(tierFor({ width: 1440, saveData: true }), 'low');
  assert.ok(TIERS.high.towers > TIERS.medium.towers && TIERS.medium.towers > TIERS.low.towers);
  assert.ok(TIERS.high.maxTrains > TIERS.medium.maxTrains && TIERS.medium.maxTrains > TIERS.low.maxTrains);
});
