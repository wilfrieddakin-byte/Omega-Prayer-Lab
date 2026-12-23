const crypto = require('crypto');
const db = require('./db');
const { bad, now } = require('./util');

const SETTING_KEYS = [
  'seo_base_url',
  'seo_google_verification',
  'seo_bing_verification',
  'seo_yandex_verification',
  'seo_robots_txt',
  'seo_sitemap_paths',
  'seo_indexnow_key',
  'seo_last_submit_at',
  'seo_last_submit_status',
  'seo_last_submit_message',
];

function getRawSettings() {
  const rows = db.prepare(
    `SELECT key, value FROM settings WHERE key IN (${SETTING_KEYS.map(() => '?').join(',')})`
  ).all(...SETTING_KEYS);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(key, String(value ?? ''));
}

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\/[^/\s]+/i.test(s)) {
    throw bad('Base URL must start with https:// or http://');
  }
  return s;
}

function parsePaths(raw) {
  const lines = String(raw || '/\n')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return [...new Set(lines.map((l) => (l.startsWith('/') ? l : '/' + l)))];
}

function escapeXml(s) {
  return String(s ?? '').replace(/[<>&'"]/g, (c) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  }[c]));
}

function escapeAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function getConfig(req) {
  const raw = getRawSettings();
  const fallbackBase = req ? `${req.protocol}://${req.get('host')}` : '';
  const baseUrl = raw.seo_base_url || fallbackBase;
  return {
    baseUrl,
    googleVerification: raw.seo_google_verification || '',
    bingVerification: raw.seo_bing_verification || '',
    yandexVerification: raw.seo_yandex_verification || '',
    robotsTxt: raw.seo_robots_txt || 'User-agent: *\nAllow: /\nDisallow: /control\nDisallow: /admin\n',
    sitemapPaths: raw.seo_sitemap_paths || '/',
    indexnowKey: raw.seo_indexnow_key || '',
    lastSubmitAt: raw.seo_last_submit_at || null,
    lastSubmitStatus: raw.seo_last_submit_status || '',
    lastSubmitMessage: raw.seo_last_submit_message || '',
    sitemapUrl: baseUrl ? `${baseUrl}/sitemap.xml` : '/sitemap.xml',
    robotsUrl: baseUrl ? `${baseUrl}/robots.txt` : '/robots.txt',
    indexnowKeyUrl: baseUrl && raw.seo_indexnow_key ? `${baseUrl}/${raw.seo_indexnow_key}.txt` : '',
  };
}

function saveConfig(body = {}) {
  const updates = [];
  if ('baseUrl' in body) updates.push(['seo_base_url', normalizeBaseUrl(body.baseUrl)]);
  if ('googleVerification' in body) updates.push(['seo_google_verification', String(body.googleVerification || '').trim()]);
  if ('bingVerification' in body) updates.push(['seo_bing_verification', String(body.bingVerification || '').trim()]);
  if ('yandexVerification' in body) updates.push(['seo_yandex_verification', String(body.yandexVerification || '').trim()]);
  if ('robotsTxt' in body) updates.push(['seo_robots_txt', String(body.robotsTxt || '').slice(0, 4000)]);
  if ('sitemapPaths' in body) updates.push(['seo_sitemap_paths', parsePaths(body.sitemapPaths).join('\n')]);
  if ('indexnowKey' in body) {
    const key = String(body.indexnowKey || '').trim();
    if (key && !/^[a-zA-Z0-9-]{8,128}$/.test(key)) {
      throw bad('IndexNow key must be 8–128 alphanumeric characters or hyphens');
    }
    updates.push(['seo_indexnow_key', key]);
  }
  db.transaction(() => {
    for (const [k, v] of updates) setSetting(k, v);
  })();
  return getConfig();
}

function generateIndexNowKey() {
  const key = crypto.randomBytes(16).toString('hex');
  setSetting('seo_indexnow_key', key);
  return getConfig();
}

function buildSitemapXml(req) {
  const cfg = getConfig(req);
  const lastmod = new Date().toISOString().slice(0, 10);
  const urls = parsePaths(cfg.sitemapPaths).map((p) => {
    const loc = `${cfg.baseUrl}${p === '/' ? '/' : p}`;
    const priority = p === '/' ? '1.0' : '0.7';
    return `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n  </url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

function buildRobotsTxt(req) {
  const cfg = getConfig(req);
  const body = String(cfg.robotsTxt || 'User-agent: *\nAllow: /\n').trim();
  const sitemapLine = cfg.baseUrl ? `Sitemap: ${cfg.baseUrl}/sitemap.xml` : '';
  return sitemapLine && !/^sitemap:/im.test(body) ? `${body}\n\n${sitemapLine}\n` : `${body}\n`;
}

function injectMetaTags(html, req) {
  const cfg = getConfig(req);
  const tags = [];
  if (cfg.baseUrl) tags.push(`<link rel="canonical" href="${escapeAttr(cfg.baseUrl)}/" />`);
  if (cfg.googleVerification) tags.push(`<meta name="google-site-verification" content="${escapeAttr(cfg.googleVerification)}" />`);
  if (cfg.bingVerification) tags.push(`<meta name="msvalidate.01" content="${escapeAttr(cfg.bingVerification)}" />`);
  if (cfg.yandexVerification) tags.push(`<meta name="yandex-verification" content="${escapeAttr(cfg.yandexVerification)}" />`);
  if (!tags.length) return html;
  return html.replace('</head>', `  ${tags.join('\n  ')}\n</head>`);
}

async function submitIndexNow(req, endpoint = 'https://api.indexnow.org/indexnow') {
  const cfg = getConfig(req);
  if (!cfg.baseUrl) throw bad('Set your public Base URL first');
  if (!cfg.indexnowKey) throw bad('Generate or enter an IndexNow key first');
  const host = new URL(cfg.baseUrl).host;
  const keyLocation = `${cfg.baseUrl}/${cfg.indexnowKey}.txt`;
  const urlList = parsePaths(cfg.sitemapPaths).map((p) => `${cfg.baseUrl}${p === '/' ? '/' : p}`);
  const payload = { host, key: cfg.indexnowKey, keyLocation, urlList };

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });
  const ok = resp.status === 200 || resp.status === 202;
  const msg = resp.status === 200
    ? `Submitted ${urlList.length} URL(s) — received (HTTP 200).`
    : resp.status === 202
      ? `Submitted ${urlList.length} URL(s) — pending key validation (HTTP 202).`
      : `IndexNow returned HTTP ${resp.status}.`;
  setSetting('seo_last_submit_at', now());
  setSetting('seo_last_submit_status', ok ? 'ok' : 'failed');
  setSetting('seo_last_submit_message', msg);
  return { ok, status: resp.status, message: msg, submittedUrls: urlList, config: getConfig(req) };
}

module.exports = {
  getConfig,
  saveConfig,
  generateIndexNowKey,
  buildSitemapXml,
  buildRobotsTxt,
  injectMetaTags,
  submitIndexNow,
};