/**
 * 話構成の組み立て（純粋関数）。
 *
 * ページ単位の読み取り結果から chapters を作る。API 側の
 * api/structure.py と同じ規則にそろえる（扉ページを起点に、次話の
 * 直前まで）。GAS 側に置くのは、全ページの走査を分割して行うため
 * ページ単位の結果がシートに貯まっていき、最後にまとめて組み立てる
 * 必要があるから。
 */

// 話の本文として数えるページ種別。表紙・目次・奥付・広告は含めない
var STORY_PAGE_TYPES = ['扉', '本編'];

// 目次と一致したときの確信度と、食い違ったときの減衰率
var TOC_MATCH_CONFIDENCE = 1.0;
var TOC_MISMATCH_PENALTY = 0.5;

/**
 * ページ単位の読み取り結果から話の一覧を組み立てる。
 *
 * @param {Array<{page: number, pageType: string, chapterTitle: string,
 *     confidence: number}>} pages ページ単位の読み取り結果（順不同で良い）
 * @return {Array<{number: number, title: string, startPage: number,
 *     endPage: number, pageCount: number, confidence: number}>} 話の一覧
 */
function buildChapters(pages) {
  var ordered = pages.slice().sort(function (a, b) { return a.page - b.page; });
  var starts = ordered.filter(function (info) {
    return String(info.chapterTitle || '').trim() !== '';
  });
  if (starts.length === 0) return [];

  var lastStoryPage = lastStoryPage_(ordered, starts[0].page);

  return starts.map(function (start, index) {
    var isLast = index === starts.length - 1;
    var endPage = isLast ? lastStoryPage : starts[index + 1].page - 1;
    endPage = Math.max(endPage, start.page);
    return {
      number: index + 1,
      title: String(start.chapterTitle).trim(),
      startPage: start.page,
      endPage: endPage,
      pageCount: endPage - start.page + 1,
      confidence: start.confidence,
      tocMatched: null,
      countMatchesToc: null
    };
  });
}

/**
 * 最初の話以降で、本文として数える最後のページ番号を返す。
 * @param {Array<Object>} ordered ページ番号順の読み取り結果
 * @param {number} firstStart 最初の話の開始ページ
 * @return {number} 最後の本文ページ番号
 * @private
 */
function lastStoryPage_(ordered, firstStart) {
  var last = firstStart;
  ordered.forEach(function (info) {
    if (info.page < firstStart) return;
    if (STORY_PAGE_TYPES.indexOf(info.pageType) === -1) return;
    last = Math.max(last, info.page);
  });
  return last;
}

/**
 * 目次から読んだ一覧と突き合わせて確信度を補正する。
 *
 * 扉ページと目次という独立した2つの情報源が一致すれば信頼でき、
 * 食い違えば人手確認に回す、という判断に使う。
 *
 * @param {Array<Object>} chapters buildChapters の結果
 * @param {string[]} tocTitles 目次ページから読めた話タイトル
 * @return {Array<Object>} 補正後の話の一覧
 */
function crossCheckWithToc(chapters, tocTitles) {
  if (!tocTitles || tocTitles.length === 0) return chapters;

  var normalizedToc = {};
  tocTitles.forEach(function (title) {
    normalizedToc[normalizeTitle_(title)] = true;
  });
  var countMatches = chapters.length === tocTitles.length;

  return chapters.map(function (chapter) {
    var matched = Boolean(normalizedToc[normalizeTitle_(chapter.title)]);
    return {
      number: chapter.number,
      title: chapter.title,
      startPage: chapter.startPage,
      endPage: chapter.endPage,
      pageCount: chapter.pageCount,
      confidence: matched
        ? TOC_MATCH_CONFIDENCE
        : chapter.confidence * TOC_MISMATCH_PENALTY,
      tocMatched: matched,
      countMatchesToc: countMatches
    };
  });
}

/**
 * 比較用にタイトルを正規化する（全角・半角の差と空白を無視する）。
 * @param {string} title タイトル
 * @return {string} 正規化した文字列
 * @private
 */
function normalizeTitle_(title) {
  return String(title == null ? '' : title)
    .normalize('NFKC')
    .replace(/\s+/g, '');
}
