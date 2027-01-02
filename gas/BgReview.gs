/**
 * 背景史の AI の下書きを確かめる画面の、シートの読み書き（JUL-667）。
 *
 * 書くのは、控えのスプレッドシート（名前が「【控え」で始まる）の、確かめる対象のタブの
 * 人の判定・人の備考・確認済の 3 列だけ。AI の答えの列は書き換えない。
 * この画面で書いた値は文書のプロパティに記録し、その記録と同じ値のときだけ変更・取り消しできる。
 */

/** この画面で書いた値の記録のキーの頭（文書のプロパティ）。タブの名前を後ろに付ける。 */
var BG_REVIEW_RECORD_PREFIX = 'BG_REVIEW_WRITTEN:';

/** 書く 3 列と、読むのに要る列。 */
var BG_REVIEW_WRITE_COLUMNS = { judge: '人の判定', note: '人の備考', checked: '確認済' };
var BG_REVIEW_REQUIRED_COLUMNS = ['シーン', '背景史', '人の判定', '人の備考', '確認済'];

/**
 * メニュー: 背景史の AI の下書きを確かめる画面を開く。
 */
function openBgReview() {
  if (stopIfNotMigrated_()) return;
  var html = HtmlService.createTemplateFromFile('bgreview').evaluate().setWidth(1300).setHeight(850);
  SpreadsheetApp.getUi().showModelessDialog(html, '背景史の AI の下書きを確かめる');
}

/**
 * 画面でも使う純粋関数（BgReviewLogic.gs）の本文。同じ関数を画面に二重に書かないよう、開くときに埋め込む。
 * @return {string} JavaScript の文
 * @private
 */
function bgReviewClientSource_() {
  return [
    'var BG_REVIEW_TAB_KINDS = ' + JSON.stringify(BG_REVIEW_TAB_KINDS) + ';',
    'var BG_FIX_NOTE_LINE = ' + BG_FIX_NOTE_LINE.toString() + ';',
    bgReviewTabKind.toString(), bgJudgeForButton.toString(), formatBgFixNote.toString(), isBgFixNote.toString()
  ].join('\n');
}

/**
 * 確かめる対象のタブの名前を返す。
 * @return {string[]}
 */
function listBgReviewTabs() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheets()
    .map(function (sheet) { return sheet.getName(); })
    .filter(function (name) { return bgReviewTabKind(name) !== null; });
}

/**
 * 画面に出す行を読む。画像は含めない（ページごとに getPageImage で読む）。
 * @param {string} tabName 確かめるタブの名前
 * @return {{tab: string, kind: string, writable: boolean, headers: string[], order: number[], rows: Array<Object>}}
 */
function getBgReviewData(tabName) {
  var table = readBgReviewTable_(tabName);
  var record = readBgReviewRecord_(tabName);
  var panels = {};
  var rows = table.objects.map(function (object) {
    var current = bgReviewCurrent_(object);
    var key = bgReviewRowKey(object);
    var work = String(object['作品'] || '');
    if (!panels[work]) panels[work] = readBgReviewPanels_(work);
    var evidence = parseBgEvidence(object['根拠']).map(function (e) {
      var panel = findBgReviewPanel_(panels[work], e);
      return { page: e.page, panel: e.panel, panelId: panel ? panel.panelId : e.panelId, bbox: panel ? panel.bbox : '' };
    });
    var start = Number(object['開始ページ']) || 0;
    var end = Number(object['終了ページ']) || start;
    return {
      key: key,
      fields: plainBgReviewFields_(object),
      judge: current.judge, note: current.note, checked: current.checked,
      owned: planBgReviewWrite(current, record[key] || null, current).action === 'write',
      evidence: evidence,
      volume: bgReviewVolume_(panels[work], evidence, start, end),
      work: work,
      startPage: start, endPage: end
    };
  });
  return {
    tab: tabName,
    kind: bgReviewTabKind(tabName),
    writable: isReviewCopyName(SpreadsheetApp.getActiveSpreadsheet().getName()),
    headers: table.headers,
    order: orderBgReviewRows(table.objects),
    rows: rows
  };
}

/**
 * 画面の判定をまとめて書く（「保存」で 1 度だけ呼ぶ）。
 * @param {string} tabName 確かめるタブの名前
 * @param {Array<{key: string, judge: string, note: string, checked: boolean}>} edits 書きたい値
 * @return {{written: number, skipped: Array<{key: string, reason: string}>}}
 */
function saveBgReview(tabName, edits) {
  if (!isReviewCopyName(SpreadsheetApp.getActiveSpreadsheet().getName())) {
    throw new Error('この画面が書くのは、名前が「【控え」で始まるスプレッドシートだけです。元のシートには書きません');
  }
  return withNovelEditLock_(function () {
    var table = readBgReviewTable_(tabName);
    var record = readBgReviewRecord_(tabName);
    var rowsByKey = {};
    table.objects.forEach(function (object, index) {
      var key = bgReviewRowKey(object);
      (rowsByKey[key] = rowsByKey[key] || []).push(index);
    });
    var written = 0;
    var skipped = [];
    (edits || []).forEach(function (edit) {
      var found = rowsByKey[edit.key] || [];
      if (found.length !== 1) {
        skipped.push({ key: edit.key, reason: found.length === 0 ? '行が見つからない' : '同じ行が 2 つある' });
        return;
      }
      var index = found[0];
      var values = { judge: String(edit.judge || ''), note: String(edit.note || ''), checked: edit.checked === true };
      var plan = planBgReviewWrite(bgReviewCurrent_(table.objects[index]), record[edit.key] || null, values);
      if (plan.action !== 'write') {
        skipped.push({ key: edit.key, reason: plan.reason });
        return;
      }
      writeBgReviewRow_(table, index, values);
      if (sameBgReviewValues_(values, { judge: '', note: '', checked: false })) {
        delete record[edit.key];
      } else {
        record[edit.key] = values;
      }
      written += 1;
    });
    PropertiesService.getDocumentProperties().setProperty(BG_REVIEW_RECORD_PREFIX + tabName, JSON.stringify(record));
    return { written: written, skipped: skipped };
  });
}

/** タブを読み、見出しの名前をキーにした行にする。対象でないタブや列の足りないタブは止める。 @private */
function readBgReviewTable_(tabName) {
  if (bgReviewTabKind(tabName) === null) {
    throw new Error('確かめるタブではありません: ' + tabName);
  }
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(tabName);
  if (!sheet) throw new Error('タブがありません: ' + tabName);
  var table = readSheetTable_(sheet);
  var missing = BG_REVIEW_REQUIRED_COLUMNS.filter(function (name) { return table.headers.indexOf(name) < 0; });
  if (missing.length > 0) throw new Error('確かめるタブに列がありません: ' + missing.join('・'));
  return {
    sheet: sheet,
    headers: table.headers,
    objects: table.rows.map(function (row) {
      var object = {};
      table.headers.forEach(function (header, i) { object[header] = row[i]; });
      return object;
    })
  };
}

/** 行の 3 列の今の値。 @private */
function bgReviewCurrent_(object) {
  return {
    judge: String(object['人の判定'] || '').trim(),
    note: String(object['人の備考'] || ''),
    checked: object['確認済'] === true || String(object['確認済']).toUpperCase() === 'TRUE'
  };
}

/** 1 行の 3 列を、見出しの名前で探した列に書く。 @private */
function writeBgReviewRow_(table, index, values) {
  Object.keys(BG_REVIEW_WRITE_COLUMNS).forEach(function (field) {
    var column = table.headers.indexOf(BG_REVIEW_WRITE_COLUMNS[field]) + 1;
    table.sheet.getRange(index + 2, column).setValue(values[field]);
  });
}

/** この画面で書いた値の記録。 @private */
function readBgReviewRecord_(tabName) {
  var text = PropertiesService.getDocumentProperties().getProperty(BG_REVIEW_RECORD_PREFIX + tabName);
  if (!text) return {};
  try {
    return JSON.parse(text) || {};
  } catch (e) {
    // 記録が壊れていれば、どの行も画面のものと見なさない（上書きしない側に倒す）
    return {};
  }
}

/** 画面へ渡せる値にする（日付は文字に）。 @private */
function plainBgReviewFields_(object) {
  var fields = {};
  Object.keys(object).forEach(function (name) {
    var value = object[name];
    fields[name] = value instanceof Date ? value.toISOString() : value;
  });
  return fields;
}

/** 作品のコマの行（panel_id・ページ・読み順・巻・枠）。シートが無ければ空。 @private */
function readBgReviewPanels_(work) {
  var sheet = work ? panelsSheetFor_(work) : null;
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT).getValues()
    .filter(function (row) { return row[PANELS_COL.DELETED - 1] !== true; })
    .map(function (row) {
      return {
        panelId: String(row[PANELS_COL.PANEL_ID - 1] || ''),
        page: Number(row[PANELS_COL.PAGE - 1]) || 0,
        order: Number(row[PANELS_COL.ORDER - 1]) || 0,
        volume: String(row[PANELS_COL.VOLUME - 1] || ''),
        bbox: String(row[PANELS_COL.BBOX_FINAL - 1] || '') || String(row[PANELS_COL.BBOX_AI - 1] || '')
      };
    });
}

/** 根拠のコマを、panel_id か（ページ, 読み順）で探す。 @private */
function findBgReviewPanel_(panels, evidence) {
  for (var i = 0; i < panels.length; i++) {
    if (evidence.panelId && panels[i].panelId === evidence.panelId) return panels[i];
  }
  for (var j = 0; j < panels.length; j++) {
    if (panels[j].page === evidence.page && panels[j].order === evidence.panel) return panels[j];
  }
  return null;
}

/** 画像を読むための巻。根拠のコマから決め、無ければそのページ範囲のコマから決める。 @private */
function bgReviewVolume_(panels, evidence, start, end) {
  for (var i = 0; i < evidence.length; i++) {
    var panel = findBgReviewPanel_(panels, evidence[i]);
    if (panel && panel.volume) return panel.volume;
  }
  for (var j = 0; j < panels.length; j++) {
    if (panels[j].page >= start && panels[j].page <= end && panels[j].volume) return panels[j].volume;
  }
  return '';
}
