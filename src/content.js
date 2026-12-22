// Prayers, Bible citations, campaigns and legal documents share one lifecycle:
//   draft -> publish (version +1, snapshot saved, change logged) -> unpublish / delete (change logged).
// Apps only ever receive the published snapshot, so unpublished edits never leak.
const express = require('express');
const multer = require('multer');
const db = require('./db');
const { bad, notFound, conflict, uid, now, wrap, saveFile, fileInfo } = require('./util');
const { requireSection } = require('./auth');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: (+process.env.MAX_UPLOAD_MB || 10) * 1048576, files: 4 } });
const has = (b, k) => b[k] !== undefined;
const str = (v) => String(v ?? '').trim();
const UNITS = ['days', 'weeks', 'months'];
const unit = (u) => (UNITS.includes(u) ? u : 'days');
const LICENCE_UNITS = ['MONTHS', 'YEARS'];
const LINK = /^(?:(?:https?|omega):\/\/\S+|mailto:\S+@\S+\.\S+)$/i; // https://..., omega://..., or mailto:...
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function licenceDuration(b, e = {}) {
  const rawObj = b.licenceDuration && typeof b.licenceDuration === 'object' ? b.licenceDuration : null;
  const rawVal = has(b, 'licenceDurationValue') ? b.licenceDurationValue : rawObj?.value;
  const rawUnit = has(b, 'licenceDurationUnit') ? b.licenceDurationUnit : rawObj?.unit;
  let value = rawVal !== undefined && rawVal !== '' && rawVal != null ? Number(rawVal) : (e.licence_duration_value ?? 1);
  if (!Number.isInteger(value) || value < 1) throw bad('Licence duration value must be a positive whole number');
  let durUnit = rawUnit !== undefined && rawUnit !== '' && rawUnit != null ? String(rawUnit).trim().toUpperCase() : (e.licence_duration_unit || 'YEARS');
  if (durUnit === 'MONTH') durUnit = 'MONTHS';
  if (durUnit === 'YEAR') durUnit = 'YEARS';
  if (!LICENCE_UNITS.includes(durUnit)) throw bad('Licence duration unit must be MONTHS or YEARS');
  return { licence_duration_value: value, licence_duration_unit: durUnit };
}

function price(v) { // empty or 0 = free, positive = price in XOF
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw bad('Price must be empty, 0 or a positive number');
  return n;
}
function conditions(v) { // the three availability conditions; the app applies them cumulatively
  if (typeof v === 'string') { try { v = JSON.parse(v || '{}'); } catch { throw bad('conditions must be valid JSON'); } }
  v = v || {};
  const p = v.previousPurchase || {}, w = v.afterRegistration || {};
  const out = {
    previousPurchase: { enabled: !!p.enabled, prayerId: p.prayerId || null, delayValue: Math.max(0, +p.delayValue || 0), delayUnit: unit(p.delayUnit) },
    audience: v.audience === 'new' ? 'new' : 'all',
    afterRegistration: { value: Math.max(0, +w.value || 0), unit: unit(w.unit) }, // value 0 = immediately
  };
  if (out.previousPurchase.enabled && !out.previousPurchase.prayerId) throw bad('Choose the prayer users must have purchased');
  return out;
}
const base = (r) => ({ id: r.id, status: r.status, version: r.version, publishedAt: r.published_at, updatedAt: r.updated_at, createdAt: r.created_at });

const specs = [
  {
    path: 'prayers', section: 'prayers', table: 'prayers', type: 'prayer', files: { file: 'json' },
    parse: (b, f, e = {}) => ({
      title: has(b, 'title') ? str(b.title) : e.title ?? '',
      price_xof: has(b, 'priceXof') ? price(b.priceXof) : e.price_xof ?? null,
      file_id: f.file || e.file_id || null,
      conditions: JSON.stringify(has(b, 'conditions') ? conditions(b.conditions) : e.conditions ? JSON.parse(e.conditions) : conditions({})),
      ...licenceDuration(b, e),
    }),
    validate(r) {
      if (!r.title) return 'Title is required';
      if (!r.file_id) return 'Upload the prayer JSON file first';
      const c = JSON.parse(r.conditions).previousPurchase;
      if (c.enabled && !db.prepare("SELECT 1 FROM prayers WHERE id=? AND status='published' AND id<>?").get(c.prayerId, r.id)) return 'The required prayer must be a different, published prayer';
    },
    toPayload: (r) => ({
      id: r.id, title: r.title, priceXof: r.price_xof > 0 ? r.price_xof : 0, isFree: !(r.price_xof > 0), version: r.version,
      licenceDurationValue: r.licence_duration_value || 1,
      licenceDurationUnit: r.licence_duration_unit || 'YEARS',
      licenceDuration: { value: r.licence_duration_value || 1, unit: String(r.licence_duration_unit || 'YEARS').toLowerCase() },
      file: fileInfo(r.file_id), conditions: JSON.parse(r.conditions),
    }),
    toAdmin: (r) => ({
      ...base(r), title: r.title, priceXof: r.price_xof, isFree: !(r.price_xof > 0),
      licenceDurationValue: r.licence_duration_value || 1,
      licenceDurationUnit: r.licence_duration_unit || 'YEARS',
      file: fileInfo(r.file_id), conditions: JSON.parse(r.conditions),
    }),
  },
  {
    path: 'citations', section: 'citations', table: 'citations', type: 'citation', files: { file: 'json' },
    parse: (b, f, e = {}) => {
      const year = has(b, 'year') ? Number(b.year) : e.year;
      if (!Number.isInteger(year) || year < 2000 || year > 2200) throw bad('Enter a valid year');
      return { year, file_id: f.file || e.file_id || null };
    },
    validate: (r) => (!r.file_id ? 'Upload the citations JSON file first' : null),
    toPayload: (r) => ({ id: r.id, year: r.year, version: r.version, file: fileInfo(r.file_id) }),
    toAdmin: (r) => ({ ...base(r), year: r.year, file: fileInfo(r.file_id) }),
  },
  {
    path: 'campaigns', section: 'campaigns', table: 'campaigns', type: 'campaign', files: { imageFr: 'image', imageEn: 'image' },
    parse(b, f, e = {}) {
      const g = (k, col) => (has(b, k) ? str(b[k]) : e[col] ?? '');
      const o = { name: g('name', 'name'), title_fr: g('titleFr', 'title_fr'), title_en: g('titleEn', 'title_en'), body_fr: g('bodyFr', 'body_fr'), body_en: g('bodyEn', 'body_en'),
        link: g('link', 'link'), start_date: g('start', 'start_date'), end_date: g('end', 'end_date'), image_fr_id: f.imageFr || e.image_fr_id || null, image_en_id: f.imageEn || e.image_en_id || null };
      if (!o.name) throw bad('Campaign name is required');
      if (o.link && !LINK.test(o.link)) throw bad('Target link must use https://, http://, mailto:, or omega://');
      return o;
    },
    validate(r) {
      if (!r.title_fr || !r.title_en) return 'French and English titles are required';
      if (!LINK.test(r.link || '')) return 'A valid target link is required';
      if (!DATE.test(r.start_date || '') || !DATE.test(r.end_date || '') || r.end_date < r.start_date) return 'Display dates are required and the end date cannot be before the start date';
      if (!r.image_fr_id && !r.image_en_id) return 'Upload at least one image (FR or EN)';
    },
    toPayload(r) { // if one language image is missing, the other is used (imageIsFallback tells the app)
      const fr = r.image_fr_id || r.image_en_id, en = r.image_en_id || r.image_fr_id;
      return { id: r.id, name: r.name, link: r.link, displayFrom: r.start_date, displayUntil: r.end_date, version: r.version,
        fr: { title: r.title_fr, body: r.body_fr, image: fileInfo(fr), imageIsFallback: !r.image_fr_id },
        en: { title: r.title_en, body: r.body_en, image: fileInfo(en), imageIsFallback: !r.image_en_id } };
    },
    toAdmin: (r) => ({ ...base(r), name: r.name, titleFr: r.title_fr, titleEn: r.title_en, bodyFr: r.body_fr, bodyEn: r.body_en, link: r.link, start: r.start_date, end: r.end_date, imageFr: fileInfo(r.image_fr_id), imageEn: fileInfo(r.image_en_id) }),
  },
  {
    path: 'legal', section: 'legal', table: 'legal_documents', type: 'legal', files: { file: 'legal' },
    changeId: (r) => `${r.doc_type}:${r.lang}`,
    // The app asks for "terms:fr" etc. and gets the latest published version of it.
    current: (id) => { const [t, l] = id.split(':'); return db.prepare("SELECT * FROM legal_documents WHERE doc_type=? AND lang=? ORDER BY (status='published') DESC, version DESC LIMIT 1").get(t, l); },
    parse(b, f, e = {}) {
      const doc_type = has(b, 'docType') ? b.docType : e.doc_type, lang = has(b, 'lang') ? b.lang : e.lang;
      if (!['terms', 'privacy'].includes(doc_type)) throw bad('docType must be terms or privacy');
      if (!['fr', 'en'].includes(lang)) throw bad('lang must be fr or en');
      return { doc_type, lang, file_id: f.file || e.file_id || null };
    },
    validate: (r) => (!r.file_id ? 'Upload the document first' : null),
    nextVersion: (r) => db.prepare('SELECT COALESCE(MAX(version),0)+1 v FROM legal_documents WHERE doc_type=? AND lang=?').get(r.doc_type, r.lang).v,
    afterPublish: (r) => db.prepare("UPDATE legal_documents SET status='archived' WHERE doc_type=? AND lang=? AND id<>? AND status='published'").run(r.doc_type, r.lang, r.id), // older versions stay downloadable by admins
    immutable: (r) => r.status !== 'draft',
    canDelete: (r) => r.status === 'draft',
    toPayload: (r) => ({ id: `${r.doc_type}:${r.lang}`, docType: r.doc_type, lang: r.lang, version: r.version, publishedAt: r.published_at, file: fileInfo(r.file_id) }),
    toAdmin: (r) => ({ ...base(r), docType: r.doc_type, lang: r.lang, file: fileInfo(r.file_id) }),
  },
];

const registry = {}; // item type -> id => { action, payload } : what the app should do with this item right now
for (const s of specs) {
  s.current = s.current || ((id) => db.prepare(`SELECT * FROM ${s.table} WHERE id=?`).get(id));
  s.changeId = s.changeId || ((r) => r.id);
  registry[s.type] = (id) => {
    const r = s.current(id);
    if (!r) return { action: 'delete' };
    if (r.status === 'published' && r.published_json) return { action: 'upsert', payload: JSON.parse(r.published_json) };
    return { action: 'unpublish' };
  };
}

const ingest = (req, s) => { // saves uploaded files, returns { fieldName: fileId }
  const out = {};
  for (const [name, kind] of Object.entries(s.files)) if (req.files?.[name]?.[0]) out[name] = saveFile(req.files[name][0], kind);
  return out;
};

function mount(router) {
  for (const s of specs) {
    const r = express.Router();
    const get = (id) => db.prepare(`SELECT * FROM ${s.table} WHERE id=?`).get(id) || (() => { throw notFound(); })();
    const out = (row) => ({ ...s.toAdmin(row), hasUnpublishedChanges: row.status === 'published' && row.published_json !== JSON.stringify(s.toPayload(row)) });
    const up = upload.fields(Object.keys(s.files).map((name) => ({ name, maxCount: 1 })));
    r.use(requireSection(s.section));

    r.get('/', wrap((req, res) => res.json(db.prepare(`SELECT * FROM ${s.table} ORDER BY updated_at DESC`).all().map(out))));
    r.get('/:id', wrap((req, res) => res.json(out(get(req.params.id)))));

    r.post('/', up, wrap((req, res) => {
      const vals = s.parse(req.body || {}, ingest(req, s)), t = now(), id = uid(s.type[0] + '_');
      const all = { id, ...vals, status: 'draft', version: 0, created_at: t, updated_at: t };
      db.prepare(`INSERT INTO ${s.table} (${Object.keys(all)}) VALUES (${Object.keys(all).map((k) => '@' + k)})`).run(all);
      res.status(201).json(out(get(id)));
    }));

    r.put('/:id', up, wrap((req, res) => {
      const row = get(req.params.id);
      if (s.immutable?.(row)) throw conflict('Published and archived versions cannot be edited; upload a new version instead');
      const all = { ...s.parse(req.body || {}, ingest(req, s), row), updated_at: now() }; // editing never changes what apps receive until you publish
      db.prepare(`UPDATE ${s.table} SET ${Object.keys(all).map((k) => k + '=@' + k)} WHERE id=@id`).run({ ...all, id: row.id });
      res.json(out(get(row.id)));
    }));

    r.post('/:id/publish', wrap((req, res) => {
      const row = get(req.params.id), err = s.validate(row);
      if (err) throw bad(err);
      db.transaction(() => {
        const version = s.nextVersion ? s.nextVersion(row) : row.version + 1, t = now();
        db.prepare(`UPDATE ${s.table} SET status='published', version=?, published_at=?, updated_at=? WHERE id=?`).run(version, t, t, row.id);
        const fresh = get(row.id);
        db.prepare(`UPDATE ${s.table} SET published_json=? WHERE id=?`).run(JSON.stringify(s.toPayload(fresh)), row.id);
        s.afterPublish?.(fresh);
        db.logChange(s.type, s.changeId(fresh), 'upsert', version);
      })();
      res.json(out(get(row.id)));
    }));

    r.post('/:id/unpublish', wrap((req, res) => {
      const row = get(req.params.id);
      if (s.noUnpublish) throw conflict('Publish a newer version instead');
      if (row.status !== 'published') throw conflict('Not published');
      db.transaction(() => {
        db.prepare(`UPDATE ${s.table} SET status='unpublished', published_json=NULL, updated_at=? WHERE id=?`).run(now(), row.id);
        db.logChange(s.type, s.changeId(row), 'unpublish', row.version);
      })();
      res.json(out(get(row.id)));
    }));

    r.delete('/:id', wrap((req, res) => {
      const row = get(req.params.id);
      if (s.canDelete && !s.canDelete(row)) throw conflict('Only drafts can be deleted');
      db.transaction(() => {
        db.prepare(`DELETE FROM ${s.table} WHERE id=?`).run(row.id);
        if (row.version > 0) db.logChange(s.type, s.changeId(row), 'delete', row.version); // tombstone so offline apps learn about it
      })();
      res.status(204).end();
    }));

    router.use('/' + s.path, r);
  }
}

module.exports = { mount, registry };
