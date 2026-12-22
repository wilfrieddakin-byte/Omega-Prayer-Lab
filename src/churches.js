// Daily sync from a remote churches JSON feed (e.g. GitHub Contents API or raw JSON URL).
// Stores the full raw JSON and generates a slim mobile-friendly JSON file.
const db = require('./db');
const { bad, uid, now, sha256, saveFile, fileInfo } = require('./util');

const DIRECTORY_ID = 'churches';
const DEFAULT_SYNC_HOUR = 3;
const DEFAULT_SYNC_MINUTE = 30;
let syncInFlight = null;
let schedulerTimer = null;

function config() {
  const sourceUrl = String(process.env.CHURCHES_SOURCE_URL || '').trim();
  const token = String(process.env.GITHUB_TOKEN || '').trim();
  const autoSync = String(process.env.CHURCHES_AUTO_SYNC || 'true').toLowerCase() !== 'false';
  const hourRaw = Number.parseInt(process.env.CHURCHES_SYNC_UTC_HOUR ?? String(DEFAULT_SYNC_HOUR), 10);
  const minRaw = Number.parseInt(process.env.CHURCHES_SYNC_UTC_MINUTE ?? String(DEFAULT_SYNC_MINUTE), 10);
  const hour = Number.isInteger(hourRaw) && hourRaw >= 0 && hourRaw <= 23 ? hourRaw : DEFAULT_SYNC_HOUR;
  const minute = Number.isInteger(minRaw) && minRaw >= 0 && minRaw <= 59 ? minRaw : DEFAULT_SYNC_MINUTE;
  return { sourceUrl, token, autoSync, hour, minute };
}

function formatUtcTime(hour, minute) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} UTC`;
}

function classifyChurchCategory(bucket, item) {
  if (bucket && bucket !== 'other_churches') return bucket;
  const text = `${item.type || ''} ${item.lists || ''} ${item.name || ''} ${item.english_name || ''}`.toLowerCase();
  if (/cathedral|cathédrale|cathedrale|catedral|cattedrale|kathedrale|katedra|καθεδρικ|主教座堂/.test(text)) {
    return 'cathedrals';
  }
  if (/basilica|basílica|basilique|basilika|bazilika|βασιλική/.test(text)) {
    return 'basilicas';
  }
  if (/shrine|sanctuaire|santuario|santuário|heiligtum|sanktuarium/.test(text)) {
    return 'national_shrines';
  }
  if (/world heritage/.test(text)) {
    return 'world_heritage_churches';
  }
  return bucket || 'other_churches';
}

function parseCategoryBuckets(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw bad('Churches JSON must be an object');
  }
  if (!raw.churches || typeof raw.churches !== 'object' || Array.isArray(raw.churches)) {
    throw bad('Churches JSON is missing the "churches" object');
  }
  const seen = new Set();
  const slim = [];
  const categories = {
    cathedrals: 0,
    basilicas: 0,
    national_shrines: 0,
    world_heritage_churches: 0,
    other_churches: 0,
  };

  for (const [bucket, list] of Object.entries(raw.churches)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.church_id ?? item.id ?? '').trim();
      const name = String(item.name ?? '').trim();
      if (!id || !name) continue;
      if (seen.has(id)) continue;
      seen.add(id);

      const category = classifyChurchCategory(bucket, item);
      const loc = item.location && typeof item.location === 'object' ? item.location : {};
      const lat = typeof loc.latitude === 'number' && Number.isFinite(loc.latitude) ? loc.latitude : null;
      const lng = typeof loc.longitude === 'number' && Number.isFinite(loc.longitude) ? loc.longitude : null;

      slim.push({
        id,
        name,
        category,
        country_iso2: String(item.country_iso2 ?? '').trim(),
        diocese_code: String(item.diocese_code ?? '').trim(),
        lat,
        lng,
        heading: String(loc.heading || item.location_heading || '').trim(),
        google_maps_url: String(loc.google_maps_url || '').trim(),
        url: String(item.url || item.source_url || '').trim(),
      });
      categories[category] = (categories[category] || 0) + 1;
    }
  }

  if (!slim.length) {
    throw bad('Churches JSON contained 0 valid church records; keeping the previous version');
  }

  return {
    sourceGeneratedAt: String(raw.metadata?.generated_at_utc || '').trim() || null,
    total: slim.length,
    categories,
    payload: {
      generated_at_utc: now(),
      source_generated_at: String(raw.metadata?.generated_at_utc || '').trim() || null,
      total: slim.length,
      categories,
      churches: slim,
    },
  };
}

function getRow() {
  return db.prepare('SELECT * FROM church_directory WHERE id=?').get(DIRECTORY_ID) || null;
}

function buildHeaders(url, token) {
  const headers = { 'User-Agent': 'omega-prayer-backend' };
  let isApiHost = false;
  try {
    isApiHost = new URL(url).hostname === 'api.github.com';
  } catch {
    isApiHost = false;
  }
  if (isApiHost) {
    headers.Accept = 'application/vnd.github.raw';
    headers['X-GitHub-Api-Version'] = '2022-11-28';
  } else {
    headers.Accept = 'application/json, text/plain;q=0.9, */*;q=0.1';
  }
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function recordRun({ status, sourceUrl, sourceGeneratedAt = null, rawFileId = null, slimFileId = null, rawSha = null, slimSha = null, count = 0, version = null, message = '' }) {
  const id = uid('cs_');
  const createdAt = now();
  db.prepare(`INSERT INTO church_sync_runs(id,status,source_url,source_generated_at,raw_file_id,slim_file_id,raw_sha256,slim_sha256,church_count,version,message,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, status, sourceUrl || null, sourceGeneratedAt, rawFileId, slimFileId, rawSha, slimSha, count, version, String(message || '').slice(0, 500), createdAt);
  db.prepare(`DELETE FROM church_sync_runs WHERE id NOT IN (SELECT id FROM church_sync_runs ORDER BY created_at DESC LIMIT 30)`).run();
  return { id, status, sourceUrl, sourceGeneratedAt, churchCount: count, version, message, createdAt };
}

async function fetchJsonBuffer(url, token) {
  if (!/^https?:\/\//i.test(url)) throw bad('CHURCHES_SOURCE_URL must be an http(s) URL');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(url, { headers: buildHeaders(url, token), signal: controller.signal });
    if (!res.ok) throw bad(`Remote fetch failed (${res.status} ${res.statusText})`);
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (!buf.length) throw bad('Fetched churches JSON file was empty');
    return buf;
  } catch (err) {
    if (err.name === 'AbortError') throw bad('Timed out fetching churches JSON');
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function ingestBuffer(rawBuf, { sourceUrl = null, force = false } = {}) {
  const rawSha = sha256(rawBuf);
  const current = getRow();
  const t = now();

  if (!force && current && current.raw_sha256 === rawSha && current.slim_file_id) {
    db.prepare(`UPDATE church_directory SET last_synced_at=?, last_status='ok', last_error=NULL, updated_at=? WHERE id=?`)
      .run(t, t, DIRECTORY_ID);
    const run = recordRun({
      status: 'unchanged',
      sourceUrl,
      sourceGeneratedAt: current.source_generated_at,
      rawFileId: current.raw_file_id,
      slimFileId: current.slim_file_id,
      rawSha,
      slimSha: current.slim_sha256,
      count: current.church_count,
      version: current.version,
      message: 'No changes detected (SHA-256 unchanged).',
    });
    return { changed: false, run, status: getStatus() };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    throw bad('Downloaded file is not valid JSON');
  }

  const extracted = parseCategoryBuckets(parsed);
  const slimBuf = Buffer.from(JSON.stringify(extracted.payload), 'utf8');
  const slimSha = sha256(slimBuf);

  const rawFileId = saveFile({ originalname: 'gcatholic_world_data.json', mimetype: 'application/json', size: rawBuf.length, buffer: rawBuf }, 'json');
  const slimFileId = saveFile({ originalname: 'churches_slim.json', mimetype: 'application/json', size: slimBuf.length, buffer: slimBuf }, 'json');
  const version = (current?.version || 0) + 1;

  const publishedPayload = {
    id: DIRECTORY_ID,
    version,
    total: extracted.total,
    categories: extracted.categories,
    sourceGeneratedAt: extracted.sourceGeneratedAt,
    publishedAt: t,
    file: fileInfo(slimFileId),
  };

  db.transaction(() => {
    db.prepare(`INSERT INTO church_directory(
      id,version,raw_file_id,slim_file_id,raw_sha256,slim_sha256,church_count,category_counts,
      source_generated_at,last_synced_at,last_status,last_error,published_json,updated_at,published_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      version=excluded.version,
      raw_file_id=excluded.raw_file_id,
      slim_file_id=excluded.slim_file_id,
      raw_sha256=excluded.raw_sha256,
      slim_sha256=excluded.slim_sha256,
      church_count=excluded.church_count,
      category_counts=excluded.category_counts,
      source_generated_at=excluded.source_generated_at,
      last_synced_at=excluded.last_synced_at,
      last_status=excluded.last_status,
      last_error=NULL,
      published_json=excluded.published_json,
      updated_at=excluded.updated_at,
      published_at=excluded.published_at`)
      .run(
        DIRECTORY_ID, version, rawFileId, slimFileId, rawSha, slimSha,
        extracted.total, JSON.stringify(extracted.categories),
        extracted.sourceGeneratedAt, t, 'ok', null, JSON.stringify(publishedPayload), t, t
      );
    db.logChange('church_directory', DIRECTORY_ID, 'upsert', version);
  })();

  const run = recordRun({
    status: 'updated',
    sourceUrl,
    sourceGeneratedAt: extracted.sourceGeneratedAt,
    rawFileId,
    slimFileId,
    rawSha,
    slimSha,
    count: extracted.total,
    version,
    message: `Published v${version} (${extracted.total} churches).`,
  });
  return { changed: true, run, status: getStatus() };
}

async function syncFromUrl({ url, token, force = false } = {}) {
  if (syncInFlight) return syncInFlight;
  const cfg = config();
  const sourceUrl = String(url ?? cfg.sourceUrl ?? '').trim();
  const authToken = String(token ?? cfg.token ?? '').trim();
  if (!sourceUrl) throw bad('CHURCHES_SOURCE_URL is not configured on the server');

  syncInFlight = (async () => {
    try {
      const rawBuf = await fetchJsonBuffer(sourceUrl, authToken);
      return ingestBuffer(rawBuf, { sourceUrl, force });
    } catch (err) {
      const msg = err.message || 'Sync failed';
      const t = now();
      if (getRow()) {
        db.prepare(`UPDATE church_directory SET last_synced_at=?, last_status='failed', last_error=?, updated_at=? WHERE id=?`)
          .run(t, msg, t, DIRECTORY_ID);
      }
      recordRun({ status: 'failed', sourceUrl, message: msg });
      throw err;
    } finally {
      syncInFlight = null;
    }
  })();

  return syncInFlight;
}

function getStatus() {
  const cfg = config();
  const row = getRow();
  let categories = {};
  if (row?.category_counts) {
    try { categories = JSON.parse(row.category_counts); } catch { categories = {}; }
  }
  const runs = db.prepare(`SELECT id, status, source_generated_at sourceGeneratedAt, church_count churchCount, version, message, created_at createdAt
    FROM church_sync_runs ORDER BY created_at DESC LIMIT 15`).all();
  return {
    id: DIRECTORY_ID,
    configured: !!cfg.sourceUrl,
    hasToken: !!cfg.token,
    autoSyncEnabled: cfg.autoSync,
    scheduleUtc: formatUtcTime(cfg.hour, cfg.minute),
    version: row?.version || 0,
    churchCount: row?.church_count || 0,
    categories,
    sourceGeneratedAt: row?.source_generated_at || null,
    lastSyncedAt: row?.last_synced_at || null,
    publishedAt: row?.published_at || null,
    lastStatus: row?.last_status || null,
    lastError: row?.last_error || null,
    rawFile: row?.raw_file_id ? fileInfo(row.raw_file_id) : null,
    slimFile: row?.slim_file_id ? fileInfo(row.slim_file_id) : null,
    runs,
  };
}

function registryEntry() {
  const row = getRow();
  if (!row || !row.published_json) return { action: 'unpublish' };
  return { action: 'upsert', payload: JSON.parse(row.published_json) };
}

function msUntilNextRun(hour, minute, ref = new Date()) {
  const next = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate(), hour, minute, 0, 0));
  if (next.getTime() <= ref.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - ref.getTime();
}

function startScheduler() {
  if (schedulerTimer) return;
  const cfg = config();
  if (!cfg.autoSync || !cfg.sourceUrl) {
    console.log('Churches auto-sync disabled (set CHURCHES_SOURCE_URL to enable daily sync).');
    return;
  }
  const scheduleNext = () => {
    const c = config();
    const waitMs = msUntilNextRun(c.hour, c.minute);
    schedulerTimer = setTimeout(async () => {
      try {
        const res = await syncFromUrl();
        console.log(`[churches-sync] ${res.run.message}`);
      } catch (err) {
        console.error('[churches-sync] failed:', err.message);
      } finally {
        scheduleNext();
      }
    }, waitMs);
    schedulerTimer.unref?.();
  };
  console.log(`Churches auto-sync scheduled daily at ${formatUtcTime(cfg.hour, cfg.minute)}.`);
  scheduleNext();
}

function stopScheduler() {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
}

module.exports = {
  DIRECTORY_ID,
  config,
  extractSlimChurches: parseCategoryBuckets,
  ingestBuffer,
  syncFromUrl,
  getStatus,
  registryEntry,
  startScheduler,
  stopScheduler,
};
