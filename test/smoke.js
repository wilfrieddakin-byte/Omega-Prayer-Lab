// End-to-end check: admin publishes content, a pretend app syncs it, reports activity, the dashboard reads it.
const os = require('os'), path = require('path'), fs = require('fs'), assert = require('assert');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-'));
process.env.ADMIN_EMAIL = 'admin@test.io'; process.env.ADMIN_PASSWORD = 'correct horse battery';
process.env.TOKEN_SECRET = 'test-secret'; process.env.PUBLIC_URL = 'http://localhost';

const seed = require('../src/seed')(), app = require('../src/app');
const server = app.listen(0, async () => {
  const base = 'http://localhost:' + server.address().port;
  const j = async (method, url, { token, key, body, form } = {}) => {
    const h = {}; if (token) h.Authorization = 'Bearer ' + token; if (key) h['X-App-Key'] = key;
    if (body) h['Content-Type'] = 'application/json';
    const r = await fetch(base + url, { method, headers: h, body: form || (body && JSON.stringify(body)) });
    return { status: r.status, data: r.status === 204 ? null : await r.json().catch(() => null) };
  };
  const file = (name, content, type = 'application/json') => new Blob([content], { type });
  const ok = (r, s = 200) => { assert.strictEqual(r.status, s, JSON.stringify(r.data)); return r.data; };
  try {
    const { token } = ok(await j('POST', '/admin/login', { body: { email: 'admin@test.io', password: 'correct horse battery' } }));
    const key = seed.appKey, A = (m, u, o = {}) => j(m, u, { token, ...o }), P = (m, u, o = {}) => j(m, u, { key, ...o });

    // Prayer A (free) and Prayer B (paid, only 3 months after buying A, new users only, 1 week after registering)
    let f = new FormData(); f.set('title', 'Prayer A'); f.set('priceXof', ''); f.set('file', file('a.json', '{"text":"A"}'), 'a.json');
    const a = ok(await A('POST', '/admin/prayers', { form: f }), 201);
    assert.strictEqual(a.isFree, true);
    ok(await A('POST', `/admin/prayers/${a.id}/publish`));
    f = new FormData(); f.set('title', 'Prayer B'); f.set('priceXof', '1000'); f.set('file', file('b.json', '{"text":"B"}'), 'b.json');
    f.set('conditions', JSON.stringify({ previousPurchase: { enabled: true, prayerId: a.id, delayValue: 3, delayUnit: 'months' }, audience: 'new', afterRegistration: { value: 1, unit: 'weeks' } }));
    const b = ok(await A('POST', '/admin/prayers', { form: f }), 201);
    ok(await A('POST', `/admin/prayers/${b.id}/publish`));

    // Invalid inputs are refused
    f = new FormData(); f.set('title', 'Bad'); f.set('file', file('x.json', 'not json'), 'x.json'); ok(await A('POST', '/admin/prayers', { form: f }), 400);
    ok(await A('POST', '/admin/prayers', { body: { title: 'Neg', priceXof: -5 } }), 400);

    // Citation, campaign (FR image only -> EN falls back), legal
    f = new FormData(); f.set('year', '2027'); f.set('file', file('c.json', '{"days":[]}'), 'c.json');
    const c = ok(await A('POST', '/admin/citations', { form: f }), 201); ok(await A('POST', `/admin/citations/${c.id}/publish`));
    f = new FormData(); Object.entries({ name: 'Advent', titleFr: 'Avent', titleEn: 'Advent', bodyFr: 'Corps', bodyEn: 'Body', link: 'myapp://prayers/b', start: '2026-11-29', end: '2026-12-24' }).forEach(([k, v]) => f.set(k, v));
    f.set('imageFr', file('fr.png', 'PNGDATA', 'image/png'), 'fr.png');
    const camp = ok(await A('POST', '/admin/campaigns', { form: f }), 201);
    ok(await A('PUT', `/admin/campaigns/${camp.id}`, { body: { link: 'just text' } }), 400);
    ok(await A('POST', `/admin/campaigns/${camp.id}/publish`));
    f = new FormData(); f.set('docType', 'terms'); f.set('lang', 'fr'); f.set('file', file('t1.pdf', 'v1', 'application/pdf'), 't1.pdf');
    const l1 = ok(await A('POST', '/admin/legal', { form: f }), 201); ok(await A('POST', `/admin/legal/${l1.id}/publish`));

    // The app asks what changed
    ok(await P('POST', '/api/v1/installations', { body: { installationId: 'inst1', language: 'fr', platform: 'android' } }), 204);
    assert.strictEqual((await j('GET', '/api/v1/sync?since=0')).status, 401);
    const s1 = ok(await P('GET', '/api/v1/sync?since=0&lang=fr'));
    assert.strictEqual(s1.changes.length, 5);
    const pb = s1.changes.find((x) => x.title === 'Prayer B');
    assert.strictEqual(pb.priceXof, 1000); assert.strictEqual(pb.conditions.audience, 'new'); assert.strictEqual(pb.file.sha256.length, 64);
    const cp = s1.changes.find((x) => x.type === 'campaign');
    assert.strictEqual(cp.en.imageIsFallback, true); assert.strictEqual(cp.fr.imageIsFallback, false);
    assert.strictEqual(s1.changes.find((x) => x.type === 'citation').year, 2027);
    const dl = await fetch(pb.file.url.replace('http://localhost', base)); assert.strictEqual(await dl.text(), '{"text":"B"}');
    process.env.PUBLIC_URL = 'http://moved.example'; // the domain changed: links in already-published items follow it
    const moved = (await P('GET', '/api/v1/sync?since=0')).data.changes;
    assert.ok(moved.find((x) => x.title === 'Prayer B').file.url.startsWith('http://moved.example/files/f_'));
    assert.ok(moved.find((x) => x.type === 'campaign').fr.image.url.startsWith('http://moved.example/files/f_'));
    process.env.PUBLIC_URL = 'http://localhost';
    assert.strictEqual((await P('GET', `/api/v1/sync?since=${s1.revision}`)).data.changes.length, 0); // nothing new -> nothing to download

    // Editing a published prayer does not reach apps until it is published again
    ok(await A('PUT', `/admin/prayers/${b.id}`, { body: { priceXof: 1500 } }));
    assert.strictEqual((await P('GET', `/api/v1/sync?since=${s1.revision}`)).data.changes.length, 0);
    assert.strictEqual(ok(await A('GET', `/admin/prayers/${b.id}`)).hasUnpublishedChanges, true);
    ok(await A('POST', `/admin/prayers/${b.id}/publish`));
    const s2 = ok(await P('GET', `/api/v1/sync?since=${s1.revision}`));
    assert.strictEqual(s2.changes[0].priceXof, 1500); assert.strictEqual(s2.changes[0].version, 2);

    // Legal: new version archives the old one; apps get the latest
    f = new FormData(); f.set('docType', 'terms'); f.set('lang', 'fr'); f.set('file', file('t2.pdf', 'v2', 'application/pdf'), 't2.pdf');
    const l2 = ok(await A('POST', '/admin/legal', { form: f }), 201); ok(await A('POST', `/admin/legal/${l2.id}/publish`));
    const hist = ok(await A('GET', '/admin/legal')); assert.deepStrictEqual(hist.map((x) => x.status).sort(), ['archived', 'published']);
    const s3 = ok(await P('GET', `/api/v1/sync?since=${s2.revision}`)); assert.strictEqual(s3.changes[0].version, 2);

    // Legal JSON uploads: invalid JSON rejected, valid JSON accepted and synced
    f = new FormData(); f.set('docType', 'privacy'); f.set('lang', 'en'); f.set('file', file('bad-privacy.json', '{not valid json', 'application/json'), 'bad-privacy.json');
    ok(await A('POST', '/admin/legal', { form: f }), 400);
    f = new FormData(); f.set('docType', 'privacy'); f.set('lang', 'en'); f.set('file', file('privacy-en.json', '{"title":"Privacy Policy","sections":[]}', 'application/json'), 'privacy-en.json');
    const l3 = ok(await A('POST', '/admin/legal', { form: f }), 201);
    ok(await A('POST', `/admin/legal/${l3.id}/publish`));
    const s3Json = ok(await P('GET', `/api/v1/sync?since=${s3.revision}`));
    assert.strictEqual(s3Json.changes[0].id, 'privacy:en');
    assert.strictEqual(s3Json.changes[0].file.mime, 'application/json');

    // Unpublish and delete reach the app as instructions
    ok(await A('POST', `/admin/prayers/${a.id}/unpublish`)); ok(await A('DELETE', `/admin/citations/${c.id}`), 204);
    const s4 = ok(await P('GET', `/api/v1/sync?since=${s3Json.revision}`));
    assert.deepStrictEqual(s4.changes.map((x) => x.action).sort(), ['delete', 'unpublish']);
    assert.strictEqual(ok(await P('GET', '/api/v1/sync?since=9999')).reset, true);

    // The app reports activity and transactions (already verified inside the app)
    const day = (n) => new Date(Date.now() - n * 864e5).toISOString();
    ok(await P('POST', '/api/v1/events', { body: { events: [{ eventId: 'e1', installationId: 'inst1', type: 'registration', occurredAt: day(1) }, { eventId: 'e2', installationId: 'inst2', type: 'app_open', occurredAt: day(0) }] } }));
    assert.strictEqual(ok(await P('POST', '/api/v1/events', { body: { events: [{ eventId: 'e1', installationId: 'inst1', type: 'registration' }] } })).duplicates, 1);
    const tx = (id, product, amt, status = 'paid', kind = 'purchase') => ({ transactionId: id, installationId: 'inst1', kind, productId: product, amountXof: amt, status, paidAt: day(1) });
    ok(await P('POST', '/api/v1/transactions', { body: { transactions: [tx('t1', b.id, 1000), tx('t2', b.id, 1000), tx('t3', a.id, 500), tx('t4', b.id, 1000, 'failed'), tx('t5', null, 2000, 'paid', 'donation')] } }), 204);
    ok(await P('POST', '/api/v1/transactions', { body: { transactions: [tx('t3', a.id, 500, 'refunded')] } }), 204); // status update, same id

    // Campaign statistics: views and clicks reported by the app
    const ce = (id, inst, type) => ({ eventId: id, installationId: inst, type, occurredAt: day(0), payload: { campaignId: camp.id, campaignVersion: 1, lang: 'fr' } });
    ok(await P('POST', '/api/v1/events', { body: { events: [ce('v1', 'inst1', 'campaign_view'), ce('v2', 'inst2', 'campaign_view'), ce('v3', 'inst1', 'campaign_view'), ce('k1', 'inst1', 'campaign_click')] } }));
    ok(await P('POST', '/api/v1/events', { body: { events: [{ eventId: 'bad1', installationId: 'inst1', type: 'campaign_view', payload: {} }] } }), 400);
    const cr = ok(await A('GET', '/admin/stats')).campaigns.items.find((x) => x.campaignId === camp.id);
    assert.deepStrictEqual([cr.name, cr.uniqueViewers, cr.totalViews, cr.uniqueClickers, cr.totalClicks, cr.reachPercent, cr.clickRatePercent], ['Advent', 2, 3, 1, 1, 100, 50]);

    // Dashboard
    const st = ok(await A('GET', '/admin/stats'));
    assert.deepStrictEqual(st.bestSelling.map((x) => [x.title, x.purchases, x.percent]), [['Prayer B', 2, 100]]);
    assert.strictEqual(st.purchases.revenueXof, 2000); assert.strictEqual(st.donations.totalXof, 2000);
    assert.strictEqual(st.newUsers, 1); assert.strictEqual(st.usage.totalInstallations, 2);
    const old = ok(await A('GET', `/admin/stats?from=2020-01-01&to=2020-01-31`)); assert.deepStrictEqual(old.bestSelling, []);

    // Permissions
    const ed = ok(await A('POST', '/admin/administrators', { body: { name: 'Ed', email: 'ed@test.io', password: 'long enough pw', role: 'editor', permissions: ['campaigns'] } }), 201);
    const et = ok(await j('POST', '/admin/login', { body: { email: 'ed@test.io', password: 'long enough pw' } })).token;
    assert.strictEqual((await j('GET', '/admin/campaigns', { token: et })).status, 200);
    assert.strictEqual((await j('GET', '/admin/prayers', { token: et })).status, 403);
    assert.strictEqual((await j('GET', '/admin/stats')).status, 401);
    console.log('All checks passed');
  } catch (e) { console.error('FAILED:', e.message); process.exitCode = 1; }
  server.close();
});
