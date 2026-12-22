const PDFDocument = require('pdfkit');
const db = require('./db');
const { notFound, bad, now } = require('./util');

const pad = (n) => String(n).padStart(2, '0');
const formatDate = (value) => value ? new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value).toLocaleDateString('en-GB', {
  timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric',
}) : '—';
const money = (n) => `${Math.round(Number(n || 0)).toLocaleString('en-US')} XOF`;
const count = (n) => Number(n || 0).toLocaleString('en-US');
const periodLabel = (range) => `${formatDate(range.from)} – ${formatDate(range.to)}`;
const campaignSection = (value) => value.startsWith('campaign:') ? value.slice('campaign:'.length) : null;

async function create(section, data, range, adminId) {
  const campaignId = campaignSection(section);
  const valid = ['all', 'revenue', 'best-selling', 'age-groups', 'campaigns'];
  if (!valid.includes(section) && !campaignId) throw bad('Unknown export section');
  const singleCampaign = campaignId && data.campaigns.items.find((item) => item.campaignId === campaignId);
  if (campaignId && !singleCampaign) throw notFound('Unknown campaign');

  const admin = db.prepare('SELECT name FROM admins WHERE id=?').get(adminId);
  const doc = new PDFDocument({ size: 'A4', margins: { top: 40, right: 40, bottom: 40, left: 40 }, bufferPages: true, info: { Title: 'Omega Prayer statistics', Author: 'Omega Prayer' } });
  const chunks = [];
  const promise = new Promise((resolve, reject) => {
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const width = () => doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom - 34;
  const color = { ink: '#1b2340', accent: '#2f5bd8', muted: '#626a80', line: '#dde0ea', light: '#e8eaf1' };

  function titleBlock(title, subtitle = '') {
    doc.font('Helvetica-Bold').fontSize(20).fillColor(color.ink).text('Omega Prayer');
    doc.moveDown(0.25).fontSize(16).text(title);
    doc.moveDown(0.25).font('Helvetica').fontSize(10).fillColor(color.muted).text(`Period: ${periodLabel(range)}`);
    doc.text(`Generated ${now().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')} by ${admin?.name || 'Administrator'}`);
    if (data.statsStartedAt) doc.text(`Counting since ${formatDate(data.statsStartedAt)}`);
    if (subtitle) doc.moveDown(0.35).fillColor(color.ink).text(subtitle);
    doc.moveDown(0.6).fillColor(color.ink);
  }

  function addPage(continuedTitle = '') {
    doc.addPage();
    doc.font('Helvetica-Bold').fontSize(10).fillColor(color.ink).text('Omega Prayer');
    if (continuedTitle) doc.font('Helvetica').fontSize(9).fillColor(color.muted).text(`${continuedTitle} (continued)`);
    doc.moveDown(0.7).fillColor(color.ink);
  }

  function sectionTitle(text) {
    if (doc.y + 36 > bottom()) addPage(text);
    doc.font('Helvetica-Bold').fontSize(14).fillColor(color.ink).text(text);
    doc.moveDown(0.45).font('Helvetica').fontSize(9).fillColor(color.ink);
  }

  function paragraph(text, options = {}) {
    const opts = { width: width(), ...options };
    const h = doc.heightOfString(String(text), opts) + 4;
    if (doc.y + h > bottom()) addPage();
    doc.font('Helvetica').fontSize(9).fillColor(color.ink).text(String(text), opts);
    doc.moveDown(0.25);
  }

  function drawTable(headers, rows, widths, bar = null, tableName = 'Statistics') {
    const totalWidth = width();
    const cols = widths.map((fraction) => fraction * totalWidth);
    const drawHeader = (continued = false) => {
      if (continued) {
        addPage(tableName);
      }
      const y = doc.y;
      doc.save().fillColor(color.ink).rect(doc.page.margins.left, y, totalWidth, 23).fill().restore();
      let x = doc.page.margins.left;
      headers.forEach((header, i) => {
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff').text(String(header), x + 5, y + 7, { width: cols[i] - 10, height: 14, ellipsis: true });
        x += cols[i];
      });
      doc.y = y + 23;
    };
    drawHeader(false);
    if (!rows.length) { paragraph('No data for this period.'); return; }
    rows.forEach((row, rowIndex) => {
      const cellTexts = row.map((v) => String(v ?? ''));
      const heights = cellTexts.map((text, i) => doc.heightOfString(text, { width: cols[i] - 10, font: 'Helvetica', fontSize: 8 }));
      const rowHeight = Math.max(24, ...heights.map((h) => h + 10));
      if (doc.y + rowHeight > bottom()) drawHeader(true);
      const y = doc.y;
      let x = doc.page.margins.left;
      cellTexts.forEach((text, i) => {
        doc.font('Helvetica').fontSize(8).fillColor(color.ink).text(text, x + 5, y + 5, { width: cols[i] - 10, height: rowHeight - 8, ellipsis: true });
        if (bar && i === bar.column) {
          const pct = Math.max(0, Math.min(100, Number(bar.values[rowIndex] || 0)));
          const bx = x + 5, by = y + rowHeight - 4, bw = cols[i] - 10;
          doc.save().fillColor(color.light).rect(bx, by, bw, 3).fill().fillColor(color.accent).rect(bx, by, bw * pct / 100, 3).fill().restore();
        }
        x += cols[i];
      });
      doc.save().strokeColor(color.line).lineWidth(0.5).moveTo(doc.page.margins.left, y + rowHeight).lineTo(doc.page.margins.left + totalWidth, y + rowHeight).stroke().restore();
      doc.y = y + rowHeight;
    });
    doc.moveDown(0.6);
  }

  function drawDailyBars(rows) {
    if (!rows.length) { paragraph('No data for this period.'); return; }
    const max = Math.max(1, ...rows.map((r) => Number(r.revenueXof || 0) + Number(r.donationsXof || 0)));
    const chartWidth = width() - 100;
    rows.forEach((row) => {
      if (doc.y + 22 > bottom()) addPage('Daily revenue chart');
      const y = doc.y;
      const purchaseW = chartWidth * Number(row.revenueXof || 0) / max;
      const donationW = chartWidth * Number(row.donationsXof || 0) / max;
      doc.font('Helvetica').fontSize(8).fillColor(color.ink).text(formatDate(row.date), doc.page.margins.left, y + 3, { width: 72 });
      doc.save().fillColor(color.light).rect(doc.page.margins.left + 78, y + 3, chartWidth, 9).fill()
        .fillColor(color.accent).rect(doc.page.margins.left + 78, y + 3, purchaseW, 9).fill()
        .fillColor('#c58f2b').rect(doc.page.margins.left + 78 + purchaseW, y + 3, donationW, 9).fill().restore();
      doc.font('Helvetica').fontSize(8).fillColor(color.muted).text(money(Number(row.revenueXof || 0) + Number(row.donationsXof || 0)), doc.page.margins.left + 82 + chartWidth, y + 3, { width: 90 });
      doc.y = y + 17;
    });
    doc.moveDown(0.5);
  }

  function revenuePage() {
    sectionTitle('Revenue and donations');
    paragraph(`Purchases: ${count(data.purchases.count)} · ${money(data.purchases.revenueXof)}`);
    paragraph(`Donations: ${count(data.donations.count)} · ${money(data.donations.totalXof)}`);
    if (!data.daily.length) { paragraph('No data for this period.'); return; }
    sectionTitle('Daily totals');
    drawTable(['Date', 'Purchases (XOF)', 'Donations (XOF)', 'Total (XOF)'], data.daily.map((x) => [formatDate(x.date), money(x.revenueXof), money(x.donationsXof), money(Number(x.revenueXof || 0) + Number(x.donationsXof || 0))]), [0.22, 0.26, 0.26, 0.26], null, 'Daily totals');
    sectionTitle('Daily revenue chart');
    drawDailyBars(data.daily);
  }

  function bestSellingPage() {
    sectionTitle('Best-selling products');
    const rows = data.bestSelling.map((x, i) => [String(i + 1), x.title, count(x.purchases), `${x.percent}%`]);
    if (!rows.length) { paragraph('No data for this period.'); return; }
    drawTable(['Rank', 'Product', 'Successful purchases', 'Share'], rows, [0.10, 0.46, 0.27, 0.17], { column: 3, values: data.bestSelling.map((x) => x.percent) }, 'Best-selling products');
  }

  function ageGroupsPage() {
    sectionTitle('Age groups');
    paragraph('Users registered in the period');
    const rows = data.ageGroups.items.map((x) => [x.label, count(x.count), `${x.percent}%`]);
    if (!data.ageGroups.total) { paragraph('No data for this period.'); return; }
    drawTable(['Age range', 'Users', 'Share'], rows, [0.52, 0.24, 0.24], { column: 2, values: data.ageGroups.items.map((x) => x.percent) }, 'Age groups');
  }

  function campaignsPage() {
    sectionTitle('Campaign views and clicks');
    const rows = data.campaigns.items.map((x) => [x.name, count(x.uniqueViewers), count(x.totalViews), count(x.uniqueClickers), count(x.totalClicks), `${x.reachPercent}%`, `${x.clickRatePercent}%`]);
    if (!rows.length || !data.campaigns.items.some((x) => x.totalViews || x.totalClicks)) { paragraph('No data for this period.'); return; }
    drawTable(['Campaign', 'Unique viewers', 'Views', 'Unique clickers', 'Clicks', 'Reach', 'Click rate'], rows, [0.25, 0.12, 0.09, 0.14, 0.08, 0.16, 0.16], { column: 5, values: data.campaigns.items.map((x) => x.reachPercent) }, 'Campaign views and clicks');
  }

  function campaignDetail(item) {
    sectionTitle(item.name);
    const row = db.prepare('SELECT status,start_date,end_date,link FROM campaigns WHERE id=?').get(item.campaignId);
    paragraph(`Status: ${row?.status || 'deleted'}`);
    if (row) {
      paragraph(`Display dates: ${formatDate(row.start_date)} – ${formatDate(row.end_date)}`);
      paragraph(`Target link: ${row.link || '—'}`);
    } else paragraph('Display dates: —\nTarget link: —');
    paragraph(`Unique viewers: ${count(item.uniqueViewers)} · Total views: ${count(item.totalViews)}`);
    paragraph(`Unique clickers: ${count(item.uniqueClickers)} · Total clicks: ${count(item.totalClicks)}`);
    paragraph(`Reach: ${item.reachPercent}% · Click rate: ${item.clickRatePercent}%`);

    const events = db.prepare("SELECT type,occurred_at,payload FROM events WHERE type IN ('campaign_view','campaign_click') AND occurred_at BETWEEN ? AND ?").all(range.a, range.b);
    const daily = new Map();
    const spanDays = (Date.parse(range.to + 'T00:00:00Z') - Date.parse(range.from + 'T00:00:00Z')) / 864e5 + 1;
    for (const event of events) {
      let payload;
      try { payload = JSON.parse(event.payload || '{}'); } catch { continue; }
      if (payload?.campaignId !== item.campaignId) continue;
      const day = event.occurred_at.slice(0, 10);
      let key = day;
      if (spanDays > 31) {
        const date = new Date(day + 'T00:00:00Z');
        const weekday = (date.getUTCDay() + 6) % 7;
        date.setUTCDate(date.getUTCDate() - weekday);
        key = date.toISOString().slice(0, 10);
      }
      const counts = daily.get(key) || { date: key, views: 0, clicks: 0 };
      if (event.type === 'campaign_view') counts.views++;
      else counts.clicks++;
      daily.set(key, counts);
    }
    const rows = [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));
    sectionTitle(spanDays > 31 ? 'Daily activity by week' : 'Daily activity');
    if (!rows.length) { paragraph('No data for this period.'); return; }
    drawTable(['Date / week', 'Views', 'Clicks'], rows.map((x) => [formatDate(x.date), count(x.views), count(x.clicks)]), [0.52, 0.24, 0.24], { column: 1, values: rows.map((x) => Math.max(x.views, x.clicks)) }, 'Daily activity');
  }

  function overviewPage() {
    titleBlock(section === 'all' ? 'All statistics' : campaignId ? singleCampaign.name : ({ revenue: 'Revenue and donations', 'best-selling': 'Best-selling products', 'age-groups': 'Age groups', campaigns: 'Campaign views and clicks' })[section]);
    if (section === 'all') {
      sectionTitle('Overview');
      drawTable(['Statistic', 'Value'], [
        ['New users', count(data.newUsers)], ['Purchases', count(data.purchases.count)], ['Revenue', money(data.purchases.revenueXof)],
        ['Donations', money(data.donations.totalXof)], ['Active installations', count(data.campaigns.activeInstallations)],
      ], [0.62, 0.38], null, 'Overview');
      const hasData = data.newUsers || data.purchases.count || data.donations.count || data.campaigns.activeInstallations || data.campaigns.items.some((x) => x.totalViews || x.totalClicks);
      if (!hasData) paragraph('No data for this period.');
    }
    if (campaignId) campaignDetail(singleCampaign);
    else if (section === 'revenue') revenuePage();
    else if (section === 'best-selling') bestSellingPage();
    else if (section === 'age-groups') ageGroupsPage();
    else if (section === 'campaigns') campaignsPage();
    else if (section === 'all') {
      const parts = [revenuePage, bestSellingPage, ageGroupsPage, campaignsPage];
      for (const page of parts) { addPage(); page(); }
      for (const item of data.campaigns.items) { addPage(); campaignDetail(item); }
    }
  }

  overviewPage();
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) {
    doc.switchToPage(pages.start + i);
    doc.font('Helvetica').fontSize(8).fillColor(color.muted).text(`Page ${i + 1} of ${pages.count}`, doc.page.margins.left, doc.page.height - 27, { width: width(), align: 'center', lineBreak: false });
  }
  doc.end();
  return promise;
}

module.exports = { create };
