// Numbers on the home page, written the way the public stats page (stats.js) writes them.

/** Thousands separators. @param {string} text */
export const groupDigits = (text) => String(text).replace(/^(\d+)/, (whole) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ','));

/**
 * Planck as FLOP, rounded down to four decimals, trailing zeros dropped (never more than the chain holds).
 * @param {string | bigint} planck
 */
export function flopFromPlanck(planck) {
  const p = BigInt(planck);
  const whole = p / 10n ** 18n;
  const fraction = ((p % 10n ** 18n) / 10n ** 14n).toString().padStart(4, '0').replace(/0+$/, '');
  return `${groupDigits(whole.toString())}${fraction ? `.${fraction}` : ''}`;
}

/** A read time as hours and minutes, in the visitor's own time. @param {number} ms */
export const readAt = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
