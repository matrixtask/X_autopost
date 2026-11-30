/** 週報で表示した全期間Top10。圏外の表示数を0と仮定しない。 */
function reachReportWeek_(now) {
  var day = new Date(now.getTime() + 9 * 3600000);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

function priorWeeklyRanks_(rows, week) {
  var previous = rows.filter(function (r) { return String(r.week).slice(0, 10) < week; })
    .sort(function (a, b) { return String(b.week).localeCompare(String(a.week)); })[0];
  var byId = Object.create(null);
  if (!previous) return { previousAt: '', byId: byId };
  var leaders = JSON.parse(previous.leaders);
  leaders.forEach(function (entry, i) { byId[String(entry.id)] = { rank: i + 1, imp: entry.imp }; });
  return { previousAt: String(previous.reported_at), byId: byId };
}

function weeklyReachBaseline_(now) {
  var sheet = ss().getSheetByName('WeeklyReachRanks');
  if (!sheet) return { previousAt: '', byId: {} };
  return priorWeeklyRanks_(readTable('WeeklyReachRanks'), reachReportWeek_(now));
}

function recordWeeklyReachRanks_(rows, now) {
  var name = 'WeeklyReachRanks', week = reachReportWeek_(now);
  var leaders = rows.slice(0, 10).map(function (r) { return { id: String(r.id), imp: Number(r.impressions) }; });
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = ss().getSheetByName(name);
    if (!sheet) {
      sheet = ss().insertSheet(name);
      sheet.getRange(1, 1, 1, 3).setValues([SHEET_HEADERS[name]]);
      sheet.setFrozenRows(1);
    }
    var history = readTable(name);
    var existing = history.find(function (r) { return String(r.week).slice(0, 10) === week; });
    var dest = sheet.getRange(existing ? existing._row : sheet.getLastRow() + 1, 1, 1, 3);
    dest.setNumberFormat('@').setValues([[week, fmtDateTime(now), JSON.stringify(leaders)]]);
  } finally { lock.releaseLock(); }
}
