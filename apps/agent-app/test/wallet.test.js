// Wallet tests. Every phrase and key here is generated while the test runs (never typed in).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { signatureVerify, mnemonicGenerate } from '@polkadot/util-crypto';
import { stringToU8a } from '@polkadot/util';
import {
  ready, newMnemonic, pairFromMnemonic, addressFromMnemonic, encryptBackup, unlockBackup, parseBackupText,
  pickCheckWords, checkWordsMatch, validatePassphrase, newSessionKey, pairFromSessionSeed, signText,
} from '../src/wallet.js';

const PASS = `pass-${Math.random().toString(36).slice(2)}-long-enough`;
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'NO_ERROR'; };

before(async () => { await ready(); });

test('a new wallet has 12 valid words and an SS58 (prefix 42) address', () => {
  const m = newMnemonic();
  assert.equal(m.split(' ').length, 12);
  assert.match(addressFromMnemonic(m), /^5[1-9A-HJ-NP-Za-km-z]{47}$/);
});

test('backup round trip: the file + passphrase gives back the same wallet, able to sign', () => {
  const m = newMnemonic();
  const file = encryptBackup(m, PASS);
  assert.equal(file.address, addressFromMnemonic(m));
  assert.deepEqual(file.encoding.type, ['scrypt', 'xsalsa20-poly1305']); // the polkadot.js keystore format
  assert.equal(file.encoding.version, '3');
  assert.equal(file.meta.app, 'flop-agent-app');
  const pair = unlockBackup(file, PASS);
  assert.equal(pair.address, file.address);
  const sig = pair.sign(stringToU8a('hello'));
  assert.ok(signatureVerify(stringToU8a('hello'), sig, file.address).isValid);
});

/**
 * No run of two phrase words in the clear, whatever stands between them (space, quotes and comma of a
 * JSON list, a line break). A single word can sit in the file's own label: "Flop agent app".
 */
function assertNoPhrase(m, text) {
  const words = m.split(' ');
  assert.ok(!text.includes(m), 'the whole phrase must not appear');
  // JSON writes a line break or tab as two characters (a backslash and n): read those as the space they stand for.
  const plain = text.replace(/\\[nrt]/g, ' ');
  for (let i = 0; i + 1 < words.length; i += 1) {
    const pair = new RegExp(`\\b${words[i]}\\W+${words[i + 1]}\\b`);
    // Both readings: the escaped one, and the raw text (a typed backslash before "n…" stays a word).
    assert.ok(!pair.test(plain) && !pair.test(text), `phrase words ${i + 1}–${i + 2} must not appear`);
  }
}

test('the backup file never contains the phrase or the secret in the clear', () => {
  const m = newMnemonic();
  const file = encryptBackup(m, PASS);
  assertNoPhrase(m, JSON.stringify(file));
  // The file's own label is the app's name, "Flop agent app". Single-word greps are the helper's job:
  // "agent" is itself a recovery word, so a bare word proves nothing (the "agent" case below).
  assert.deepEqual(Object.keys(file.meta).sort(), ['app', 'name', 'version', 'whenCreated']);
  assert.equal(file.meta.name, 'Flop agent app');
});

test('the phrase check catches the phrase saved as a list of words, too', () => {
  const m = newMnemonic();
  assert.throws(() => assertNoPhrase(m, JSON.stringify({ words: m.split(' ') })));
  assert.throws(() => assertNoPhrase(m, `${m.split(' ').slice(3, 5).join('\n')}`));
  // JSON writes a line break as the two characters \ and n.
  assert.throws(() => assertNoPhrase(m, JSON.stringify({ note: m.split(' ').slice(3, 5).join('\n') })));
});

test('a phrase that holds a word of the file\'s own label ("agent") is no false alarm (it failed ~0.6% of runs)', () => {
  let m = newMnemonic();
  for (let i = 0; i < 20_000 && !m.split(' ').includes('agent'); i += 1) m = newMnemonic();
  assert.ok(m.split(' ').includes('agent'), 'found a phrase with "agent"');
  assertNoPhrase(m, JSON.stringify(encryptBackup(m, PASS)));
});

test('the backup file\'s label is the fixed app name, and no single phrase word appears outside it', () => {
  const m = newMnemonic();
  const file = encryptBackup(m, PASS);
  assert.ok(!JSON.stringify(file).includes(m));
  // The file's label is the app's name, "Flop agent app", and "agent" is itself a recovery word: about one
  // phrase in 170 holds it, so single words are looked for everywhere except that fixed label.
  assert.deepEqual(Object.keys(file.meta).sort(), ['app', 'name', 'version', 'whenCreated']);
  assert.equal(file.meta.name, 'Flop agent app');
  const text = JSON.stringify({ ...file, meta: { ...file.meta, name: '' } });
  for (const word of m.split(' ')) assert.ok(!text.includes(` ${word} `), 'phrase words must not appear');
});

test('a wrong passphrase is refused as WRONG_PASSPHRASE', () => {
  const file = encryptBackup(newMnemonic(), PASS);
  assert.equal(codeOf(() => unlockBackup(file, `${PASS}x`)), 'WRONG_PASSPHRASE');
});

test('files that are not our backups are refused as NOT_A_BACKUP', () => {
  assert.equal(codeOf(() => parseBackupText('not json at all')), 'NOT_A_BACKUP');
  assert.equal(codeOf(() => unlockBackup({}, PASS)), 'NOT_A_BACKUP');
  assert.equal(codeOf(() => unlockBackup({ a: 1 }, PASS)), 'NOT_A_BACKUP');
  assert.equal(codeOf(() => unlockBackup(null, PASS)), 'NOT_A_BACKUP');
});

test('a backup whose address was edited is refused, even with the right passphrase', () => {
  const file = encryptBackup(newMnemonic(), PASS);
  const other = addressFromMnemonic(newMnemonic());
  assert.equal(codeOf(() => unlockBackup({ ...file, address: other }, PASS)), 'NOT_A_BACKUP');
});

test('12 words with a misspelled word are refused as BAD_WORDS', () => {
  // A misspelling is not in the word list, so this fails every time. (Swapping in another valid
  // word would still pass the 4-bit checksum about 1 time in 16: a flaky test.)
  const words = newMnemonic().split(' ');
  words[4] = `${words[4]}x`;
  assert.equal(codeOf(() => pairFromMnemonic(words.join(' '))), 'BAD_WORDS');
  assert.equal(codeOf(() => pairFromMnemonic('only three words')), 'BAD_WORDS');
});

test('restoring from the 12 words gives the same address as the original', () => {
  const m = newMnemonic();
  assert.equal(pairFromMnemonic(`  ${m.toUpperCase()}  `).address, addressFromMnemonic(m));
});

test('check words: 3 distinct positions between 1 and 12, compared ignoring case and spaces', () => {
  for (let i = 0; i < 50; i += 1) {
    const pos = pickCheckWords();
    assert.equal(pos.length, 3);
    assert.equal(new Set(pos).size, 3);
    for (const p of pos) assert.ok(p >= 1 && p <= 12);
    assert.deepEqual([...pos].sort((a, b) => a - b), pos);
  }
  const m = mnemonicGenerate(12);
  const words = m.split(' ');
  const pos = [1, 6, 12];
  assert.ok(checkWordsMatch(m, pos, [` ${words[0].toUpperCase()} `, words[5], words[11]]));
  assert.ok(!checkWordsMatch(m, pos, [words[0], words[5], words[10] === words[11] ? 'zzz' : words[10]]));
  assert.ok(!checkWordsMatch(m, pos, [words[0], words[5]]));
});

test('passphrases shorter than 12 characters, or with fewer than 6 different characters, are refused', () => {
  assert.equal(validatePassphrase('short'), 'TOO_SHORT');
  assert.equal(validatePassphrase('            '), 'TOO_SHORT');
  assert.equal(validatePassphrase('aaaaaaaaaaaa'), 'TOO_SIMPLE');
  assert.equal(validatePassphrase('abcabcabcabc'), 'TOO_SIMPLE');
  assert.equal(validatePassphrase('twelve chars'), null);
});

test('passphrases built from common words, sequences and repeats are refused (they fall first to an offline guesser)', () => {
  // Security audit, 24 Nov: 14 of these 15 passed the length and variety rules, and a stolen backup file
  // can be tried offline at ~5 guesses a second per CPU core (scrypt N=2^17), all cores at once.
  for (const p of ['passwordpassword', 'password1234', 'iloveyou1234', 'qwertyuiop12', '1234567890ab', 'princess1234', 'football1234',
    'letmein12345', 'welcome12345', 'monkey123456', 'dragon123456', 'password123!', 'Password1234', 'abcdefghijkl', 'MyFlopWallet2026']) {
    assert.equal(validatePassphrase(p), 'TOO_COMMON', p);
  }
  // Review of the fix (24 Nov): letter swaps and keyboard column walks, the first rules a cracker
  // tries, got through.
  for (const p of ['p@ssw0rd1234', 'P@ssword2026', 'F00tball1234', '1loveyou1234', 'Sunsh1ne1234', 'Pa$$word1234', '1etmein12345',
    '1q2w3e4r5t6y', '1qaz2wsx3edc', 'zaq12wsxcde3']) {
    assert.equal(validatePassphrase(p), 'TOO_COMMON', p);
  }
  // Second review (24 Nov): a swapped word followed by a long number, the zigzag that starts with
  // the letter, "trustno1" with a swap, and the symbols above the digits.
  for (const p of ['P@ssword12345678', 'Sunsh1ne12345678', 'q1w2e3r4t5y6', 'Tru$tno12026', 'Password!@#$%^&*']) {
    assert.equal(validatePassphrase(p), 'TOO_COMMON', p);
  }
  // A very long paste is checked quickly (the check only looks at the first 128 characters).
  const started = Date.now();
  assert.equal(validatePassphrase(`${'Tr0ub4dor&3 horse '.repeat(20_000)}`), null);
  assert.ok(Date.now() - started < 500, 'a long passphrase is checked in well under a second');
  // A few unrelated words, or anything random, still pass.
  for (const p of ['twelve chars', 'correct horse battery staple', 'blue-elephant-42', 'mydogisnamedrex', `e2e-${Math.random().toString(36).slice(2)}x`,
    'Tr0ub4dor&3x', 'my 2 cats 4 dogs', 'kaffe på badeværelset', '1234 apples and 5678 pears']) {
    assert.equal(validatePassphrase(p), null, p);
  }
});

test('a session key is a fresh sr25519 key that can be rebuilt from its saved seed', () => {
  const a = newSessionKey();
  const b = newSessionKey();
  assert.notEqual(a.delegate, b.delegate);
  assert.match(a.seed, /^0x[0-9a-f]{64}$/);
  const pair = pairFromSessionSeed(a.seed);
  assert.equal(pair.address, a.delegate);
  const sig = signText(a.seed, 'register');
  assert.ok(signatureVerify(stringToU8a('register'), sig, a.delegate).isValid);
});
