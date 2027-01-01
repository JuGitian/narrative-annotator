/**
 * 分析対象の作品の管理と、Drive のフォルダ構成。
 *
 * 1つのスプレッドシート（NarrativeAnnotator）で複数の作品を扱う。
 * 作品ごとに行を `works` シートに持ち、panels / pages / chapters の各行は
 * 作品列で区別する。
 *
 * Drive は作品ごとに入れ物を分ける。元データと分割後の画像が混ざると、
 * 作品が増えたときに何がどれだか分からなくなるため:
 *
 *   <データルート>/
 *     <作品名>/
 *       01_元データ/      … 分析対象の PDF を置く
 *       02_ページ画像/    … ページ分割後の画像（ビューワーが読む）
 *
 * データルートの ID は Script Properties に持つ。未設定なら自動で作る。
 */

var WORKS_SHEET_NAME = 'works';

// 著作者名と出典URL は作品ごとの情報なので、_meta ではなくここに置く。
// シート接尾辞は作品ごとのシート名を決めるための記録（WorkSheetLogic.gs）
var WORKS_HEADERS = [
  '作品名', '著作者名', '出典URL', '備考', '登録日',
  'シート接尾辞', '元データフォルダID', 'ページ画像フォルダID',
  '種別', 'モデル'
];

var WORKS_COL = {
  NAME: 1, AUTHOR: 2, SOURCE_URL: 3, NOTE: 4, ADDED_AT: 5,
  SUFFIX: 6, SOURCE_FOLDER: 7, PAGES_FOLDER: 8,
  // 種別は 漫画／小説（空は漫画）。モデルは作品ごとの AI のモデルの指定
  // （空なら用途の既定）。どちらも分析者が見る列なので、隠す F〜H の後ろに置く
  KIND: 9, MODEL: 10
};

// 分析者が見るのは A〜E 列。F〜H はシステムが使う
var WORKS_HIDDEN_START_COLUMN = 6;
var WORKS_HIDDEN_COLUMN_COUNT = 3;

var DATA_ROOT_PROPERTY_KEY = 'DATA_ROOT_FOLDER_ID';
var ACTIVE_WORK_PROPERTY_KEY = 'ACTIVE_WORK';

var DATA_ROOT_FOLDER_NAME = 'NarrativeAnnotator データ';
var SOURCE_SUBFOLDER_NAME = '01_元データ';
var PAGES_SUBFOLDER_NAME = '02_ページ画像';

// ---- 作品の一覧と選択 ----

/**
 * `works` シートを用意する（無ければ作る）。
 * @return {GoogleAppsScript.Spreadsheet.Sheet} works シート
 * @private
 */
function ensureWorksSheet_() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = spreadsheet.getSheetByName(WORKS_SHEET_NAME);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(WORKS_SHEET_NAME);
  }

  // 列を足したので、既存の行を見出しの名前で対応づけて移す。位置で
  // 読むとフォルダ ID が別の列として扱われる（CLAUDE.md）
  migrateWorksColumns_(sheet);

  if (sheet.getLastRow() === 0 ||
      String(sheet.getRange(1, 1).getValue() || '') === '') {
    writeHeaders_(sheet, WORKS_HEADERS);
    ensureDataRows_(sheet, 1);
    sheet.setFrozenRows(1);
  }
  if (sheet.getMaxColumns() >= WORKS_HEADERS.length) {
    sheet.hideColumns(WORKS_HIDDEN_START_COLUMN, WORKS_HIDDEN_COLUMN_COUNT);
  }
  return sheet;
}

/**
 * `works` シートの列を、見出しの名前で新しい並びへ移す。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet works シート
 * @private
 */
function migrateWorksColumns_(sheet) {
  var lastRow = sheet.getLastRow();
  var lastColumn = sheet.getLastColumn();
  if (lastRow < 1 || lastColumn < 1) return;

  var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
  if (!needsColumnMigration(headers, WORKS_HEADERS)) return;

  var rows = lastRow >= 2
    ? sheet.getRange(2, 1, lastRow - 1, lastColumn).getValues()
    : [];
  var moved = remapRowsByHeader(headers, WORKS_HEADERS, rows);

  if (sheet.getMaxColumns() < WORKS_HEADERS.length) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(),
      WORKS_HEADERS.length - sheet.getMaxColumns());
  }
  writeHeaders_(sheet, WORKS_HEADERS);
  if (moved.length > 0) {
    sheet.getRange(2, 1, moved.length, WORKS_HEADERS.length).setValues(moved);
  }
  sheet.setFrozenRows(1);
}

/**
 * 登録済みの作品を返す。
 * @return {Array<{name: string, sourceFolderId: string,
 *     pagesFolderId: string, note: string}>} 作品一覧（登録順）
 */
function readWorks() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(WORKS_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return [];

  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, WORKS_HEADERS.length)
    .getValues()
    .filter(function (row) {
      return String(row[WORKS_COL.NAME - 1] || '').trim() !== '';
    })
    .map(function (row) {
      return {
        name: String(row[WORKS_COL.NAME - 1]).trim(),
        author: String(row[WORKS_COL.AUTHOR - 1] || ''),
        sourceUrl: String(row[WORKS_COL.SOURCE_URL - 1] || ''),
        suffix: String(row[WORKS_COL.SUFFIX - 1] || ''),
        sourceFolderId: String(row[WORKS_COL.SOURCE_FOLDER - 1] || ''),
        pagesFolderId: String(row[WORKS_COL.PAGES_FOLDER - 1] || ''),
        note: String(row[WORKS_COL.NOTE - 1] || ''),
        kind: String(row[WORKS_COL.KIND - 1] || '').trim(),
        model: String(row[WORKS_COL.MODEL - 1] || '').trim(),
        // 登録日。シートが日付に変えていれば Date のまま（AI と人の比較で、前の登録の記録を除く）
        addedAt: row[WORKS_COL.ADDED_AT - 1]
      };
    });
}

/**
 * 作業対象の作品名を返す。
 *
 * 利用者ごとに覚える（同じシートを複数人で使うため）。未設定なら
 * 登録済みの先頭の作品を使い、1件も無ければ空文字を返す。
 *
 * @return {string} 作品名
 */
function getActiveWork() {
  var saved = PropertiesService.getUserProperties()
    .getProperty(ACTIVE_WORK_PROPERTY_KEY);
  var works = readWorks();
  var names = works.map(function (work) { return work.name; });

  if (saved && names.indexOf(saved) >= 0) return saved;
  return names.length > 0 ? names[0] : '';
}

/**
 * 作業対象の作品を切り替える。
 * @param {string} name 作品名
 * @return {string} 設定した作品名
 */
function setActiveWork(name) {
  var works = readWorks();
  var found = works.filter(function (work) { return work.name === name; });
  if (found.length === 0) {
    throw new Error('登録されていない作品です: ' + name);
  }
  PropertiesService.getUserProperties()
    .setProperty(ACTIVE_WORK_PROPERTY_KEY, name);
  return name;
}

/**
 * 引数で渡された作品名を解決する。
 *
 * ビューワーやメニューは作品を省略して呼べる。省略時は作業対象を使う。
 *
 * @param {?string} work 作品名。空なら作業対象
 * @return {string} 作品名
 * @private
 */
function resolveWork_(work) {
  return String(work || '') || getActiveWork();
}

/**
 * 作品の登録情報を引く。
 * @param {string} name 作品名
 * @return {?Object} 作品。未登録なら null
 * @private
 */
function findWork_(name) {
  var found = readWorks().filter(function (work) { return work.name === name; });
  return found.length > 0 ? found[0] : null;
}

// ---- Drive のフォルダ構成 ----

/**
 * データルートのフォルダを用意して返す。
 * @return {?GoogleAppsScript.Drive.Folder} フォルダ。作れなければ null
 * @private
 */
function ensureDataRootFolder_() {
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty(DATA_ROOT_PROPERTY_KEY);

  if (folderId) {
    try {
      return DriveApp.getFolderById(folderId);
    } catch (error) {
      // 消された・権限が無いなどで使えないので作り直す
    }
  }
  try {
    var folder = DriveApp.createFolder(DATA_ROOT_FOLDER_NAME);
    props.setProperty(DATA_ROOT_PROPERTY_KEY, folder.getId());
    return folder;
  } catch (error) {
    return null;
  }
}

/**
 * 親フォルダ直下の同名フォルダを返す（無ければ作る）。
 * @param {GoogleAppsScript.Drive.Folder} parent 親フォルダ
 * @param {string} name フォルダ名
 * @return {GoogleAppsScript.Drive.Folder} フォルダ
 * @private
 */
function childFolder_(parent, name) {
  var found = parent.getFoldersByName(name);
  return found.hasNext() ? found.next() : parent.createFolder(name);
}

/**
 * 作品のフォルダ一式を用意して ID を返す。
 *
 * @param {string} work 作品名
 * @return {?{workFolderId: string, sourceFolderId: string,
 *     pagesFolderId: string}} フォルダ ID。作れなければ null
 * @private
 */
function ensureWorkFolders_(work) {
  var folderName = sanitizeFolderName(work);
  if (!folderName) return null;

  var root = ensureDataRootFolder_();
  if (!root) return null;

  try {
    var workFolder = childFolder_(root, folderName);
    return {
      workFolderId: workFolder.getId(),
      sourceFolderId: childFolder_(workFolder, SOURCE_SUBFOLDER_NAME).getId(),
      pagesFolderId: childFolder_(workFolder, PAGES_SUBFOLDER_NAME).getId()
    };
  } catch (error) {
    return null;
  }
}

/**
 * ページ画像の保存先フォルダ ID を返す。
 *
 * 作品が登録済みならその ID を使い、無ければ作って登録に書き戻す。
 * 未設定だと画像が保存されず、ビューワーに漫画が表示されないまま
 * 気づけないため、設定を求めるのではなく自動で用意する。
 *
 * @param {string} work 作品名
 * @return {string} フォルダ ID。用意できなければ空文字
 * @private
 */
function ensurePagesFolder_(work) {
  var name = resolveWork_(work);
  var registered = name ? findWork_(name) : null;
  if (registered && registered.pagesFolderId) {
    try {
      DriveApp.getFolderById(registered.pagesFolderId);
      return registered.pagesFolderId;
    } catch (error) {
      // 使えないので作り直す
    }
  }

  var folders = ensureWorkFolders_(name || DATA_ROOT_FOLDER_NAME);
  if (!folders) return '';
  if (registered) updateWorkFolders_(name, folders);
  return folders.pagesFolderId;
}

/**
 * 分析対象 PDF の置き場のフォルダ ID を返す。
 * @param {string} work 作品名
 * @return {string} フォルダ ID。用意できなければ空文字
 * @private
 */
function ensureSourceFolder_(work) {
  var name = resolveWork_(work);
  // 1 回の実行の中では、確かめたフォルダを覚えておく（控え・費用・記録を書くたびに
  // works を読み、Drive に問い合わせると遅い）。GAS の大域変数は実行ごとに作り直される
  if (name && SOURCE_FOLDER_SEEN_[name]) return SOURCE_FOLDER_SEEN_[name];
  var registered = name ? findWork_(name) : null;
  if (registered && registered.sourceFolderId) {
    try {
      DriveApp.getFolderById(registered.sourceFolderId);
      if (name) SOURCE_FOLDER_SEEN_[name] = registered.sourceFolderId;
      return registered.sourceFolderId;
    } catch (error) {
      // 使えないので作り直す
    }
  }

  var folders = ensureWorkFolders_(name || DATA_ROOT_FOLDER_NAME);
  if (!folders) return '';
  if (registered) updateWorkFolders_(name, folders);
  return folders.sourceFolderId;
}

/** ensureSourceFolder_ が、この実行の中で確かめた作品ごとのフォルダ ID。 @private */
var SOURCE_FOLDER_SEEN_ = {};

/**
 * 作品のフォルダ ID を登録に書き戻す。
 * @param {string} name 作品名
 * @param {{sourceFolderId: string, pagesFolderId: string}} folders フォルダ ID
 * @private
 */
function updateWorkFolders_(name, folders) {
  var sheet = ensureWorksSheet_();
  var rows = sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), 1)
    .getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() !== name) continue;
    sheet.getRange(i + 2, WORKS_COL.SOURCE_FOLDER, 1, 2)
      .setValues([[folders.sourceFolderId, folders.pagesFolderId]]);
    return;
  }
}

/**
 * 作品の元データフォルダにある PDF を一覧する。
 *
 * 利用者が Drive の URL を貼らずに済むようにするための入口。
 *
 * @param {string} work 作品名
 * @return {Array<{id: string, name: string}>} PDF の一覧（名前順）
 */
function listSourcePdfs(work) {
  var folderId = ensureSourceFolder_(work);
  if (!folderId) return [];

  var files = DriveApp.getFolderById(folderId).getFilesByType(MimeType.PDF);
  var list = [];
  while (files.hasNext()) {
    var file = files.next();
    list.push({ id: file.getId(), name: file.getName() });
  }
  list.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  return list;
}

// ---- メニュー: 作品の追加・切り替え・削除 ----

/**
 * メニュー「分析対象を追加」。
 *
 * 作品名を受け取り、Drive にフォルダ一式を作って `works` に登録する。
 * 登録後、PDF の置き場所を案内する。
 */
function addWork() {
  var ui = SpreadsheetApp.getUi();
  var response = ui.prompt(
    '分析対象を追加',
    '作品名を入力してください（例: ブラックジャックによろしく）',
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;

  var name = response.getResponseText().trim();
  if (!name) throw new Error('作品名を入力してください');
  if (!sanitizeFolderName(name)) {
    throw new Error('この作品名ではフォルダを作れません: ' + name);
  }
  if (findWork_(name)) {
    ui.alert('すでに登録されています: ' + name);
    return;
  }

  var registered = registerWork_(name, '');
  var folders = registered.folders;
  var sharedWith = registered.sharedWith;

  // 作品ごとにシートを分ける前のデータ（panels / pages / chapters /
  // _characters）が残っていれば、この作品のものとして引き取る
  var legacyRows = legacyRowsToClaim_();
  if (legacyRows > 0) {
    var claim = ui.alert(
      '既存のデータがあります',
      '作品ごとに分ける前のデータが ' + legacyRows + ' 行あります（' +
      legacyKindsRemaining_().join(', ') + '）。\n' +
      'これを「' + name + '」のデータとして引き取りますか？\n\n' +
      '作品名が書かれている行は、その作品のシートへ移します。',
      ui.ButtonSet.YES_NO
    );
    if (claim === ui.Button.YES) migrateToPerWorkSheets_();
  }

  // この作品のシートを用意する
  setupPanelsSheet_(panelsSheetFor_(name));
  setupPagesSheet_(pagesSheetFor_(name));
  chaptersSheetFor_(name);
  charactersSheetFor_(name);

  ui.alert(
    '追加しました: ' + name,
    '分析する PDF を次のフォルダに入れてください。\n\n' +
    'https://drive.google.com/drive/folders/' + folders.sourceFolderId + '\n\n' +
    'ページ画像はこちらに保存されます。\n' +
    'https://drive.google.com/drive/folders/' + folders.pagesFolderId + '\n\n' +
    (sharedWith
      ? 'このフォルダは解析用アカウント（' + sharedWith + '）と共有しました。\n'
      : '【注意】解析用アカウントとの共有ができませんでした。検出時に\n' +
        'Drive の読み取りで失敗する場合は、上のフォルダを手動で共有してください。\n') +
    '\n入れたらメニュー「コマ検出を実行」を選んでください。',
    ui.ButtonSet.OK
  );
}

/**
 * 作品を登録する（Drive のフォルダ一式・API との共有・works の行）。
 *
 * 漫画の「追加」と小説の「追加」で共有する。登録した作品を作業対象にする。
 *
 * @param {string} name 作品名（確かめ済み）
 * @param {string} kind 種別（漫画は空のまま。今の作品と同じ扱い）
 * @return {{folders: {sourceFolderId: string, pagesFolderId: string},
 *     sharedWith: ?string}} 作ったフォルダと、共有した相手
 * @private
 */
function registerWork_(name, kind) {
  var folders = ensureWorkFolders_(name);
  if (!folders) {
    throw new Error('Drive にフォルダを作れませんでした。権限を確認してください');
  }
  // API（サービスアカウント）が元データを読めるようにフォルダを共有する。
  // 共有し忘れると Drive が 404 を返し、原因の分からない失敗になる
  var sharedWith = shareFolderWithApi_(folders.sourceFolderId);

  var sheet = ensureWorksSheet_();
  var row = firstEmptyWorkRow_(sheet);
  var values = new Array(WORKS_HEADERS.length).fill('');
  values[WORKS_COL.NAME - 1] = name;
  values[WORKS_COL.ADDED_AT - 1] =
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  values[WORKS_COL.SUFFIX - 1] = workSheetSuffix(name, usedSheetSuffixes_());
  values[WORKS_COL.SOURCE_FOLDER - 1] = folders.sourceFolderId;
  values[WORKS_COL.PAGES_FOLDER - 1] = folders.pagesFolderId;
  values[WORKS_COL.KIND - 1] = kind;
  sheet.getRange(row, 1, 1, WORKS_HEADERS.length).setValues([values]);

  setActiveWork(name);
  resetWorkSuffixCache_();
  return { folders: folders, sharedWith: sharedWith };
}

/**
 * `works` シートの書き込み先の行を返す。
 *
 * 見出しの直後に空行が1行ある（固定行の制約で消せない）ので、
 * そこが空ならそれを使う。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet works シート
 * @return {number} 行番号
 * @private
 */
function firstEmptyWorkRow_(sheet) {
  if (sheet.getLastRow() < 2) return 2;
  var names = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < names.length; i++) {
    if (String(names[i][0] || '').trim() === '') return i + 2;
  }
  return sheet.getLastRow() + 1;
}

/**
 * メニュー「分析対象を切り替える」。
 */
function switchWork() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var works = readWorks();
  if (works.length === 0) {
    ui.alert('登録された作品がありません。「分析対象を追加」から登録してください');
    return;
  }

  var names = works.map(function (work) { return work.name; });
  var response = ui.prompt(
    '分析対象を切り替える',
    '現在: ' + (getActiveWork() || '未設定') + '\n\n' +
    '切り替える作品名を入力してください。\n\n登録済み:\n・' + names.join('\n・'),
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;

  var name = setActiveWork(response.getResponseText().trim());
  SpreadsheetApp.getActiveSpreadsheet().toast(
    name + ' に切り替えました。ビューワーは開き直してください。', '分析対象', 10
  );
}

/**
 * メニュー「分析対象を削除」。
 *
 * その作品の panels / pages / chapters の行と登録を消す。
 * Drive のフォルダは消さない（元データを失うと復旧できないため）。
 */
function deleteWork() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var works = readWorks();
  if (works.length === 0) {
    ui.alert('登録された作品がありません');
    return;
  }

  var names = works.map(function (work) { return work.name; });
  var response = ui.prompt(
    '分析対象を削除',
    '削除する作品名を入力してください。\n\n登録済み:\n・' + names.join('\n・'),
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;

  var name = response.getResponseText().trim();
  if (!findWork_(name)) {
    ui.alert('登録されていない作品です: ' + name);
    return;
  }

  var rowLabels = describeWorkRows_(countWorkRows_(name), isNovelWork(findWork_(name)));
  var answer = ui.alert(
    '削除してよいですか',
    name + ' のデータを削除します。\n\n' +
    rowLabels.map(function (row) {
      return '・' + row.label + ': ' + row.count + ' 行\n';
    }).join('') + '\n' +
    'Drive のフォルダとファイルは消しません（元データを失わないため）。\n' +
    'この操作は取り消せません。',
    ui.ButtonSet.OK_CANCEL
  );
  if (answer !== ui.Button.OK) return;

  removeWorkRows_(name);
  removeWorkRegistration_(name);
  resetWorkSuffixCache_();
  PropertiesService.getUserProperties().deleteProperty(ACTIVE_WORK_PROPERTY_KEY);
  clearViewerCache();

  SpreadsheetApp.getActiveSpreadsheet().toast(
    name + ' を削除しました（' + rowLabels[0].label + ' ' + rowLabels[0].count + ' 行）。' +
    'Drive のフォルダは残しています。', '分析対象', 20
  );
}

/**
 * 作品のシートの行数を数える。
 * @param {string} name 作品名
 * @return {{panels: number, pages: number, chapters: number,
 *     paragraphs: number}} 行数
 * @private
 */
function countWorkRows_(name) {
  return {
    panels: workSheetRowCount_('panels', name),
    pages: workSheetRowCount_('pages', name),
    chapters: workSheetRowCount_('chapters', name),
    paragraphs: workSheetRowCount_('paragraphs', name)
  };
}

/**
 * 削除の確認に出す行数を、作品の種類に合わせて選ぶ。
 *
 * 漫画はコマ・ページ・話構成、小説は段落を出す。種類に合わない行も、
 * 残っていれば一緒に消えるので出す（黙って消さない）。
 *
 * @param {{panels: number, pages: number, chapters: number,
 *     paragraphs: number}} counts countWorkRows_ の結果
 * @param {boolean} novel 小説の作品か
 * @return {Array<{label: string, count: number}>} 出す行数（主なものが先頭）
 * @private
 */
function describeWorkRows_(counts, novel) {
  var manga = [
    { label: 'コマ', count: counts.panels },
    { label: 'ページ', count: counts.pages },
    { label: '話構成', count: counts.chapters }
  ];
  var paragraphs = [{ label: '段落', count: counts.paragraphs }];
  var others = (novel ? manga : paragraphs)
    .filter(function (row) { return row.count > 0; });
  return (novel ? paragraphs : manga).concat(others);
}

/**
 * 作品のあるシートのデータ行数を返す。
 *
 * シートが無ければ 0。作るためだけにシートを増やさない。
 *
 * @param {string} kind シートの種類
 * @param {string} name 作品名
 * @return {number} 行数
 * @private
 */
function workSheetRowCount_(kind, name) {
  var sheet = existingWorkSheet_(kind, name);
  if (!sheet) return 0;
  return Math.max(sheet.getLastRow() - 1, 0);
}

/**
 * 作品のシートを丸ごと消す。
 *
 * 行を消すのではなくシートを消す。作品ごとにシートが分かれているので、
 * 残しても空のタブが増えるだけで意味がない。
 *
 * @param {string} name 作品名
 * @private
 */
function removeWorkRows_(name) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  WORK_SHEET_KINDS.forEach(function (kind) {
    var sheet = existingWorkSheet_(kind, name);
    if (sheet) spreadsheet.deleteSheet(sheet);
  });
}

/**
 * `works` シートから作品の行を消す。
 * @param {string} name 作品名
 * @private
 */
function removeWorkRegistration_(name) {
  var sheet = ensureWorksSheet_();
  if (sheet.getLastRow() < 2) return;

  var names = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  for (var i = names.length - 1; i >= 0; i--) {
    if (String(names[i][0] || '').trim() !== name) continue;
    if (sheet.getLastRow() <= 2) {
      sheet.getRange(2, 1, 1, WORKS_HEADERS.length).clearContent();
    } else {
      sheet.deleteRow(i + 2);
    }
  }
}

/**
 * 検出フォームの初期表示用に、作品の選択肢を返す。
 * @return {{works: string[], activeWork: string}} 作品一覧と作業対象
 */
function getWorkChoices() {
  return {
    works: readWorks().map(function (work) { return work.name; }),
    activeWork: getActiveWork()
  };
}

/**
 * 作品のフォルダを API のサービスアカウントに共有する。
 *
 * サービスアカウントは PDF を Drive から読む。共有されていないと Drive が
 * 404 を返し、利用者には原因の分からないエラーだけが出る。フォルダごと
 * 共有しておけば、あとから入れた PDF も読める。
 *
 * @param {string} folderId 共有するフォルダの ID
 * @return {string} 共有したメールアドレス。できなければ空文字
 * @private
 */
function shareFolderWithApi_(folderId) {
  var email = getServiceAccountEmail_();
  if (!email || !folderId) return '';
  try {
    DriveApp.getFolderById(folderId).addViewer(email);
    return email;
  } catch (error) {
    // 既に共有済み・権限不足などで失敗しても処理は続ける
    return '';
  }
}

/**
 * 作品の元データフォルダが API から読める状態か確かめ、必要なら共有する。
 *
 * 検出の開始前に呼ぶ。ここで直せば、途中で 404 になって止まるのを防げる。
 *
 * @param {string} work 作品名
 * @return {string} 共有先のメールアドレス。分からなければ空文字
 */
function ensureApiCanReadSources(work) {
  var folderId = ensureSourceFolder_(work);
  if (!folderId) return '';
  return shareFolderWithApi_(folderId);
}

/**
 * PDF 1件を API のサービスアカウントに共有する。
 *
 * フォルダを共有すれば中のファイルにも権限は及ぶが、URL で直接指定された
 * ファイルはフォルダの外にあることもある。検出の直前に個別にも共有して、
 * Drive の 404 で止まらないようにする。
 *
 * @param {string} fileId Drive のファイル ID
 * @return {boolean} 共有できたか
 * @private
 */
function shareFileWithApi_(fileId) {
  var email = getServiceAccountEmail_();
  if (!email || !fileId) return false;
  try {
    DriveApp.getFileById(fileId).addViewer(email);
    return true;
  } catch (error) {
    // 既に共有済み・自分がオーナーでないなどで失敗しても処理は続ける
    return false;
  }
}

/**
 * 検出対象の PDF が API から読める状態にする。
 * @param {Array<{fileId: string}>} queue 検出するファイル
 */
function shareSourcesWithApi(queue) {
  (queue || []).forEach(function (item) { shareFileWithApi_(item.fileId); });
}
