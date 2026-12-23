// Everything the admin interface calls. Authenticated with "Authorization: Bearer <token>".
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const content = require('./content');
const stats = require('./stats');
const statsPdf = require('./statsPdf');
const churches = require('./churches');
const { SECTIONS, hashPassword, verifyPassword, sign, adminAuth, requireSection } = require('./auth');
const { HttpError, bad, notFound, conflict, uid, now, wrap, sha256 } = require('./util');

const r = express.Router();

r.post('/login', wrap((req, res) => {
  const a = db.prepare('SELECT * FROM admins WHERE email=?').get(String(req.body?.email || '').toLowerCase().trim());
  if (!a || !verifyPassword(String(req.body?.password || ''), a.password_hash)) return res.status(401).json({ error: 'Wrong email or password' });
  res.json({ token: sign({ sub: a.id, exp: Date.now() + 12 * 3600e3 }), admin: pub(a) });
}));

r.use(adminAuth);
const pub = (a) => ({ id: a.id, name: a.name, email: a.email, role: a.role, permissions: a.role === 'administrator' ? SECTIONS : JSON.parse(a.permissions) });
r.get('/me', (req, res) => res.json(pub(db.prepare('SELECT * FROM admins WHERE id=?').get(req.admin.id))));

content.mount(r); // /prayers /citations /campaigns /legal

// ---- Dashboard -------------------------------------------------------------
r.get('/stats', requireSection('stats'), wrap((req, res) => {
  res.json(stats.getStats(stats.period(req.query)));
}));

r.get('/stats/export.pdf', requireSection('stats'), wrap(async (req, res) => {
  const section = String(req.query.section || 'all').trim();
  const range = stats.period(req.query);
  const data = stats.getStats(range);
  const pdf = await statsPdf.create(section, data, range, req.admin.id);
  const safeName = section.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'all';
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="omega-prayer-${safeName}-${range.from}-to-${range.to}.pdf"`,
    'Cache-Control': 'no-store',
  });
  res.send(pdf);
}));

r.post('/stats/reset', wrap(async (req, res) => {
  if (req.admin.role !== 'administrator') throw new HttpError(403, 'Only administrators can reset statistics');
  if (req.body?.confirm !== 'RESET') throw bad('Type RESET to confirm');
  const admin = db.prepare('SELECT * FROM admins WHERE id=?').get(req.admin.id);
  if (!admin || !verifyPassword(String(req.body?.password || ''), admin.password_hash)) {
    throw new HttpError(401, 'Wrong password');
  }
  const backupDir = path.join(path.dirname(db.UPLOADS), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = now().replace(/[:.]/g, '-');
  await db.backup(path.join(backupDir, `app-before-reset-${stamp}.db`));
  const statsStartedAt = now();
  db.transaction(() => {
    db.prepare('DELETE FROM transactions').run();
    db.prepare('DELETE FROM events').run();
    db.prepare('DELETE FROM installations').run();
    db.prepare("INSERT INTO settings(key,value) VALUES('analytics_reset_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(statsStartedAt);
  })();
  res.json({ ok: true, statsStartedAt });
}));

// ---- Administrators --------------------------------------------------------
const adm = express.Router();
adm.use(requireSection('admins'));
const adminVals = (b, old) => {
  const role = b.role ?? old?.role ?? 'editor', perms = b.permissions ?? (old ? JSON.parse(old.permissions) : []);
  if (!['administrator', 'editor'].includes(role)) throw bad('role must be administrator or editor');
  if (!Array.isArray(perms) || perms.some((p) => !SECTIONS.includes(p))) throw bad('Unknown permission');
  const email = String(b.email ?? old?.email ?? '').toLowerCase().trim(), name = String(b.name ?? old?.name ?? '').trim();
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) throw bad('Name and a valid email are required');
  return { name, email, role, permissions: JSON.stringify(perms) };
};
adm.get('/', (req, res) => res.json(db.prepare('SELECT * FROM admins ORDER BY created_at').all().map(pub)));
adm.post('/', wrap((req, res) => {
  if (String(req.body?.password || '').length < 10) throw bad('Password must have at least 10 characters');
  const id = uid('a_');
  db.prepare('INSERT INTO admins VALUES(@id,@name,@email,@pw,@role,@permissions,@t)').run({ id, ...adminVals(req.body), pw: hashPassword(req.body.password), t: now() });
  res.status(201).json(pub(db.prepare('SELECT * FROM admins WHERE id=?').get(id)));
}));
adm.put('/:id', wrap((req, res) => {
  const old = db.prepare('SELECT * FROM admins WHERE id=?').get(req.params.id) || (() => { throw notFound(); })();
  const v = adminVals(req.body || {}, old);
  if (old.role === 'administrator' && v.role !== 'administrator' && db.prepare("SELECT COUNT(*) n FROM admins WHERE role='administrator'").get().n < 2) throw conflict('Keep at least one administrator');
  const pw = req.body?.password ? (String(req.body.password).length >= 10 ? hashPassword(req.body.password) : (() => { throw bad('Password must have at least 10 characters'); })()) : old.password_hash;
  db.prepare('UPDATE admins SET name=@name,email=@email,role=@role,permissions=@permissions,password_hash=@pw WHERE id=@id').run({ ...v, pw, id: old.id });
  res.json(pub(db.prepare('SELECT * FROM admins WHERE id=?').get(old.id)));
}));
adm.delete('/:id', wrap((req, res) => {
  const old = db.prepare('SELECT * FROM admins WHERE id=?').get(req.params.id) || (() => { throw notFound(); })();
  if (old.id === req.admin.id) throw conflict('You cannot delete your own account');
  db.prepare('DELETE FROM admins WHERE id=?').run(old.id);
  res.status(204).end();
}));
r.use('/administrators', adm);

// ---- Settings and connected interfaces ---------------------------------------
const set = express.Router();
set.use(requireSection('settings'));
set.get('/', (req, res) => res.json(Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map((x) => [x.key, x.value]))));
set.put('/', wrap((req, res) => {
  const ins = db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  db.transaction(() => Object.entries(req.body || {}).forEach(([k, v]) => ins.run(String(k).slice(0, 60), String(v).slice(0, 500))))();
  res.status(204).end();
}));
set.get('/interfaces', (req, res) => res.json(db.prepare(`SELECT a.id, a.name, a.last_sync_at lastSyncAt, a.created_at createdAt,
  (SELECT COUNT(*) FROM installations i WHERE i.app_id=a.id) installations FROM apps a ORDER BY a.created_at`).all()));
set.post('/interfaces', wrap((req, res) => { // the key is shown once; only its hash is stored
  const name = String(req.body?.name || '').trim();
  if (!name) throw bad('Name is required');
  const key = crypto.randomBytes(24).toString('hex'), id = uid('app_');
  db.prepare('INSERT INTO apps(id,name,api_key_hash,created_at) VALUES(?,?,?,?)').run(id, name, sha256(key), now());
  res.status(201).json({ id, name, apiKey: key });
}));
r.use('/settings', set);

// ---- Churches directory ----------------------------------------------------
const ch = express.Router();
ch.use(requireSection('churches'));
ch.get('/', (req, res) => res.json(churches.getStatus()));
ch.post('/sync', wrap(async (req, res) => {
  res.json(await churches.syncFromUrl({ force: Boolean(req.body?.force) }));
}));
r.use('/churches', ch);

// ---- SEO & Indexing --------------------------------------------------------
let seo = null;
try { seo = require('./seo'); } catch { seo = null; }
const seoRouter = express.Router();
seoRouter.use(requireSection('seo'));
const ensureSeo = () => {
  if (!seo) throw new HttpError(503, 'src/seo.js is missing. Save src/seo.js and restart the server.');
  return seo;
};
seoRouter.get('/', wrap((req, res) => res.json(ensureSeo().getConfig(req))));
seoRouter.put('/', wrap((req, res) => res.json(ensureSeo().saveConfig(req.body || {}))));
seoRouter.post('/indexnow/key', wrap((req, res) => res.json(ensureSeo().generateIndexNowKey())));
seoRouter.post('/indexnow/submit', wrap(async (req, res) => {
  res.json(await ensureSeo().submitIndexNow(req));
}));
r.use('/seo', seoRouter);

module.exports = r;