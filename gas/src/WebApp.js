/**
 * WebApp.js — Webアプリのエンドポイント
 *
 * doGet  : 確認・承認UI。Googleアカウント認証が必須（下記アクセス制御を参照）
 * doPost : Slack Events APIの受け口。Slackは匿名POSTのためGoogle認証は使えない
 *
 * 【デプロイは2本に分ける】
 *  A. 管理UI用: アクセス = 「テトラ・アビエーション内のユーザー」（ドメイン制限）
 *     → 人間が使うURL。Googleが認証し、さらにコード側でもメールを検証する
 *  B. Slack用:  アクセス = 「全員」
 *     → SlackのRequest URL専用。このURLでUIを開いても匿名なので必ず拒否される
 *
 * アクセス制御の設定（スクリプトプロパティ）:
 *   ALLOWED_DOMAINS  許可するメールドメイン（既定: tetra-aviation.com、カンマ区切り）
 *   ALLOWED_EMAILS   個別に許可するメールアドレス（任意、カンマ区切り）
 *   REQUIRE_TOKEN    "false" にするとURLの ?token= を不要にできる（既定: true）
 *   ACCESS_MODE      "token" にすると旧方式（トークンのみ）に一時的に戻せる。
 *                    ドメイン制限デプロイでメール取得に失敗した場合の緊急避難用
 */

/** アクセス中のGoogleアカウント。匿名アクセスや取得不可なら空文字 */
function currentUserEmail() {
  try {
    return String(Session.getActiveUser().getEmail() || '').toLowerCase();
  } catch (e) {
    return '';
  }
}

function csvProp(key, fallback) {
  return String(getProp(key, fallback || ''))
    .split(',')
    .map(function (s) { return s.trim().toLowerCase(); })
    .filter(Boolean);
}

/**
 * Googleアカウント + トークンの二重チェック。
 * 認可されていればメールアドレスを返し、そうでなければ例外を投げる。
 */
function assertAccess(token) {
  var legacyMode = String(getProp('ACCESS_MODE', 'account')).toLowerCase() === 'token';
  var email = currentUserEmail();

  if (!legacyMode) {
    if (!email) {
      throw new Error('Googleアカウントで認証されていません。ドメイン制限デプロイのURLを、テトラのアカウントでログインした状態で開いてください。');
    }
    var domain = email.indexOf('@') >= 0 ? email.split('@')[1] : '';
    var allowedDomains = csvProp('ALLOWED_DOMAINS', 'tetra-aviation.com');
    var allowedEmails = csvProp('ALLOWED_EMAILS', '');
    var ok = allowedEmails.indexOf(email) >= 0 || allowedDomains.indexOf(domain) >= 0;
    if (!ok) {
      logEvent('access_denied', email);
      throw new Error('このアカウントには権限がありません: ' + email);
    }
  }

  // URL共有事故に備えた二次防御。REQUIRE_TOKEN=false で省略できる
  if (String(getProp('REQUIRE_TOKEN', 'true')).toLowerCase() !== 'false') {
    if (!token || token !== getProp('ADMIN_TOKEN')) throw new Error('認証エラー（token不一致）');
  }
  return email;
}

function denyPage(message) {
  return HtmlService.createHtmlOutput(
    '<div style="font-family:-apple-system,sans-serif;padding:24px;line-height:1.7">' +
    '<h2 style="font-size:17px;margin:0 0 8px">アクセスできません</h2>' +
    '<p style="color:#5A5F68;font-size:14px">' + message.replace(/[<>&]/g, '') + '</p>' +
    '</div>'
  );
}

function doGet(e) {
  var token = e && e.parameter ? e.parameter.token : '';
  var email;
  try {
    email = assertAccess(token);
  } catch (err) {
    return denyPage(String(err.message || err));
  }
  logEvent('webapp_open', email || '(token mode)');
  var template = HtmlService.createTemplateFromFile('Index');
  template.token = token;
  return template.evaluate()
    .setTitle('X Autopost ストック')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function doPost(e) {
  var payload;
  try {
    payload = JSON.parse(e.postData.contents);
  } catch (err) {
    return ContentService.createTextOutput('bad request');
  }

  // SlackのURL検証
  if (payload.type === 'url_verification') {
    return ContentService.createTextOutput(payload.challenge);
  }

  // 文体サンプルの一括取り込み（Xアーカイブ等から。ADMIN_TOKEN必須）
  // 例: POST {"action":"import_voice","token":"...","posts":["...","..."],"note":"archive"}
  if (payload.action === 'import_voice') {
    if (!payload.token || payload.token !== getProp('ADMIN_TOKEN')) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    var added = importVoicePosts(payload.posts || [], payload.note || 'import');
    return ContentService.createTextOutput(JSON.stringify({ ok: true, added: added }));
  }

  if (payload.type === 'event_callback') {
    // GASはリクエストヘッダを読めないため署名検証ができない。
    // 代わりにチャンネルIDの一致を確認し、event_idで重複排除する。
    var event = payload.event || {};
    // 音声取材はSlackの読みやすい完了記録が一次受け口。保存前のcache排除をせず、
    // 永続化に失敗した再配送を取りこぼさない。LLM/画像処理はここで実行しない。
    if (acceptsVoiceRecordEvent(event)) {
      try { enqueueVoiceInterviewRecord(event); }
      catch (error) {
        logEvent('voice_record_receive_error', 'Slack ts=' + (/^\d+\.\d+$/.test(String(event.ts)) ? String(event.ts) : 'unknown') + ' ' + (error.voiceRecordInput ? voiceEnvelopeTrace_(event) + ' ' : '') + String(error));
        // 入力違反だけACKして原因を返す。一時的な保存失敗は再配送できるよう例外を残す。
        if (!error.voiceRecordInput) throw error;
        var rejectedCache = CacheService.getScriptCache();
        var rejectedKey = 'voice_rejected_' + String(event.ts);
        if (!rejectedCache.get(rejectedKey)) {
          notifySlack(':warning: 取材記録はSlackに残っていますが、編集へ取り込めませんでした。' + error.message +
            '\nChatGPTで保存形式を直して再送してください。回答し直す必要はありません。', event.thread_ts || event.ts);
          rejectedCache.put(rejectedKey, '1', 3600);
        }
        return ContentService.createTextOutput('voice record rejected');
      }
      return ContentService.createTextOutput('voice record saved');
    }
    var eventId = payload.event_id;
    var cache = CacheService.getScriptCache();
    if (eventId) {
      if (cache.get('ev_' + eventId)) return ContentService.createTextOutput('dup');
      cache.put('ev_' + eventId, '1', 3600);
    }
    // 画像を添付すると subtype は file_share になる。これを弾いていたため、
    // 画像つきの返信が丸ごと無視されてインタビューが進まなくなっていた。
    // thread_broadcast（スレッド返信をチャンネルにも流す）も本文は同じ扱いでよい
    var ACCEPTED_SUBTYPES = ['', 'file_share', 'thread_broadcast'];
    if (
      event.type === 'message' &&
      !event.bot_id &&
      ACCEPTED_SUBTYPES.indexOf(String(event.subtype || '')) >= 0 &&
      String(event.channel).trim() === String(getProp('SLACK_CHANNEL_ID') || '').trim()
    ) {
      try {
        // Slackの独自記法（<url|表示名> 等）を素の文へ戻してから渡す
        var text = normalizeSlackText(event.text);
        var files = event.files || [];

        // 添付画像はClaudeに読ませて、回答テキストに事実として追記する。
        // 以降の下書き生成・採点は文章として扱えるので手を入れなくてよい
        if (files.length) {
          var img = describeSlackImages(files, text);
          if (img.description) {
            text = (text ? text + '\n' : '') + '[画像から] ' + img.description;
            sendSlack(':frame_with_picture: 画像を読みました: ' + img.description.slice(0, 200) +
              '\n違っていたら、そのまま書き直して送ってください。', event.thread_ts || event.ts);
          } else {
            // 失敗は必ず知らせる。本文があるときに黙っていると、画像が
            // 使われたのかどうかが分からないまま先へ進んでしまう
            logEvent('slack_file_only', files.length + '件の画像を読めませんでした');
            // スレッド外の書き込みは回答にならないので、そう言わない
            var willAnswer = text && event.thread_ts;
            sendSlack(':warning: 画像を読み取れませんでした: ' + String(img.problem).slice(0, 300) +
              (willAnswer ? '\n本文だけを回答として記録します。'
                : text ? '\n本文はメモとして取り込みます。'
                : '\nひとこと添えてもらえると下書きにできます。'),
              event.thread_ts || event.ts);
          }
        }

        if (!text) {
          // 本文も画像の読み取り結果も無い。ここで打ち切る（質問は消費しない）
        } else if (event.thread_ts) {
          var handled = handleInterviewReply(event.thread_ts, text, firstImageRef(files));
          // 完了済みインタビューのスレッドへの自由記述は運用メモとして取り込む
          if (!handled) handleThreadFeedback(event.thread_ts, text);
        } else {
          // スレッド外に書かれた場合も、進行中インタビューへの回答として救済する
          handleChannelMessage(text);
        }
      } catch (err) {
        logEvent('slack_event_error', String(err));
      }
    } else if (event.type === 'message' && !event.bot_id) {
      // チャンネル不一致の切り分け用ログ（SLACK_CHANNEL_ID設定ミスの検出）
      logEvent('slack_event_ignored', 'channel=' + event.channel + ' subtype=' + (event.subtype || '') + ' expected=' + getProp('SLACK_CHANNEL_ID'));
    }
  }
  return ContentService.createTextOutput('ok');
}

// ---- Web UI から google.script.run で呼ばれるAPI ----


function api_listPosts(token) {
  assertAccess(token);
  var rows = readTable(SHEET.STOCK).map(webPostView_);
  rows.sort(function (a, b) { return a.created_at < b.created_at ? 1 : -1; });
  return JSON.stringify(rows);
}

function webPostView_(r) {
  return {
    id: String(r.id),
    created_at: String(r.created_at),
    theme: String(r.theme),
    category: String(r.category),
    text: String(r.text),
    post_format: String(r.post_format || 'single'),
    format_label: stockFormatLabel(r),
    edit_group: String(r.edit_group || ''),
    source_idx: String(r.source_idx || ''),
    edit_reason: String(r.edit_reason || ''),
    publish_note: stockPublishingProblem(r),
    quote_preview: r.quote_tweet_id ? quotePreview(r) : '',
    score: r.score === '' ? null : Number(r.score),
    score_version: String(r.score_version || ''),
    score_reason: r.score_version === OUTCOME_SCORE_VERSION ? outcomeReviewFeedback(r) : String(r.score_reason || ''),
    status: String(r.status),
    scheduled_at: String(r.scheduled_at || ''),
    interview_date: webInterviewDate_(r.session_id),
    posted_at: String(r.posted_at || ''),
    tweet_url: storedTweetUrl_(r),
    has_media: String(r.media_url || '').trim() !== '',
  };
}

function webInterviewDate_(sessionId) {
  var id = String(sessionId || '').replace(/^voice_/, '').replace(/^voice-/, '');
  var match = id.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:[_-]|$)/);
  return match ? match[1] + '-' + match[2] + '-' + match[3] : '';
}

/** 既存クライアントには文字列、新UIには変更した1件だけを返す。 */
function webMutationResult_(id, message, options) {
  if (!options || !options.includePost) return message;
  var row = readTable(SHEET.STOCK).filter(function (r) { return String(r.id) === String(id); })[0];
  return JSON.stringify({ message: message, post: row ? webPostView_(row) : null });
}

function api_setStatus(token, id, status, reason, options) {
  assertAccess(token);
  var allowed = [STATUS.APPROVED, STATUS.REJECTED, STATUS.READY, STATUS.STOCK];
  if (allowed.indexOf(status) < 0) throw new Error('不正なステータス: ' + status);
  var current = readTable(SHEET.STOCK).filter(function (r) { return String(r.id) === String(id); })[0];
  if (current && storedTweetUrl_(current) && status !== STATUS.REJECTED) {
    throw new Error('投稿IDが保存されています。同じ稿を再投稿には戻せません');
  }
  if (current && current.status === STATUS.FAILED && status !== STATUS.REJECTED) {
    throw new Error('投稿失敗の「失敗理由・次の操作」から公開状況を確認してください');
  }
  var updates = { status: status };
  if (status !== STATUS.SCHEDULED) updates.scheduled_at = '';
  if (typeof archiveWebStock === 'function') archiveWebStock(id, 'unknown', 'before_user_status');
  updateStockById(id, updates);
  var noticeFailed = false;
  if (current && status === STATUS.REJECTED && current.status !== STATUS.REJECTED && typeof notifyEditorialDecision === 'function') {
    noticeFailed = !notifyEditorialDecision(current, 'rejected', reason || '管理画面で本人が見送りを選択しました。');
  }
  if (typeof archiveWebStock === 'function') archiveWebStock(id, 'user', 'status_changed', reason);
  logEvent('webapp_status', id + ' -> ' + status);
  try { syncStockRowToNotion(id); } catch (e) { logEvent('notion_error', id + ': ' + e); }
  return options && options.includePost ? webMutationResult_(id, noticeFailed ? '見送りを保存しました。Slack通知は失敗しました。' : '更新しました', options) : 'ok';
}

function api_updateText(token, id, text, reason, options) {
  assertAccess(token);
  var t = String(text || '').trim();
  if (!t) throw new Error('本文が空です');
  var row = readTable(SHEET.STOCK).filter(function (r) { return String(r.id) === String(id); })[0];
  if (!row) throw new Error('下書きが見つかりません');
  if (row.status === STATUS.FAILED) {
    if (storedTweetUrl_(row)) throw new Error('投稿IDが保存されています。再編集する前にXで投稿を確認してください');
    if (!options || options.confirmedNotPublished !== true) throw new Error('Xで未投稿を確認してから編集してください');
  }
  if (!fitsStockText(row, t)) throw new Error('長すぎます（' + (row.post_format === 'long' ? '長文は4000文字以内' : '短文は280重み以内') + '）');
  var rescoreTargets = [STATUS.DRAFT, STATUS.STOCK, STATUS.READY, STATUS.FAILED];
  // 編集済み案は承認・予約後の本文変更でも承認を解除し、全文審査をやり直す。
  var shouldRescore = rescoreTargets.indexOf(String(row.status)) >= 0 ||
    (row.edit_meta && [STATUS.APPROVED, STATUS.SCHEDULED, STATUS.FAILED].indexOf(String(row.status)) >= 0);

  if (typeof tryArchiveEditorialRows === 'function') tryArchiveEditorialRows([row], 'unknown', 'before_user_edit');
  updateStockById(id, shouldRescore
    ? { text: t, status: STATUS.DRAFT, score: '', score_reason: '', scheduled_at: '',
      outcome_axes: '', outcome_text: '', outcome_scored_at: '', outcome_metrics: '', editorial_review: '', edit_review: '' }
    : { text: t });
  logEvent('webapp_edit', id);
  if (typeof archiveWebStock === 'function') archiveWebStock(id, 'user', 'text_edited', reason);

  var message = '保存しました';
  if (shouldRescore) {
    try {
      if (useOutcomeQuality() || row.edit_meta) {
        enqueueOutcomeReview_(id);
        message = '保存しました。再審査はバックグラウンドで順次実行します。結果は再読込で確認できます。';
      } else {
        message = '保存しました（旧方式の再採点は次回品質ゲートで実行）';
      }
    } catch (e) {
      logEvent('rescore_error', id + ': ' + e);
      message = '保存しました（再採点は次回ゲートで実行）';
    }
  }
  try { syncStockRowToNotion(id); } catch (e) { logEvent('notion_error', id + ': ' + e); }
  return webMutationResult_(id, message, options);
}

function storedTweetUrl_(row) {
  var id = String(row.tweet_id || '');
  return /^\d+$/.test(id) ? 'https://x.com/i/web/status/' + id : '';
}

/** 失敗理由は必要時にログから読む。一覧の通常読込には追加しない。 */
function api_postFailure(token, id) {
  assertAccess(token);
  var row = readTable(SHEET.STOCK).filter(function (r) { return String(r.id) === String(id); })[0];
  if (!row || row.status !== STATUS.FAILED) throw new Error('投稿の状態が変わりました。再読込してください');
  var last = null, prefix = String(id) + ': ';
  try {
    var logs = readTable(SHEET.LOG);
    for (var i = logs.length - 1; i >= 0; i--) {
      if (logs[i].event === 'post_failed' && String(logs[i].detail).indexOf(prefix) === 0) { last = logs[i]; break; }
    }
  } catch (e) { /* ログ未取得を「失敗理由不明」と表示し、復旧手段は残す。 */ }
  var error = last ? String(last.detail).slice(prefix.length, prefix.length + 800) : '';
  var result = failedPostGuidance_(row, error);
  result.error = error;
  result.failed_at = last ? String(last.timestamp || '') : '';
  result.publish_note = stockPublishingProblem(row);
  return JSON.stringify(result);
}

function failedPostGuidance_(row, error) {
  var url = storedTweetUrl_(row), title, next;
  if (url) {
    title = '投稿IDが保存されています';
    next = '投稿が成功した後の記録・通知で失敗した可能性があります。Xで確認し、公開済みなら「投稿済みに戻す」を選んでください。';
  } else if (/duplicate|重複/i.test(error)) {
    title = '同じ内容の投稿がある可能性があります';
    next = 'X上の投稿を確認してください。公開済みなら再投稿せず「今回は見送る」を選べます。';
  } else if (/spend.cap|credits|usagecap|payment|X API error 402/i.test(error)) {
    title = 'APIの利用枠・支払い状態を確認してください';
    next = 'Xの開発者設定で利用枠を確認・復旧してから、未投稿のものを承認待ちへ戻してください。本文を書き直す必要はありません。';
  } else if (/X API error 429|TooManyRequests/i.test(error)) {
    title = 'APIの一時的な利用制限です';
    next = '制限の解除を待ち、Xで未投稿を確認してから承認待ちへ戻してください。';
  } else if (/X API error (401|403)|未設定/.test(error)) {
    title = '認証・投稿権限などの設定確認が必要です';
    next = 'エラー詳細に沿って認証・投稿権限・アカウントの制限を確認してください。復旧後、未投稿を確認して承認待ちへ戻せます。';
  } else if (/X API error (400|422)|文字数|長すぎ|引用元|参照リンク|ネイティブ引用/.test(error)) {
    title = '投稿内容・形式・引用元の確認が必要です';
    next = '下の詳細と予約前の確認を見て、本文を直す場合は「編集して再審査」を選んでください。';
  } else {
    title = error ? '通信・処理の失敗です。公開状況を確認してください' : '失敗理由の記録を取得できませんでした';
    next = 'Xに投稿されているか先に確認してください。未投稿なら承認待ちへ、公開済み・今回は使わない場合は見送りにできます。';
  }
  return { title: title, next: next, tweet_url: url };
}

/** 再送しない。本人の確認後に、保存済み稿の状態だけを変更する。 */
function api_resolveFailedPost(token, id, action, confirmedNotPublished) {
  assertAccess(token);
  var row = readTable(SHEET.STOCK).filter(function (r) { return String(r.id) === String(id); })[0];
  if (!row || row.status !== STATUS.FAILED) throw new Error('投稿の状態が変わりました。再読込してください');
  var url = storedTweetUrl_(row), status, message;
  if (action === 'ready') {
    if (url) throw new Error('投稿IDが保存されているため再投稿には戻せません。Xで確認してください');
    if (confirmedNotPublished !== true) throw new Error('Xで未投稿を確認してください');
    var problem = stockPublishingProblem(row);
    if (problem) throw new Error(problem);
    status = STATUS.READY; message = '承認待ちに戻しました。まだ再投稿・予約はしていません。';
  } else if (action === 'posted') {
    if (!url) throw new Error('保存済みの投稿IDがありません。公開済みと推定して変更はできません');
    status = STATUS.POSTED; message = '保存済みの投稿IDを保持して、投稿済みに戻しました。';
  } else if (action === 'rejected') {
    status = STATUS.REJECTED; message = '今回は見送りました。本文と履歴は残しています。';
  } else throw new Error('不正な操作です');
  if (typeof tryArchiveEditorialRows === 'function') tryArchiveEditorialRows([row], 'unknown', 'before_failure_resolution');
  updateStockById(id, { status: status, scheduled_at: '' });
  if (status === STATUS.REJECTED && typeof notifyEditorialDecision === 'function' &&
      !notifyEditorialDecision(row, 'rejected', '投稿失敗の確認画面で本人が見送りを選択しました。X上での公開有無とは別の判断です。')) {
    message += 'Slack通知は失敗しました。';
  }
  if (typeof archiveWebStock === 'function') archiveWebStock(id, 'user', 'failure_resolved', action);
  logEvent('webapp_failure_resolved', id + ': ' + action);
  try { syncStockRowToNotion(id); } catch (e) { logEvent('notion_error', id + ': ' + e); }
  return webMutationResult_(id, message, { includePost: true });
}

/**
 * ストック・不合格分の自己批判リライト＋再採点をその場で回す。
 * 手動実行なので、自動リライトの上限(REFINE_ROUNDS)に達したものも
 * もう一度書き直しの対象にする。
 */
function api_refineNow(token) {
  assertAccess(token);
  var refined = refineFailedDrafts(true);
  if (!refined) return 'リライト対象がありません（不合格ストックが0件）';
  var gate = runQualityGate();
  logEvent('webapp_refine', 'リライト' + refined + '件 / 合格' + gate.passed + '件');
  return 'リライト' + refined + '件 → 再採点で合格' + gate.passed + '件';
}

function api_scheduleNow(token) {
  assertAccess(token);
  var scheduled = scheduleApprovedPosts();
  return JSON.stringify(scheduled);
}

/**
 * 分析タブ用の集計。オーガニックインプ基準(広告分離不能なプロモ行は除外)で
 * 時間帯・曜日・カテゴリ別の平均と、インプレッションTop10を返す。
 */
function api_analytics(token, period) {
  assertAccess(token);
  var window = analyticsWindow_(period);
  var stock = readTable(SHEET.STOCK);
  var selected = stock.filter(function (r) {
    if (String(r.status) !== STATUS.POSTED) return false;
    if (window.days) {
      var posted = analyticsPostedAt_(r.posted_at);
      if (posted === null || posted < window.start || posted > window.end) return false;
    }
    return true;
  });
  var rows = selected.filter(reachReportedTotalEligible_);

  var DAYS = ['日', '月', '火', '水', '木', '金', '土'];
  function agg(map, key, r) {
    if (!map[key]) map[key] = { n: 0, imp: 0, likes: 0, clicks: 0, clickN: 0, points: [] };
    map[key].n++;
    map[key].imp += Number(r.impressions || 0);
    map[key].likes += Number(r.likes || 0);
    if (r.profile_clicks !== '') { map[key].clicks += Number(r.profile_clicks); map[key].clickN++; }
    map[key].points.push(Number(r.impressions || 0));
  }

  var bySlot = {}, byDay = {}, byCat = {};
  var totalImp = 0, totalLikes = 0;
  rows.forEach(function (r) {
    var postedAt = String(r.posted_at || '');
    var postedMs = analyticsPostedAt_(postedAt);
    if (postedMs !== null) {
      agg(bySlot, postedAt.slice(11, 13) + '時台', r);
      agg(byDay, DAYS[new Date(postedMs + 9 * 3600000).getUTCDay()], r);
    }
    agg(byCat, String(r.category || '不明'), r);
    totalImp += Number(r.impressions || 0);
    totalLikes += Number(r.likes || 0);
  });

  var sorted = rows.slice().sort(function (a, b) {
    return Number(b.impressions || 0) - Number(a.impressions || 0);
  });
  function rowView(r) {
    var postedAt = String(r.posted_at || '');
    return {
      id: String(r.id || ''),
      url: storedTweetUrl_(r),
      text: String(r.text).slice(0, 90),
      imp: Number(r.impressions || 0),
      likes: Number(r.likes || 0),
      rt: Number(r.retweets || 0),
      rep: Number(r.replies || 0),
      category: String(r.category || ''),
      score: r.score === '' ? null : Number(r.score),
      posted_at: postedAt,
      slot: postedAt.length >= 16 ? postedAt.slice(11, 13) + '時台' : '',
      promoted: String(r.promoted) === 'yes',
      verifiedOrganic: r.metrics_source === 'organic',
      clicks: r.profile_clicks === '' ? null : Number(r.profile_clicks),
      clickRate: r.profile_clicks !== '' && Number(r.impressions) > 0
        ? Math.round(1000 * Number(r.profile_clicks) / Number(r.impressions)) / 10 : null,
    };
  }
  // 表示順は常にオーガニックインプレッション。クリックは補助表示。
  var hasClicks = rows.some(function (r) { return r.profile_clicks !== ''; });
  var baseline = window.days ? null : weeklyReachBaseline_(new Date(window.end));
  var top10 = sorted.slice(0, 10).map(function (r) {
    var view = rowView(r);
    view.previous = baseline && baseline.byId[view.id] || null;
    return view;
  });
  var growth = organicGrowthRanking_(selected, window.end);
  var table = sorted.map(rowView);

  // フォロワー推移（直近30日）
  var fRows = [];
  try {
    fRows = readTable(SHEET.FOLLOWERS).slice(-30).map(function (r) {
      return { date: String(r.date), followers: Number(r.followers || 0), delta: r.delta === '' ? null : Number(r.delta) };
    });
  } catch (e) {
    fRows = [];
  }
  var follow = null;
  if (fRows.length >= 2) {
    var latest = fRows[fRows.length - 1];
    var w = fRows[Math.max(0, fRows.length - 8)];
    follow = {
      current: latest.followers,
      gained7: latest.followers - w.followers,
      gainedAll: latest.followers - fRows[0].followers,
      days: fRows.length - 1,
      series: fRows,
    };
  } else if (fRows.length === 1) {
    follow = { current: fRows[0].followers, gained7: null, gainedAll: null, days: 0, series: fRows };
  }

  // 採点スコアと実測インプの相関（採点のある自動投稿のみ）
  var scored = rows.filter(function (r) { return r.score !== '' && r.score_version !== OUTCOME_SCORE_VERSION; });
  var scatter = scored.map(function (r) {
    return { score: Number(r.score), imp: Number(r.impressions || 0), text: String(r.text).slice(0, 40) };
  });
  var corr = pearson(scored.map(function (r) { return Number(r.score); }),
    scored.map(function (r) { return Number(r.impressions || 0); }));

  function toList(map) {
    return Object.keys(map).map(function (k) {
      var m = map[k];
      return {
        key: k, n: m.n,
        impAvg: Math.round(m.imp / m.n),
        likesAvg: Math.round(m.likes / m.n * 10) / 10,
        engRate: m.imp > 0 ? Math.round(1000 * m.likes / m.imp) / 10 : 0,
        clickAvg: m.clickN > 0 ? Math.round(m.clicks / m.clickN * 10) / 10 : null,
        clickRate: m.clickN > 0 && m.imp > 0 ? Math.round(1000 * m.clicks / m.imp) / 10 : null,
        points: m.points,
      };
    }).sort(function (a, b) { return b.impAvg - a.impAvg; });
  }

  return JSON.stringify({
    period: { key: window.key, label: window.label, from: window.from, through: window.through },
    lastMeasuredAt: rows.reduce(function (last, r) {
      return String(r.metrics_at) > last ? String(r.metrics_at) : last;
    }, ''),
    total: { n: rows.length, imp: totalImp, likes: totalLikes },
    bySlot: toList(bySlot),
    byDay: toList(byDay),
    byCat: toList(byCat),
    top10: top10,
    previousReportAt: baseline ? baseline.previousAt : '',
    growth: { asOf: growth.asOf, previousDay: growth.previousDay, measured: growth.measured,
      compared: growth.compared, first: growth.first, other: growth.other, stale: growth.stale,
      top: growth.top.map(function (r) { return { text: String(r.text).slice(0, 90), url: storedTweetUrl_(r),
        imp: r.imp, delta: r.delta, rank: r.rank, previousRank: r.previousRank }; }) },
    recentLeaders: recentPostLeaders_(selected, window.end).map(rowView),
    table: table,
    scatter: scatter,
    corr: corr === null ? null : Math.round(corr * 100) / 100,
    hasClicks: hasClicks,
    follow: follow,
    // リーチモデル（標本が多い）とフォローモデル（KGIに近い）を両方返す
    axes: (function () {
      // 軸学習は全期間用。期間切替で採点モデルを再学習しない。
      if (window.days) return null;
      try {
        var models = [analyzeAxes('reach')];
        var follow = analyzeAxes();
        if (follow.outcomeName !== models[0].outcomeName) models.push(follow);
        return models.map(function (a) {
          return {
            outcomeName: a.outcomeName, sampleSize: a.sampleSize, minSamples: a.minSamples,
            updated: a.updated,
            ranked: a.ranked.map(function (x) {
              return {
                label: x.label,
                corr: x.corr === null ? null : Math.round(x.corr * 100) / 100,
                n: x.n, share: x.share,
              };
            }),
          };
        });
      } catch (e) {
        return null;
      }
    })(),
  });
}

/** 日本時間の今日を含む30/90日。旧クライアントの引数省略は全期間。 */
function analyticsWindow_(period) {
  var key = period === undefined || period === null ? 'all' : String(period);
  if (['all', '30', '90'].indexOf(key) < 0) throw new Error('分析期間が不正です');
  var now = Date.now(), day = 86400000, offset = 9 * 3600000;
  var today = Math.floor((now + offset) / day) * day - offset;
  var days = key === 'all' ? 0 : Number(key);
  var start = days ? today - (days - 1) * day : null;
  return { key: key, days: days, start: start, end: now,
    label: days ? (days === 30 ? '直近1か月（30日）' : '直近3か月（90日）') : '全期間',
    from: start === null ? null : new Date(start + offset).toISOString().slice(0, 10),
    through: new Date(now + offset).toISOString().slice(0, 10) };
}

/** Stockの日本時間を厳密に読む。不正日付・欠損を最近の投稿に含めない。 */
function analyticsPostedAt_(value) {
  return reachRankTime_(value);
}

/**
 * 保留ストック(stock)と承認待ち(ready)を、採点に関係なくすべて承認して予約する。
 *
 * 品質ゲートを飛ばす操作なので、通常運用ではなく「ストックが薄くて予約を
 * 埋めたい」ときの非常口。何件が承認され、何件が枠に入ったかを返す。
 * 枠は MAX_POSTS_PER_DAY × 21日ぶんしか無いので、それを超えた分は
 * approved のまま残り、次の「予約実行」で順に入る。
 *
 * 副産物として、閾値未満のポストが実際に投稿されることになる。採点の
 * 妥当性検証（evaluateScoringAccuracy）は「合格したものしか投稿されない」
 * 偏りを抱えているので、これは検証の標本としてはむしろ貴重。
 */
function api_forceApproveStock(token) {
  assertAccess(token);
  var rows = readTable(SHEET.STOCK).filter(function (r) {
    var st = String(r.status);
    return (st === STATUS.STOCK || st === STATUS.READY) && String(r.text || '').trim();
  });
  if (!rows.length) return '対象がありません（保留ストック・承認待ちが0件）';

  // updateStockById は1件ごとに全行を読み直すので、行番号直指定で一括更新する
  if (typeof tryArchiveEditorialRows === 'function') tryArchiveEditorialRows(rows, 'unknown', 'before_user_status');
  setColumnByRows(SHEET.STOCK, 'status', rows.map(function (r) {
    return { row: r._row, value: STATUS.APPROVED };
  }));
  if (typeof tryArchiveEditorialRows === 'function') tryArchiveEditorialRows(rows.map(function (r) {
    return Object.assign({}, r, { status: STATUS.APPROVED });
  }), 'user', 'force_approved');
  rows.forEach(function (r) {
    try { syncStockRowToNotion(r.id); } catch (e) { logEvent('notion_error', r.id + ': ' + e); }
  });

  var scheduled = scheduleApprovedPosts();
  var left = rows.length - scheduled.length;
  logEvent('webapp_force_approve', rows.length + '件を強制承認 / ' + scheduled.length + '件を予約');
  return rows.length + '件を承認し、' + scheduled.length + '件を予約しました' +
    (left > 0 ? '（残り' + left + '件は枠待ち。枠が空いたら「予約実行」で入ります）' : '');
}

/** 承認待ち(ready)を一括で承認する */
function api_approveAll(token) {
  assertAccess(token);
  var readyRows = readTable(SHEET.STOCK).filter(function (r) {
    return String(r.status) === STATUS.READY;
  });
  if (!readyRows.length) return '承認待ちが0件です';
  if (typeof tryArchiveEditorialRows === 'function') tryArchiveEditorialRows(readyRows, 'unknown', 'before_user_status');
  readyRows.forEach(function (r) {
    updateStockById(r.id, { status: STATUS.APPROVED });
    try { syncStockRowToNotion(r.id); } catch (e) { logEvent('notion_error', r.id + ': ' + e); }
  });
  if (typeof tryArchiveEditorialRows === 'function') tryArchiveEditorialRows(readyRows.map(function (r) {
    return Object.assign({}, r, { status: STATUS.APPROVED });
  }), 'user', 'approved');
  logEvent('webapp_approve_all', readyRows.length + '件を一括承認');
  return readyRows.length + '件を承認しました。「予約実行」で枠に割り当てられます';
}
