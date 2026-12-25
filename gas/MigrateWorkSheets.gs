/**
 * 1枚にまとめていたシートを、作品ごとのシートへ振り分ける移行。
 *
 * 以前は panels / pages / chapters を1枚ずつ持ち、作品列で絞っていた。
 * 作品を増やすと行が混ざって増え続け、分析者が自分の作品だけを見ることが
 * できなかった。作品ごとのシートに分ける（WorkSheets.gs）。
 *
 * 移行は「初期セットアップ」から1回だけ走る。何度実行しても結果は同じで、
 * 振り分けられなかった行が残る場合は元のシートを消さない。
 */

/**
 * 作品ごとに分ける前のシートを返す。
 *
 * 分ける前は、シート名が種類の名前そのものだった（`panels` / `pages` /
 * `chapters` / `_characters`）。分けたあとは `panels_<作品名>` になるので、
 * 種類の名前のままのシートが残っていれば移行前のデータである。
 *
 * @param {string} kind シートの種類
 * @return {?GoogleAppsScript.Spreadsheet.Sheet} シート。無ければ null
 * @private
 */
function legacySheet_(kind) {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(kind);
}

/**
 * 作品ごとに分ける前の形で残っているシートの種類を返す。
 * @return {string[]} 種類（`panels` など）。移行済みなら空
 * @private
 */
function legacyKindsRemaining_() {
  return ['panels', 'pages', 'chapters', '_characters'].filter(function (kind) {
    return legacySheet_(kind) !== null;
  });
}

/**
 * 移行前なら操作を止め、先に初期セットアップを実行するよう案内する。
 *
 * 移行前に「コマ検出 → 初期セットアップ → データを整える」の順で操作すると、
 * 検出で作られた作品ごとのシートと、移行で運ばれた旧い行が重なり、整える
 * 処理が AI 分析の結果を二重取込とみなして消してしまう（docs/CATCHUP.md §5-2）。
 * 手順書だけに頼らず、メニューの入口で止める。
 *
 * メニューの関数の冒頭で `if (stopIfNotMigrated_()) return;` と呼ぶ。
 * 初期セットアップ・分析対象の追加（移行そのもの）と、データを変えない操作
 * （中止・状況の確認）では呼ばない。
 *
 * @return {boolean} 止めたら true
 * @private
 */
function stopIfNotMigrated_() {
  var kinds = legacyKindsRemaining_();
  if (kinds.length === 0) return false;

  var ui = SpreadsheetApp.getUi();
  ui.alert(
    '先に初期セットアップを実行してください',
    '作品ごとのシートへの移行が済んでいません。\n' +
    '旧い形式のシートが残っています: ' + kinds.join(', ') + '\n\n' +
    'このまま操作すると、AI 分析の結果などが失われることがあります。\n' +
    'メニュー「コマ注釈」の一番上の「★ 最初にこれを押す（移行・1回だけ）」を押すと移行されます。\n\n' +
    '押したあとも残る場合は、分析対象が登録されていません。\n' +
    '「コマ注釈 → 分析対象 → 追加」で作品を登録すると引き取れます。',
    ui.ButtonSet.OK
  );
  return true;
}

/**
 * 種類ごとの見出しを返す。
 * @param {string} kind シートの種類
 * @return {string[]} 見出し
 * @private
 */
function headersForKind_(kind) {
  if (kind === 'panels') return PANELS_HEADERS;
  if (kind === 'pages') return PAGES_HEADERS;
  if (kind === 'chapters') return CHAPTERS_HEADERS;
  return CHARACTERS_HEADERS;
}

/**
 * 作品列の番号を返す。
 * @param {string} kind シートの種類
 * @return {number} 列番号
 * @private
 */
function workColumnForKind_(kind) {
  if (kind === 'panels') return PANELS_COL.WORK;
  if (kind === 'pages') return PAGES_COL.WORK;
  return CHAPTERS_COL.WORK;
}

/**
 * 行に中身があるかを見る。
 * @param {Array<*>} row 行
 * @return {boolean} 空行か
 * @private
 */
function isBlankRow_(row) {
  return (row || []).every(function (value) {
    return value === '' || value === null || value === undefined || value === false;
  });
}

/**
 * 作品が書かれていない行を、どの作品のものとして扱うかを決める。
 *
 * 作品が1件だけならその作品のもの。複数あるなら作業対象の作品にする。
 *
 * @return {string} 作品名。判断できなければ空文字
 * @private
 */
function defaultWorkForLegacyRows_() {
  var works = readWorks();
  if (works.length === 1) return works[0].name;
  return getActiveWork();
}

/**
 * シートの末尾に行を足す。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {Array<Array<*>>} rows 足す行
 * @param {number} width 列数
 * @private
 */
function appendRowsToSheet_(sheet, rows, width) {
  if (!rows || rows.length === 0) return;

  var start = Math.max(sheet.getLastRow(), 1) + 1;
  var needed = start + rows.length - 1 - sheet.getMaxRows();
  if (needed > 0) sheet.insertRowsAfter(sheet.getMaxRows(), needed);
  sheet.getRange(start, 1, rows.length, width).setValues(rows);
}

/**
 * 1枚のシートを、作品ごとのシートへ振り分ける。
 *
 * 列の並びが古いことがあるので、見出しの名前で今の並びに直してから
 * 振り分ける（位置で読むと bbox や panel_id がずれる。CLAUDE.md）。
 *
 * @param {string} kind シートの種類
 * @param {string} fallback 作品が書かれていない行に当てる作品名
 * @return {{moved: number, left: number}} 移した行数と残った行数
 * @private
 */
function splitLegacySheet_(kind, fallback) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var legacy = legacySheet_(kind);
  if (!legacy) return { moved: 0, left: 0 };

  var lastRow = legacy.getLastRow();
  var lastColumn = legacy.getLastColumn();
  var headers = headersForKind_(kind);
  var workColumn = workColumnForKind_(kind);

  var byWork = {};
  var left = 0;
  if (lastRow >= 2 && lastColumn >= 1) {
    var oldHeaders = legacy.getRange(1, 1, 1, lastColumn).getValues()[0];
    var rows = legacy.getRange(2, 1, lastRow - 1, lastColumn).getValues();
    remapRowsByHeader(oldHeaders, headers, rows).forEach(function (row) {
      if (isBlankRow_(row)) return;
      var work = String(row[workColumn - 1] || '') || fallback;
      if (!work) { left += 1; return; }
      row[workColumn - 1] = work;
      if (!byWork[work]) byWork[work] = [];
      byWork[work].push(row);
    });
  }

  var moved = 0;
  Object.keys(byWork).forEach(function (work) {
    var sheet = workSheetFor_(kind, work);
    if (!sheet) { left += byWork[work].length; return; }
    appendRowsToSheet_(sheet, byWork[work], headers.length);
    moved += byWork[work].length;
  });

  // 振り分けられなかった行があるなら元のシートを残す（消すと失われる）
  if (left === 0) spreadsheet.deleteSheet(legacy);
  return { moved: moved, left: left };
}

/**
 * `_characters` を作品ごとのシートへ移す。
 *
 * 作品列を持たないシートなので、行の振り分けはできない。作品が1件だけなら
 * その作品のもの、複数あるなら作業対象の作品のものとして移す。
 *
 * @param {string} fallback 当てる作品名
 * @return {{moved: number, left: number}} 移した行数と残った行数
 * @private
 */
function splitLegacyCharacters_(fallback) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var legacy = legacySheet_('_characters');
  if (!legacy) return { moved: 0, left: 0 };

  var lastRow = legacy.getLastRow();
  var rows = [];
  if (lastRow >= 2) {
    var lastColumn = Math.max(legacy.getLastColumn(), 1);
    var oldHeaders = legacy.getRange(1, 1, 1, lastColumn).getValues()[0];
    var values = legacy.getRange(2, 1, lastRow - 1, lastColumn).getValues();
    rows = remapRowsByHeader(oldHeaders, CHARACTERS_HEADERS, values)
      .filter(function (row) { return !isBlankRow_(row); });
  }

  if (rows.length === 0) {
    spreadsheet.deleteSheet(legacy);
    return { moved: 0, left: 0 };
  }

  var sheet = charactersSheetFor_(fallback);
  if (!sheet) return { moved: 0, left: rows.length };

  appendRowsToSheet_(sheet, rows, CHARACTERS_HEADERS.length);
  spreadsheet.deleteSheet(legacy);
  return { moved: rows.length, left: 0 };
}

/**
 * `_meta` の著作者名・出典URL を works シートへ移す。
 *
 * 作品ごとの情報なので、スプレッドシートに1組しか持てない `_meta` では
 * 複数作品を扱えない。
 *
 * @param {string} work 移す先の作品名
 * @return {number} 移した項目の数
 * @private
 */
function migrateMetaProvenance_(work) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var meta = spreadsheet.getSheetByName(META_SHEET_NAME);
  if (!meta || meta.getLastRow() < 2 || !work) return 0;

  var values = meta.getRange(2, 1, meta.getLastRow() - 1, 2).getValues();
  var found = {};
  values.forEach(function (row) {
    var key = String(row[0] || '').trim();
    var value = String(row[1] || '').trim();
    if (value !== '' && (key === '著作者名' || key === '出典URL')) found[key] = value;
  });

  var keys = Object.keys(found);
  if (keys.length === 0) return 0;

  var worksSheet = ensureWorksSheet_();
  if (worksSheet.getLastRow() < 2) return 0;
  var names = worksSheet.getRange(2, WORKS_COL.NAME, worksSheet.getLastRow() - 1, 1)
    .getValues();
  for (var i = 0; i < names.length; i++) {
    if (String(names[i][0] || '').trim() !== work) continue;
    // 既に入っている値は上書きしない
    if (found['著作者名'] &&
        String(worksSheet.getRange(i + 2, WORKS_COL.AUTHOR).getValue() || '') === '') {
      worksSheet.getRange(i + 2, WORKS_COL.AUTHOR).setValue(found['著作者名']);
    }
    if (found['出典URL'] &&
        String(worksSheet.getRange(i + 2, WORKS_COL.SOURCE_URL).getValue() || '') === '') {
      worksSheet.getRange(i + 2, WORKS_COL.SOURCE_URL).setValue(found['出典URL']);
    }
    return keys.length;
  }
  return 0;
}

/**
 * 1枚にまとめていたシートを作品ごとへ振り分ける（移行の入口）。
 *
 * @return {{moved: Object<string, number>, left: Object<string, number>}} 実績
 * @private
 */
function migrateToPerWorkSheets_() {
  var fallback = defaultWorkForLegacyRows_();
  migrateMetaProvenance_(fallback);

  var moved = {};
  var left = {};
  ['panels', 'pages', 'chapters'].forEach(function (kind) {
    var result = splitLegacySheet_(kind, fallback);
    moved[kind] = result.moved;
    left[kind] = result.left;
  });
  var characters = splitLegacyCharacters_(fallback);
  moved['_characters'] = characters.moved;
  left['_characters'] = characters.left;

  clearViewerCache();
  return { moved: moved, left: left };
}

/**
 * 移行の結果を、そのまま読める文にする。
 *
 * @param {{moved: Object, left: Object}} result migrateToPerWorkSheets_ の結果
 * @return {string} 表示用の文。移すものが無ければ空文字
 * @private
 */
function describeWorkSheetMigration_(result) {
  var lines = [];
  Object.keys(result.moved).forEach(function (kind) {
    if (result.moved[kind] > 0) {
      lines.push('  ' + kind + ': ' + result.moved[kind] + '行を作品ごとのシートへ移しました');
    }
    if (result.left[kind] > 0) {
      lines.push('  ' + kind + ': ' + result.left[kind] +
        '行は移せませんでした（分析対象が未登録）。元のシートを残しています');
    }
  });
  return lines.join('\n');
}

/**
 * 初期セットアップの完了の画面に出す、移行の結果の自己確認。
 *
 * 承認者がタブの名前を目で確かめなくて済むよう、旧い形式のシートが残って
 * いないことと、作品ごとのシートの件数を、ツール自身が確かめて示す。
 *
 * @return {string} 表示用の文
 * @private
 */
function describeMigrationCheck_() {
  var remaining = legacyKindsRemaining_();
  if (remaining.length > 0) {
    return '✗ 旧い形式のシートが残っています: ' + remaining.join(', ') + '\n' +
      '  分析対象が登録されていません。「コマ注釈 → 分析対象 → 追加」で作品を登録し、\n' +
      '  「引き取りますか」に「はい」と答えてください。';
  }
  var lines = ['✓ 移行は完了しています（旧い形式のシートは残っていません）'];
  readWorks().forEach(function (work) {
    // 小説の作品は段落の行数を出す（コマのシートを作らない）
    if (isNovelWork(work)) {
      lines.push('  「' + work.name + '」: 段落 ' +
        Math.max(0, paragraphsSheetFor_(work.name).getLastRow() - 1) + ' 行');
      return;
    }
    lines.push('  「' + work.name + '」: コマ ' + countPanelRows_(panelsSheetFor_(work.name)) +
      ' 行 / ページ ' + Math.max(0, pagesSheetFor_(work.name).getLastRow() - 1) + ' 枚');
  });
  var orphans = unregisteredWorkPanels_();
  if (orphans.length > 0) {
    lines.push('⚠ 分析対象に登録されていない作品のコマがあります（メニューから選べません）:');
    orphans.forEach(function (orphan) {
      lines.push('  「' + orphan.name + '」: コマ ' + orphan.rows + ' 行');
    });
    lines.push('  「コマ注釈 → 分析対象 → 追加」で、同じ名前のまま登録すると使えます。');
  }
  return lines.join('\n');
}

/**
 * 分析対象に登録されていない作品の panels シートを探す。
 *
 * 旧い panels の作品列に、works に無い作品名が書かれていると、移行はその
 * 名前のシートを作って行を移す（workSuffixFor_）。行は失われないが、
 * 分析対象に無いのでメニューから選べず、承認者には見えなくなる。
 *
 * @return {Array<{name: string, rows: number}>} 作品名と、panel_id の入った行数
 * @private
 */
function unregisteredWorkPanels_() {
  var registered = {};
  readWorks().forEach(function (work) {
    registered[workSheetName('panels', workSuffixFor_(work.name))] = true;
  });

  var found = [];
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(function (sheet) {
    var sheetName = sheet.getName();
    if (!isWorkSheetName_('panels', sheetName) || registered[sheetName]) return;
    var rows = countPanelRows_(sheet);
    if (rows === 0) return;
    found.push({ name: firstWorkName_(sheet) || sheetName.slice('panels_'.length), rows: rows });
  });
  return found;
}

/**
 * panels シートの行に書かれた作品名を1つ返す（作品列の最初の値）。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet panels シート
 * @return {string} 作品名。無ければ空文字
 * @private
 */
function firstWorkName_(sheet) {
  if (sheet.getLastRow() < 2) return '';
  var values = sheet.getRange(2, PANELS_COL.WORK, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    var name = String(values[i][0] || '');
    if (name !== '') return name;
  }
  return '';
}

/**
 * 作品の追加で「引き取りますか」と尋ねる、旧い形式のシートの行数。
 *
 * panels だけでなく pages・chapters・_characters も数える。panels を移した
 * あとに他の種類だけが残ると、panels だけを数えていては尋ねる画面が出ず、
 * 完了の画面の案内（「引き取りますか」に「はい」）どおりに進めなくなる。
 *
 * @return {number} 見出しを除いた行数の合計
 * @private
 */
function legacyRowsToClaim_() {
  return legacyKindsRemaining_().reduce(function (total, kind) {
    return total + Math.max(legacySheet_(kind).getLastRow() - 1, 0);
  }, 0);
}

/**
 * panel_id の入った行を数える（空行は数えない）。
 *
 * @param {Sheet} sheet panels シート
 * @return {number} 行数
 * @private
 */
function countPanelRows_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  return sheet.getRange(2, PANELS_COL.PANEL_ID, last - 1, 1).getValues()
    .filter(function (row) { return String(row[0] || '') !== ''; }).length;
}
