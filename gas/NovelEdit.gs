/**
 * 小説の本文の直しを、Drive とシートに書く（操作の中身は NovelEditLogic.gs）。
 *
 * 直した本文は元データフォルダの `<巻>.edited.json` に置く。元の取り込みの本文
 * （<巻>.paragraphs.json）には、ここからは書かない。設計: docs/NOVEL_TEXT_EDIT.md。
 *
 * 書く順は「本文 → シート」。シートの行は本文から作り直せるので、途中で失敗しても、
 * もう一度保存すれば合う。
 */

var NOVEL_EDITED_SUFFIX = '.edited.json';

// ほかの保存が終わるのを待つ時間
var NOVEL_EDIT_LOCK_MS = 10 * 1000;

/**
 * ビューワーの直しをまとめて保存する。
 *
 * @param {string} workName 画面を開いたときの作品名（違えば保存しない）
 * @param {{volume: string, title: string, revision: number, ops: Array<Object>,
 *     changes: Array<Object>, dismissStale: boolean}} request 巻と章、画面を開いたときの
 *     本文の版、本文の操作（applyNovelEditOps）、シーンの差分（saveNovelViewerChanges）、
 *     その章の「要再分析」を外すか
 * @return {{updated: number, revision: number}} シーンの差分を書いた段落の数と、本文の版
 */
function saveNovelEdits(workName, request) {
  return withNovelEditLock_(function () {
    var work = novelWorkForEdit_(workName);
    var revision = request.revision;
    if ((request.ops || []).length > 0) {
      revision = rewriteNovelVolume_(work.name, request.volume, request.revision, function (docs) {
        return applyNovelEditOps(docs.current, docs.original, request.ops, docs.ids);
      });
    }
    var updated = (request.changes || []).length > 0
      ? saveNovelViewerChanges(work.name, request.changes).updated : 0;
    if (request.dismissStale) dismissNovelStale_(work.name, request.volume, request.title);
    return { updated: updated, revision: revision };
  });
}

/**
 * 巻の本文を、元の取り込みのときの形に戻す。分析の値は残す。
 *
 * @param {string} workName 画面を開いたときの作品名
 * @param {string} volume 巻
 * @param {number} revision 画面を開いたときの本文の版
 * @return {{revision: number}} 新しい本文の版
 */
function restoreNovelVolume(workName, volume, revision) {
  return withNovelEditLock_(function () {
    var work = novelWorkForEdit_(workName);
    return {
      revision: rewriteNovelVolume_(work.name, volume, revision, function (docs) {
        return restoreNovelDoc(docs.current, docs.original);
      }, settleRevivedScenes)
    };
  });
}

/**
 * 1つの巻の本文を書き換え、シートの行を合わせる。
 *
 * @param {string} workName 作品名
 * @param {string} volume 巻
 * @param {number} revision 画面を開いたときの本文の版。今の版と違えば書かない
 * @param {function({original: Object, current: Object, ids: Object}): {doc: Object, touched: Object}} change
 *     本文の作り方。ids は applyNovelEditOps の options
 * @param {?function(Array<Array>, Object, Object): Array<Array>} settle 行を合わせた後の仕上げ
 * @return {number} 新しい版
 * @private
 */
function rewriteNovelVolume_(workName, volume, revision, change, settle) {
  if (isNovelIngesting_(workName, volume)) {
    throw new Error('「' + volume + '」は取り込みの途中です。「小説を取り込む」で最後まで取り込んでから直してください');
  }
  var folder = DriveApp.getFolderById(ensureSourceFolder_(workName));
  var docs = readNovelDocs_(folder, volume);
  if (docs.revision !== Number(revision || 0)) {
    throw new Error('画面を開いた後に、ほかで本文が直されています。画面を開き直してから直してください');
  }

  var sheet = paragraphsSheetFor_(workName);
  var before = readAllParagraphRows_(sheet);
  docs.ids = novelRowIds_(before, volume);
  var result = change(docs);
  result.doc.revision = docs.revision + 1;
  writeNovelJsonFile_(folder, volume + NOVEL_EDITED_SUFFIX, result.doc);

  var plan = syncNovelRows(before, result.doc, docs.original, { volume: volume, touched: result.touched });
  if (settle) plan.rows = settle(plan.rows, result.doc, { volume: volume, revived: plan.revived });
  writeNovelRowChanges_(sheet, before, plan);
  return result.doc.revision;
}

/** シートで使っている ID と、その巻で論理削除した段落の ID。 @private */
function novelRowIds_(rows, volume) {
  var ids = { usedIds: {}, deletedIds: {} };
  rows.forEach(function (row) {
    var id = String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1] || '');
    if (id === '') return;
    ids.usedIds[id] = true;
    if (isNovelRowDeleted(row) && String(row[PARAGRAPHS_COL.VOLUME - 1]) === String(volume)) ids.deletedIds[id] = true;
  });
  return ids;
}

/** 行の変わった所を書き、分けてできた段落の行を差し込む。 @private */
function writeNovelRowChanges_(sheet, before, plan) {
  writeChangedParagraphColumns_(sheet, before, plan.rows);
  // 下から入れる（上から入れると、まだ入れていない所の行の位置がずれる）
  plan.inserts.slice().reverse().forEach(function (insert) {
    var rowNumber = insert.after + 3; // 見出しの分と、0 始まりの分と、すぐ下
    sheet.insertRowsAfter(rowNumber - 1, 1);
    sheet.getRange(rowNumber, 1, 1, PARAGRAPHS_HEADERS.length).setValues([insert.row]);
    [PARAGRAPHS_COL.FLASHBACK, PARAGRAPHS_COL.CHECKED].forEach(function (column) {
      sheet.getRange(rowNumber, column, 1, 1).insertCheckboxes();
    });
  });
}

/**
 * 元の取り込みの本文と、今の本文（直していなければ元と同じ）を読む。
 * @return {{original: Object, current: Object, revision: number, edited: boolean}}
 * @private
 */
function readNovelDocs_(folder, volume) {
  var original = readNovelJson_(folder, volume);
  var edited = readEditedNovelJson_(folder, volume);
  return {
    original: original,
    current: edited || original,
    revision: edited ? Number(edited.revision) || 0 : 0,
    edited: Boolean(edited)
  };
}

/** 直した本文を読む。まだ直していなければ null。 @private */
function readEditedNovelJson_(folder, volume) {
  var files = folder.getFilesByName(volume + NOVEL_EDITED_SUFFIX);
  return files.hasNext() ? JSON.parse(files.next().getBlob().getDataAsString()) : null;
}

/** 段落のシートのデータ行を、空行も含めてシートの並びのまま読む。 @private */
function readAllParagraphRows_(sheet) {
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, PARAGRAPHS_HEADERS.length).getValues();
}

/** 値の変わった列だけを書く（ほかの列には触れない）。 @private */
function writeChangedParagraphColumns_(sheet, before, after) {
  PARAGRAPHS_HEADERS.forEach(function (header, index) {
    var changed = after.some(function (row, i) { return row[index] !== before[i][index]; });
    if (changed) writeColumn_(sheet, after, index + 1);
  });
}

/** 「分析はこのままでよい」: その章の「要再分析」を外す。 @private */
function dismissNovelStale_(workName, volume, title) {
  var C = PARAGRAPHS_COL;
  clearNovelStaleRows_(paragraphsSheetFor_(workName), function (row) {
    return String(row[C.VOLUME - 1]) === String(volume) && String(row[C.TITLE - 1]) === String(title);
  });
}

/** AI が分析し直した段落の「要再分析」を外す。 @private */
function clearNovelStaleForIds_(sheet, ids) {
  clearNovelStaleRows_(sheet, function (row) {
    return ids.indexOf(String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])) >= 0;
  });
}

/** 条件に合う行の「要再分析」を外す。直しの種類は残す。 @private */
function clearNovelStaleRows_(sheet, matches) {
  var before = readAllParagraphRows_(sheet);
  var after = before.map(function (source) {
    var row = source.slice();
    if (isNovelStale(row[PARAGRAPHS_COL.TEXT_EDIT - 1]) && matches(row)) {
      row[PARAGRAPHS_COL.TEXT_EDIT - 1] = clearNovelStale(row[PARAGRAPHS_COL.TEXT_EDIT - 1]);
    }
    return row;
  });
  writeChangedParagraphColumns_(sheet, before, after);
}

/** その巻が、画像・PDF の取り込みの途中か。 @private */
function isNovelIngesting_(workName, volume) {
  var saved = PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY);
  if (!saved) return false;
  var progress = JSON.parse(saved);
  return progress.work === workName && String(progress.volume) === String(volume);
}

/** 画面を開いたときの作品が、今も作業中かを確かめて返す。 @private */
function novelWorkForEdit_(workName) {
  var work = activeNovelWork_();
  if (!work || work.name !== workName) {
    throw new Error('作業中の作品が、画面を開いたときと違います。開き直してください');
  }
  return work;
}

/** 2人が同時に保存して、片方の直しが消えるのを防ぐ。 @private */
function withNovelEditLock_(callback) {
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(NOVEL_EDIT_LOCK_MS)) {
    throw new Error('ほかの人が保存しています。少し待ってから、もう一度保存してください');
  }
  try {
    return callback();
  } finally {
    lock.releaseLock();
  }
}

/**
 * 前の版の段落のシートを、今の列に移す（シートを開くたびに通る。済んでいれば何もしない）。
 *
 * 見出しの名前で対応づけ、位置か中身の変わる列だけを書く。
 *
 * @param {?GoogleAppsScript.Spreadsheet.Sheet} sheet 段落のシート
 * @private
 */
function migrateParagraphColumns_(sheet) {
  if (!sheet) return;
  var width = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, width).getValues()[0];
  if (!needsColumnMigration(headers.slice(0, PARAGRAPHS_HEADERS.length), PARAGRAPHS_HEADERS)) return;

  var plan = paragraphColumnPlan(headers);
  ensureColumns_(sheet, plan.newKeys.length);
  var count = sheet.getLastRow() - 1;
  if (count > 0) {
    var rows = sheet.getRange(2, 1, count, width).getValues();
    var moved = remapRowsByHeader(plan.oldKeys, plan.newKeys, rows);
    plan.newKeys.forEach(function (key, index) {
      if (plan.oldKeys[index] !== key) writeColumn_(sheet, moved, index + 1);
    });
  }
  // 見出しは最後に書く。途中で止まっても、次に開いたときにもう一度移せる
  writeHeaders_(sheet, plan.headers);
}
