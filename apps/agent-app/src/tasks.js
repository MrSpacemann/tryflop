// The AI tasks a user can queue. Each one is a real request with a visible answer: the spend has
// to be useful, which is what Flop's faucet rewards ("productive spend").

export class TaskError extends Error {
  /** @param {'EMPTY'|'TOO_LONG'|'UNKNOWN_KIND'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
  }
}

const SYSTEM = 'You are a careful assistant. Answer in plain English, briefly. If you are not sure, say so instead of guessing.';

export const TEMPLATES = Object.freeze({
  ask: {
    label: 'Ask anything',
    placeholder: 'Type a question',
    maxChars: 2000,
    prompt: (input) => input,
  },
  explain_token: {
    label: 'Explain a crypto token',
    placeholder: 'Token name or ticker, e.g. SOL',
    maxChars: 100,
    prompt: (input) => `Explain in plain English what the crypto token "${input}" is, what it is used for, and the main risks a beginner should know. Keep it under 200 words. If you do not know this token, say so instead of guessing.`,
  },
  summarise: {
    label: 'Summarise text',
    placeholder: 'Paste an article or long message',
    maxChars: 12000,
    prompt: (input) => `Summarise the following text in at most 5 short bullet points for a busy reader:\n\n${input}`,
  },
});

/**
 * @param {keyof typeof TEMPLATES} kind
 * @param {string} input   what the user typed or pasted
 * @param {string} id      unique id (also the start of each paid turn's request id)
 * @param {number} now
 */
export function makeTask(kind, input, id, now) {
  const template = TEMPLATES[kind];
  if (!template) throw new TaskError('UNKNOWN_KIND', `Unknown task type: ${kind}`);
  const text = String(input ?? '').trim();
  if (!text) throw new TaskError('EMPTY', 'Type or paste something first.');
  if (text.length > template.maxChars) throw new TaskError('TOO_LONG', `That is too long for this task (at most ${template.maxChars} characters).`);
  const oneLine = text.replace(/\s+/g, ' ');
  const title = kind === 'ask' ? oneLine : `${template.label}: ${oneLine}`;
  return { id, kind, title: title.length > 80 ? `${title.slice(0, 77)}...` : title, prompt: template.prompt(text), createdAt: now };
}

/**
 * @param {{prompt: string}} task
 * @returns {Array<{role: 'system'|'user', content: string}>}
 */
export const buildMessages = (task) => [
  { role: 'system', content: SYSTEM },
  { role: 'user', content: task.prompt },
];
