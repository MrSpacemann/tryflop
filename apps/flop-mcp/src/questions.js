// What the daily run asks (SPEC.md "tryflop daily", SPEND): a short daily brief on a topic the human chose at setup.
// Real questions a person would read, varied from day to day, and never private: the topic is the only input, it is
// checked like any prompt (no secrets), and no file or other data of the human's ever goes into a question.
// Node built-ins only.

export const DEFAULT_TOPIC = 'how AI models work';
const MAX_TOPIC = 80;

/** Each day's angles, in turn (the day of the year picks where to start). */
const ANGLES = Object.freeze([
  (t) => `In plain words, explain one important idea in ${t}, with a short everyday example.`,
  (t) => `What is a common misconception about ${t}, and what is actually true? Answer in a short paragraph.`,
  (t) => `Give three practical tips for someone learning about ${t}, one sentence each.`,
  (t) => `Define five key terms in ${t}, one line each.`,
  (t) => `Write a three-question quiz about ${t}, with the answers at the end.`,
  (t) => `Summarize how ${t} developed, in five short points.`,
  (t) => `What are two open questions or debates in ${t}? Explain each in two sentences.`,
]);

/** A second axis, so a whole ON day (up to 32 questions) never asks the same thing twice (review, 27 Nov). */
const FOCUSES = Object.freeze(['', ' Focus on its history.', ' Focus on how it is used today.', ' Focus on what beginners get wrong.', ' Focus on what experts still debate.']);

/**
 * The topic as stored: one line of printable text, at most 80 characters; the default when nothing is left.
 * @param {unknown} text @returns {string}
 */
export function cleanTopic(text) {
  const topic = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TOPIC);
  return topic || DEFAULT_TOPIC;
}

/** The most different questions one day can have. */
export const MAX_QUESTIONS = ANGLES.length * FOCUSES.length;

/**
 * The questions for one day: `count` different questions on the topic (at most MAX_QUESTIONS), starting at the day's
 * own angle; after every angle once, each comes back with another focus, so no two are the same text (the payer would
 * answer a repeat from storage instead of buying it).
 * @param {string} topic @param {number} dayNumber  days since 1970 (local), so tomorrow starts one angle later
 * @param {number} count @returns {string[]}
 */
export function dailyQuestions(topic, dayNumber, count) {
  const t = cleanTopic(topic);
  const n = Math.min(MAX_QUESTIONS, Math.max(0, Math.floor(count)));
  const start = ((dayNumber % ANGLES.length) + ANGLES.length) % ANGLES.length;
  return Array.from({ length: n }, (_, i) => `${ANGLES[(start + i) % ANGLES.length](t)}${FOCUSES[Math.floor(i / ANGLES.length) % FOCUSES.length]}`);
}
