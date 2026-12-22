// First start: creates the first administrator and the first app key if none exist.
const crypto = require('crypto');
const db = require('./db');
const { hashPassword } = require('./auth');
const { uid, now, sha256 } = require('./util');

module.exports = function seed() {
  const out = {};
  if (!db.prepare('SELECT 1 FROM admins').get()) {
    const email = (process.env.ADMIN_EMAIL || 'admin@example.com').toLowerCase(), pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    db.prepare("INSERT INTO admins VALUES(?,?,?,?,'administrator','[]',?)").run(uid('a_'), 'Administrator', email, hashPassword(pw), now());
    out.admin = { email, password: process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : pw };
  }
  if (!db.prepare('SELECT 1 FROM apps').get()) {
    const key = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO apps(id,name,api_key_hash,created_at) VALUES(?,?,?,?)').run(uid('app_'), 'Omega Prayer', sha256(key), now());
    out.appKey = key;
  }
  return out;
};
