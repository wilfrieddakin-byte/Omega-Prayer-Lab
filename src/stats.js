// Shared dashboard queries used by both JSON stats and PDF exports.
const db = require('./db');
const { AGE_RANGES, NOT_PROVIDED } = require('./ageRange');
const { bad, now, shares } = require('./util');

function getResetAt() {
  return db.prepare("SELECT value FROM settings WHERE key='analytics_reset_at'").get()?.value || null;
}

function dateIsValid(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value + 'T00:00:00.000Z').toISOString().slice(0, 10) === value;
}

function period(query = {}) {
  const defaultTo = now().slice(0, 10);
  let from = query.from || new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  let to = query.to || defaultTo;
  if (!dateIsValid(from) || !dateIsValid(to) || from > to) throw bad('from and to must be dates (YYYY-MM-DD), from <= to');
  const statsStartedAt = getResetAt();
  const resetDay = statsStartedAt?.slice(0, 10);
  if (resetDay) {
    if (from < resetDay) from = resetDay;
    if (to < resetDay) to = resetDay;
  }
  return { from, to, statsStartedAt, a: from + 'T00:00:00.000Z', b: to + 'T23:59:59.999Z' };
}

function getStats(range) {
  const { from, to, statsStartedAt, a, b } = range;
  const one = (sql) => db.prepare(sql).get(a, b);
  const sold = "kind='purchase' AND status='paid' AND paid_at BETWEEN ? AND ?";
  const best = db.prepare(`SELECT product_id productId, MAX(product_title) title, COUNT(*) purchases FROM transactions WHERE ${sold}
    GROUP BY COALESCE(product_id, product_title) ORDER BY purchases DESC, title`).all(a, b);
  const bestPercents = shares(best.map((x) => x.purchases));

  const registrations = db.prepare(`SELECT CASE WHEN i.age_range IN (${AGE_RANGES.map(() => '?').join(',')}) THEN i.age_range ELSE 'not_provided' END ageRange,
    COUNT(*) count FROM (SELECT DISTINCT installation_id FROM events WHERE type='registration' AND occurred_at BETWEEN ? AND ?) e
    LEFT JOIN installations i ON i.id=e.installation_id GROUP BY ageRange`).all(...AGE_RANGES.map((x) => x.value), a, b);
  const ageCounts = Object.fromEntries(registrations.map((x) => [x.ageRange, x.count]));
  const ageItems = [...AGE_RANGES, NOT_PROVIDED].map((x) => ({ ageRange: x.value, label: x.label, count: ageCounts[x.value] || 0 }));
  const agePercents = shares(ageItems.map((x) => x.count));
  ageItems.forEach((x, i) => { x.percent = agePercents[i]; });

  const activeInstallations = one('SELECT COUNT(DISTINCT installation_id) n FROM events WHERE occurred_at BETWEEN ? AND ?').n;
  const campaigns = new Map(db.prepare("SELECT id campaignId,name FROM campaigns WHERE status='published'").all().map((x) => [x.campaignId, {
    campaignId: x.campaignId, name: x.name, uniqueViewers: 0, totalViews: 0, uniqueClickers: 0, totalClicks: 0,
  }]));
  const campaignEvents = db.prepare("SELECT type,installation_id installationId,payload FROM events WHERE type IN ('campaign_view','campaign_click') AND occurred_at BETWEEN ? AND ?").all(a, b);
  for (const event of campaignEvents) {
    let payload;
    try { payload = JSON.parse(event.payload || '{}'); } catch { continue; }
    const id = payload?.campaignId;
    if (typeof id !== 'string' || !id) continue;
    let item = campaigns.get(id);
    if (!item) {
      // Keep historical events after a campaign is physically deleted; do not
      // surface analytics for drafts or campaigns that were merely unpublished.
      if (db.prepare('SELECT 1 FROM campaigns WHERE id=?').get(id)) continue;
      item = { campaignId: id, name: '(deleted campaign)', uniqueViewers: 0, totalViews: 0, uniqueClickers: 0, totalClicks: 0, _viewers: new Set(), _clickers: new Set() };
      campaigns.set(id, item);
    }
    if (!item._viewers) item._viewers = new Set();
    if (!item._clickers) item._clickers = new Set();
    if (event.type === 'campaign_view') { item.totalViews++; item._viewers.add(event.installationId); }
    else { item.totalClicks++; item._clickers.add(event.installationId); }
  }
  const campaignItems = [...campaigns.values()].map((item) => {
    item.uniqueViewers = item._viewers?.size || 0;
    item.uniqueClickers = item._clickers?.size || 0;
    delete item._viewers; delete item._clickers;
    return { ...item, reachPercent: activeInstallations ? Math.round(item.uniqueViewers / activeInstallations * 100) : 0,
      clickRatePercent: item.uniqueViewers ? Math.round(item.uniqueClickers / item.uniqueViewers * 100) : 0 };
  }).sort((x, y) => y.uniqueViewers - x.uniqueViewers || y.totalViews - x.totalViews);

  return {
    range: { from, to }, statsStartedAt,
    newUsers: one("SELECT COUNT(DISTINCT installation_id) n FROM events WHERE type='registration' AND occurred_at BETWEEN ? AND ?").n,
    ageGroups: { basis: 'users registered in the selected period', total: ageItems.reduce((sum, x) => sum + x.count, 0), items: ageItems },
    purchases: one(`SELECT COUNT(*) count,COALESCE(SUM(amount_xof),0) revenueXof FROM transactions WHERE ${sold}`),
    donations: {
      ...one("SELECT COUNT(*) count,COALESCE(SUM(amount_xof),0) totalXof FROM transactions WHERE kind='donation' AND status='paid' AND paid_at BETWEEN ? AND ?"),
      byCurrency: db.prepare("SELECT COALESCE(currency,'XOF') currency,COUNT(*) count,COALESCE(SUM(COALESCE(amount,amount_xof)),0) total FROM transactions WHERE kind='donation' AND status='paid' AND paid_at BETWEEN ? AND ? GROUP BY COALESCE(currency,'XOF') ORDER BY count DESC, currency").all(a, b),
    },
    daily: db.prepare("SELECT substr(paid_at,1,10) date,SUM(CASE WHEN kind='purchase' THEN amount_xof ELSE 0 END) revenueXof,SUM(CASE WHEN kind='donation' THEN amount_xof ELSE 0 END) donationsXof FROM transactions WHERE status='paid' AND paid_at BETWEEN ? AND ? GROUP BY date ORDER BY date").all(a, b),
    bestSelling: best.map((x, i) => ({ ...x, percent: bestPercents[i] })),
    campaigns: { activeInstallations, items: campaignItems },
    usage: {
      totalInstallations: db.prepare('SELECT COUNT(*) n FROM installations').get().n,
      newInstallations: one('SELECT COUNT(*) n FROM installations WHERE first_seen BETWEEN ? AND ?').n,
      activeInstallations,
    },
  };
}

module.exports = { getResetAt, period, getStats };
