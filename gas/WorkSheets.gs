/**
 * 作品ごとのシートの解決と生成。
 *
 * 1つのスプレッドシートで複数作品を扱うため、作品固有のデータは作品ごとの
 * シートに分ける。1枚に混ぜて作品列で絞る方式では、行がどこまでも増え、
 * 分析者が自分の作品だけを見ることができない。
 *
 *   作品ごと … panels / pages / chapters / _characters
 *   共通     … works / _categories / _emotions / _meta
 *
 * `_categories` と `_emotions` は作品をまたいだ比較の土台なので分けない。
 * 作品ごとに語彙が違うと集計できなくなる。
 *
 * シート名は作品名から作るが、名前を書き換えてもシートを見失わないよう、
 * 実際に使う接尾辞は works シートに記録してそれを頼る（WorkSheetLogic.gs）。
 */

// 作品ごとに分けるシートの種類。値はシート名の先頭に付く
// _gold は評価セットの正解の入力シート（GoldSheet.gs）。作品を消す・頒布用に初期化する
// ときに一緒に消えるよう、作品ごとのシートとして扱う。_ai_compare は AI と人の値の
// 比較で直された所の一覧（AiCompare.gs）で、同じ理由でここに入れる
// 背景史の分析のシート（BackgroundLogic.gs の BACKGROUND_SHEET_KINDS）も作品ごと。
// _bg_ai は背景史の AI 下書きの記録（シーンごとに最新の 1 行。BackgroundAi.gs）
var WORK_SHEET_KINDS = ['panels', 'pages', 'chapters', '_characters', '_gold', 'paragraphs',
  '_ai_compare', '_bg_links', '_bg_chains', '_bg_stories', '_bg_scenes', '_bg_check', '_bg_ai'];

var CHARACTERS_HEADERS = ['名前', '別名', '特徴', '初出ページ'];

// 1回の実行中だけ覚える。works を毎回読むと検出のような繰り返しで遅くなる
var workSuffixCache_ = null;

/**
 * 作品名と接尾辞の対応の記憶を捨てる。
 *
 * works シートを書き換えたあとに呼ぶ。
 */
function resetWorkSuffixCache_() {
  workSuffixCache_ = null;
}

/**
 * works シートで既に使われている接尾辞を返す。
 * @return {string[]} 接尾辞の一覧
 * @private
 */
function usedSheetSuffixes_() {
  return readWorks()
    .map(function (work) { return work.suffix; })
    .filter(function (suffix) { return suffix !== ''; });
}

/**
 * 作品名に対応するシート接尾辞を返す。
 *
 * まだ決まっていなければ決めて works シートに書き込む。作品列を足す前の
 * データを引き取る場合など、登録が先に済んでいる作品にも後から付けられる。
 *
 * @param {string} work 作品名。空なら作業対象の作品
 * @return {string} 接尾辞。作品が1件も登録されていなければ空文字
 * @private
 */
function workSuffixFor_(work) {
  var name = String(work || '') || getActiveWork();
  if (!name) return '';

  if (workSuffixCache_ && workSuffixCache_[name] !== undefined) {
    return workSuffixCache_[name];
  }

  var works = readWorks();
  var suffixes = {};
  var target = null;
  works.forEach(function (entry) {
    suffixes[entry.name] = entry.suffix;
    if (entry.name === name) target = entry;
  });

  // 登録が無い作品名でもシートは決まるようにする（登録前に取り込みを
  // 始めた場合や、頒布用でデータだけ残っている場合に行き止まらせない）
  if (!target) {
    suffixes[name] = workSheetSuffix(name, usedSheetSuffixes_());
    workSuffixCache_ = suffixes;
    return suffixes[name];
  }

  if (target.suffix === '') {
    var taken = works
      .filter(function (entry) { return entry.name !== name; })
      .map(function (entry) { return entry.suffix; })
      .filter(function (suffix) { return suffix !== ''; });
    var suffix = workSheetSuffix(name, taken);
    writeWorkSuffix_(name, suffix);
    suffixes[name] = suffix;
  }

  workSuffixCache_ = suffixes;
  return suffixes[name];
}

/**
 * works シートの接尾辞の欄を書き込む。
 * @param {string} name 作品名
 * @param {string} suffix 接尾辞
 * @private
 */
function writeWorkSuffix_(name, suffix) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(WORKS_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return;

  var names = sheet.getRange(2, WORKS_COL.NAME, sheet.getLastRow() - 1, 1)
    .getValues();
  for (var i = 0; i < names.length; i++) {
    if (String(names[i][0] || '').trim() !== name) continue;
    sheet.getRange(i + 2, WORKS_COL.SUFFIX).setValue(suffix);
    return;
  }
}

/**
 * 作品ごとのシートを返す（無ければ見出し付きで作る）。
 *
 * @param {string} kind シートの種類
 * @param {string} work 作品名。空なら作業対象の作品
 * @return {?GoogleAppsScript.Spreadsheet.Sheet} シート。作品が無ければ null
 * @private
 */
function workSheetFor_(kind, work) {
  var suffix = workSuffixFor_(work);
  if (!suffix) return null;

  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var name = workSheetName(kind, suffix);
  var sheet = spreadsheet.getSheetByName(name);
  var created = false;
  if (!sheet) {
    sheet = spreadsheet.insertSheet(name);
    created = true;
  }
  if (created || String(sheet.getRange(1, 1).getValue() || '') === '') {
    initializeWorkSheet_(kind, sheet);
  }
  return sheet;
}

/**
 * 作品ごとのシートを、種類に応じた見出しと書式で整える。
 *
 * @param {string} kind シートの種類
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @private
 */
function initializeWorkSheet_(kind, sheet) {
  if (kind === 'panels') {
    setupPanelsSheet_(sheet);
    applyQualityFormattingTo_(sheet);
  } else if (kind === 'pages') {
    setupPagesSheet_(sheet);
  } else if (kind === 'chapters') {
    writeHeaders_(sheet, CHAPTERS_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
  } else if (kind === '_characters') {
    writeHeaders_(sheet, CHARACTERS_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
  } else if (kind === '_gold') {
    writeHeaders_(sheet, GOLD_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
    // panel_ids は評価の突き合わせ用。分析者は触らないので隠す
    sheet.hideColumns(GOLD_HEADERS.indexOf('panel_ids') + 1);
  } else if (kind === '_ai_compare') {
    writeHeaders_(sheet, AI_COMPARE_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
  } else if (kind === '_bg_check') {
    writeHeaders_(sheet, BACKGROUND_CHECK_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
  } else if (kind === '_bg_ai') {
    writeHeaders_(sheet, BACKGROUND_AI_LOG_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
  } else if (BACKGROUND_SHEET_HEADERS[kind]) {
    writeHeaders_(sheet, BACKGROUND_SHEET_HEADERS[kind]);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
    // 行の鍵は取り込みと書き出しの突き合わせ用。分析者は触らないので隠す
    var idColumn = BACKGROUND_SHEET_HEADERS[kind].filter(function (h) { return /_id$/.test(h); })[0];
    if (idColumn) sheet.hideColumns(BACKGROUND_SHEET_HEADERS[kind].indexOf(idColumn) + 1);
  } else if (kind === 'paragraphs') {
    writeHeaders_(sheet, PARAGRAPHS_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
    sheet.setFrozenColumns(2);
    sheet.hideColumns(PARAGRAPHS_HIDDEN_START_COLUMN, PARAGRAPHS_HIDDEN_COLUMN_COUNT);
  }
}

/** コマのシートを返す。 */
function panelsSheetFor_(work) { return workSheetFor_('panels', work); }

/** ページのシートを返す。 */
function pagesSheetFor_(work) { return workSheetFor_('pages', work); }

/** 話構成のシートを返す。 */
function chaptersSheetFor_(work) { return workSheetFor_('chapters', work); }

/** 登場人物のシートを返す。 */
function charactersSheetFor_(work) { return workSheetFor_('_characters', work); }

/**
 * 背景史の分析のシートを返す（無ければ見出しつきで作る）。
 * @param {string} kind BACKGROUND_SHEET_KINDS のどれか
 * @param {string} work 作品名
 * @return {GoogleAppsScript.Spreadsheet.Sheet} シート
 */
function backgroundSheetFor_(kind, work) {
  if (BACKGROUND_SHEET_KINDS.indexOf(kind) < 0) throw new Error('背景史のシートの種類ではありません: ' + kind);
  // 見出しの行が空のシートは workSheetFor_ が見出しを書き直すので、その前に、今あるシートを変えずに確かめる
  var existing = existingWorkSheet_(kind, work);
  if (existing) checkBackgroundSheetHeaders_(existing, kind);
  return workSheetFor_(kind, work);
}

/** 小説の段落のシートを返す。 */
function paragraphsSheetFor_(work) {
  var sheet = workSheetFor_('paragraphs', work);
  migrateParagraphColumns_(sheet);
  return sheet;
}

/**
 * 既にあるシートだけを返す（無い場合は作らない）。
 *
 * 数を数えるだけの処理で空のシートを作らないために使う。
 *
 * @param {string} kind シートの種類
 * @param {string} work 作品名
 * @return {?GoogleAppsScript.Spreadsheet.Sheet} シート。無ければ null
 * @private
 */
function existingWorkSheet_(kind, work) {
  var suffix = workSuffixFor_(work);
  if (!suffix) return null;
  return SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(workSheetName(kind, suffix));
}

/**
 * 登録済みの全作品について、ある種類のシートを順に渡す。
 *
 * 全体の集計・全消去・頒布用の初期化など、作品をまたぐ処理で使う。
 * まだ無いシートは作らずに飛ばす。
 *
 * @param {string} kind シートの種類
 * @param {function(GoogleAppsScript.Spreadsheet.Sheet, string)} callback シートと作品名
 * @private
 */
function eachWorkSheet_(kind, callback) {
  readWorks().forEach(function (work) {
    var sheet = existingWorkSheet_(kind, work.name);
    if (sheet) callback(sheet, work.name);
  });
}

/**
 * そのシート名が、ある種類の作品シートかを判定する。
 *
 * 選択中のセルがコマのシートにあるかを見るために使う。作品ごとに名前が
 * 変わるので、固定の名前と比べることはできない。
 *
 * @param {string} kind シートの種類
 * @param {string} name シート名
 * @return {boolean} その種類のシートか
 * @private
 */
function isWorkSheetName_(kind, name) {
  return String(name || '').indexOf(kind + '_') === 0;
}

/**
 * 登録済みの全作品のシートを消す。
 *
 * 頒布用に中身を空にするときに使う。受け取った人が自分の作品を登録すると、
 * その作品のシートが作られる。
 *
 * @return {number} 消したシートの数
 * @private
 */
function deleteAllWorkSheets_() {
  var deleted = 0;
  WORK_SHEET_KINDS.forEach(function (kind) { deleted += deleteWorkSheetsOfKind_(kind); });
  return deleted;
}

/**
 * その種類の作品シートを、works の登録の有無によらず消す（頒布用）。
 * works の行を手で消すなどして登録が外れた作品のシートも、名前の接頭辞で見つけて消す。
 * @param {string} kind シートの種類
 * @return {number} 消したシートの数
 * @private
 */
function deleteWorkSheetsOfKind_(kind) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var deleted = 0;
  eachWorkSheet_(kind, function (sheet) {
    spreadsheet.deleteSheet(sheet);
    deleted += 1;
  });
  spreadsheet.getSheets().forEach(function (sheet) {
    if (!isWorkSheetName_(kind, sheet.getName())) return;
    spreadsheet.deleteSheet(sheet);
    deleted += 1;
  });
  return deleted;
}
