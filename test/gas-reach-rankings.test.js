import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({ Date });
vm.runInContext(readFileSync(new URL('../gas/src/ReachRankings.js', import.meta.url), 'utf8'), ctx);
const now = Date.parse('2026-11-30T09:00:00+09:00');
const plain = value => JSON.parse(JSON.stringify(value));
function row(id, previous, current, previousDay = '2026-11-23', day = '2026-11-30') {
  return { id, tweet_id: id, text: '投稿' + id, status: 'posted',
    organic_history: JSON.stringify([
      ...(previous === null ? [] : [{ at: previousDay + ' 08:00', imp: previous }]),
      { at: day + ' 08:00', imp: current },
    ]) };
}

test('growth ranking fixes the modal date cohort; first and mismatched measurements are not zero', () => {
  const rows = [row('a', 100, 140), row('b', 200, 200), row('c', 300, 290),
    row('new', null, 900), row('other', 10, 500, '2026-11-22'), row('stale', 1, 5000, '2026-11-20', '2026-11-29'),
    { ...row('unposted', 1, 9999), status: 'draft' }, { id: 'public', status: 'posted', impressions: 99999 }];
  const r = plain(ctx.organicGrowthRanking_(rows, now));
  assert.equal(r.asOf, '2026-11-30'); assert.equal(r.previousDay, '2026-11-23');
  assert.equal(r.measured, 5); assert.equal(r.first, 1); assert.equal(r.other, 1); assert.equal(r.compared, 3);
  assert.deepEqual(r.top.map(p => [p.id, p.delta]), [['a', 40]]);
  assert.deepEqual(r.latest.map(p => p.id), ['new', 'other', 'c', 'b', 'a']);
  assert.equal(r.latest[0].delta, null); assert.equal(r.latest[0].previousRank, null);
  assert.equal(r.latest[1].delta, null); assert.equal(r.latest[1].rank, null);
  assert.equal(r.stale, false);
});

test('equal cohort sizes choose newer previous day and cumulative ranks use competition ties', () => {
  const rows = [row('a', 100, 300), row('b', 100, 300), row('c', 90, 250),
    row('old1', 1000, 1001, '2026-11-22'), row('old2', 1000, 1002, '2026-11-22'), row('old3', 1000, 1003, '2026-11-22')];
  const r = plain(ctx.organicGrowthRanking_(rows, now));
  assert.equal(r.previousDay, '2026-11-23');
  assert.deepEqual(r.top.map(p => [p.id, p.rank, p.previousRank]), [['a', 1, 1], ['b', 1, 1], ['c', 3, 3]]);
  assert.equal(r.other, 3);
});

test('rank movement reflects the same cohort before and after, independent of growth order', () => {
  const r = plain(ctx.organicGrowthRanking_([row('a', 100, 400), row('b', 300, 350), row('c', 200, 390)], now));
  assert.deepEqual(r.top.map(p => [p.id, p.delta, p.rank, p.previousRank]), [['a', 300, 1, 3], ['c', 190, 2, 2], ['b', 50, 3, 1]]);
});

test('growth top is capped at ten but comparisons include zero and negative changes', () => {
  const rows = Array.from({ length: 13 }, (_, i) => row(String(i), 100, 110 + i));
  rows.push(row('zero', 100, 100), row('negative', 100, 90));
  const r = ctx.organicGrowthRanking_(rows, now);
  assert.equal(r.top.length, 10); assert.equal(r.compared, 15); assert.equal(r.latest.length, 15);
  assert.equal(r.top[0].delta, 22);
});

test('history validation excludes malformed counts, dates, future data and collapses same-day observations', () => {
  const valid = { id: 'a', status: 'posted', organic_history: JSON.stringify([
    { at: '2026-11-29 08:00', imp: 10 }, { at: '2026-11-29 09:00', imp: 20 },
    { at: '2026-11-30 08:00', imp: 40 }, { at: '2026-11-31 08:00', imp: 500 },
    { at: '2026-12-01 08:00', imp: 600 }, { at: '2026-11-30 08:01', imp: '800' },
  ]) };
  const r = ctx.organicGrowthRanking_([valid, { status: 'posted', organic_history: '{' }], now);
  assert.equal(r.top[0].delta, 20); assert.equal(r.top[0].previousAt, '2026-11-29 09:00');
  for (const n of [-1, 1.5, null, '', Number.MAX_SAFE_INTEGER + 1]) assert.equal(ctx.reachRankCount_(n), false);
});

test('stale is more than eight days, and first-only or empty histories return no fabricated growth', () => {
  const atEightDays = Date.parse('2026-11-30T08:00:00+09:00');
  const rows = [row('a', null, 100, '', '2026-11-22')];
  assert.equal(ctx.organicGrowthRanking_(rows, atEightDays).stale, false);
  const r = ctx.organicGrowthRanking_(rows, atEightDays + 1);
  assert.equal(r.stale, true); assert.equal(r.first, 1); assert.equal(r.compared, 0); assert.equal(r.top.length, 0);
  assert.deepEqual(plain(ctx.organicGrowthRanking_([], now)), { asOf: '', previousDay: '', measured: 0, first: 0,
    other: 0, compared: 0, top: [], latest: [], stale: false });
});

test('recent leaders use seven JST calendar dates and actual counts, excluding unmeasured and unseparated ads', () => {
  function measured(id, posted_at, impressions, extra = {}) {
    return { id, text: id, status: 'posted', posted_at, impressions, metrics_at: '2026-11-30 08:00', ...extra };
  }
  const rows = [measured('boundary', '2026-11-24 00:00', 10), measured('outside', '2026-11-23 23:59:59', 999),
    measured('today', '2026-11-30 08:00', 30), measured('unknown', '2026-11-28 10:00', 20),
    measured('future', '2026-11-30 10:00', 999), measured('draft', '2026-11-28 10:00', 999, { status: 'draft' }),
    measured('missing', '2026-11-28 10:00', 999, { metrics_at: '' }), measured('bad', '2026-11-28 10:00', ''),
    measured('adunknown', '2026-11-28 10:00', 999, { promoted: 'yes', paid_impressions: 3 }),
    measured('adpublic', '2026-11-28 10:00', 999, { promoted: 'yes', metrics_source: 'public', paid_impressions: 3 }),
    measured('admissing', '2026-11-28 10:00', 999, { promoted: 'yes', metrics_source: 'organic', paid_impressions: '' })];
  assert.deepEqual(plain(ctx.recentPostLeaders_(rows, now)).map(r => r.id), ['today', 'unknown', 'boundary']);
  const ad = measured('organicAd', '2026-11-28 10:00', 40, { promoted: 'yes', metrics_source: 'organic', paid_impressions: 0 });
  assert.equal(ctx.reachTotalEligible_(ad), true);
  assert.equal(ctx.recentPostLeaders_([...rows, ad], now)[0], ad);
  assert.equal(ctx.reachTotalEligible_(measured('zero', '2026-11-28 10:00', 0)), true);
  assert.equal(ctx.reachTotalEligible_(measured('fraction', '2026-11-28 10:00', 1.5)), false);
});

test('Stock numeric strings rank numerically, but malformed counts and JSON history strings remain excluded', () => {
  const base = { status: 'posted', posted_at: '2026-11-29 10:00', metrics_at: '2026-11-30 08:00' };
  const rows = [{ ...base, id: 'a', impressions: '80' }, { ...base, id: 'b', impressions: '100' },
    { ...base, id: 'ad', impressions: '90', promoted: 'yes', metrics_source: 'organic', paid_impressions: '0' }];
  assert.deepEqual(plain(ctx.recentPostLeaders_(rows, now)).map(r => r.id), ['b', 'ad', 'a']);
  for (const bad of ['', ' ', '1e3', '+1', '-1', '2.5', '1,000', null, true]) {
    assert.equal(ctx.reachTotalEligible_({ ...base, impressions: bad }), false);
  }
  assert.equal(ctx.organicGrowthRanking_([{ ...base, organic_history: '[{"at":"2026-11-30 08:00","imp":"100"}]' }], now).measured, 0);
});
