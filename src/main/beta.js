const crypto = require('crypto');

const BETA_PORTAL_URL = 'https://nullsh4ard.github.io/beta';
const BETA_SALT = 'nullshard-beta-v1:';
// Salted SHA-256 hash of the NullShard Beta 6-letter access code.
// The plaintext code is never stored in the app or website source.
const BETA_HASH = 'f231aeece0e7120052a646a67c8f454b0af46d91afa37a22f00b211382835b52';

function verifyBetaCode(rawCode) {
  const normalized = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z]{6}$/.test(normalized)) {
    return false;
  }
  const actual = crypto
    .createHash('sha256')
    .update(BETA_SALT + normalized)
    .digest();
  const expected = Buffer.from(BETA_HASH, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = {
  BETA_PORTAL_URL,
  BETA_SALT,
  BETA_HASH,
  verifyBetaCode
};
