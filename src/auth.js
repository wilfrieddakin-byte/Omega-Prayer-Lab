const crypto = require('crypto');
const db = require('./db');
const { HttpError, sha256 } = require('./util');

const SECRET = process.env.TOKEN_SECRET || (() => {
  console.warn('TOKEN_SECRET is not set: using a random secret, admin sessions end on restart.');
  return crypto.randomBytes(32).toString('hex');
})();
const SECTIONS = ['stats', 'prayers', 'citations', 'churches', 'campaigns', 'legal', 'seo', 'admins', 'settings'];

const hashPassword = (pw) => {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
};
const verifyPassword = (pw, stored) => {
  const [s, h] = stored.split(':');
  const c = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64), t = Buffer.from(h, 'hex');
  return c.length === t.length && crypto.timingSafeEqual(c, t);
};
const hmac = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const sign = (payload) => { const b = Buffer.from(JSON.stringify(payload)).toString('base64url'); return b + '.' + hmac(b); };
const verify = (tok) => {
  const [b, sig] = String(tok || '').split('.');
  if (!b || !sig || hmac(b) !== sig) return null;
  const p = JSON.parse(Buffer.from(b, 'base64url').toString());
  return p.exp > Date.now() ? p : null;
};

// Administrators: "Authorization: Bearer <token>"
function adminAuth(req, res, next) {
  const p = verify((req.get('Authorization') || '').replace(/^Bearer /, ''));
  const admin = p && db.prepare('SELECT * FROM admins WHERE id=?').get(p.sub); // re-read so removals and permission changes apply at once
  if (!admin) throw new HttpError(401, 'Sign in required');
  req.admin = { id: admin.id, role: admin.role, permissions: JSON.parse(admin.permissions) };
  next();
}
const requireSection = (sec) => (req, res, next) => {
  if (req.admin.role === 'administrator' || req.admin.permissions.includes(sec)) return next();
  throw new HttpError(403, 'No access to ' + sec);
};

// Apps: "X-App-Key: <key>"
function appAuth(req, res, next) {
  const key = req.get('X-App-Key');
  const app = key && db.prepare('SELECT * FROM apps WHERE api_key_hash=?').get(sha256(key));
  if (!app) throw new HttpError(401, 'Invalid app key');
  req.appRow = app;
  next();
}

module.exports = { SECTIONS, hashPassword, verifyPassword, sign, adminAuth, requireSection, appAuth };
