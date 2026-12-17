'use strict';

/**
 * Secrets the server must keep and use again (a provider's refresh token),
 * sealed with AES-256-GCM under ORG_SECRET_KEY. A copy of the database alone
 * opens nothing; without the key, nothing is kept.
 */
const crypto = require('node:crypto');

function keyFrom(secret) {
  const text = String(secret ?? '');
  if (text.length < 32) return null;
  return crypto.createHash('sha256').update(text).digest();
}

function seal(key, text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')}`;
}

function open(key, sealed) {
  const [version, data] = String(sealed ?? '').split('.');
  if (version !== 'v1' || !data) throw new Error('Not something this server sealed.');
  const raw = Buffer.from(data, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

module.exports = { keyFrom, seal, open };
