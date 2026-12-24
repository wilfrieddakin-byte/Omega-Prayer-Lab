const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { wrap } = require('./util');
let seo = null;
try { seo = require('./seo'); } catch { seo = null; }

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { // optional CORS for the admin web interface
  const o = process.env.CORS_ORIGIN;
  if (o) {
    res.set({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
    if (req.method === 'OPTIONS') return res.status(204).end();
  }
  next();
});
app.use(express.json({ limit: '1mb' }));

// Downloads for the apps. Paid prayer files are downloadable by design: the app keeps them locked until the user has paid.
// File ids are random and files never change, so they can be cached for good.
app.get('/files/:id', wrap((req, res) => {
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Not found' });
  res.set({ ETag: `"${f.sha256}"`, 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Type': f.mime || 'application/octet-stream',
    'Content-Disposition': `inline; filename="${encodeURIComponent(f.original_name || f.id)}"` });
  if (req.get('If-None-Match') === `"${f.sha256}"`) return res.status(304).end();
  res.sendFile(path.join(db.UPLOADS, f.id));
}));

app.use('/api/v1', require('./appApi'));
app.use('/admin', require('./adminApi'));
app.get('/health', (req, res) => res.json({ ok: true }));

// Public read-only landing page configuration (currently only the Google Play link)
app.get('/public/config', wrap((req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key='playStoreUrl'").get();
  const raw = String(row?.value || '').trim();
  const playStoreUrl = /^https?:\/\/\S+$/i.test(raw) ? raw : '';
  res.set({ 'Cache-Control': 'no-cache' });
  res.json({ playStoreUrl });
}));

// Public read-only listing of the latest published legal documents for the landing page
app.get('/public/legal', wrap((req, res) => {
  const rows = db.prepare(`SELECT id, doc_type, lang, version, file_id, published_at, updated_at, published_json
    FROM legal_documents
    WHERE status='published'
    ORDER BY doc_type ASC, lang ASC, version DESC, COALESCE(published_at, updated_at) DESC`).all();
  const seen = new Set();
  const documents = [];
  for (const row of rows) {
    const key = `${row.doc_type}:${row.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let p = {};
    if (row.published_json) {
      try { p = JSON.parse(row.published_json) || {}; } catch { p = {}; }
    }
    let f = p.file && p.file.id ? p.file : null;
    if (!f && row.file_id) {
      const dbFile = db.prepare('SELECT id, original_name, mime FROM files WHERE id=?').get(row.file_id);
      if (dbFile) {
        f = {
          id: dbFile.id,
          name: dbFile.original_name || `${row.doc_type}-${row.lang}`,
          mime: dbFile.mime || 'application/octet-stream',
        };
      }
    }
    documents.push({
      id: p.id || key,
      docType: row.doc_type,
      lang: row.lang,
      version: p.version || row.version || 0,
      publishedAt: p.publishedAt || row.published_at || row.updated_at || null,
      file: f && f.id ? {
        id: f.id,
        url: `/files/${f.id}`,
        mime: f.mime || 'application/octet-stream',
        name: f.originalName || f.name || `${row.doc_type}-${row.lang}`,
      } : null,
    });
  }
  res.set({ 'Cache-Control': 'no-store' });
  res.json({ documents });
}));

// Serve static assets from ../public (explicit routes handle / and /control)
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR, {
  index: false,
  etag: true,
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html') || filePath.endsWith('control.html')) {
      res.setHeader('Cache-Control', 'no-store');
    }
  },
}));
// SEO & indexing endpoints (active once src/seo.js is present)
app.get('/sitemap.xml', wrap((req, res) => {
  if (!seo) return res.status(503).type('text/plain').send('src/seo.js is missing.');
  res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  res.send(seo.buildSitemapXml(req));
}));
app.get('/robots.txt', wrap((req, res) => {
  if (!seo) return res.status(503).type('text/plain').send('src/seo.js is missing.');
  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  res.send(seo.buildRobotsTxt(req));
}));
app.get('/:key([a-zA-Z0-9-]{8,128}).txt', wrap((req, res, next) => {
  if (!seo) return next();
  const cfg = seo.getConfig(req);
  if (!cfg.indexnowKey || req.params.key !== cfg.indexnowKey) return next();
  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  res.send(cfg.indexnowKey);
}));

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  if (!seo) return res.sendFile(indexPath);
  try {
    const html = fs.readFileSync(indexPath, 'utf8');
    res.type('html').send(seo.injectMetaTags(html, req));
  } catch {
    res.sendFile(indexPath);
  }
});
app.get(['/control', '/control/'], (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  res.sendFile(path.join(PUBLIC_DIR, 'control.html'));
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'That value already exists' });
  if (err.name === 'MulterError') return res.status(400).json({ error: err.message });
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

module.exports = app;