/**
 * メニュー「データを整える」。
 *
 * 取り込みをやり直すと、シートには4種類の乱れが同時に生まれる。
 *
 *   ・同じページが二重に入った行（GAS が待ちきれず再試行した分）
 *   ・空行（チェックボックスだけが入った行の下から検出が始まる）
 *   ・読む順になっていない並び（検出は末尾に追記する）
 *   ・取り込み順のコマ番号
 *   ・Drive に溜まった同名のページ画像
 *
 * どれも原因は同じで、利用者から見れば区別する意味がない。以前は別々の
 * メニューに分かれていたが、どれを使えばよいか判断できず、順番を誤ると
 * 直らなかった（並べ替えたあとでは二重取込を見分けられない）。1つの
 * 操作にまとめ、正しい順で通す。
 */

/**
 * メニュー「データを整える」。
 */
function tidyData() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  // 小説にはコマもページも無い。調べるだけで空のシートができるので、先に止める
  if (isNovelWork(findWork_(getActiveWork()))) {
    ui.alert('「' + getActiveWork() + '」は小説の作品です。\n' +
      '「データを整える」は漫画の作品だけで使います。\n' +
      '漫画を整えるときは「分析対象」→「切り替える」で選んでください。');
    return;
  }
  // 途中の処理は、行の位置で書く（コマ検出は末尾に足す）。整えると、その値が戻ったり行が消えたりする
  if (getDetectProgress() || getAnnotateProgress() || currentNovelRun_()) {
    ui.alert('処理の途中なので、整えません',
      'コマ検出か AI分析が途中です（自動の再開の待ちを含む）。終わってから選ぶか、' +
      '「実行中の処理を中止」で止めてから選んでください。', ui.ButtonSet.OK);
    return;
  }
  var plan = surveyTidy_();
  if (!plan) {
    ui.alert('シートがありません。先に「初期セットアップ」を実行してください');
    return;
  }

  var lines = describeTidyPlan(plan);
  if (lines.length === 0) {
    ui.alert('整える必要はありません',
      '二重取込も空行も無く、読む順に並び、コマ番号も通っています。',
      ui.ButtonSet.OK);
    return;
  }

  var answer = ui.alert(
    'データを整える',
    '次の内容を直します。\n\n・' + lines.join('\n・') + '\n\n' +
    'アノテーションは行ごと移動するので失われません。\n' +
    '手作業で並べ替えていた場合はその順序が失われます。\n' +
    'ページ画像はゴミ箱へ移すので元に戻せます。',
    ui.ButtonSet.OK_CANCEL
  );
  if (answer !== ui.Button.OK) return;

  // 画面を開いている間に書かれた値を戻さないよう、読み直した行で整える
  var fresh = surveyTidy_();
  if (!fresh || describeTidyPlan(fresh).join('\n') !== lines.join('\n')) {
    ui.alert('シートが変わりました',
      '画面を開いている間に、コマのシートが変わりました。もう一度「データを整える」を選んでください。',
      ui.ButtonSet.OK);
    return;
  }
  var done = applyTidy_(fresh);
  clearViewerCache();
  SpreadsheetApp.getActiveSpreadsheet().toast(
    'panels ' + done.panels + '行に整理 / pages ' + done.pagesRemoved + '行を削除' +
    (done.imagesTrashed > 0 ? ' / 画像 ' + done.imagesTrashed + 'ファイルをゴミ箱へ' : ''),
    'データを整える', 20
  );
}

/**
 * 直すべきものを全て調べる（シートは書き換えない）。
 *
 * 二重取込は「同じキーが離れて再び現れる」ことで見分けるため、必ず
 * 並べ替える前の順序で調べる。先に並べ替えると同じページの行が隣り
 * 合ってしまい、二重に入った分を見分けられなくなる。
 *
 * @return {?Object} 調査結果。シートが無ければ null
 * @private
 */
function surveyTidy_() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var panelsSheet = panelsSheetFor_(null);
  var pagesSheet = pagesSheetFor_(null);
  if (!panelsSheet || !pagesSheet) return null;

  var duplicatePanels = findDuplicateRows_(
    panelsSheet, PANELS_COLUMN_COUNT, function (row) {
      return pageKey(row[PANELS_COL.WORK - 1], row[PANELS_COL.VOLUME - 1],
        row[PANELS_COL.PAGE - 1]);
    }, function (row) {
      // 人が描き足したコマ（bbox_ai が空）はシートの末尾に付くので、
      // 離れて現れても二重取込ではない
      return String(row[PANELS_COL.PANEL_ID - 1] || '') !== '' &&
        String(row[PANELS_COL.BBOX_AI - 1] || '') === '';
    });
  var duplicatePages = findDuplicateRows_(
    pagesSheet, PAGES_COLUMN_COUNT, function (row) {
      // 巻をまたぐとページ番号が重なるので、巻も込みで判定する
      return pageKey(row[PAGES_COL.WORK - 1], row[PAGES_COL.VOLUME - 1],
        row[PAGES_COL.PAGE - 1]);
    });

  var isDuplicate = {};
  duplicatePanels.forEach(function (rowNumber) { isDuplicate[rowNumber] = true; });
  var remaining = readPanelRows_(panelsSheet).filter(function (row, index) {
    return !isDuplicate[index + 2];
  });

  var ordered = compactPanelRows(remaining);
  var komaNumbers = assignKomaNumbers(ordered);
  var images = surveyDuplicateImages_();

  return {
    panelsSheet: panelsSheet,
    pagesSheet: pagesSheet,
    duplicatePanels: duplicatePanels,
    duplicatePages: duplicatePages,
    blankRows: remaining.length - ordered.length,
    reordered: panelIdSequence_(remaining) !== panelIdSequence_(ordered),
    renumbered: ordered.some(function (row, index) {
      return String(row.koma) !== String(komaNumbers[index]);
    }),
    ordered: ordered,
    komaNumbers: komaNumbers,
    duplicateImages: images.trashIds,
    imageFiles: images.files
  };
}

/**
 * 調べた内容をシートと Drive に反映する。
 *
 * panels は行を消さずに「残すべき行だけで書き直す」。二重取込・空行・
 * 並べ替え・コマ番号の振り直しが1回の書き込みで済む。
 *
 * @param {Object} plan surveyTidy_ の結果
 * @return {{panels: number, pagesRemoved: number, imagesTrashed: number}} 実績
 * @private
 */
function applyTidy_(plan) {
  plan.ordered.forEach(function (row, index) {
    row.values[PANELS_COL.KOMA - 1] = plan.komaNumbers[index];
  });
  rewritePanelRows_(plan.panelsSheet, plan.ordered);
  deleteRowsAt_(plan.pagesSheet, plan.duplicatePages);

  return {
    panels: plan.ordered.length,
    pagesRemoved: plan.duplicatePages.length,
    imagesTrashed: trashImageFiles_(plan.imageFiles, plan.duplicateImages)
  };
}

/**
 * panels のデータ行を、整理に使う形で読む。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet panels シート
 * @return {Array<Object>} 行
 * @private
 */
function readPanelRows_(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  // 作品の列が空の行も、作品ごとのシートにある以上はその作品のコマ
  var activeWork = getActiveWork();
  return sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues()
    .map(function (row) {
      return {
        values: row,
        panelId: String(row[PANELS_COL.PANEL_ID - 1] || ''),
        work: String(row[PANELS_COL.WORK - 1] || '') || activeWork,
        volume: String(row[PANELS_COL.VOLUME - 1] || ''),
        page: Number(row[PANELS_COL.PAGE - 1]) || 0,
        koma: Number(row[PANELS_COL.KOMA - 1]) || 0,
        order: Number(row[PANELS_COL.ORDER - 1]) || 0,
        deleted: row[PANELS_COL.DELETED - 1] === true
      };
    });
}

/**
 * 並びが変わったかを比べるための文字列を作る。
 * @param {Array<{panelId: string}>} rows 行
 * @return {string} panel_id を並べたもの
 * @private
 */
function panelIdSequence_(rows) {
  return rows.map(function (row) { return row.panelId; }).join(',');
}
