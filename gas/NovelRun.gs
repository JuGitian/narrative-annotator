/**
 * 小説の取り込み・分析の「実行中」の印と、受け取ったのに書けなかった分析の応答
 * （応答の控えは漫画の分析でも使う）。
 *
 * どちらも、有料の API を同じ段落・ページに 2 度呼ばないためのもの。
 * - 実行中の印: 同じスプレッドシートで 2 つ同時に走らせない。「実行中の処理を中止」もこれで伝える
 * - 応答の控え: 応答を受け取った後にシートへの書き込みが失敗したら、Drive に置き、次の実行で使う
 */

var NOVEL_RUN_KEY = 'NOVEL_RUN';
var NOVEL_CANCEL_KEY = 'NOVEL_CANCEL';

// 印を残したまま打ち切られたとみなすまでの時間（GAS の実行は 6 分で必ず終わる）
var NOVEL_RUN_STALE_MS = 7 * 60 * 1000;

// 元データフォルダに置く、応答の控えのファイル名
var NOVEL_PENDING_NAME = '分析の書き込み待ち.json';

/**
 * 実行中の小説の処理を返す。無いか、打ち切られて印だけが残っていれば null。
 * @return {?{label: string, startedAt: number}} 実行中の処理
 * @private
 */
function currentNovelRun_() {
  var saved = PropertiesService.getDocumentProperties().getProperty(NOVEL_RUN_KEY);
  if (!saved) return null;
  var run = JSON.parse(saved);
  return Date.now() - run.startedAt < NOVEL_RUN_STALE_MS ? run : null;
}

/**
 * 実行中の印を付ける。ほかの処理が実行中なら、案内して false。
 * 印を付けたら、終わりに必ず endNovelRun_ を呼ぶ（確認の画面を出す前に。画面は人を待つため）。
 * @param {string} label '取り込み' か '分析'
 * @return {boolean} 始めてよければ true
 * @private
 */
function beginNovelRun_(label) {
  var lock = LockService.getDocumentLock();
  var locked = lock.tryLock(NOVEL_EDIT_LOCK_MS);
  if (!locked) {
    SpreadsheetApp.getUi().alert('ほかの人が保存しています。少し待ってから、もう一度選んでください');
    return false;
  }
  var started = false;
  try {
    if (!currentNovelRun_()) {
      var props = PropertiesService.getDocumentProperties();
      props.deleteProperty(NOVEL_CANCEL_KEY);
      props.setProperty(NOVEL_RUN_KEY, JSON.stringify({ label: label, startedAt: Date.now() }));
      started = true;
    }
  } finally {
    lock.releaseLock();
  }
  // 案内の画面は、ロックを放してから出す（閉じるまで、ほかの人の保存を止めてしまう）
  if (!started) stopIfNovelRunning_();
  return started;
}

/** 実行中の処理の名前（漫画の分析は印を共用するので、「小説の」を付けない）。 @private */
function novelRunName_(run) {
  return /^漫画/.test(run.label) ? run.label : '小説の' + run.label;
}

/** 実行中の印を消す。 @private */
function endNovelRun_() {
  var props = PropertiesService.getDocumentProperties();
  props.deleteProperty(NOVEL_RUN_KEY);
  props.deleteProperty(NOVEL_CANCEL_KEY);
}

/** 小説の処理が実行中なら、案内して true。 @private */
function stopIfNovelRunning_() {
  var run = currentNovelRun_();
  if (!run) return false;
  SpreadsheetApp.getUi().alert(novelRunName_(run) + 'が実行中です',
    '同じ所を 2 度送って費用がかかるのを防ぐため、始めませんでした。\n' +
    '終わるのを待つか、「実行中の処理を中止」を選んでください。\n' +
    '（途中で打ち切られたときは、始めてから 7 分たつと、もう一度選べます）',
    SpreadsheetApp.getUi().ButtonSet.OK);
  return true;
}

/** 「実行中の処理を中止」から呼ぶ。送信中の 1 回が終わったら止まる。 @private */
function requestNovelCancel_() {
  PropertiesService.getDocumentProperties().setProperty(NOVEL_CANCEL_KEY, 'TRUE');
}

/** 中止を頼まれているか。 @private */
function isNovelCancelRequested_() {
  return PropertiesService.getDocumentProperties().getProperty(NOVEL_CANCEL_KEY) === 'TRUE';
}

/**
 * 書けなかった分析の応答を Drive に置く。置けなくても例外にしない（元の失敗を伝えるため）。
 * @param {string} workName 作品名
 * @param {{result: Object}} record result は /annotate-text か /annotate の応答。漫画は、どの実行の
 *     どこまでの応答かも入れる（annotateRemainingPages_）
 * @private
 */
function savePendingResult_(workName, record) {
  try {
    var folder = DriveApp.getFolderById(ensureSourceFolder_(workName));
    writeNovelJsonFile_(folder, NOVEL_PENDING_NAME, record);
  } catch (error) {
    console.warn('分析の応答を控えられませんでした: ' + error.message);
  }
}

/** 控えてある分析の応答（savePendingResult_ の record）を読む。無ければ null。 @private */
function readPendingResult_(workName) {
  var files = DriveApp.getFolderById(ensureSourceFolder_(workName)).getFilesByName(NOVEL_PENDING_NAME);
  if (!files.hasNext()) return null;
  var record = JSON.parse(files.next().getBlob().getDataAsString());
  return record.result ? record : null;
}

/** 控えを空にする。残すと、分析し直すときに古い応答を使ってしまう。 @private */
function clearPendingResult_(workName) {
  writeNovelJsonFile_(DriveApp.getFolderById(ensureSourceFolder_(workName)), NOVEL_PENDING_NAME, {});
}

// ---- 最後の結果（自動の続きは画面を出せないので、「処理の状況を確認」で見られるようにする） ----

var NOVEL_LAST_RESULT_KEY = 'NOVEL_LAST_RESULT';

/**
 * 小説の取り込み・分析の最後の結果を残す。
 * @param {string} label '取り込み' か '分析'
 * @param {string} workName 作品名
 * @param {string} title 結果の見出し（「取り込みました: …」「時間切れで一時停止しました」など）
 * @param {string} body 詳しい文
 * @private
 */
function recordNovelResult_(label, workName, title, body) {
  PropertiesService.getDocumentProperties().setProperty(NOVEL_LAST_RESULT_KEY, JSON.stringify({
    label: label, work: workName, title: title, body: String(body || '').slice(0, 600), at: Date.now()
  }));
}

/**
 * 「処理の状況を確認」に出す、小説の行。
 * @return {string} 「■ 小説」から始まる文
 * @private
 */
function novelStatusText_() {
  var lines = [];
  var run = currentNovelRun_();
  if (run) lines.push('実行中: 小説の' + run.label);
  var saved = PropertiesService.getDocumentProperties().getProperty(NOVEL_LAST_RESULT_KEY);
  if (saved) {
    var last = JSON.parse(saved);
    var at = Utilities.formatDate(new Date(last.at), Session.getScriptTimeZone(), 'M/d H:mm');
    lines.push('最後の' + last.label + '（' + last.work + (at ? '、' + at : '') + '）: ' + last.title +
      (last.body ? '\n' + last.body : ''));
  }
  if (hasNovelResume_()) {
    // 記録だけが残り、トリガーが無いこともある（実行が打ち切られたときなど）
    var scheduled = ScriptApp.getProjectTriggers().some(function (trigger) {
      var fn = trigger.getHandlerFunction();
      return fn === NOVEL_RESUME_FUNCTION || fn === NOVEL_INGEST_RESUME_FUNCTION;
    });
    lines.push(scheduled ? '続きは自動で進みます（PC を閉じていても進みます）'
      : '自動の続きの予約が切れています。もう一度メニューから選ぶと、続きから進みます');
  }
  return '■ 小説\n' + (lines.length > 0 ? lines.join('\n') : '記録はありません');
}
