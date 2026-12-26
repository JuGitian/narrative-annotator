/**
 * バッチ検出の進捗管理（純粋関数）。
 *
 * GAS のメニュー実行には6分の上限がある一方、1巻は200ページを超える。
 * 1回の実行で処理できる分だけ進めて進捗を保存し、トリガーで再開する。
 * gas/tests/run_tests.js（Node）でテストする。
 *
 * 進捗の形: {startPage, endPage, nextPage}
 * nextPage は「次に処理すべきページ」。endPage を超えたら完了。
 */

/**
 * 次に処理するページ範囲を返す。
 *
 * @param {{startPage: number, endPage: number, nextPage: number}} progress 進捗
 * @param {number} chunkSize 1回の API 呼び出しで処理するページ数
 * @return {?{from: number, to: number}} 次のチャンク。完了済みなら null
 */
function nextDetectChunk(progress, chunkSize) {
  if (progress.nextPage > progress.endPage) return null;
  return {
    from: progress.nextPage,
    to: Math.min(progress.nextPage + chunkSize - 1, progress.endPage)
  };
}

/**
 * 進捗率（0〜1）を返す。
 *
 * @param {{startPage: number, endPage: number, nextPage: number}} progress 進捗
 * @return {number} 0〜1 の進捗率
 */
function detectProgressRatio(progress) {
  var total = progress.endPage - progress.startPage + 1;
  if (total <= 0) return 1;
  var done = progress.nextPage - progress.startPage;
  return Math.min(Math.max(done / total, 0), 1);
}

// 連続でこの回数失敗したら諦める（通信の一時的な不調では止めない）
var MAX_CONSECUTIVE_FAILURES = 5;

// 再試行の待ち時間の下限・上限（秒）
var RETRY_BASE_SECONDS = 60;
var RETRY_MAX_SECONDS = 600;

/**
 * 失敗回数に応じた再試行までの待ち時間を返す（指数バックオフ）。
 *
 * @param {number} failureCount 連続失敗回数
 * @return {number} 待ち時間（秒）
 */
function retryDelaySeconds(failureCount) {
  var delay = RETRY_BASE_SECONDS * Math.pow(2, failureCount);
  return Math.min(delay, RETRY_MAX_SECONDS);
}

/**
 * 失敗回数に応じて縮めたチャンク幅を返す。
 *
 * 1回の API 呼び出しが重すぎてタイムアウトしている可能性があるため、
 * 失敗が続くほど少ないページ数で試す。
 *
 * @param {number} baseSize 通常のチャンク幅
 * @param {number} failureCount 連続失敗回数
 * @return {number} 実際に使うチャンク幅（1以上）
 */
function effectiveChunkSize(baseSize, failureCount) {
  return Math.max(baseSize - failureCount, 1);
}

/**
 * 連続失敗が続いて中断すべきか判定する。
 *
 * @param {number} failureCount 連続失敗回数
 * @return {boolean} 中断すべきなら true
 */
function shouldAbortBatch(failureCount) {
  return failureCount >= MAX_CONSECUTIVE_FAILURES;
}

/**
 * "3-20" や "7" の形式の文字列をページ範囲に変換する。
 *
 * @param {string} text 入力文字列
 * @return {?{startPage: number, endPage: number}} 範囲。不正なら null
 */
function parsePageRange(text) {
  var value = String(text == null ? '' : text).trim();
  var match = value.match(/^(\d+)\s*(?:-\s*(\d+))?$/);
  if (!match) return null;

  var startPage = Number(match[1]);
  var endPage = match[2] === undefined ? startPage : Number(match[2]);
  if (startPage < 1 || endPage < startPage) return null;
  return { startPage: startPage, endPage: endPage };
}

/**
 * 次の巻へ進む。
 *
 * 複数巻をまとめて指定したとき、1巻分（構造読み取り → コマ検出 →
 * ページ画像）が終わるたびに呼ぶ。次の巻の初期状態へ書き換える。
 * コマの総数だけは巻をまたいで積み上げる（完了報告に使う）。
 *
 * @param {Object} progress 進捗（次の巻があれば書き換える）
 * @return {boolean} 次の巻へ進んだら true、最後の巻なら false
 */
function advanceToNextVolume(progress) {
  var queue = progress.queue || [];
  var nextIndex = (progress.queueIndex || 0) + 1;
  if (nextIndex >= queue.length) return false;

  var entry = queue[nextIndex];
  progress.queueIndex = nextIndex;
  progress.fileId = entry.fileId;
  progress.volume = entry.volume;
  if (entry.work) progress.work = entry.work;

  // 巻ごとにページ構成が違うので、ページに関わる状態は全て捨てる
  // （画像の取り込みだけを流しているときは構造読み取りへ戻さない）
  progress.phase = progress.imagesOnly ? 'images' : 'structure';
  progress.startPage = 1;
  progress.endPage = 0;
  progress.structureNextPage = 1;
  progress.structureEndPage = 0;
  progress.tocTitles = [];
  progress.nextPage = 0;
  progress.missingPages = [];
  progress.imageIndex = 0;

  // 前の巻で起きた失敗を次の巻に持ち越さない
  progress.failureCount = 0;
  progress.lastError = '';
  return true;
}

/**
 * 手元の進捗が、いま保存されている実行と同じものか判定する。
 *
 * API の応答を待つ間に、利用者が中止したり選び直したりすることがある。
 * そのまま書き込むと、中止した処理が進捗を保存し直して復活する。
 * 開始時刻を実行の目印にし、違っていれば何も書かずに終える。
 *
 * @param {?{startedAt: number}} saved 保存されている進捗・控え（中止済みなら null）
 * @param {{startedAt: number}} progress 手元の進捗
 * @return {boolean} 続けてよければ true
 */
function isSameRun(saved, progress) {
  if (!saved || saved.startedAt !== progress.startedAt) return false;
  // 開始時刻はミリ秒なので、速く動くと別の話・巻を同じミリ秒に始めることがある。
  // 両方に作品・巻・話があれば、それも合わせる（古い控えには無いので、無ければ見ない）
  return ['work', 'volume', 'title'].every(function (key) {
    return saved[key] === undefined || progress[key] === undefined || saved[key] === progress[key];
  });
}

/**
 * 漫画の AI 分析で、まだ送っていないページを返す。
 *
 * 止まっている間に、済んだページのコマを全部消したり、前のページにコマを描き足したり
 * すると、ページの数が変わる。何ページ済んだか（pageIndex）で続きを決めると、次の
 * ページが漏れるか、済んだページを送り直すので、最後に送ったページの番号で決める。
 *
 * @param {Array<{page: number}>} pages 話のページ（ページ順）
 * @param {{lastPage: (number|undefined), pageIndex: number}} progress 進捗。lastPage の
 *     無い進捗（前の版で始めたもの）は、済んだページ数で決める
 * @return {Array<{page: number}>} 残りのページ
 */
function remainingAnnotatePages(pages, progress) {
  if (progress.lastPage === undefined) return pages.slice(progress.pageIndex);
  return pages.filter(function (page) { return page.page > progress.lastPage; });
}

/**
 * 同じ PDF が別の巻として取り込まれようとしていないかを調べる。
 *
 * 取り込み済みのページは巻数で見分けるため、巻数だけを変えると同じページが
 * もう一度入り、行が重なる。
 *
 * @param {Array<{fileId: string, volume: string}>} queue これから取り込む指定
 * @param {Array<{fileId: string, volume: string}>} imported 取り込み済みの巻
 * @return {?{volume: string, other: string}} 見つかった組。無ければ null
 */
function findSamePdfInOtherVolume(queue, imported) {
  for (var i = 0; i < queue.length; i++) {
    var known = imported.concat(queue.slice(0, i));
    for (var j = 0; j < known.length; j++) {
      if (known[j].fileId === queue[i].fileId &&
          String(known[j].volume) !== String(queue[i].volume)) {
        return { volume: queue[i].volume, other: known[j].volume };
      }
    }
  }
  return null;
}
