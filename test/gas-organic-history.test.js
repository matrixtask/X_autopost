import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function fixture(props = {}) {
  const rows = [], calls = [];
  let at = '2026-11-27 09:00', payload = {}, snapshots = 0;
  const ctx = vm.createContext({ Date, console, STATUS: { POSTED: 'posted' }, SHEET: { STOCK: 'Stock' },
    getProp: (key, fallback) => props[key] ?? (key === 'X_USER_ID' ? 'owner' : fallback),
    ensureHeaders: () => {}, spendCapActiveUntil: () => '', logEvent: () => {},
    readTable: () => structuredClone(rows),
    nowJst: () => new Date(at.replace(' ', 'T') + ':00+09:00'),
    fmtDateTime: date => new Date(date.getTime() + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' '),
    updateStockById: (id, updates) => Object.assign(rows.find(r => r.id === id), structuredClone(updates)),
    appendRowsObj: (_sheet, added) => rows.push(...structuredClone(added)), newId: () => 'new',
    captureOutcomeMetrics: () => { snapshots++; return ''; },
    xApiGet: (endpoint, params) => { calls.push({ endpoint, params }); return structuredClone(typeof payload === 'function' ? payload(endpoint, params) : payload); },
    isQuotaExhausted: () => false,
  });
  vm.runInContext(readFileSync(new URL('../gas/src/Metrics.js', import.meta.url), 'utf8'), ctx);
  function add(extra = {}) {
    const row = { id: 'p1', tweet_id: '123', status: 'posted', posted_at: '2026-11-25 09:00', metrics_at: '',
      impressions: '', paid_impressions: '', likes: 0, ...extra };
    rows.push(row); return row;
  }
  function fetch(time, organic, pub = 1000) {
    at = time;
    payload = { data: [{ id: '123', public_metrics: { impression_count: pub, like_count: 99 },
      ...(organic === undefined ? {} : { organic_metrics: { impression_count: organic, like_count: 3 } }) }] };
    return ctx.fetchTweetMetrics();
  }
  return { ctx, rows, calls, add, fetch, setPayload: p => { payload = p; }, snapshots: () => snapshots };
}

test('organic history keeps two distinct JST dates, replaces same-day observations and retains count decreases', () => {
  const h = fixture(), r = h.add();
  h.fetch('2026-11-27 09:00', 100);
  h.fetch('2026-11-27 23:59', 120);
  assert.deepEqual(JSON.parse(r.organic_history), [{ at: '2026-11-27 23:59', imp: 120 }]);
  h.fetch('2026-11-28 00:00', 150);
  h.fetch('2026-11-29 09:00', 140);
  assert.deepEqual(JSON.parse(r.organic_history), [{ at: '2026-11-28 00:00', imp: 150 }, { at: '2026-11-29 09:00', imp: 140 }]);
  assert.equal(r.metrics_source, 'organic');
  assert.equal(h.calls.length, 4);
});

test('public fallback never advances or replaces a known organic measurement', () => {
  const h = fixture(), r = h.add();
  h.fetch('2026-11-27 09:00', 100, 300);
  const history = r.organic_history;
  h.fetch('2026-11-28 09:00', undefined, 1000);
  assert.equal(r.impressions, 100);
  assert.equal(r.metrics_at, '2026-11-27 09:00');
  assert.equal(r.metrics_age_h, 48);
  assert.equal(r.paid_impressions, 200);
  assert.equal(r.likes, 3);
  assert.equal(r.metrics_source, 'organic');
  assert.equal(r.organic_history, history);
  assert.equal(h.snapshots(), 1);
});

test('unlabelled previous counts and outcome snapshots do not become organic history', () => {
  const h = fixture(), r = h.add({ impressions: 900, metrics_at: '2026-11-26 09:00',
    outcome_metrics: JSON.stringify({ impressions: 900, measured_at: '2026-11-26 09:00' }) });
  h.fetch('2026-11-27 09:00', 100);
  assert.deepEqual(JSON.parse(r.organic_history), [{ at: '2026-11-27 09:00', imp: 100 }]);
});

test('legacy separated values survive fallback but remain unknown and cannot seed history', () => {
  const h = fixture(), r = h.add({ impressions: 100, metrics_at: '2026-11-26 09:00', paid_impressions: 200, promoted: 'yes' });
  h.fetch('2026-11-27 09:00', undefined, 1000);
  assert.equal(r.impressions, 100); assert.equal(r.metrics_source, 'unknown');
  assert.equal(r.metrics_at, '2026-11-26 09:00'); assert.equal(r.organic_history, undefined);
  h.fetch('2026-11-28 09:00', 150);
  assert.deepEqual(JSON.parse(r.organic_history), [{ at: '2026-11-28 09:00', imp: 150 }]);
});

test('explicit organic source can seed prior history; invalid observations are excluded', () => {
  const h = fixture(), r = h.add({ impressions: 80, metrics_source: 'organic', metrics_at: '2026-11-26 09:00',
    organic_history: JSON.stringify([{ at: '2026-11-31 09:00', imp: 900 }, { at: '2026-11-25 09:00', imp: '70' }]) });
  h.fetch('2026-11-27 09:00', 100);
  assert.deepEqual(JSON.parse(r.organic_history), [{ at: '2026-11-26 09:00', imp: 80 }, { at: '2026-11-27 09:00', imp: 100 }]);
  for (const imp of ['20', -1, 1.5, null, Number.MAX_SAFE_INTEGER + 1]) {
    h.fetch('2026-11-28 09:00', imp);
    assert.equal(JSON.parse(r.organic_history).length, 2);
    assert.equal(r.impressions, 100);
  }
});

test('same-day older observation cannot replace a newer history entry and corrupt JSON is recoverable', () => {
  const h = fixture();
  const older = h.ctx.organicMetricHistory_({ organic_history: '[{"at":"2026-11-27 15:00","imp":120}]' }, { at: '2026-11-27 09:00', imp: 100 });
  assert.deepEqual(JSON.parse(JSON.stringify(older)), [{ at: '2026-11-27 15:00', imp: 120 }]);
  assert.equal(h.ctx.organicMetricHistory_({ organic_history: '{broken' }, { at: '2026-11-27 09:00', imp: 100 }).length, 1);
});

test('manual import marks public counts explicitly and does not fabricate missing impressions', () => {
  const h = fixture();
  h.setPayload({ data: [{ id: '123', text: 'manual', created_at: '2026-11-26T00:00:00Z', public_metrics: {} }] });
  h.ctx.importManualPosts();
  assert.equal(h.rows[0].metrics_source, 'public');
  assert.equal(h.rows[0].organic_history, '');
  assert.equal(h.rows[0].impressions, '');
  assert.equal(h.rows[0].metrics_checked_at, h.rows[0].metrics_at);
});

test('text-format Stock counts are accepted only when pure nonnegative integers, while history stays strict', () => {
  const h = fixture(), r = h.add({ impressions: '80', metrics_source: 'organic', metrics_at: '2026-11-26 09:00' });
  h.fetch('2026-11-27 09:00', 100);
  assert.equal(JSON.parse(r.organic_history)[0].imp, 80);
  for (const invalid of ['', ' ', '1e3', '2.5', '-1', '+1', '1,000', true, null]) {
    assert.equal(h.ctx.organicStockCount_(invalid), null);
  }
});

test('old paid zero without advertising evidence refreshes public count instead of freezing', () => {
  const h = fixture(), r = h.add({ impressions: 100, metrics_at: '2026-11-26 09:00', paid_impressions: '0' });
  h.fetch('2026-11-27 09:00', undefined, 500);
  assert.equal(r.impressions, 500); assert.equal(r.metrics_source, 'public');
  assert.equal(r.metrics_at, '2026-11-27 09:00'); assert.equal(r.organic_history, undefined);
});

test('last successful check matures collection without advancing the preserved organic evidence timestamp', () => {
  const h = fixture(), r = h.add({ posted_at: '2026-10-01 09:00', metrics_at: '2026-10-02 09:00',
    metrics_age_h: 24, impressions: '100', metrics_source: 'organic' });
  h.fetch('2026-11-30 09:00', undefined, 1000);
  assert.equal(r.impressions, 100); assert.equal(r.metrics_at, '2026-10-02 09:00');
  assert.equal(r.metrics_age_h, 24); assert.equal(r.metrics_checked_at, '2026-11-30 09:00');
  h.fetch('2026-12-07 09:00', undefined, 2000);
  assert.equal(h.calls.length, 1);
  assert.equal(h.ctx.metricsTargets(h.rows).frozen, 1);
});

test('read cap remains enforced and deferred never-measured posts get the next run', () => {
  const h = fixture({ METRICS_MAX_PER_RUN: '3' });
  for (let i = 0; i < 8; i++) h.add({ id: 'p' + i, tweet_id: String(i) });
  h.setPayload((_endpoint, params) => ({ data: params.ids.split(',').map(id => ({ id,
    public_metrics: { impression_count: 10 }, organic_metrics: { impression_count: 10 } })) }));
  h.ctx.fetchTweetMetrics(); h.ctx.fetchTweetMetrics();
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls.every(c => c.params.ids.split(',').length === 3));
  assert.equal(new Set(h.calls.flatMap(c => c.params.ids.split(','))).size, 6);
  assert.equal(h.rows.filter(r => r.metrics_checked_at).length, 6);
});

test('failed requests do not advance checked timestamp or freeze an uncollected post', () => {
  const h = fixture(), r = h.add({ metrics_at: '2026-11-26 09:00', metrics_checked_at: '2026-11-26 09:00', impressions: 10 });
  h.setPayload(() => { throw new Error('offline'); });
  assert.throws(() => h.ctx.fetchTweetMetrics(), /offline/);
  assert.equal(r.metrics_checked_at, '2026-11-26 09:00');
});
