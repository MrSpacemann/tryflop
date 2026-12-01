// Prompts leave this computer for a third-party miner: ask_flop refuses one that
// holds an obvious secret. Every key-shaped value here is generated at run time, never typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { base58Encode, cryptoWaitReady, mnemonicGenerate } from '@polkadot/util-crypto';
import { findSecret } from '../src/secrets.js';

await cryptoWaitReady();
const alnum = (n) => randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);

test('a PEM private key block is found', () => {
  const pem = `-----BEGIN PRIVATE KEY-----\n${randomBytes(48).toString('base64')}\n-----END PRIVATE KEY-----`;
  assert.equal(findSecret(`please check this:\n${pem}\nthanks`), 'pem_private_key');
  assert.equal(findSecret(`-----BEGIN OPENSSH PRIVATE KEY-----\n${randomBytes(48).toString('base64')}`), 'pem_private_key');
});

test('common API keys are found', () => {
  for (const key of [`sk-${alnum(40)}`, `sk-ant-api03-${alnum(40)}`, `ghp_${alnum(36)}`, `xoxb-${alnum(24)}`, `AKIA${alnum(16).toUpperCase().replace(/[^A-Z0-9]/g, 'Q').padEnd(16, 'Q')}`]) {
    assert.equal(findSecret(`token = ${key}`), 'api_key', key.slice(0, 6));
  }
});

test('a recovery phrase of 12 words is found; eleven of its words are allowed', () => {
  const phrase = mnemonicGenerate(12);
  assert.equal(findSecret(`my words are ${phrase} ok`), 'recovery_phrase');
  const eleven = phrase.split(' ').slice(0, 11).join(' ');
  assert.equal(findSecret(`my words are ${eleven} ok`), null);
});

test('a 24-word recovery phrase is found', () => {
  assert.equal(findSecret(mnemonicGenerate(24)), 'recovery_phrase');
});

test('a base58 64-byte secret key (Solana style) is found', () => {
  assert.equal(findSecret(`key: ${base58Encode(randomBytes(64))}`), 'base58_key');
});

test('a 64-hex string next to "private", "secret" or "seed" is found; a channel id alone is allowed', () => {
  const hex = randomBytes(32).toString('hex');
  assert.equal(findSecret(`private key: 0x${hex}`), 'labelled_hex_key');
  assert.equal(findSecret(`the seed is ${hex}`), 'labelled_hex_key');
  assert.equal(findSecret(`What happened to channel 0x${hex}?`), null);
});

test('ordinary prose and code are allowed', () => {
  assert.equal(findSecret('In one sentence, what does a blockchain validator do?'), null);
  assert.equal(findSecret('function add(a, b) { return a + b; } // returns the sum of two numbers in this small helper module'), null);
  assert.equal(findSecret('The quick brown fox jumps over the lazy dog while the cat sleeps by the warm fire tonight'), null);
});
