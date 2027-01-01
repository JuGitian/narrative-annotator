/**
 * シートの初期構成を生成する。
 *
 * panels / pages / _meta の3シートを作成する。既存の同名シートがある場合は
 * ヘッダ行のみ再設定し、データ行は破壊しない。
 *
 * 列構成の契約（docs/IMPLEMENTATION_PLAN.md §1 参照）:
 * - panels A〜L列: 分析者の作業領域（表示）
 * - panels M〜Q列: システム専用（既定で非表示）
 */

var META_SHEET_NAME = '_meta';

var PANELS_HEADERS = [
  '巻数',            // A
  'タイトル',        // B
  'シーン',          // C
  'ページ',          // D
  'コマ',            // E
  '主語',            // F
  '中カテゴリ',      // G
  '小カテゴリ',      // H
  '目的語',          // I
  '備考',            // J
  'あらすじ',        // K シーン単位
  'シーンの登場人物', // L 「,」区切り
  'コマの登場人物',   // M 「,」区切り
  'シーンの感情',     // N 主体:感情:客体 を「,」区切り
  'コマの感情',       // O 同じ書式
  'conf',            // P
  '確認済',          // Q
  'panel_id',        // R（非表示）
  'order',           // S（非表示）
  'bbox_ai',         // T（非表示・上書き禁止）
  'bbox_final',      // U（非表示）
  'deleted',         // V（非表示）
  '作品'             // W
];

// R〜V列（1始まりで18〜22列目）はシステム専用。
// A〜Q と W は分析者が見る列なので隠さない
var PANELS_HIDDEN_START_COLUMN = 18;
var PANELS_HIDDEN_COLUMN_COUNT = 5;

var PAGES_HEADERS = [
  'page',            // A
  'image_file_id',   // B
  'width',           // C
  'height',          // D
  'coverage',        // E
  'panel_count',     // F
  'is_spread',       // G
  'page_type',       // H 作品構造の読み取り結果（Structure.gs）
  'chapter_title',   // I
  'structure_conf',  // J
  '巻',              // K
  '作品'             // L ページは（作品, 巻, page）で一意
];

// ツール全体の記録だけを持つ。作品ごとの情報（作品名・著作者名・出典URL）
// は works シートにある。「モデルバージョン」は「モデル名」に含める
var META_KEYS = [
  'モデル名',
  '学習元データセット',
  '検出実行日時',
  'APIエンドポイント',
  '処理状況',
  '状況の更新時刻'
];

/**
 * panels / pages / _meta シートを生成し、列構成を整える。
 * メニュー「初期セットアップ」から実行する。
 */
function setupSheets() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();

  // 作品ごとのシート名は works シートの記録で決まるので、先に用意する
  ensureWorksSheet_();
  resetWorkSuffixCache_();

  // 移行が要るときは、先に控えを作る（承認者が手で「コピーを作成」しなくてよいように）。
  // 作れなければ移行しない（戻せる形を残せないまま、旧いシートを消さないため）
  var backup = null;
  if (legacyKindsRemaining_().length > 0) {
    try {
      backup = backupBeforeMigration_(spreadsheet);
    } catch (error) {
      SpreadsheetApp.getUi().alert(
        '移行前の控えを作れませんでした',
        '移行はしていません。シートは何も変わっていません。\n\n理由: ' + error.message + '\n\n' +
        'Google ドライブの空きを確かめてから、もう一度「★ 最初にこれを押す」を選んでください。',
        SpreadsheetApp.getUi().ButtonSet.OK);
      return;
    }
  }

  // 1枚にまとめていた panels / pages / chapters / _characters を
  // 作品ごとへ振り分ける。既に分かれていれば何も起きない
  var migration = migrateToPerWorkSheets_();

  var works = readWorks();
  works.forEach(function (work) {
    // 小説の作品は段落のシートだけを使う。漫画のシートを作ると、空のシートが増えて紛らわしい
    if (isNovelWork(work)) {
      paragraphsSheetFor_(work.name);
    } else {
      setupPanelsSheet_(panelsSheetFor_(work.name));
      setupPagesSheet_(pagesSheetFor_(work.name));
      chaptersSheetFor_(work.name);
    }
    charactersSheetFor_(work.name);
  });

  setupMetaSheet_(spreadsheet);
  setupCategoriesSheets_(spreadsheet);
  applyQualityFormatting();
  removeDefaultSheetIfEmpty_(spreadsheet);

  var report = describeWorkSheetMigration_(migration);
  var ui = SpreadsheetApp.getUi();
  ui.alert(
    'セットアップ完了',
    (works.length > 0
      ? '分析対象 ' + works.length + '件について、作品ごとの\n' +
        'panels / pages / chapters / _characters シートを用意しました。\n'
      : '分析対象がまだ登録されていません。\n' +
        'メニュー「分析対象 → 追加」で登録すると、その作品の\n' +
        'panels / pages / chapters / _characters シートが作られます。\n') +
    '共通のシートは works / _categories / _category_notes / _emotions / _background_categories / _meta です。\n' +
    (report ? '\n■ 移行\n' + report + '\n' : '') +
    '\n■ 確認\n' + describeMigrationCheck_() + '\n' +
    (backup ? '\n■ 移行前の控え\n「' + backup.name + '」を作りました（同じフォルダ）。\n' + backup.url + '\n' : '') +
    // 語彙が空のときだけ、貼り付けを案内する（入っていれば、次に押すものだけを見ればよい）
    (vocabularyIsEmpty_(spreadsheet)
      ? '\n■ 語彙\n「_categories」に物語構造カテゴリ（A列=領域 / B列=中カテゴリ / C列以降=小カテゴリ）と、\n' +
        '「_emotions」に感情の代表語彙と類義語彙を、配布者から受け取って貼り付けてください。\n'
      : '') +
    // 最後の行に置く（画面の一番下を見れば、次にすることが分かるように）
    '\n■ ' + approverNextStepText_(),
    ui.ButtonSet.OK
  );
}

/**
 * コマのシートを構成する。
 *
 * シートは作品ごとにあるので、どのシートを整えるかは呼び出し側が決める
 * （WorkSheets.gs）。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象のコマのシート
 * @private
 */
function setupPanelsSheet_(sheet) {
  // 列の順番が変わっていたら、見出しの名前を頼りに中身を移してから
  // 見出しを書き換える。位置で読むと bbox や panel_id が1列ずれて壊れる
  migratePanelColumns_(sheet);

  writeHeaders_(sheet, PANELS_HEADERS);

  // R〜V列はシステム専用。分析者の誤操作を防ぐため既定で非表示にする
  sheet.hideColumns(PANELS_HIDDEN_START_COLUMN, PANELS_HIDDEN_COLUMN_COUNT);

  // 固定行やチェックボックスは見出しの下に行が無いと設定できない
  ensureDataRows_(sheet, 1);

  // 確認済（L列）はチェックボックス。**データのある行だけ**に入れる。
  // 全行に入れると値 FALSE が書き込まれ、getLastRow() がシートの最大行
  // まで膨らむ。検出はその下に追記するため、先頭に大量の空行ができる
  var checkboxColumn = PANELS_HEADERS.indexOf('確認済') + 1;
  var dataRowCount = Math.max(sheet.getLastRow() - 1, 0);
  if (dataRowCount > 0) {
    insertCheckboxesKeepingValues_(sheet.getRange(2, checkboxColumn, dataRowCount, 1));
  }

  // ヘッダ行と巻数・タイトル列を固定し、スクロールしても文脈を保つ
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(2);
}

/**
 * panels シートの列順を現在の定義に合わせる。
 *
 * 列を増やしたり並べ替えたりすると、既存の行は中身が別の列として読まれる。
 * 見出しの名前で対応づけて中身を移す（[[remapRowsByHeader]]）。
 *
 * 見出しが既に一致していれば何もしない。何度実行しても結果は変わらない。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet panels シート
 * @private
 */
function migratePanelColumns_(sheet) {
  var lastColumn = sheet.getLastColumn();
  if (lastColumn < 1) return;

  var oldHeaders = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
  if (!needsColumnMigration(oldHeaders, PANELS_HEADERS)) return;

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var rows = sheet.getRange(2, 1, lastRow - 1, lastColumn).getValues();
    var remapped = remapRowsByHeader(oldHeaders, PANELS_HEADERS, rows);
    // 元の列数の方が多い場合に古い値が残らないよう、先に消してから書く
    sheet.getRange(2, 1, lastRow - 1, Math.max(lastColumn, PANELS_HEADERS.length))
      .clearContent();
    sheet.getRange(2, 1, remapped.length, PANELS_HEADERS.length)
      .setValues(remapped);
  }
  // 見出しも消しておく（古い名前が右側に残らないように）
  sheet.getRange(1, 1, 1, Math.max(lastColumn, PANELS_HEADERS.length))
    .clearContent();
  clearViewerCache();
}

/**
 * ページのシートを構成する。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象のページのシート
 * @private
 */
function setupPagesSheet_(sheet) {
  writeHeaders_(sheet, PAGES_HEADERS);
  ensureDataRows_(sheet, 1);
  sheet.setFrozenRows(1);
}

/**
 * _meta シートを構成する。キーと値の2列構成。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象スプレッドシート
 * @private
 */
function setupMetaSheet_(spreadsheet) {
  var sheet = getOrCreateSheet_(spreadsheet, META_SHEET_NAME);

  // 項目を増減させたとき、位置で書き直すと値が別の項目の欄へずれる。
  // 名前で対応づけて並べ直す（panels の列と同じ考え方。CLAUDE.md）
  var lastRow = sheet.getLastRow();
  var existing = lastRow >= 2
    ? sheet.getRange(2, 1, lastRow - 1, 2).getValues()
    : [];
  var rows = remapMetaRows(existing, META_KEYS);

  writeHeaders_(sheet, ['項目', '値']);
  ensureDataRows_(sheet, META_KEYS.length);
  sheet.setFrozenRows(1);
  sheet.getRange(2, 1, rows.length, 2).setValues(rows);

  // 無くなった項目の行を下に残さない
  var surplus = lastRow - (rows.length + 1);
  if (surplus > 0) sheet.deleteRows(rows.length + 2, surplus);
}

/**
 * 見出し行の下に最低 count 行あることを保証する。
 *
 * スプレッドシートは固定行より下に最低1行を要求するため、行が足りない
 * 状態で setFrozenRows や insertCheckboxes を呼ぶと失敗する。
 * 全消去の直後などに起きるので、これらの前に必ず通す。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {number} count 見出し行の下に必要な行数
 * @private
 */
function ensureDataRows_(sheet, count) {
  var needed = count + 1 - sheet.getMaxRows();
  if (needed > 0) sheet.insertRowsAfter(sheet.getMaxRows(), needed);
}

/**
 * 指定名のシートを取得し、無ければ作成する。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象スプレッドシート
 * @param {string} name シート名
 * @return {GoogleAppsScript.Spreadsheet.Sheet} 取得または作成したシート
 * @private
 */
function getOrCreateSheet_(spreadsheet, name) {
  return spreadsheet.getSheetByName(name) || spreadsheet.insertSheet(name);
}

/**
 * 1行目にヘッダを書き込み、太字にする。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {string[]} headers ヘッダ名の配列
 * @private
 */
function writeHeaders_(sheet, headers) {
  ensureColumns_(sheet, headers.length);
  var range = sheet.getRange(1, 1, 1, headers.length);
  range.setValues([headers]);
  range.setFontWeight('bold');
}

/**
 * シートに指定の列数があることを保証する。
 *
 * 列が足りないシートに getRange で書こうとすると例外になる。作品ごとの
 * シートは新しく作られるので既定の列数で足りるが、利用者が列を削除した
 * 場合や既定が変わった場合に備える。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {number} count 必要な列数
 * @private
 */
function ensureColumns_(sheet, count) {
  var missing = count - sheet.getMaxColumns();
  if (missing > 0) sheet.insertColumnsAfter(sheet.getMaxColumns(), missing);
}

/**
 * 新規スプレッドシート既定の空シート（シート1 / Sheet1）が未使用なら削除する。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象スプレッドシート
 * @private
 */
function removeDefaultSheetIfEmpty_(spreadsheet) {
  ['シート1', 'Sheet1'].forEach(function (name) {
    var sheet = spreadsheet.getSheetByName(name);
    if (sheet && sheet.getLastRow() === 0 && sheet.getLastColumn() === 0) {
      spreadsheet.deleteSheet(sheet);
    }
  });
}

/**
 * AI アノテーションが参照する共通語彙シートの雛形を作る。
 *
 * `_categories`・`_category_notes`・`_emotions` は作品をまたいで共通。作品ごとに語彙が
 * 違うと作品間の比較ができなくなるため、分割しない（WorkSheets.gs）。
 * 登場人物は作品固有なので `_characters_<作品名>` に分ける。
 *
 * 中身（研究室の物語構造カテゴリ）は利用者が貼り付ける。**カテゴリ定義は
 * 研究室の独自資産のためリポジトリには含めない**（docs/LICENSE_AUDIT.md）。
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象
 * @private
 */
function setupCategoriesSheets_(spreadsheet) {
  var categories = getOrCreateSheet_(spreadsheet, CATEGORIES_SHEET_NAME);
  if (categories.getLastRow() === 0) {
    writeHeaders_(categories, ['領域', '中カテゴリ', '小カテゴリ…（右へ続けて入力）']);
    ensureDataRows_(categories, 1);
    categories.setFrozenRows(1);
  }

  // 使い分けの目安は任意。書いた分だけ AI に渡す（readCategoryNotes_）
  var notes = getOrCreateSheet_(spreadsheet, CATEGORY_NOTES_SHEET_NAME);
  if (notes.getLastRow() === 0) {
    writeHeaders_(notes, ['カテゴリ', '判断の目安（AI に渡す使い分けの説明）']);
    ensureDataRows_(notes, 1);
    notes.setFrozenRows(1);
  }

  var emotions = getOrCreateSheet_(spreadsheet, EMOTIONS_SHEET_NAME);
  if (emotions.getLastRow() === 0) {
    writeHeaders_(emotions, ['代表語彙', '類義語彙（「,」区切り）']);
    ensureDataRows_(emotions, 1);
    emotions.setFrozenRows(1);
  }

  // 背景史の語彙（JUL-650）。語は研究室の資産なので、定義表から分析者が入れる
  var background = getOrCreateSheet_(spreadsheet, BACKGROUND_CATEGORIES_SHEET_NAME);
  if (background.getLastRow() === 0) {
    writeHeaders_(background, BACKGROUND_CATEGORY_HEADERS);
    ensureDataRows_(background, 1);
    background.setFrozenRows(1);
  }

}

/**
 * 移行の前に、スプレッドシートの控えを同じフォルダに作る。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 移行するスプレッドシート
 * @return {{name: string, url: string}} 作った控え
 * @private
 */
function backupBeforeMigration_(spreadsheet) {
  var name = spreadsheet.getName() + '（移行前の控え ' +
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm') + '）';
  var copy = DriveApp.getFileById(spreadsheet.getId()).makeCopy(name);
  return { name: name, url: copy.getUrl() };
}

/**
 * 「承認者の確認」の次に押すものを 1 行にする（セットアップの完了の画面に出す）。
 * @return {string} 「次に押すもの: …」か「ここで終わり…」
 * @private
 */
function approverNextStepText_() {
  var result = approverCheckSteps(approverFacts_());
  return result.done ? result.next : '次に押すもの: ' + result.next;
}

/**
 * 語彙のシート（_categories・_emotions）のどちらかが空か。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet スプレッドシート
 * @return {boolean} 見出しの下に行が無ければ true
 * @private
 */
function vocabularyIsEmpty_(spreadsheet) {
  return ['_categories', '_emotions'].some(function (name) {
    var sheet = spreadsheet.getSheetByName(name);
    return !sheet || sheet.getLastRow() < 2;
  });
}
