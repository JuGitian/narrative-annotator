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
 *     changes: Array<Object>, chapterOps: Array<Object>, dismissStale: boolean,
 *     dismissStaleIds: (Array<string>|undefined)}} request 巻と章、画面を開いたときの
 *     本文の版、本文の操作（applyNovelEditOps）、シーンの差分（saveNovelViewerChanges）、
 *     章の操作（applyNovelChapterOps）、その章の「要再分析」を外すか
 * @return {{updated: number, revision: number}} シーンの差分を書いた段落の数と、本文の版
 */
function saveNovelEdits(workName, request) {
  return withNovelEditLock_(function () {
    var work = novelWorkForEdit_(workName);
    var revision = request.revision;
    var ops = request.ops || [];
    var chapterOps = request.chapterOps || [];
    refuseEditsDuringAnalysis_(ops, chapterOps, request.changes || []);
    var applyChapterOps = function (docs) {
      return applyNovelChapterOps(docs.current, docs.original, chapterOps, docs.ids);
    };
    // 章の操作は最後に当てるので、できない操作なら、何も書かないうちに止める
    if (chapterOps.length > 0) {
      var docs = readNovelForEdit_(work.name, request.volume, revision);
      docs.current = applyNovelEditOps(docs.current, docs.original, ops, docs.ids).doc;
      applyChapterOps(docs);
    }

    // 順は、段落 → シーンの差分 → 章。画面のシーン番号は、章を直す前の並びのもの
    if (ops.length > 0) {
      revision = rewriteNovelVolume_(work.name, request.volume, revision, function (docs) {
        return applyNovelEditOps(docs.current, docs.original, ops, docs.ids);
      }, false);
    }
    var updated = (request.changes || []).length > 0
      ? saveNovelViewerChanges(work.name, request.changes).updated : 0;
    if (request.dismissStale) {
      dismissNovelStale_(work.name, request.volume, request.title, request.dismissStaleIds, ops);
    }
    if (chapterOps.length > 0) {
      revision = rewriteNovelVolume_(work.name, request.volume, revision, applyChapterOps, true);
    }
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
    // 元に戻すと段落が替わり、シーン番号も振り直す。本文の直しと同じく、分析の実行中は断る
    var run = currentNovelRun_();
    if (run && run.label === '分析') {
      throw new Error('分析の実行中は、巻を元に戻せません。' +
        '分析が終わるか、メニューの「実行中の処理を中止」で止めてから、もう一度選んでください');
    }
    return {
      revision: rewriteNovelVolume_(work.name, volume, revision, function (docs) {
        return restoreNovelDoc(docs.current, docs.original);
      }, true)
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
 * @param {boolean} settle シーン番号も合わせるか（settleNovelScenes。段落の直しでは、画面が番号を送る）
 * @return {number} 新しい版
 * @private
 */
function rewriteNovelVolume_(workName, volume, revision, change, settle) {
  var docs = readNovelForEdit_(workName, volume, revision);
  var result = change(docs);
  result.doc.revision = docs.revision + 1;
  writeNovelJsonFile_(docs.folder, volume + NOVEL_EDITED_SUFFIX, result.doc);

  var plan = syncNovelRows(docs.rows, result.doc, docs.original,
    { volume: volume, touched: result.touched, titles: result.titles });
  if (settle) settleNovelScenes(plan, docs.rows, result.doc, volume);
  writeNovelRowChanges_(docs.sheet, docs.rows, plan);
  return result.doc.revision;
}

/**
 * 直す巻の本文とシートの行を読む。直せない状態なら、理由を付けて止める。
 *
 * @param {string} workName 作品名
 * @param {string} volume 巻
 * @param {number} revision 画面を開いたときの本文の版
 * @return {Object} readNovelDocs_ の結果に、folder・sheet・rows（シートの行）・ids（novelRowIds_）を足したもの
 * @private
 */
function readNovelForEdit_(workName, volume, revision) {
  if (isNovelIngesting_(workName, volume)) {
    throw new Error('「' + volume + '」は取り込みの途中です。「小説を取り込む」で最後まで取り込んでから直してください');
  }
  var folder = DriveApp.getFolderById(ensureSourceFolder_(workName));
  var docs = readNovelDocs_(folder, volume);
  if (docs.revision !== Number(revision || 0)) {
    throw new Error('画面を開いた後に、ほかで本文が直されています。画面を開き直してから直してください');
  }
  docs.folder = folder;
  docs.sheet = paragraphsSheetFor_(workName);
  docs.rows = readAllParagraphRows_(docs.sheet);
  docs.ids = novelRowIds_(docs.rows, volume);
  return docs;
}

/** シートで使っている ID と、その巻で論理削除した段落の ID・段落ごとの題。 @private */
function novelRowIds_(rows, volume) {
  var ids = { usedIds: {}, deletedIds: {}, rowTitles: {} };
  rows.forEach(function (row) {
    var id = String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1] || '');
    if (id === '') return;
    ids.usedIds[id] = true;
    if (String(row[PARAGRAPHS_COL.VOLUME - 1]) !== String(volume)) return;
    ids.rowTitles[id] = String(row[PARAGRAPHS_COL.TITLE - 1]);
    if (isNovelRowDeleted(row)) ids.deletedIds[id] = true;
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
      insertCheckboxesKeepingValues_(sheet.getRange(rowNumber, column, 1, 1));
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
    if (!changed) return;
    if (index + 1 === PARAGRAPHS_COL.TITLE) writeNovelTitles_(sheet, before, after);
    else writeColumn_(sheet, after, index + 1);
  });
}

/**
 * 題の変わった行だけを、文字として書く。
 *
 * 書式を指定しないと、「1-2」のような題が日付に変わり、章を見分けられなくなる。
 * 列の全体に書くと、もう日付になっているほかの題まで変わるので、続いた行ごとに書く。
 * @private
 */
function writeNovelTitles_(sheet, before, after) {
  var column = PARAGRAPHS_COL.TITLE;
  var changed = function (index) {
    return index < after.length && after[index][column - 1] !== before[index][column - 1];
  };
  for (var start = 0; start < after.length; start++) {
    if (!changed(start)) continue;
    var end = start;
    while (changed(end)) end += 1;
    var titles = after.slice(start, end).map(function (row) { return [row[column - 1]]; });
    sheet.getRange(start + 2, column, titles.length, 1).setNumberFormat('@').setValues(titles);
    start = end;
  }
}

/**
 * 「分析はこのままでよい」: その章の「要再分析」を外す。
 * 画面が見ていた段落の ID（ids）があれば、それと、この保存で直した段落だけを外す。
 * 画面を開いた後に別の人が直して付いた印まで外さないため。ids が無い（前の版の画面）なら、章の全部を外す。
 * @private
 */
function dismissNovelStale_(workName, volume, title, ids, ops) {
  var C = PARAGRAPHS_COL;
  var allowed = null;
  if (Array.isArray(ids)) {
    allowed = {};
    ids.concat((ops || []).map(function (op) { return op.id; })).forEach(function (id) {
      allowed[String(id)] = true;
    });
  }
  clearNovelStaleRows_(paragraphsSheetFor_(workName), function (row) {
    if (String(row[C.VOLUME - 1]) !== String(volume) || String(row[C.TITLE - 1]) !== String(title)) return false;
    return !allowed || allowed[String(row[C.PARAGRAPH_ID - 1])] === true;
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

/**
 * 分析の実行中は、本文・章・シーン番号の直しを断る。分析は実行の初めに読んだ本文と番号で進むので、
 * 直す前の本文の結果が「要再分析」の印なしで残ったり、シーン番号が重なったりするため。
 * 主語などの直しは、分析が空の欄にだけ書くので、そのまま保存する。
 * @private
 */
function refuseEditsDuringAnalysis_(ops, chapterOps, changes) {
  var run = currentNovelRun_();
  if (!run || run.label !== '分析') return;
  var scenes = changes.some(function (change) {
    return change.values && Object.prototype.hasOwnProperty.call(change.values, 'scene');
  });
  if (ops.length === 0 && chapterOps.length === 0 && !scenes) return;
  throw new Error('分析の実行中は、本文・章・シーン番号の直しを保存できません。' +
    '分析が終わるか、メニューの「実行中の処理を中止」で止めてから、もう一度保存してください（画面の直しはそのまま残ります）');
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
