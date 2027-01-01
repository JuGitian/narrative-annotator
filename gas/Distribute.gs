/**
 * 頒布用コピーの初期化。
 *
 * 開発用と頒布用でスプレッドシートを分ける運用のための後片付け。
 * 開発を続けながら第三者に使わせると、列構成の変更や `clasp push` が
 * 利用者の作業と競合する。そこで開発用は配布者だけが触り、コピーを
 * 頒布用として渡す。
 *
 * コピーには配布者のデータと、配布者の Drive を指すフォルダ ID が
 * 残っている。**フォルダ ID が残ったままだと、頒布用で取り込んだ画像が
 * 配布者の Drive に書かれる。** ここでまとめて消す。
 *
 * Script Properties はスプレッドシートをコピーしても引き継がれないため、
 * API_URL / API_KEY はコピー側で設定し直す必要がある（この処理では消さない）。
 */

/**
 * 頒布用に引き継いではいけない Script Properties のキー。
 * @return {string[]} キー
 * @private
 */
function distributionClearedScriptKeys_() {
  return [
    DATA_ROOT_PROPERTY_KEY,   // 配布者の Drive を指している
    'PAGES_FOLDER_ID',        // 同上（作品ごとの保存先を使う前の名残）
    'PDF_FILE_ID',            // 配布者が検出した PDF
    VOLUME_FILES_KEY,         // 巻ごとの PDF の記録
    PROGRESS_PROPERTY_KEY,    // 途中の処理の進捗
    ANNOTATE_PROGRESS_KEY,
    'API_SERVICE_ACCOUNT'     // API から引き直せる
  ];
}

/**
 * 利用者ごとの設定のキー。コピー元の配布者の値を残さない。
 * @return {string[]} キー
 * @private
 */
function distributionClearedUserKeys_() {
  return [ACTIVE_WORK_PROPERTY_KEY, VIEWER_SIZE_PROPERTY_KEY];
}

/**
 * メニュー「頒布用に初期化」。
 *
 * コピーしたスプレッドシートで1回だけ実行する。渡し方を2つから選ぶ。
 *
 * - **データも渡す**: 検出済みのコマをそのまま残す。受け取った人はすぐに
 *   注釈を始められる。画像は保存済みのファイル ID で引くので、画像
 *   フォルダを閲覧者として共有しておけば表示される
 * - **空にする**: 受け取った人が自分の作品を取り込む
 *
 * どちらの場合も、配布者の Drive を指すフォルダ ID は消す。残したままだと
 * 頒布用で新しく取り込んだ画像が配布者の Drive に書かれてしまう。
 *
 * API_URL / API_KEY は残す（コピーでは引き継がれないので、先に設定して
 * おくこと）。
 */
function prepareForDistribution() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();

  var counts = {
    panels: collectWorkSheetRows_('panels', PANELS_COLUMN_COUNT).length,
    pages: collectWorkSheetRows_('pages', PAGES_COLUMN_COUNT).length,
    works: readWorks().length
  };

  var choice = ui.alert(
    '頒布用に初期化',
    'このスプレッドシートを、他の人に渡せる状態にします。\n' +
    '現在: コマ ' + counts.panels + '行 / ページ ' + counts.pages + '行 / ' +
    '分析対象 ' + counts.works + '件\n\n' +
    '【はい】検出済みのデータも渡す\n' +
    '  コマと注釈を残します。受け取った人はすぐ注釈を始められます。\n' +
    '  画像フォルダを「閲覧者」で共有しておいてください。\n\n' +
    '【いいえ】空にして渡す\n' +
    '  受け取った人が自分の作品を取り込みます。\n\n' +
    'どちらも Drive の保存先の記録は消します（新しく作り直されます）。\n' +
    '※ 開発用のスプレッドシートで実行しないでください。',
    ui.ButtonSet.YES_NO_CANCEL
  );
  if (choice === ui.Button.CANCEL) return;

  var keepData = choice === ui.Button.YES;
  if (!keepData) {
    // 作品ごとのシートはタブごと消す。受け取った人が作品を登録すると
    // その作品のシートが作られる
    deleteAllWorkSheets_();
    var worksSheet = spreadsheet.getSheetByName(WORKS_SHEET_NAME);
    if (worksSheet) deleteDataRows_(worksSheet);
    resetWorkSuffixCache_();
  } else {
    // 作品の登録は残すが、フォルダ ID は配布者の Drive を指しているので消す。
    // 次に取り込むときに、使う人の Drive へ作り直される
    clearWorkFolderIds_();
    // 評価セットの正解は研究室の資産なので、データを渡す場合も配らない
    deleteWorkSheetsOfKind_('_gold');
    // AI と人の値の比較は研究室の分析の記録なので、データを渡す場合も配らない
    deleteWorkSheetsOfKind_('_ai_compare');
    // 小説の段落のシートは本文の冒頭を含むので、データを渡す場合も配らない
    deleteWorkSheetsOfKind_('paragraphs');
    // 背景史の分析は研究室の分析データなので、データを渡す場合も配らない（語彙のシートは配る）
    BACKGROUND_SHEET_KINDS.concat(['_bg_check', '_bg_ai']).forEach(function (kind) { deleteWorkSheetsOfKind_(kind); });
  }

  var scriptProps = PropertiesService.getScriptProperties();
  distributionClearedScriptKeys_().forEach(function (key) {
    scriptProps.deleteProperty(key);
  });
  var userProps = PropertiesService.getUserProperties();
  distributionClearedUserKeys_().forEach(function (key) {
    userProps.deleteProperty(key);
  });
  removeResumeTriggers_();
  // 小説の取り込みの途中の記録は、配布者の Drive のファイルを指すので消す
  PropertiesService.getDocumentProperties().deleteProperty(NOVEL_INGEST_PROGRESS_KEY);
  // 小説の自動の続きの予約と最後の結果も、配布者の作品を指すので消す
  clearAllNovelResumes_();
  PropertiesService.getDocumentProperties().deleteProperty(NOVEL_LAST_RESULT_KEY);
  clearViewerCache();

  var hasApi = Boolean(scriptProps.getProperty('API_URL')) &&
    Boolean(scriptProps.getProperty('API_KEY'));
  ui.alert(
    '初期化しました',
    (keepData
      ? 'コマ ' + counts.panels + '行を残しました。\n\n' +
        '【必ず実施】画像フォルダを受け取る人に「閲覧者」で共有して\n' +
        'ください。共有しないと漫画が表示されません。\n' +
        'フォルダは「データの状況を確認」で開けます。\n\n'
      : 'データを空にしました。\n\n') +
    (hasApi
      ? 'API の設定は入っています。そのまま渡せます。'
      : '【未設定】API_URL と API_KEY がありません。\n' +
        'コピーでは引き継がれないため、拡張機能 → Apps Script →\n' +
        'プロジェクトの設定 → スクリプト プロパティ で設定してください。'),
    ui.ButtonSet.OK
  );
}

/**
 * works シートのフォルダ ID だけを消す（作品名は残す）。
 *
 * 配布者の Drive を指す ID を残すと、頒布用で取り込んだ画像が配布者の
 * Drive に書かれてしまう。
 *
 * @private
 */
function clearWorkFolderIds_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKS_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return;

  var rowCount = sheet.getLastRow() - 1;
  sheet.getRange(2, WORKS_COL.SOURCE_FOLDER, rowCount, 2)
    .setValues(new Array(rowCount).fill(['', '']));
}

