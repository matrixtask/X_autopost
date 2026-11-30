/** Web UIと週次レポートで共用する、観測日を揃えた表示数ランキング。 */
function reachRankTime_(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?$/.test(value)) return null;
  var full = value.length === 16 ? value + ':00' : value;
  var ms = Date.parse(full.replace(' ', 'T') + '+09:00');
  if (!isFinite(ms) || new Date(ms + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ') !== full) return null;
  return ms;
}

function reachRankCount_(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function reachRankStockCount_(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return reachRankCount_(value) ? value : null;
}

/** 旧累計は非広告なら残すが、出所不明を厳密なorganic増加量へ流用しない。 */
function reachTotalEligible_(row) {
  return reachReportedTotalEligible_(row) && (String(row.promoted) !== 'yes' || row.metrics_source === 'organic');
}

/** 週報の参考累計は過去と同じ母集団を使う。出所未記録の旧広告行を増加順位には転用しない。 */
function reachReportedTotalEligible_(row) {
  if (!row || String(row.status) !== 'posted' || reachRankStockCount_(row.impressions) === null ||
      reachRankTime_(row.metrics_at) === null) return false;
  if (String(row.promoted) === 'yes' &&
      (row.metrics_source === 'public' || reachRankStockCount_(row.paid_impressions) === null)) return false;
  return true;
}

function reachOrganicHistory_(row, nowMs) {
  var items;
  try { items = JSON.parse(row.organic_history || '[]'); } catch (e) { return []; }
  if (!Array.isArray(items)) return [];
  var byDay = {};
  items.forEach(function (item) {
    if (!item || typeof item.at !== 'string' || item.at.length !== 16 || !reachRankCount_(item.imp)) return;
    var ms = reachRankTime_(item.at);
    if (ms === null || ms > nowMs) return;
    var day = item.at.slice(0, 10);
    if (!byDay[day] || byDay[day].at <= item.at) byDay[day] = { at: item.at, imp: item.imp };
  });
  return Object.keys(byDay).sort().slice(-2).map(function (day) { return byDay[day]; });
}

function reachRankTie_(a, b) {
  var left = String(a.tweet_id || a.id || ''), right = String(b.tweet_id || b.id || '');
  return left < right ? -1 : (left > right ? 1 : 0);
}

function organicGrowthRanking_(allRows, nowMs) {
  nowMs = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var candidates = [], asOf = '';
  (allRows || []).forEach(function (row) {
    if (!row || String(row.status) !== 'posted') return;
    var history = reachOrganicHistory_(row, nowMs);
    if (!history.length) return;
    var current = history[history.length - 1], day = current.at.slice(0, 10);
    if (day > asOf) asOf = day;
    candidates.push({ row: row, history: history, current: current, day: day });
  });
  var measured = candidates.filter(function (c) { return c.day === asOf; });
  var previousDays = {};
  measured.forEach(function (c) {
    if (c.history.length < 2) return;
    var day = c.history[0].at.slice(0, 10);
    previousDays[day] = (previousDays[day] || 0) + 1;
  });
  var previousDay = Object.keys(previousDays).sort(function (a, b) {
    return previousDays[b] - previousDays[a] || (a < b ? 1 : (a > b ? -1 : 0));
  })[0] || '';
  var first = 0, other = 0, cohort = [], latest = [], newestMs = null;
  measured.forEach(function (c) {
    var previous = c.history.length > 1 ? c.history[0] : null;
    var compared = !!previous && previous.at.slice(0, 10) === previousDay;
    if (!previous) first++;
    else if (!compared) other++;
    var view = { id: String(c.row.id || ''), text: String(c.row.text || ''), tweet_id: String(c.row.tweet_id || ''),
      at: c.current.at, previousAt: previous ? previous.at : '', delta: compared ? c.current.imp - previous.imp : null,
      imp: c.current.imp, rank: null, previousRank: null };
    latest.push(view);
    if (compared) cohort.push({ view: view, previous: previous.imp });
    var ms = reachRankTime_(c.current.at);
    if (newestMs === null || ms > newestMs) newestMs = ms;
  });
  function rankBy(field, target) {
    var sorted = cohort.slice().sort(function (a, b) {
      return (field === 'imp' ? b.view.imp - a.view.imp : b.previous - a.previous) || reachRankTie_(a.view, b.view);
    });
    var lastValue, rank = 0;
    sorted.forEach(function (item, i) {
      var value = field === 'imp' ? item.view.imp : item.previous;
      if (i === 0 || value !== lastValue) rank = i + 1;
      item.view[target] = rank; lastValue = value;
    });
  }
  rankBy('imp', 'rank'); rankBy('previous', 'previousRank');
  latest.sort(function (a, b) { return b.imp - a.imp || reachRankTie_(a, b); });
  var top = cohort.map(function (c) { return c.view; }).filter(function (r) { return r.delta > 0; })
    .sort(function (a, b) { return b.delta - a.delta || b.imp - a.imp || reachRankTie_(a, b); }).slice(0, 10);
  return { asOf: asOf, previousDay: previousDay, measured: measured.length, first: first, other: other,
    compared: cohort.length, top: top, latest: latest, stale: newestMs !== null && nowMs - newestMs > 8 * 86400000 };
}

/** 今日を含む日本時間7暦日に投稿された計測済み投稿。未計測は0として扱わない。 */
function recentPostLeaders_(allRows, nowMs) {
  nowMs = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
  var dayMs = 86400000, offset = 9 * 3600000;
  var today = Math.floor((nowMs + offset) / dayMs) * dayMs - offset;
  return (allRows || []).filter(function (row) {
    if (!reachTotalEligible_(row)) return false;
    var posted = reachRankTime_(row.posted_at), measured = reachRankTime_(row.metrics_at);
    return posted !== null && posted >= today - 6 * dayMs && posted <= nowMs && measured <= nowMs;
  }).sort(function (a, b) { return b.impressions - a.impressions || reachRankTie_(a, b); }).slice(0, 3);
}
