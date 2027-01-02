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
  if (tidyBlockedByRun_()) {
    alertTidyBlockedByRun_(ui);
    return;
  }
  // 確認の間に作業対象が切り替わっても、始めた作品のシートだけを整える
  var workName = getActiveWork();
  var plan = surveyTidy_(workName);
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

  if (getActiveWork() !== workName) {
    ui.alert('作業対象の作品が変わりました',
      '確認の画面を開いている間に、作業対象の作品が「' + workName + '」から変わりました。整えていません。\n' +
      '整える作品を選び直してから、もう一度「データを整える」を選んでください。', ui.ButtonSet.OK);
    return;
  }
  // 画面を開いている間に書かれた値を戻さないよう、ロックの中で読み直した行で整える。
  // 読み直しから書き戻しまでの間に、ビューワーの保存などが割り込まないようにする
  var outcome = withNovelEditLock_(function () {
    if (tidyBlockedByRun_()) return { blocked: true };
    var fresh = surveyTidy_(workName);
    if (!fresh || describeTidyPlan(fresh).join('\n') !== lines.join('\n')) return { changed: true };
    return { done: applyTidy_(fresh) };
  });
  if (outcome.blocked) {
    alertTidyBlockedByRun_(ui);
    return;
  }
  if (outcome.changed) {
    ui.alert('シートが変わりました',
      '画面を開いている間に、コマのシートが変わりました。もう一度「データを整える」を選んでください。',
      ui.ButtonSet.OK);
    return;
  }
  var done = outcome.done;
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
function surveyTidy_(workName) {
  var panelsSheet = panelsSheetFor_(workName);
  var pagesSheet = pagesSheetFor_(workName);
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

  var adjacent = markAdjacentDuplicateRows_(remaining);
  var ordered = compactPanelRows(remaining);
  var komaNumbers = assignKomaNumbers(ordered);
  var images = surveyDuplicateImages_(workName);

  return {
    panelsSheet: panelsSheet,
    pagesSheet: pagesSheet,
    duplicatePanels: duplicatePanels,
    duplicatePages: duplicatePages,
    adjacentDuplicates: adjacent,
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

/** コマ検出・AI分析・小説の処理の途中（自動の再開の待ちを含む）か。 @private */
function tidyBlockedByRun_() {
  return Boolean(getDetectProgress() || getAnnotateProgress() || currentNovelRun_());
}

/** 処理の途中なので整えないことを知らせる。 @private */
function alertTidyBlockedByRun_(ui) {
  ui.alert('処理の途中なので、整えません',
    'コマ検出か AI分析が途中です（自動の再開の待ちを含む）。終わってから選ぶか、' +
    '「実行中の処理を中止」で止めてから選んでください。', ui.ButtonSet.OK);
}

/**
 * 同じコマが隣り合って二重に入った行（並べ替えの後の二重取込）を論理削除の印にする。
 *
 * 直前の行と作品・巻・ページ・読み順・bbox_ai が同じで、分析者の列（C・F〜O）が空の行が対象。
 * 行は消さず、deleted だけを TRUE にする（CLAUDE.md の論理削除）。JUL-667 で 136 組見つかった。
 *
 * @param {Array<Object>} rows readPanelRows_ の行（元の並び）。対象の行の deleted と values を書き換える
 * @return {number} 論理削除の印を付けた行の数
 * @private
 */
function markAdjacentDuplicateRows_(rows) {
  var analystCols = [PANELS_COL.SCENE].concat(range_(PANELS_COL.SUBJECT, PANELS_COL.PANEL_EMOTION));
  var keys = rows.map(function (row) {
    var v = row.values;
    if (row.deleted || row.panelId === '') return null;
    return [row.work, v[PANELS_COL.VOLUME - 1], v[PANELS_COL.PAGE - 1], v[PANELS_COL.ORDER - 1],
      v[PANELS_COL.BBOX_AI - 1]].join('\u0000');
  });
  var eligible = rows.map(function (row) {
    var v = row.values;
    return String(v[PANELS_COL.BBOX_AI - 1] || '') !== '' &&
      analystCols.every(function (c) { return String(v[c - 1] || '') === ''; });
  });
  var found = adjacentDuplicateIndices(keys, eligible);
  found.forEach(function (index) {
    rows[index].deleted = true;
    rows[index].values[PANELS_COL.DELETED - 1] = true;
  });
  return found.length;
}

/**
 * 作品のコマのシートで、隣り合う二重取込の 2 行目以降の deleted だけを TRUE にする。
 *
 * @param {string} workName 作品名
 * @return {number} 論理削除にした行の数（シートが無ければ 0）
 */
function markAdjacentDuplicatePanels_(workName) {
  var sheet = panelsSheetFor_(workName);
  if (!sheet || sheet.getLastRow() < 2) return 0;
  var rows = readPanelRows_(sheet);
  var marked = markAdjacentDuplicateRows_(rows);
  if (marked > 0) {
    sheet.getRange(2, PANELS_COL.DELETED, rows.length, 1).setValues(rows.map(function (row) {
      return [row.values[PANELS_COL.DELETED - 1]];
    }));
  }
  return marked;
}

/** from から to までの整数の並び（両端を含む）。 */
function range_(from, to) {
  var out = [];
  for (var i = from; i <= to; i++) out.push(i);
  return out;
}
