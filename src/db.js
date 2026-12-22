const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DATA = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(path.join(DATA, 'uploads'), { recursive: true });

const db = new Database(path.join(DATA, 'app.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.UPLOADS = path.join(DATA, 'uploads');

const COMMON = `status TEXT NOT NULL DEFAULT 'draft', version INTEGER NOT NULL DEFAULT 0,
  published_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT`;

db.exec(`
CREATE TABLE IF NOT EXISTS apps(id TEXT PRIMARY KEY, name TEXT NOT NULL, api_key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_sync_at TEXT);
CREATE TABLE IF NOT EXISTS admins(id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor', permissions TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, original_name TEXT, mime TEXT, size INTEGER, sha256 TEXT, created_at TEXT);

-- One line per publish / unpublish / delete. Apps ask "what changed since revision N?"
CREATE TABLE IF NOT EXISTS changes(rev INTEGER PRIMARY KEY AUTOINCREMENT, item_type TEXT NOT NULL, item_id TEXT NOT NULL,
  action TEXT NOT NULL, version INTEGER, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_changes_item ON changes(item_type, item_id);

CREATE TABLE IF NOT EXISTS prayers(id TEXT PRIMARY KEY, title TEXT NOT NULL, price_xof REAL, file_id TEXT, conditions TEXT NOT NULL,
  licence_duration_value INTEGER NOT NULL DEFAULT 1, licence_duration_unit TEXT NOT NULL DEFAULT 'YEARS', ${COMMON});
CREATE TABLE IF NOT EXISTS citations(id TEXT PRIMARY KEY, year INTEGER NOT NULL UNIQUE, file_id TEXT, ${COMMON});
CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY, name TEXT NOT NULL, title_fr TEXT, title_en TEXT, body_fr TEXT, body_en TEXT,
  image_fr_id TEXT, image_en_id TEXT, link TEXT, start_date TEXT, end_date TEXT, ${COMMON});
-- Each row is one version of one document. status: draft | published | archived
CREATE TABLE IF NOT EXISTS legal_documents(id TEXT PRIMARY KEY, doc_type TEXT NOT NULL, lang TEXT NOT NULL, file_id TEXT, ${COMMON});

-- Worldwide churches directory synced daily from gcatholic-data (stores raw + slim mobile JSON)
CREATE TABLE IF NOT EXISTS church_directory(
  id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, raw_file_id TEXT, slim_file_id TEXT,
  raw_sha256 TEXT, slim_sha256 TEXT, church_count INTEGER NOT NULL DEFAULT 0, category_counts TEXT NOT NULL DEFAULT '{}',
  source_generated_at TEXT, last_synced_at TEXT, last_status TEXT, last_error TEXT,
  published_json TEXT, updated_at TEXT NOT NULL, published_at TEXT
);
CREATE TABLE IF NOT EXISTS church_sync_runs(
  id TEXT PRIMARY KEY, status TEXT NOT NULL, source_url TEXT, source_generated_at TEXT,
  raw_file_id TEXT, slim_file_id TEXT, raw_sha256 TEXT, slim_sha256 TEXT,
  church_count INTEGER NOT NULL DEFAULT 0, version INTEGER, message TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS installations(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, language TEXT, app_version TEXT, platform TEXT, age_range TEXT,
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(event_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, installation_id TEXT NOT NULL, type TEXT NOT NULL,
  occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT);
CREATE INDEX IF NOT EXISTS ix_events_type_time ON events(type, occurred_at);
-- Reported by the app after ITS OWN payment check. The backend records it; it does not verify it.
-- amount_xof and product_title are snapshots, so later price changes never alter past records.
CREATE TABLE IF NOT EXISTS transactions(transaction_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, installation_id TEXT NOT NULL,
  kind TEXT NOT NULL, product_id TEXT, product_title TEXT, amount_xof REAL NOT NULL, currency TEXT NOT NULL DEFAULT 'XOF',
  amount REAL, status TEXT NOT NULL, paid_at TEXT NOT NULL, provider_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_tx_paid ON transactions(paid_at);
`);

const addCol = (table, col, def) => {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
};
addCol('installations', 'age_range', 'TEXT');
addCol('prayers', 'licence_duration_value', 'INTEGER NOT NULL DEFAULT 1');
addCol('prayers', 'licence_duration_unit', "TEXT NOT NULL DEFAULT 'YEARS'");
addCol('transactions', 'currency', "TEXT NOT NULL DEFAULT 'XOF'");
addCol('transactions', 'amount', 'REAL');

db.logChange = (type, id, action, version) =>
  db.prepare('INSERT INTO changes(item_type,item_id,action,version,at) VALUES(?,?,?,?,?)')
    .run(type, id, action, version ?? null, new Date().toISOString());

module.exports = db;
