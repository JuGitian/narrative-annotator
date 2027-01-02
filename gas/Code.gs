/**
 * カスタムメニューとダイアログ起動。
 */

// ビューワーの既定サイズ。実際の上限はブラウザのウィンドウサイズで、
// これを超える指定は Google 側で切り詰められる
var VIEWER_DEFAULT_WIDTH = 1600;
var VIEWER_DEFAULT_HEIGHT = 1000;

// ユーザーが変えたサイズの保存先（利用者ごとに覚える）
var VIEWER_SIZE_PROPERTY_KEY = 'VIEWER_SIZE';

/**
 * スプレッドシートを開いたときにカスタムメニューを追加する。
 */
function onOpen() {
  var ui = SpreadsheetApp.getUi();

  // 分析対象の出し入れは、作品を増やすときにしか使わない
  var works = ui.createMenu('分析対象')
    .addItem('追加', 'addWork')
    .addItem('切り替える', 'switchWork')
    .addItem('削除', 'deleteWork');

  // 取り消せない操作と、初回・頒布時にしか使わない操作をまとめる。
  // 日々の分析で触る項目と混ざっていると誤操作を招く
  var novel = ui.createMenu('小説')
    .addItem('分析対象を追加（小説）', 'addNovelWork')
    .addItem('小説を取り込む（TXT・EPUB・PDF・画像）', 'ingestNovel')
    .addItem('AIで物語構造を分析（小説）', 'runTextAnnotation')
    .addItem('段落のビューワーを開く', 'openNovelViewer')
    .addItem('AI と人の値を比べる', 'compareAiWithSheet');

  // 背景史分析（JUL-650）。画面・検査・書き出しは、この下に足していく
  var background = ui.createMenu('背景史')
    .addItem('背景史を付ける画面を開く', 'openBackgroundEditor')
    .addItem('従来データを取り込む', 'importLegacyBackground')
    .addItem('検査する（語彙外・通し番号・主体）', 'checkBackground')
    .addItem('AI で下書きする（費用の見込みを確かめてから）', 'draftBackgroundWithAi')
    .addItem('AI の精度を測る（開発と確認の枠を使う）', 'measureBackgroundAiAccuracy')
    .addItem('BHG へ書き出す（作業対象の作品）', 'exportBackgroundToBhg');
  // AI の下書きを確かめる画面は、書いてよい控えのスプレッドシートでだけ出す（頒布用・元のシートでは使わない）
  if (isReviewCopyName(SpreadsheetApp.getActiveSpreadsheet().getName())) {
    background.addItem('AI の下書きを確かめる（控えのシート）', 'openBgReview');
  }

  var admin = ui.createMenu('管理')
    .addItem('初期セットアップ', 'setupSheets')
    .addItem('人手修正を破棄（AI検出値に戻す）', 'revertManualBboxes')
    .addItem('データを全消去', 'resetAllData')
    .addItem('頒布用に初期化', 'prepareForDistribution');

  var menu = ui.createMenu('コマ注釈');
  // 移行前は、移行の項目を先頭に出す（「管理」の奥まで探さずに済むように）。
  // 移行が済めば消え、初期セットアップは「管理」の下にだけ残る
  if (legacyKindsRemaining_().length > 0) {
    menu.addItem('★ 最初にこれを押す（移行・1回だけ）', 'setupSheets')
      .addSeparator();
  }
  menu
    .addItem('ビューワーを開く', 'openViewer')
    // 承認者が手順書の読むだけの確認をまとめて行う（ApproverCheck.gs）
    .addItem('承認者の確認（読むだけ）', 'checkForApprover')
    .addSeparator()
    .addSubMenu(works)
    .addSeparator()
    .addItem('コマ検出を実行', 'runDetectionBatch')
    .addItem('AIで物語構造を分析', 'runAnnotation')
    .addItem('ページ画像を取り込む', 'importPageImages')
    .addSubMenu(novel)
    .addSubMenu(background)
    .addItem('実行中の処理を中止', 'cancelAllProcesses')
    .addSeparator()
    .addItem('処理の状況を確認', 'showDetectionStatus')
    .addItem('データの状況を確認', 'showDataDiagnosis')
    .addItem('伝播の影響を調べる（読むだけ）', 'checkPropagationDamage')
    .addItem('伝播の影響を戻す: 版と比べる（読むだけ）', 'comparePropagationRestore')
    .addItem('伝播の影響を戻す: 書き戻す（承認の後）', 'restorePropagationValues')
    .addSeparator()
    .addItem('シーン値を伝播', 'propagateSceneValues')
    .addItem('データを整える', 'tidyData')
    .addSeparator()
    .addItem('評価セット: 正解の入力シートを作る', 'createGoldEntrySheet')
    .addItem('AI と人の値を比べる', 'compareAiWithSheet')
    .addSeparator()
    .addSubMenu(admin)
    .addSeparator()
    .addItem('このツールについて（ライセンス・ソース）', 'showAbout')
    .addToUi();
}

/**
 * コマビューワーをモードレスダイアログで開く。
 * 前回ユーザーが変えたサイズがあればそれを使う。
 * テンプレート評価で共有ロジック（editgeom / quality）を埋め込む。
 */
function openViewer() {
  if (stopIfNotMigrated_()) return;
  var size = getViewerSize();
  var html = HtmlService.createTemplateFromFile('viewer')
    .evaluate()
    .setWidth(size.width)
    .setHeight(size.height);
  SpreadsheetApp.getUi().showModelessDialog(html, 'コマビューワー');
}

/**
 * テンプレートから他の HTML ファイルの中身を埋め込む。
 * viewer.html 内の <?!= include('editgeom'); ?> から使う。
 * @param {string} filename 拡張子なしのファイル名
 * @return {string} ファイルの中身
 */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * ビューワーを指定サイズで開き直す。
 *
 * google.script.host.setWidth/setHeight はモードレスダイアログでは
 * 効かないことがあるため、確実にサイズを変える手段として用意する。
 *
 * @param {number} width 幅 px
 * @param {number} height 高さ px
 */
function reopenViewerAt(width, height) {
  saveViewerSize(width, height);
  openViewer();
}

/**
 * 保存されたビューワーのサイズを返す。
 * @return {{width: number, height: number}} サイズ
 */
function getViewerSize() {
  var raw = PropertiesService.getUserProperties().getProperty(VIEWER_SIZE_PROPERTY_KEY);
  if (raw) {
    try {
      var saved = JSON.parse(raw);
      if (saved.width > 0 && saved.height > 0) return saved;
    } catch (error) {
      // 壊れた値は無視して既定サイズを使う
    }
  }
  return { width: VIEWER_DEFAULT_WIDTH, height: VIEWER_DEFAULT_HEIGHT };
}

/**
 * ビューワーのサイズを保存する（次回以降の既定になる）。
 *
 * ダイアログ自身のリサイズは google.script.host.setWidth/setHeight が
 * 行うため、ここでは記憶だけを担う。
 *
 * @param {number} width 幅 px
 * @param {number} height 高さ px
 */
function saveViewerSize(width, height) {
  var size = {
    width: Math.min(Math.max(Math.round(width), 600), 3000),
    height: Math.min(Math.max(Math.round(height), 400), 2000)
  };
  PropertiesService.getUserProperties()
    .setProperty(VIEWER_SIZE_PROPERTY_KEY, JSON.stringify(size));
  return size;
}
