// Read a fetch-style request body, refusing more than `max` bytes before any of it is used.

/** Thrown when a body is over the limit (HTTP 413). */
export class TooLarge extends Error {
  constructor() { super('request body too large'); this.status = 413; }
}

/**
 * @param {Request} request
 * @param {number} max  bytes
 * @returns {Promise<Uint8Array>} the whole body (empty when there is none)
 */
export async function readBodyLimited(request, max) {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new TooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}
