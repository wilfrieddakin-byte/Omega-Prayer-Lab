// Everything the mobile apps call. Authenticated with the X-App-Key header.
const express = require('express');
const db = require('./db');
const { registry } = require('./content');
const churches = require('./churches');
const { appAuth } = require('./auth');
const { bad, now, sha256, wrap } = require('./util');
const { validateAgeRange } = require('./ageRange');

const r = express.Router();
r.use(appAuth);

// File links are rebuilt from the file id with the CURRENT PUBLIC_URL on every sync, so a domain change
// never leaves old addresses inside already-published items.
const publicBase = () => (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const withCurrentUrls = (v) => Array.isArray(v) ? v.map(withCurrentUrls)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) =>
      [k, k === 'url' && typeof v.id === 'string' && v.id.startsWith('f_') ? `${publicBase()}/files/${v.id}` : withCurrentUrls(x)]))
  : v;

const iso = (v, what) => { const d = new Date(v ?? Date.now()); if (isNaN(d)) throw bad(`${what} is not a valid date`); return d.toISOString(); };
const text = (v, what, max = 200) => { const s = String(v ?? '').trim(); if (!s || s.length > max) throw bad(`${what} is required`); return s; };

function touchInstallation(appId, id, extra = {}) {
  const t = now();
  db.prepare(`INSERT INTO installations(id,app_id,language,app_version,platform,age_range,first_seen,last_seen) VALUES(@id,@appId,@language,@appVersion,@platform,@ageRange,@t,@t)
    ON CONFLICT(id) DO UPDATE SET last_seen=@t, language=COALESCE(@language,language), app_version=COALESCE(@appVersion,app_version), platform=COALESCE(@platform,platform), age_range=COALESCE(@ageRange,age_range)`)
    .run({ id, appId, t, language: extra.language ?? null, appVersion: extra.appVersion ?? null, platform: extra.platform ?? null, ageRange: extra.ageRange ?? null });
}

// First launch (and any later launch): tells the backend this installation exists.
r.post('/installations', wrap((req, res) => {
  const b = req.body || {};
  const ageRange = b.ageRange != null && b.ageRange !== '' ? validateAgeRange(b.ageRange) : null;
  touchInstallation(req.appRow.id, text(b.installationId, 'installationId'), { language: b.language, appVersion: b.appVersion, platform: b.platform, ageRange });
  res.status(204).end();
}));

// "What changed since revision N?"  The app stores the returned `revision` after it has downloaded every file.
r.get('/sync', wrap((req, res) => {
  let since = parseInt(req.query.since, 10) || 0;
  const head = db.prepare('SELECT COALESCE(MAX(rev),0) r FROM changes').get().r;
  const reset = since > head; // the server was reset: tell the app to start over
  if (reset) since = 0;
  const rows = db.prepare('SELECT item_type t, item_id i, MAX(rev) rev FROM changes WHERE rev>? GROUP BY item_type, item_id ORDER BY rev').all(since);
  const changes = rows.map((c) => { // only the latest state of each item, read from the published snapshot
    const lookup = c.t === 'church_directory' ? churches.registryEntry : registry[c.t];
    if (typeof lookup !== 'function') return null;
    const cur = lookup(c.i);
    if (!cur || !cur.action) return null;
    return {
      type: c.t,
      action: cur.action,
      ...withCurrentUrls(cur.payload || {}),
      id: c.i,
      ...(c.t === 'church_directory' ? { revision: c.rev } : {}),
    };
  }).filter(Boolean);
  db.prepare('UPDATE apps SET last_sync_at=? WHERE id=?').run(now(), req.appRow.id);
  const inst = req.get('X-Installation-Id');
  if (inst) touchInstallation(req.appRow.id, inst);
  res.json({ revision: head, reset, serverTime: now(), changes });
}));

// Direct fetch / conditional check for the published church directory.
// Allows existing installs to recover even if their sync cursor missed the publish revision.
r.get('/churches', wrap((req, res) => {
  const cur = churches.registryEntry(churches.DIRECTORY_ID);
  if (!cur || cur.action !== 'upsert' || !cur.payload) {
    return res.status(404).json({
      error: 'church_directory_unavailable',
      message: 'No church directory is currently published.',
    });
  }
  const payload = withCurrentUrls(cur.payload);
  const currentSha = String(payload.file?.sha256 || '').toLowerCase();
  const clientSha = String(req.query.sha256 || '').trim().toLowerCase();
  if (clientSha && currentSha && clientSha === currentSha) {
    return res.status(304).end();
  }
  const revRow = db.prepare('SELECT MAX(rev) rev FROM changes WHERE item_type=? AND item_id=?')
    .get('church_directory', churches.DIRECTORY_ID);
  const inst = req.get('X-Installation-Id');
  if (inst) touchInstallation(req.appRow.id, inst);
  res.json({
    type: 'church_directory',
    action: 'upsert',
    ...payload,
    id: churches.DIRECTORY_ID,
    revision: revRow?.rev || 0,
  });
}));

// Direct fetch / conditional check for all currently published legal documents (terms:fr, terms:en, privacy:fr, privacy:en).
// Allows the app to sync or self-heal legal documents every time without waiting on /sync revision history.
r.get('/legal', wrap((req, res) => {
  const rows = db.prepare(`SELECT doc_type, lang, published_json FROM legal_documents
    WHERE status='published' AND published_json IS NOT NULL ORDER BY doc_type, lang`).all();
  const head = db.prepare('SELECT COALESCE(MAX(rev),0) r FROM changes').get().r;
  const revRow = db.prepare("SELECT COALESCE(MAX(rev),0) rev FROM changes WHERE item_type='legal'").get();
  const documents = rows.map((row) => {
    const payload = withCurrentUrls(JSON.parse(row.published_json));
    return {
      type: 'legal',
      action: 'upsert',
      ...payload,
      id: payload.id || `${row.doc_type}:${row.lang}`,
    };
  });
  const fingerprint = sha256(JSON.stringify(documents.map((d) => [d.id, d.version, d.file?.sha256 || ''])));
  const etag = `"${fingerprint}"`;
  res.set({ ETag: etag, 'Cache-Control': 'no-cache' });
  const ifNoneMatch = String(req.get('If-None-Match') || '').trim();
  const clientSha = String(req.query.sha256 || '').trim().toLowerCase();
  const inst = req.get('X-Installation-Id');
  if (inst) touchInstallation(req.appRow.id, inst);
  if ((ifNoneMatch && ifNoneMatch === etag) || (clientSha && clientSha === fingerprint)) {
    return res.status(304).end();
  }
  res.json({
    revision: head,
    legalRevision: revRow?.rev || 0,
    sha256: fingerprint,
    serverTime: now(),
    documents,
  });
}));

// Activity batches. eventId makes retries safe (duplicates are ignored).
// campaign_view = the notification panel showed the campaign; campaign_click = the user pressed its button.
const EVENT_TYPES = ['registration', 'app_open', 'usage', 'campaign_view', 'campaign_click'];
r.post('/events', wrap((req, res) => {
  const list = Array.isArray(req.body?.events) ? req.body.events : [];
  if (!list.length || list.length > 200) throw bad('Send between 1 and 200 events');
  const ins = db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?)');
  let accepted = 0;
  let discarded = 0;
  const resetAt = db.prepare("SELECT value FROM settings WHERE key='analytics_reset_at'").get()?.value;
  db.transaction(() => list.forEach((e) => {
    if (!EVENT_TYPES.includes(e.type)) throw bad(`Unknown event type "${e.type}"`);
    if (e.type.startsWith('campaign_') && !(typeof e.payload?.campaignId === 'string' && e.payload.campaignId.length > 0 && e.payload.campaignId.length <= 64)) throw bad('payload.campaignId is required for campaign events');
    const inst = text(e.installationId, 'installationId');
    const occurredAt = iso(e.occurredAt, 'occurredAt');
    let payloadToStore = e.payload ?? {};
    let regAgeRange = null;
    if (e.type === 'registration' && e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) && e.payload.ageRange != null && e.payload.ageRange !== '') {
      regAgeRange = validateAgeRange(e.payload.ageRange);
      const { ageRange: _stripped, ...restPayload } = e.payload;
      payloadToStore = restPayload;
    }
    if (resetAt && occurredAt < resetAt) { discarded++; return; }
    touchInstallation(req.appRow.id, inst, regAgeRange ? { ageRange: regAgeRange } : {});
    accepted += ins.run(text(e.eventId, 'eventId'), req.appRow.id, inst, e.type, occurredAt, now(), JSON.stringify(payloadToStore)).changes;
  }))();
  res.json({ accepted, duplicates: list.length - accepted - discarded, discarded });
}));

// Purchases and donations, reported by the app AFTER its own payment verification.
// Re-sending the same transactionId updates its status (e.g. paid -> refunded).
r.post('/transactions', wrap((req, res) => {
  const list = Array.isArray(req.body?.transactions) ? req.body.transactions : [];
  if (!list.length || list.length > 100) throw bad('Send between 1 and 100 transactions');
  const up = db.prepare(`INSERT INTO transactions(transaction_id,app_id,installation_id,kind,product_id,product_title,amount_xof,currency,amount,status,paid_at,provider_ref,created_at,updated_at)
    VALUES(@transaction_id,@app_id,@installation_id,@kind,@product_id,@product_title,@amount_xof,@currency,@amount,@status,@paid_at,@provider_ref,@t,@t)
    ON CONFLICT(transaction_id) DO UPDATE SET status=excluded.status, provider_ref=COALESCE(excluded.provider_ref,provider_ref),
      currency=excluded.currency, amount=COALESCE(excluded.amount,amount), updated_at=excluded.updated_at`);
  db.transaction(() => list.forEach((x) => {
    if (!['purchase', 'donation'].includes(x.kind)) throw bad('kind must be purchase or donation');
    if (!['paid', 'pending', 'failed', 'refunded'].includes(x.status ?? 'paid')) throw bad('Invalid status');
    const amountXof = Number(x.amountXof);
    if (!Number.isFinite(amountXof) || amountXof < 0) throw bad('amountXof must be 0 or more');
    const currency = x.currency == null || x.currency === '' ? 'XOF' : String(x.currency).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw bad('currency must be a 3-letter ISO code');
    const rawAmount = x.amount !== undefined && x.amount !== null && x.amount !== '' ? Number(x.amount) : amountXof;
    if (!Number.isFinite(rawAmount) || rawAmount < 0) throw bad('amount must be 0 or more');
    if (x.kind === 'purchase' && !x.productId) throw bad('productId is required for a purchase');
    const inst = text(x.installationId, 'installationId');
    touchInstallation(req.appRow.id, inst);
    const prayer = x.productId && db.prepare('SELECT title FROM prayers WHERE id=?').get(x.productId);
    up.run({
      transaction_id: text(x.transactionId, 'transactionId'),
      app_id: req.appRow.id,
      installation_id: inst,
      kind: x.kind,
      product_id: x.productId ?? null,
      product_title: x.kind === 'donation' ? 'Donation' : prayer?.title || x.productTitle || x.productId,
      amount_xof: amountXof,
      currency,
      amount: rawAmount,
      status: x.status ?? 'paid',
      paid_at: iso(x.paidAt, 'paidAt'),
      provider_ref: x.providerRef ?? null,
      t: now(),
    });
  }))();
  res.status(204).end();
}));

module.exports = r;
