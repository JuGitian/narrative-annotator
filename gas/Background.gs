/**
 * 背景史分析（JUL-650）のシートを触る処理。純粋関数は BackgroundLogic.gs と BackgroundImportLogic.gs。
 */

// 従来データ（全体 PMO が正規化した TSV）を置く、マイドライブ直下のフォルダの名前
var BACKGROUND_LEGACY_FOLDER_NAME = '背景史_従来データ';

/**
 * メニュー: 従来の背景史の分析データを取り込む。
 *
 * 何度流しても重ならない（鍵のある行は足さない）。書く前にスプレッドシートの控えを取る。
 * 未登録の作品は、名前を示して登録するかを聞く（登録は Drive のフォルダを作り、API と共有するため）。
 * 終わったら、作品ごとの件数を元のデータと照合して見せる。
 */
function importLegacyBackground() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var title = '背景史の従来データを取り込む';
  var folder = findRootFolder_(BACKGROUND_LEGACY_FOLDER_NAME);
  var fileNames = BACKGROUND_SHEET_KINDS.map(function (kind) { return BACKGROUND_IMPORT_SOURCES[kind].file; });
  if (!folder) {
    ui.alert(title, 'マイドライブの直下に「' + BACKGROUND_LEGACY_FOLDER_NAME + '」フォルダを作り、\n' +
      fileNames.join('・') + ' を入れてから、もう一度選んでください。', ui.ButtonSet.OK);
    return;
  }

  var plans = {};
  var missing = [];
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    var files = folder.getFilesByName(BACKGROUND_IMPORT_SOURCES[kind].file);
    if (!files.hasNext()) {
      missing.push(BACKGROUND_IMPORT_SOURCES[kind].file);
      return;
    }
    var table = parseBackgroundTsv(files.next().getBlob().getDataAsString());
    plans[kind] = backgroundImportRows(kind, table[0] || [], table.slice(1));
  });
  if (missing.length > 0) {
    ui.alert(title, '「' + BACKGROUND_LEGACY_FOLDER_NAME + '」フォルダに、次のファイルがありません: ' +
      missing.join('・'), ui.ButtonSet.OK);
    return;
  }

  var works = [];
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    Object.keys(plans[kind].byWork).forEach(function (work) { if (works.indexOf(work) < 0) works.push(work); });
  });
  var unregistered = works.filter(function (work) { return !findWork_(work); });
  var summary = BACKGROUND_SHEET_KINDS.map(function (kind) {
    return BACKGROUND_IMPORT_SOURCES[kind].file + ': ' + backgroundTotal_(plans[kind]) + ' 行';
  }).join('\n');
  var message = '作品 ' + works.length + '（' + works.join('、') + '）\n' + summary + '\n\n' +
    '取り込む行は確認済にします。すでにある行は足しません（何度流しても重なりません）。\n' +
    '書く前に、このスプレッドシートの控えを同じフォルダに作ります。';
  var answer;
  if (unregistered.length > 0) {
    answer = ui.alert(title, message + '\n\n未登録の作品が ' + unregistered.length + ' あります: ' +
      unregistered.join('、') + '\n「はい」で登録してから取り込み、「いいえ」でその作品を飛ばします。' +
      '\n（登録すると、作品の Drive のフォルダを作ります）', ui.ButtonSet.YES_NO_CANCEL);
    if (answer !== ui.Button.YES && answer !== ui.Button.NO) return;
  } else {
    answer = ui.alert(title, message, ui.ButtonSet.OK_CANCEL);
    if (answer !== ui.Button.OK) return;
  }

  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var backup = backupSpreadsheet_(spreadsheet, '背景史の取り込み前の控え');
  var targets = works;
  if (unregistered.length > 0 && answer === ui.Button.YES) {
    // 登録は作業対象の作品を切り替えるので、分析者の作業対象に戻す
    var active = getActiveWork();
    unregistered.forEach(function (work) { registerWork_(work, ''); });
    if (active) setActiveWork(active);
  } else {
    targets = works.filter(function (work) { return unregistered.indexOf(work) < 0; });
  }

  var added = 0;
  withNovelEditLock_(function () {
    BACKGROUND_SHEET_KINDS.forEach(function (kind) {
      targets.forEach(function (work) {
        var rows = plans[kind].byWork[work];
        if (!rows) return;
        added += appendBackgroundRows_(kind, work, rows);
      });
    });
  });

  var lines = [];
  var allOk = true;
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    var source = {};
    var sheet = {};
    targets.forEach(function (work) {
      var ids = plans[kind].ids[work];
      if (!ids) return;
      source[work] = ids.length;
      sheet[work] = countBackgroundRows_(kind, work, ids);
    });
    var check = backgroundCountCheck(source, sheet);
    allOk = allOk && check.ok;
    lines.push(BACKGROUND_IMPORT_SOURCES[kind].file + ': ' + check.rows.map(function (row) {
      return row.work + ' ' + row.sheet + '/' + row.source + (row.ok ? '' : ' ✗');
    }).join('、'));
  });
  var errors = BACKGROUND_SHEET_KINDS.reduce(function (sum, kind) { return sum + plans[kind].errors.length; }, 0);
  ui.alert(title,
    '足した行 ' + added + '\n' +
    (allOk ? '件数はすべて一致しました（シート / 元のデータ）。' : '件数の合わない所があります（✗）。') + '\n' +
    lines.join('\n') +
    (errors > 0 ? '\n\n作品が空で読めなかった行: ' + errors : '') +
    (targets.length < works.length ? '\n飛ばした作品: ' + unregistered.join('、') : '') +
    '\n\n控え: ' + backup.name, ui.ButtonSet.OK);
}

/** 取り込む行の数の合計。 @private */
function backgroundTotal_(plan) {
  return Object.keys(plan.byWork).reduce(function (sum, work) { return sum + plan.byWork[work].length; }, 0);
}

/**
 * シートに無い鍵の行を、末尾に足す（ロックの中で呼ぶ）。
 * @return {number} 足した行の数
 * @private
 */
function appendBackgroundRows_(kind, work, rows) {
  var sheet = backgroundSheetFor_(kind, work);
  var headers = BACKGROUND_SHEET_HEADERS[kind];
  var add = backgroundRowsToAppend(kind, rows, readBackgroundSheetRows_(sheet, kind));
  if (add.length === 0) return 0;
  var start = lastBackgroundDataRow_(sheet, kind) + 1;
  ensureDataRows_(sheet, start - 1 + add.length);
  sheet.getRange(start, 1, add.length, headers.length).setValues(add);
  return add.length;
}

/** シートのデータ行（見出しの下）を読む。 @private */
function readBackgroundSheetRows_(sheet, kind) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, BACKGROUND_SHEET_HEADERS[kind].length).getValues();
}

/** 値のある最後の行の番号（見出しだけなら 1）。ensureDataRows_ の空の行の後ろに足さない。 @private */
function lastBackgroundDataRow_(sheet, kind) {
  var rows = readBackgroundSheetRows_(sheet, kind);
  for (var i = rows.length - 1; i >= 0; i--) {
    if (rows[i].some(function (value) { return value !== '' && value !== null && value !== undefined; })) return i + 2;
  }
  return 1;
}

/** 取り込んだ鍵のうち、消していない行の数。 @private */
function countBackgroundRows_(kind, work, ids) {
  var wanted = {};
  ids.forEach(function (id) { wanted[id] = true; });
  var deleted = BACKGROUND_SHEET_HEADERS[kind].indexOf('deleted');
  return readBackgroundSheetRows_(backgroundSheetFor_(kind, work), kind).filter(function (row) {
    return wanted[backgroundRowKey_(kind, row)] && String(row[deleted]).toUpperCase() !== 'TRUE';
  }).length;
}

/** マイドライブ直下の、名前の合うフォルダ（無ければ null）。 @private */
function findRootFolder_(name) {
  var folders = DriveApp.getRootFolder().getFoldersByName(name);
  return folders.hasNext() ? folders.next() : null;
}

/**
 * スプレッドシートの控えを同じフォルダに作る。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象
 * @param {string} label 控えの名前に付ける説明
 * @return {{name: string, url: string}} 作った控え
 * @private
 */
function backupSpreadsheet_(spreadsheet, label) {
  var name = spreadsheet.getName() + '（' + label + ' ' +
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm') + '）';
  var copy = DriveApp.getFileById(spreadsheet.getId()).makeCopy(name);
  return { name: name, url: copy.getUrl() };
}
