const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);
const notFound = (m) => new HttpError(404, m || 'Not found');
const conflict = (m) => new HttpError(409, m);
const uid = (p) => p + crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const LEGAL_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
};
const ALLOWED_LEGAL_MIMES = new Set([
  'application/pdf',
  'application/json',
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'text/html',
]);
const WORD_MIMES = new Set([
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

function validateLegalJsonText(rawText, filename) {
  const clean = rawText.replace(/^\uFEFF/, '').trim();
  let parsed;
  try { parsed = JSON.parse(clean); }
  catch { throw bad(`"${filename}" is not valid JSON`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw bad(`Legal JSON "${filename}" must be a JSON object`);
  }
  if (!Array.isArray(parsed.sections) || parsed.sections.length === 0) {
    throw bad(`Legal JSON "${filename}" must contain a non-empty "sections" array`);
  }
  const hasRenderableSection = parsed.sections.some((sec) => {
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) return false;
    const title = String(sec.title ?? sec.heading ?? '').trim();
    const content = String(sec.content ?? sec.body ?? '').trim();
    const bullets = Array.isArray(sec.bullets) ? sec.bullets : Array.isArray(sec.items) ? sec.items : [];
    const hasBullet = bullets.some((b) => String(b ?? '').trim().length > 0);
    return title.length > 0 || content.length > 0 || hasBullet;
  });
  if (!hasRenderableSection) {
    throw bad(`Legal JSON "${filename}" must include at least one section with a title, content, or bullets`);
  }
}

// Stores an uploaded file (multer memory file) and returns its id.
function saveFile(file, kind) {
  if (!file.buffer || file.buffer.length === 0) throw bad(`"${file.originalname || 'file'}" cannot be empty`);
  const ext = path.extname(file.originalname || '').toLowerCase();
  let mime = String(file.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();

  if (kind === 'legal') {
    if (ext === '.doc' || ext === '.docx' || WORD_MIMES.has(mime)) {
      throw bad('Word documents (.doc, .docx) are not supported. Upload PDF (.pdf), structured JSON (.json), Markdown (.md), HTML (.html), or plain text (.txt).');
    }
    const extMime = LEGAL_MIME_BY_EXT[ext];
    if (extMime && (!mime || mime === 'application/octet-stream' || (mime === 'text/plain' && ext !== '.txt'))) {
      mime = extMime;
    }
    if (!ALLOWED_LEGAL_MIMES.has(mime)) {
      throw bad(`Unsupported legal document format "${file.originalname}". Upload PDF (.pdf), JSON (.json), Markdown (.md), HTML (.html), or plain text (.txt).`);
    }
    if (mime === 'application/json') {
      validateLegalJsonText(file.buffer.toString('utf8'), file.originalname || 'legal.json');
    } else if (mime !== 'application/pdf' && !file.buffer.toString('utf8').trim()) {
      throw bad(`"${file.originalname}" cannot be empty`);
    }
  } else {
    const isJsonUpload = mime === 'application/json' || ext === '.json';
    if (kind === 'json' || (kind === 'any' && isJsonUpload)) {
      try { JSON.parse(file.buffer.toString('utf8').replace(/^\uFEFF/, '')); }
      catch { throw bad(`"${file.originalname}" is not valid JSON`); }
      if (ext === '.json') mime = 'application/json';
    }
    if (kind === 'image' && !/^image\//.test(mime)) throw bad(`"${file.originalname}" is not an image`);
  }

  const id = uid('f_');
  fs.writeFileSync(path.join(db.UPLOADS, id), file.buffer);
  db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?)')
    .run(id, file.originalname, mime, file.size, sha256(file.buffer), now());
  return id;
}

// What the apps need to download and check a file.
function fileInfo(id) {
  if (!id) return null;
  const f = db.prepare('SELECT * FROM files WHERE id=?').get(id);
  return f && { id: f.id, url: (process.env.PUBLIC_URL || '') + '/files/' + f.id, name: f.original_name, mime: f.mime, size: f.size, sha256: f.sha256 };
}

// Whole-number percentages that always add up to 100 (largest remainder method).
function shares(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return counts.map(() => 0);
  const raw = counts.map((c) => (c / total) * 100), out = raw.map(Math.floor);
  let rest = 100 - out.reduce((a, b) => a + b, 0);
  raw.map((r, i) => [r - out[i], i]).sort((a, b) => b[0] - a[0]).slice(0, rest).forEach(([, i]) => out[i]++);
  return out;
}

module.exports = { HttpError, bad, notFound, conflict, uid, now, wrap, sha256, saveFile, fileInfo, shares };
