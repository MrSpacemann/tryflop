// FLOP amounts. The chain counts in planck: 1 FLOP = 10^18 planck (FLOP_DECIMALS = 18).
// All money math uses BigInt; floats appear only where an SDK call takes a float FLOP value.

export const PLANCK_PER_FLOP = 10n ** 18n;
const DECIMALS = 18;

/**
 * Parse a plain decimal FLOP amount ("25", "0.5") into planck, exactly.
 * @param {string} flop
 * @returns {bigint}
 */
export function toPlanck(flop) {
  const text = String(flop).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error(`Not a valid FLOP amount: ${JSON.stringify(flop)}`);
  const [, whole, fraction = ''] = match;
  if (fraction.length > DECIMALS) throw new Error(`FLOP amount has more than ${DECIMALS} decimals: ${text}`);
  return BigInt(whole) * PLANCK_PER_FLOP + BigInt(fraction.padEnd(DECIMALS, '0'));
}

/**
 * Show planck as FLOP, rounded DOWN to `digits` decimals so the screen never shows
 * more than the wallet holds. A non-zero amount too small to show reads "<0.0001".
 * @param {bigint} planck
 * @param {number} [digits]
 * @returns {string}
 */
export function formatFlop(planck, digits = 4) {
  if (planck < 0n) return `-${formatFlop(-planck, digits)}`;
  const whole = planck / PLANCK_PER_FLOP;
  const step = 10n ** BigInt(DECIMALS - digits);
  const shown = (planck % PLANCK_PER_FLOP) / step;
  if (whole === 0n && shown === 0n && planck > 0n) return `<0.${'0'.repeat(digits - 1)}1`;
  const fraction = shown.toString().padStart(digits, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/**
 * For SDK calls that take a float FLOP amount (waitForAvailableBalance's minBalance).
 * @param {bigint} planck
 * @returns {number}
 */
export function planckToNumber(planck) {
  const whole = planck / PLANCK_PER_FLOP;
  const fraction = planck % PLANCK_PER_FLOP;
  return Number(whole) + Number(fraction) / 1e18;
}
