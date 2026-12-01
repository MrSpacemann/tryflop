// The home page's land raster: which cells of a 0.25° world grid are land (Natural Earth, public domain).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAND_DATA } from '../src/home/land-data.js';
import { landLookup } from '../src/home/land.js';

const isLand = landLookup(LAND_DATA);

test('known land is land', () => {
  // London, the Sahara, the Amazon, Siberia, Australia's interior, the US Midwest, Greenland's ice sheet.
  for (const [lat, lon] of [[51.5, -0.12], [23, 13], [-5, -60], [60, 90], [-25, 134], [40, -100], [72, -40]]) {
    assert.equal(isLand(lat, lon), true, `${lat},${lon}`);
  }
});

test('known sea is sea', () => {
  // The mid-Atlantic, the central Pacific, the Indian Ocean, the Ionian Sea, the Gulf of Guinea.
  for (const [lat, lon] of [[30, -40], [0, -150], [-40, 80], [35, 18], [0, 0]]) {
    assert.equal(isLand(lat, lon), false, `${lat},${lon}`);
  }
});

test('land covers 27–31% of the globe by area', () => {
  // Each cell weighed by its real area (cos of its latitude); the Earth's land share is about 29%.
  let land = 0;
  let all = 0;
  for (let row = 0; row < LAND_DATA.rows; row += 1) {
    const lat = 90 - (row + 0.5) * (180 / LAND_DATA.rows);
    const w = Math.cos((lat * Math.PI) / 180);
    for (let col = 0; col < LAND_DATA.cols; col += 1) {
      const lon = -180 + (col + 0.5) * (360 / LAND_DATA.cols);
      all += w;
      if (isLand(lat, lon)) land += w;
    }
  }
  const share = land / all;
  assert.ok(share > 0.27 && share < 0.31, `land share ${share.toFixed(4)}`);
});

test('longitude wraps and latitude clamps', () => {
  assert.equal(isLand(51.5, 359.88), isLand(51.5, -0.12));
  assert.equal(isLand(-25, 134 - 720), true);
  assert.doesNotThrow(() => isLand(95, 0));
  assert.doesNotThrow(() => isLand(-95, 0));
});

test('a raster whose row does not add up to its width is refused', () => {
  // One row that holds a single sea run of 1 cell, where 1,440 are needed.
  assert.throws(() => landLookup({ ...LAND_DATA, runs: 'AQ==' }), /row 0/);
});
