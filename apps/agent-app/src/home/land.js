// Answers "is this point land?" for the home page's dotted Earth, from the raster in land-data.js
// (format described there and in brand/land-raster.mjs), decoded once into one byte per cell.

/**
 * @param {{ cols: number, rows: number, runs: string }} data
 * @returns {(lat: number, lon: number) => boolean}
 */
export function landLookup(data) {
  const { cols, rows } = data;
  const bytes = Uint8Array.from(atob(data.runs), (c) => c.charCodeAt(0));
  const grid = new Uint8Array(cols * rows);
  let p = 0;
  for (let row = 0; row < rows; row += 1) {
    let col = 0;
    let land = 0;
    while (col < cols) {
      if (p >= bytes.length) throw new Error(`land raster row ${row} ends after ${col} of ${cols} cells`);
      let run = 0;
      let shift = 0;
      let b;
      do {
        b = bytes[p];
        p += 1;
        run += (b & 0x7f) * 2 ** shift;
        shift += 7;
      } while (b & 0x80);
      if (col + run > cols) throw new Error(`land raster row ${row} adds up to ${col + run} cells, not ${cols}`);
      if (land) grid.fill(1, row * cols + col, row * cols + col + run);
      col += run;
      land ^= 1;
    }
  }
  if (p !== bytes.length) throw new Error(`land raster has ${bytes.length - p} bytes after its last row`);
  return (lat, lon) => {
    const row = Math.min(rows - 1, Math.max(0, Math.floor(((90 - lat) / 180) * rows)));
    const wrapped = (((lon + 180) % 360) + 360) % 360;
    const col = Math.min(cols - 1, Math.floor((wrapped / 360) * cols));
    return grid[row * cols + col] === 1;
  };
}
