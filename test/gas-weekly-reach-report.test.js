import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function fixture({ growth = {}, previous = {}, rows = [], recent = [], failure = false, delivery = { ok: true } } = {}) {
  const notices = [], records = [], events = [], times = [];
  const ctx = vm.createContext({ Date, SHEET: { STOCK: 'Stock' }, STATUS: { POSTED: 'posted' } });
  vm.runInContext(fs.readFileSync(new URL('../gas/src/Metrics.js', import.meta.url), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(new URL('../gas/src/ReachRankings.js', import.meta.url), 'utf8'), ctx);
  Object.assign(ctx, {
    snapshotFollowers() {}, importManualPosts() {}, logEvent() {},
    fetchTweetMetrics() { if (failure) throw new Error('API unavailable'); },
    readTable: () => rows,
    organicGrowthRanking_: () => ({ asOf: '2026-11-30', measured: 2, first: 1, compared: 1, other: 0,
      top: [], latest: [], stale: false, ...growth }),
    recentPostLeaders_: () => recent,
    weeklyReachBaseline_: now => { events.push('read'); times.push(now); return { previousAt: '', byId: {}, ...previous }; },
    recordWeeklyReachRanks_: (sorted, now) => { events.push('record'); times.push(now); records.push(sorted.map(r => r.id)); },
    followerSummary: () => ({ current: 400, gained: 5, days: 7 }),
    metricsHealthLines: () => ['最終取得: 2026-11-30'],
    notifySlack: text => { events.push('send'); notices.push(text); return delivery; },
    useOutcomeQuality: () => false,
    evaluateScoring() {}, reportAxisAnalysis() {}, evaluateScoringAccuracy() {}, reportThemeWeights() {},
  });
  return { run: () => ctx.weeklyMetricsReport(), notices, records, events, times };
}

function row(id, impressions, extra = {}) {
  return { id, impressions, text: '投稿' + id, status: 'posted', metrics_at: '2026-11-30 08:00', paid_impressions: '', ...extra };
}

test('weekly report puts organic growth first with dates, cumulative ranks, link and one summary delivery', () => {
  const h = fixture({ rows: [row('a', 1200), row('b', 100)], growth: { top: [
    { text: '新しい技術', tweet_id: '1234', at: '2026-11-30', previousAt: '2026-11-23', delta: 200, imp: 1200, rank: 1, previousRank: 2 },
  ] } });
  h.run();
  assert.equal(h.notices.length, 1);
  assert.equal(h.records.length, 1);
  assert.deepEqual(h.events, ['read', 'send', 'record']);
  assert.equal(h.times[0], h.times[1]);
  const text = h.notices[0];
  assert.match(text, /オーガニックインプの増加/);
  assert.match(text, /\+200表示 \/ 最新累計 1200表示/);
  assert.match(text, /比較: 2026-11-23 → 2026-11-30/);
  assert.match(text, /累計順位（同じ比較日・比較可能な投稿内）: 2位 → 1位/);
  assert.match(text, /https:\/\/x.com\/i\/status\/1234/);
  assert.match(text, /直近7日間の増加とは限りません/);
  assert.match(text, /最終取得: 2026-11-30/);
  assert.ok(text.indexOf('オーガニック増加 Top1') < text.indexOf('フォロワー 400'));
});

test('first and incompatible observations remain distinct, and stale data is visible beside its date', () => {
  const h = fixture({ rows: [row('a', 10), row('b', 5), row('c', 3), row('d', 1)],
    growth: { asOf: '2026-11-20', stale: true, measured: 3, compared: 0, first: 2, other: 1 } });
  h.run();
  const text = h.notices[0];
  assert.match(text, /最新計測日: 2026-11-20 ⚠️ 取得が古い/);
  assert.match(text, /比較可能 0件 \/ 初回（直前値なし） 2件 \/ 比較日相違で除外 1件/);
  assert.match(text, /最新日のオーガニック計測なし 1件/);
  assert.match(text, /増加ランキングはまだありません/);
  assert.match(text, /今回から比較記録を開始/);
});

test('cumulative reference keeps equal-value stock order and reports weekly changes without claiming organic values', () => {
  const h = fixture({ rows: [row('b', 100), row('a', 100), row('c', 50), row('paid', 999, { promoted: 'yes' })],
    previous: { previousAt: '2026-11-23', byId: { b: { rank: 3, imp: 80 }, a: { rank: 1, imp: 120 } } },
    recent: [row('c', 50)] });
  h.run();
  assert.deepEqual(Array.from(h.records[0]), ['b', 'a', 'c']);
  const text = h.notices[0];
  assert.match(text, /1\. 100表示（3位 → 1位 \/ \+20表示）/);
  assert.match(text, /2\. 100表示（1位 → 2位 \/ -20表示）/);
  assert.match(text, /3\. 50表示（前回Top10外）/);
  assert.match(text, /出所不明の値・公開値を含みます/);
  assert.match(text, /直近7日投稿の上位（公開値を含む参考）/);
  assert.match(text, /最新累計 50表示｜投稿c/);
  assert.match(text, /広告分離不可・計測値不正など 1件/);
  assert.doesNotMatch(text, /投稿paid/);
});

test('limits rankings to ten, recent reference to three and escapes post Slack control syntax', () => {
  const many = Array.from({ length: 12 }, (_, i) => row('p' + i, 100 - i));
  const h = fixture({ rows: many, recent: many, growth: { top: many.map((r, i) => ({ ...r,
    text: i === 0 ? '<!channel> & <https://evil.test|go>' : 'growth-' + i,
    tweet_id: 'invalid', delta: 12 - i, imp: r.impressions, at: '2026-11-30', previousAt: '2026-11-23' })) } });
  h.run();
  const text = h.notices[0];
  assert.match(text, /オーガニック増加 Top10/);
  assert.doesNotMatch(text, /growth-10|growth-11/);
  assert.doesNotMatch(text, /<!channel>|https:\/\/x.com\/i\/status\/invalid/);
  assert.match(text, /&lt;!channel&gt; &amp;/);
  const recentSection = text.split('*直近7日投稿の上位（公開値を含む参考）*')[1].split('*参考:')[0];
  assert.match(recentSection, /投稿p2/);
  assert.doesNotMatch(recentSection, /投稿p3/);
});

test('failed collection reports once without persisting a weekly ranking', () => {
  const h = fixture({ failure: true, rows: [row('a', 10)] });
  h.run();
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0], /メトリクス取得に失敗/);
  assert.equal(h.records.length, 0);
});

test('unsuccessful or unconfirmed Slack responses never replace the previous weekly baseline', () => {
  for (const delivery of [null, undefined, false, {}, { ok: false }]) {
    const h = fixture({ rows: [row('a', 10)], delivery: delivery === undefined ? {} : delivery });
    h.run();
    assert.equal(h.notices.length, 1);
    assert.equal(h.records.length, 0);
    assert.deepEqual(h.events, ['read', 'send']);
  }
});

test('zero positive growth is distinguished from absent comparison history', () => {
  const h = fixture({ rows: [row('a', 10)], growth: { compared: 1, first: 0, top: [] } });
  h.run();
  assert.match(h.notices[0], /増加した投稿なし（比較可能な 1件）/);
  assert.doesNotMatch(h.notices[0], /比較可能なオーガニック計測がそろうと表示/);
});

test('reference totals preserve the historical cohort and exclude known public ad counts', () => {
  const h = fixture({ rows: [row('good', 10), row('string', '90'), row('negative', -1),
    row('bad-date', 100, { metrics_at: 'yesterday' }),
    row('unverified-ad', 200, { promoted: 'yes', paid_impressions: 20 }),
    row('public-ad', 290, { promoted: 'yes', paid_impressions: 20, metrics_source: 'public' }),
    row('organic-ad', 30, { promoted: 'yes', paid_impressions: 20, metrics_source: 'organic' })] });
  h.run();
  assert.deepEqual(Array.from(h.records[0]), ['unverified-ad', 'string', 'organic-ad', 'good']);
  assert.match(h.notices[0], /広告分離不可・計測値不正など 3件/);
  assert.doesNotMatch(h.notices[0], /投稿public-ad|投稿negative|投稿bad-date/);
});
