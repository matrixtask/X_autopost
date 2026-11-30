import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('weekly report baselines follow JST Monday and same-week retries replace a single snapshot', () => {
  const records = [], name = 'WeeklyReachRanks', headers = ['week', 'reported_at', 'leaders'];
  const sheet = { getLastRow: () => records.length + 1, getRange: row => ({
    setNumberFormat() { return this; },
    setValues([[week, reported_at, leaders]]) { records[row - 2] = { _row: row, week, reported_at, leaders }; },
  }) };
  const ctx = vm.createContext({ Date, ss: () => ({ getSheetByName: () => sheet }), readTable: () => records.slice(),
    SHEET_HEADERS: { [name]: headers }, LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    fmtDateTime: d => new Date(+d + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' '),
  });
  vm.runInContext(fs.readFileSync(new URL('../gas/src/WeeklyReachRanks.js', import.meta.url), 'utf8'), ctx);
  const sunday = new Date('2026-11-29T14:59:00Z'), monday = new Date('2026-11-29T15:01:00Z');
  ctx.recordWeeklyReachRanks_([{ id: 'p1', impressions: 100 }, { id: 'p2', impressions: 98 }], sunday);
  assert.equal(ctx.weeklyReachBaseline_(sunday).previousAt, '');
  ctx.recordWeeklyReachRanks_([{ id: 'p2', impressions: 108 }], monday);
  ctx.recordWeeklyReachRanks_([{ id: 'p2', impressions: 110 }], monday);
  assert.deepEqual(records.map(r => r.week), ['2026-11-23', '2026-11-30']);
  assert.equal(JSON.parse(records[1].leaders)[0].imp, 110);
  assert.equal(ctx.weeklyReachBaseline_(monday).byId.p2.rank, 2);
  assert.equal(ctx.weeklyReachBaseline_(monday).byId.p2.imp, 98);
});
