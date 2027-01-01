/**
 * 作品構造（話構成）の読み書きと、話タイトルの割り当て。
 *
 * 走査そのものはコマ検出のパイプラインに統合されている（Batch.gs の
 * structure フェーズ）。ここは API 呼び出しとシート入出力のヘルパーを
 * 提供する。
 *
 * ページ単位の読み取り結果は pages シートに貯め、全ページ走査後に
 * まとめて話構成を組み立てて chapters シートに書く。
 */


var CHAPTERS_HEADERS = [
  '話番号', '話タイトル', '開始ページ', '終了ページ',
  'ページ数', '確信度', '目次一致', '確認済', '巻', '作品'
];

var CHAPTERS_COL = {
  NUMBER: 1, TITLE: 2, START_PAGE: 3, END_PAGE: 4,
  PAGE_COUNT: 5, CONFIDENCE: 6, TOC_MATCHED: 7, CHECKED: 8,
  VOLUME: 9, WORK: 10
};

// pages シートに追記する構造情報の列（既存 A〜G の右）
var PAGES_STRUCT_COL = { PAGE_TYPE: 8, CHAPTER_TITLE: 9, STRUCT_CONF: 10 };
var PAGES_STRUCT_HEADERS = ['page_type', 'chapter_title', 'structure_conf'];






/**
 * POST /extract-structure を呼ぶ。
 * @param {Object} payload リクエストボディ
 * @return {Object} レスポンス JSON
 * @private
 */
function callStructureApi_(payload) {
  var config = getApiConfig_();
  var response = UrlFetchApp.fetch(config.url + '/extract-structure', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Api-Key': config.key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200) {
    throw new Error(apiErrorText(code, response.getContentText()));
  }
  return JSON.parse(response.getContentText());
}

/**
 * ページのシートに構造情報の列を用意する。
 * @param {string} work 作品名
 * @private
 */
function prepareStructureColumns_(work) {
  var sheet = pagesSheetFor_(work);
  if (!sheet) throw new Error('ページのシートがありません');
  sheet
    .getRange(1, PAGES_STRUCT_COL.PAGE_TYPE, 1, PAGES_STRUCT_HEADERS.length)
    .setValues([PAGES_STRUCT_HEADERS])
    .setFontWeight('bold');
}

/**
 * ページ単位の読み取り結果を pages シートへ書く。
 *
 * 検出前でも構造だけ先に読めるよう、pages に行が無ければ追加する。
 *
 * @param {Array<Object>} entries API が返したページ情報
 * @private
 */
function writePageStructure_(entries, work, volume) {
  var sheet = pagesSheetFor_(work);
  var rowByKey = pageRowIndex_(sheet);

  var appended = [];
  entries.forEach(function (entry) {
    var row = rowByKey[pageKey(work, volume, entry.page)] ||
      rowByKey[pageKey(work, '', entry.page)] ||
      rowByKey[pageKey('', volume, entry.page)] ||
      rowByKey[pageKey('', '', entry.page)];
    if (!row) {
      appended.push(entry);
      return;
    }
    sheet
      .getRange(row, PAGES_STRUCT_COL.PAGE_TYPE, 1, PAGES_STRUCT_HEADERS.length)
      .setValues([[entry.page_type, entry.chapter_title, entry.confidence]]);
    sheet.getRange(row, PAGES_COL.VOLUME, 1, 2).setValues([[volume, work]]);
  });

  if (appended.length === 0) return;

  // 1行ずつ書くと getLastRow の再評価で行がずれることがあるため、
  // ページ番号と構造情報を1つの矩形にまとめて一度に書く
  var startRow = sheet.getLastRow() + 1;
  var block = appended.map(function (entry) {
    var line = new Array(PAGES_COLUMN_COUNT).fill('');
    line[PAGES_COL.PAGE - 1] = entry.page;
    line[PAGES_COL.VOLUME - 1] = volume;
    line[PAGES_COL.WORK - 1] = work;
    line[PAGES_STRUCT_COL.PAGE_TYPE - 1] = entry.page_type;
    line[PAGES_STRUCT_COL.CHAPTER_TITLE - 1] = entry.chapter_title;
    line[PAGES_STRUCT_COL.STRUCT_CONF - 1] = entry.confidence;
    return line;
  });
  ensureDataRows_(sheet, startRow - 1 + block.length);
  sheet.getRange(startRow, 1, block.length, PAGES_COLUMN_COUNT).setValues(block);
}

/**
 * pages シートに貯めた構造情報を読む。
 * @return {Array<Object>} ページ単位の読み取り結果
 * @private
 */
function readPageStructure_(work, volume) {
  var sheet = existingWorkSheet_('pages', work);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var lastRow = sheet.getLastRow();
  var values = sheet
    .getRange(2, 1, lastRow - 1, PAGES_COLUMN_COUNT)
    .getValues()
    .filter(function (row) {
      return sameVolume(row[PAGES_COL.VOLUME - 1], volume) &&
        sameWork(row[PAGES_COL.WORK - 1], work);
    });
  return values
    .filter(function (row) {
      // ページ番号が読めない行は捨てる。page=0 の行が話の開始になると
      // 検出のページ範囲が [0,...] となり API に弾かれる
      return String(row[PAGES_STRUCT_COL.PAGE_TYPE - 1] || '') !== '' &&
        Number(row[PAGES_COL.PAGE - 1]) >= 1;
    })
    .map(function (row) {
      return {
        page: Number(row[PAGES_COL.PAGE - 1]),
        pageType: String(row[PAGES_STRUCT_COL.PAGE_TYPE - 1]),
        chapterTitle: String(row[PAGES_STRUCT_COL.CHAPTER_TITLE - 1] || ''),
        confidence: Number(row[PAGES_STRUCT_COL.STRUCT_CONF - 1]) || 0
      };
    });
}

/**
 * 話構成を chapters シートへ書く。
 * @param {Array<Object>} chapters 話一覧
 */
function writeChapters(chapters, work, volume) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = chaptersSheetFor_(work);

  // 他の巻の話構成は残す。複数巻をまとめて処理すると、全消去では
  // 先に読んだ巻の話が消えてしまう
  var others = readChapterRows_(sheet).filter(function (row) {
    return !(sameVolume(row[CHAPTERS_COL.VOLUME - 1], volume) &&
      sameWork(row[CHAPTERS_COL.WORK - 1], work));
  });

  var rows = others.concat(chapters.map(function (chapter) {
    return [
      chapter.number, chapter.title, chapter.startPage, chapter.endPage,
      chapter.pageCount, chapter.confidence,
      chapter.tocMatched === null ? '-' : (chapter.tocMatched ? '一致' : '不一致'),
      false, volume, work
    ];
  }));

  sheet.clear();
  writeHeaders_(sheet, CHAPTERS_HEADERS);
  ensureDataRows_(sheet, Math.max(rows.length, 1));
  sheet.setFrozenRows(1);
  if (rows.length === 0) return;

  sheet.getRange(2, 1, rows.length, CHAPTERS_HEADERS.length).setValues(rows);
  insertCheckboxesKeepingValues_(sheet.getRange(2, CHAPTERS_COL.CHECKED, rows.length, 1));
}

/**
 * chapters シートの中身を行の配列のまま読む。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet chapters シート
 * @return {Array<Array<*>>} タイトルが入っている行
 * @private
 */
function readChapterRows_(sheet) {
  if (sheet.getLastRow() < 2) return [];
  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, CHAPTERS_HEADERS.length)
    .getValues()
    .filter(function (row) {
      return String(row[CHAPTERS_COL.TITLE - 1] || '') !== '';
    });
}

/**
 * その巻の話構成に、分析者が確認済にした行があるか。
 * @param {string} work 作品名
 * @param {string} volume 巻
 * @return {boolean} 1行でも確認済なら true
 * @private
 */
function hasCheckedChapters_(work, volume) {
  var sheet = existingWorkSheet_('chapters', work);
  if (!sheet) return false;
  return readChapterRows_(sheet).some(function (row) {
    return sameVolume(row[CHAPTERS_COL.VOLUME - 1], volume) &&
      sameWork(row[CHAPTERS_COL.WORK - 1], work) &&
      (row[CHAPTERS_COL.CHECKED - 1] === true ||
        String(row[CHAPTERS_COL.CHECKED - 1]).toUpperCase() === 'TRUE');
  });
}

/**
 * chapters シートから話一覧を読む。
 * @return {Array<{number: number, title: string, startPage: number,
 *     endPage: number}>} 話一覧
 */
function readChapters(work, volume) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet()
  var sheet = existingWorkSheet_('chapters', work);
  if (!sheet) return [];

  return readChapterRows_(sheet)
    .filter(function (row) {
      if (volume === undefined) return true;
      return sameVolume(row[CHAPTERS_COL.VOLUME - 1], volume) &&
        sameWork(row[CHAPTERS_COL.WORK - 1], work);
    })
    .map(function (row) {
      return {
        number: Number(row[CHAPTERS_COL.NUMBER - 1]),
        title: String(row[CHAPTERS_COL.TITLE - 1]),
        startPage: Number(row[CHAPTERS_COL.START_PAGE - 1]),
        endPage: Number(row[CHAPTERS_COL.END_PAGE - 1]),
        tocMatched: String(row[CHAPTERS_COL.TOC_MATCHED - 1] || '')
      };
    });
}

/**
 * 既に取り込み済みの行に話タイトルを割り当てる。
 *
 * 構造読み取りの完了時に自動で呼ばれる。巻単位で取込済みのデータも
 * 話単位に直せる。割り当て後はシーン番号を話ごとに振り直す。
 *
 * @param {Array<Object>} chapters 話一覧
 * @return {{assigned: number, unassigned: number}} 割り当て結果
 * @private
 */
function applyChapterTitlesToPanels_(chapters, work, volume) {
  // 題の書き込みと番号の振り直しを、同じロックの中で行う。付け替える前の題（previousTitles）は行の位置で
  // 渡すので、間に行が変わるとずれる。振り直しだけが失敗すると、付け替える前の題も失う
  return withNovelEditLock_(function () {
    return applyChapterTitlesToPanelsUnlocked_(chapters, work, volume);
  });
}

/** applyChapterTitlesToPanels_ の本体（ロックの中で呼ぶ）。 @private */
function applyChapterTitlesToPanelsUnlocked_(chapters, work, volume) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) return { assigned: 0, unassigned: 0 };

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  // 話が移ったシーンを見分けるため、付け替える前の題を控えておく
  var previousTitles = data.map(function (row) { return row[PANELS_COL.TITLE - 1]; });
  var assigned = 0;
  var unassigned = 0;
  data.forEach(function (row) {
    // 他の巻の行は触らない。ページ番号が重なるため、巻を見ないと
    // 別の巻のコマに間違った話タイトルを付けてしまう
    if (!samePanelScope_(row, work, volume)) return;

    var title = chapterTitleForPage(chapters, Number(row[PANELS_COL.PAGE - 1]));
    if (title === null) {
      unassigned += 1;
      return;
    }
    row[PANELS_COL.TITLE - 1] = title;
    assigned += 1;
  });

  writeColumn_(sheet, data, PANELS_COL.TITLE);
  clearViewerCache();
  renumberScenesUnlocked_(work, previousTitles);
  return { assigned: assigned, unassigned: unassigned };
}


/**
 * ページ番号から話タイトルを引く（純粋関数）。
 *
 * @param {Array<{title: string, startPage: number, endPage: number}>} chapters
 *     話一覧
 * @param {number} page ページ番号
 * @return {?string} 話タイトル。どの範囲にも入らなければ null
 */
function chapterTitleForPage(chapters, page) {
  for (var i = 0; i < chapters.length; i++) {
    if (page >= chapters[i].startPage && page <= chapters[i].endPage) {
      return chapters[i].title;
    }
  }
  return null;
}






