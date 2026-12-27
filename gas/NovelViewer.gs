/**
 * 小説の段落のビューワー（novelviewer.html）のサーバー側。
 *
 * 本文は元データフォルダの JSON から読む（シートには冒頭の 40 字しか無い）。
 * 画面は編集中に google.script.run を呼ばず、保存のときに差分をまとめて送る。
 * 画面の操作の純粋関数は noveledit.html。
 */

// 画面の項目名 → 段落の列。保存で書いてよいのはこの列だけ
var NOVEL_VIEWER_COLUMNS_ = {
  scene: 'SCENE', subject: 'SUBJECT', midCat: 'MID_CAT', subCat: 'SUB_CAT',
  object: 'OBJECT', synopsis: 'SYNOPSIS', sceneChars: 'SCENE_CHARS',
  sceneEmotion: 'SCENE_EMOTION', viewpoint: 'VIEWPOINT', flashback: 'FLASHBACK'
};

/**
 * メニュー「段落のビューワーを開く」。
 */
function openNovelViewer() {
  if (stopIfNotMigrated_()) return;
  if (!activeNovelWork_()) return;
  var html = HtmlService.createTemplateFromFile('novelviewer')
    .evaluate()
    .setWidth(1100)
    .setHeight(760);
  SpreadsheetApp.getUi().showModelessDialog(html, '段落のビューワー');
}

/**
 * 画面に出す1つの章の段落を返す。
 *
 * @param {string} volume 巻。空なら最初の章
 * @param {string} title 章。空なら最初の章
 * @return {Object} 作品名・章の一覧・段落の行・カテゴリの選択肢・感情の語彙
 */
function getNovelViewerData(volume, title) {
  var work = activeNovelWork_();
  if (!work) throw new Error('作業中の作品が小説ではありません');

  var sheetRows = readParagraphRows_(paragraphsSheetFor_(work.name));
  var chapters = [];
  var seen = {};
  sheetRows.forEach(function (row) {
    if (isNovelRowDeleted(row)) return;
    var key = row[PARAGRAPHS_COL.VOLUME - 1] + '\t' + row[PARAGRAPHS_COL.TITLE - 1];
    if (!seen[key]) {
      seen[key] = { volume: String(row[PARAGRAPHS_COL.VOLUME - 1]), title: String(row[PARAGRAPHS_COL.TITLE - 1]) };
      chapters.push(seen[key]);
    }
    // 本文を直した後に、まだ分析し直していない段落がある章
    if (isNovelStale(row[PARAGRAPHS_COL.TEXT_EDIT - 1])) seen[key].stale = true;
  });
  var chosen = chapters.filter(function (c) { return c.volume === volume && c.title === title; })[0] ||
    chapters[0];
  if (!chosen) {
    return { work: work.name, chapters: [], volume: '', title: '', rows: [], categories: [], emotions: [] };
  }

  var folder = DriveApp.getFolderById(ensureSourceFolder_(work.name));
  var docs = readNovelDocs_(folder, chosen.volume);
  var texts = novelParagraphsById_(docs.current);
  var originals = novelParagraphsById_(docs.original);

  var C = PARAGRAPHS_COL;
  var inVolume = Object.create(null);
  sheetRows.forEach(function (row) {
    if (String(row[C.VOLUME - 1]) === chosen.volume) inVolume[String(row[C.PARAGRAPH_ID - 1])] = row;
  });
  // 読む順は本文の順。シートを並べ替えていても、前の段落とつなぐ相手を取り違えない
  var order = Object.create(null);
  Object.keys(texts).forEach(function (id, index) { order[id] = index; });
  var orderOf = function (row) {
    var index = order[row.paragraph_id];
    return index === undefined ? Number.MAX_SAFE_INTEGER : index;
  };
  var rows = sheetRows
    .filter(function (row) {
      return String(row[C.VOLUME - 1]) === chosen.volume && String(row[C.TITLE - 1]) === chosen.title &&
        !isNovelRowDeleted(row);
    })
    .map(function (row) {
      var paragraph = texts[String(row[C.PARAGRAPH_ID - 1])] || {};
      return novelViewerRow_(row, paragraph, originals, inVolume);
    })
    .sort(function (a, b) { return orderOf(a) - orderOf(b); });

  return {
    work: work.name, chapters: chapters, volume: chosen.volume, title: chosen.title, rows: rows,
    revision: docs.revision, edited: docs.edited,
    splitIds: novelSplitIds(sheetRows.map(function (row) { return String(row[C.PARAGRAPH_ID - 1]); }), docs.current),
    categories: readTaxonomy_().categories,
    emotions: readEmotions_().emotions.map(function (e) { return e.representative; })
  };
}

/**
 * シートの1行と本文の段落から、画面に出す行を作る。
 *
 * つないだ段落は `merged` に入れる（画面の「つなぐ前に戻す」で使う）。
 *
 * @param {Array} row シートの行
 * @param {Object} paragraph 本文の段落（無ければ空のオブジェクト）
 * @param {Object<string, Object>} originals 元の取り込みの段落
 * @param {Object<string, Array>} inVolume その巻のシートの行（論理削除した行も。ID ごと）
 * @return {Object} 画面の行
 * @private
 */
function novelViewerRow_(row, paragraph, originals, inVolume) {
  var C = PARAGRAPHS_COL;
  var view = {
    paragraph_id: String(row[C.PARAGRAPH_ID - 1]), number: row[C.PARAGRAPH - 1],
    kind: String(row[C.KIND - 1] || ''), speaker: String(row[C.SPEAKER - 1] || ''),
    text: paragraph.text || String(row[C.OPENING - 1] || ''), rubies: paragraph.rubies || [],
    scene: row[C.SCENE - 1], subject: String(row[C.SUBJECT - 1] || ''),
    midCat: String(row[C.MID_CAT - 1] || ''), subCat: String(row[C.SUB_CAT - 1] || ''),
    object: String(row[C.OBJECT - 1] || ''), synopsis: String(row[C.SYNOPSIS - 1] || ''),
    sceneChars: String(row[C.SCENE_CHARS - 1] || ''),
    sceneEmotion: String(row[C.SCENE_EMOTION - 1] || ''),
    viewpoint: String(row[C.VIEWPOINT - 1] || ''),
    flashback: row[C.FLASHBACK - 1] === true || String(row[C.FLASHBACK - 1]).toUpperCase() === 'TRUE',
    mark: String(row[C.TEXT_EDIT - 1] || '')
  };
  if (paragraph.merged) {
    view.merged = paragraph.merged.map(function (joined) {
      // 分けてすぐつないだ段落には行が無い。戻すときにサーバーが作る行と同じ値にする
      return novelViewerRow_(inVolume[joined.paragraph_id] || novelSplitRow(row, joined), joined, originals, inVolume);
    });
  }
  return withNovelOriginal(paragraph, originals, view);
}

/**
 * 画面の差分を段落のシートに書く。
 *
 * paragraph_id で突き合わせ、NOVEL_VIEWER_COLUMNS_ の列だけに書く
 * （備考・確認済・段落単位の項目には触れない）。
 *
 * @param {string} workName 画面を開いたときの作品名（違えば保存しない）
 * @param {Array<{paragraph_id: string, values: Object}>} changes 差分
 * @return {{updated: number}} 書いた段落の数
 */
function saveNovelViewerChanges(workName, changes) {
  var work = activeNovelWork_();
  if (!work || work.name !== workName) {
    throw new Error('作業中の作品が、画面を開いたときと違います。開き直してください');
  }
  var sheet = paragraphsSheetFor_(work.name);
  if (sheet.getLastRow() < 2) return { updated: 0 };
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, PARAGRAPHS_HEADERS.length).getValues();
  var index = {};
  data.forEach(function (row, i) { index[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = i; });

  var touched = {};
  var updated = 0;
  (changes || []).forEach(function (change) {
    var i = index[change.paragraph_id];
    if (i === undefined) return;
    // まだ分析していない段落には書かない。番号や項目が入ると分析済みと見なされ、
    // 「AIで物語構造を分析（小説）」がその段落を飛ばす
    if (String(data[i][PARAGRAPHS_COL.SCENE - 1]) === '') return;
    Object.keys(change.values || {}).forEach(function (field) {
      var key = NOVEL_VIEWER_COLUMNS_[field];
      if (!key) return;
      data[i][PARAGRAPHS_COL[key] - 1] = change.values[field];
      touched[key] = true;
    });
    updated += 1;
  });
  writeColumns_(sheet, data, Object.keys(touched).map(function (key) { return PARAGRAPHS_COL[key]; }));
  return { updated: updated };
}
