/**
 * データの初期化。
 *
 * デモ・動作確認で入った行や、検証中の編集結果（`bbox_final`）を
 * 消して白紙に戻す。検出をやり直す前に使う。
 *
 * 通常の運用では行を物理削除しない（削除は `deleted = TRUE` の
 * 論理削除）が、ここは「データそのものを捨てて作り直す」操作なので
 * 行を削除する。実行前に必ず内容を集計して確認を取る。
 */

/**
 * メニュー「データを全消去」。panels / pages の全データ行を削除する。
 * ヘッダ・列構成・条件付き書式は残す。
 */
function resetAllData() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var works = readWorks();
  if (works.length === 0) {
    ui.alert('分析対象が登録されていません');
    return;
  }

  // シートは作品ごとに分かれているので、全作品ぶんを集めて数える
  var summary = summarizeData_(collectWorkSheetRows_('panels', PANELS_COLUMN_COUNT));
  if (summary.rowCount === 0) {
    ui.alert('消去するデータがありません', 'コマのシートにデータ行がありません。',
      ui.ButtonSet.OK);
    return;
  }

  var message =
    '登録されている ' + works.length + ' 作品すべてについて、\n' +
    'コマ ' + summary.rowCount + ' 行とページ・話構成の全行を削除します。\n\n' +
    '対象: ' + works.map(function (work) { return work.name; }).join('、') + '\n\n' +
    '内訳:\n' +
    '・巻数ごと: ' + summary.volumeLabels.join(' / ') + '\n' +
    '・人手修正された bbox（bbox_final あり）: ' + summary.editedCount + ' 行\n' +
    '・人手追加されたコマ（bbox_ai なし）: ' + summary.manualCount + ' 行\n' +
    '・論理削除済み: ' + summary.deletedCount + ' 行\n' +
    '・アノテーション入力あり（シーン/主語/カテゴリ/備考）: ' +
    summary.annotatedCount + ' 行\n\n' +
    'この操作は取り消せません。続けますか？';

  var answer = ui.alert('データを全消去', message, ui.ButtonSet.OK_CANCEL);
  if (answer !== ui.Button.OK) return;

  // 実行中の処理は、消した後に行を足したり値を書いたりする。画面の間に始まっていることもあるので、OK の後に確かめる
  var running = currentNovelRun_();
  if (running) {
    ui.alert('処理の実行中なので、消しません',
      novelRunName_(running) + 'が実行中です。「実行中の処理を中止」で止めてから、もう一度選んでください。',
      ui.ButtonSet.OK);
    return;
  }
  // 自動の再開を待っている処理は、行を消す前に止める
  clearDetectProgress();
  clearAnnotateProgress();
  removeResumeTriggers_();
  removeAnnotateTriggers_();

  // 古い話構成が残ると次の検出で誤った話タイトルが割り当たるため一緒に消す
  ['panels', 'pages', 'chapters'].forEach(function (kind) {
    eachWorkSheet_(kind, function (sheet) { deleteDataRows_(sheet); });
  });
  clearViewerCache();

  ui.alert(
    '消去しました',
    '全作品の panels / pages / chapters のデータ行を削除しました。\n' +
    '「コマ検出を実行」でやり直せます。',
    ui.ButtonSet.OK
  );
}

/**
 * コマの行を集計する（消去前の確認表示用）。
 * @param {Array<Array<*>>} data 全作品のコマの行
 * @return {Object} 行数と内訳
 * @private
 */
function summarizeData_(data) {
  if (!data || data.length === 0) {
    return {
      rowCount: 0, volumeLabels: [], editedCount: 0,
      manualCount: 0, deletedCount: 0, annotatedCount: 0
    };
  }

  var volumes = {};
  var editedCount = 0;
  var manualCount = 0;
  var deletedCount = 0;
  var annotatedCount = 0;

  data.forEach(function (row) {
    var volume = String(row[PANELS_COL.VOLUME - 1] || '(空)');
    volumes[volume] = (volumes[volume] || 0) + 1;

    if (String(row[PANELS_COL.BBOX_FINAL - 1] || '') !== '') editedCount += 1;
    if (String(row[PANELS_COL.BBOX_AI - 1] || '') === '') manualCount += 1;
    if (row[PANELS_COL.DELETED - 1] === true) deletedCount += 1;

    var annotated = [
      PANELS_COL.SCENE, PANELS_COL.SUBJECT, PANELS_COL.MID_CAT,
      PANELS_COL.SUB_CAT, PANELS_COL.OBJECT, PANELS_COL.NOTE
    ].some(function (column) {
      return String(row[column - 1] || '') !== '';
    });
    if (annotated) annotatedCount += 1;
  });

  var volumeLabels = Object.keys(volumes).map(function (volume) {
    return volume + ' (' + volumes[volume] + '行)';
  });

  return {
    rowCount: data.length,
    volumeLabels: volumeLabels,
    editedCount: editedCount,
    manualCount: manualCount,
    deletedCount: deletedCount,
    annotatedCount: annotatedCount
  };
}

/**
 * ヘッダを残してデータ行（2行目以降）を空にする。
 *
 * 行を削除するのではなく内容を消す。スプレッドシートは固定行より下に
 * 最低1行を要求するため、全データ行を削除しようとすると失敗するため
 * （見出し行を固定しているので必ずこの状況になる）。
 * チェックボックスなどの書式は残したいので clearContent を使う。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @private
 */
function deleteDataRows_(sheet) {
  if (sheet.getMaxRows() < 2) return;
  sheet
    .getRange(2, 1, sheet.getMaxRows() - 1, sheet.getMaxColumns())
    .clearContent();
}

/**
 * メニュー「人手修正を破棄（AI検出値に戻す）」。
 *
 * 検証中に動かしてしまった bbox を捨てて自動検出の結果に戻す。
 * アノテーション（シーン・主語・カテゴリ・備考）は保持する。
 */
function revertManualBboxes() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var sheet = panelsSheetFor_(null);
  if (!sheet || sheet.getLastRow() < 2) {
    ui.alert('panels シートにデータ行がありません');
    return;
  }

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  var editedCount = 0;
  var manualCount = 0;
  var deletedCount = 0;
  data.forEach(function (row) {
    if (String(row[PANELS_COL.BBOX_FINAL - 1] || '') !== '') editedCount += 1;
    if (String(row[PANELS_COL.BBOX_AI - 1] || '') === '') manualCount += 1;
    if (row[PANELS_COL.DELETED - 1] === true) deletedCount += 1;
  });

  if (editedCount === 0 && manualCount === 0 && deletedCount === 0) {
    ui.alert('人手修正はありません', 'すべて自動検出のままです。', ui.ButtonSet.OK);
    return;
  }

  var answer = ui.alert(
    '人手修正を破棄',
    '以下を自動検出の状態に戻します。アノテーション（シーン・主語・' +
    'カテゴリ・備考）は残ります。\n\n' +
    '・bbox の人手修正を破棄: ' + editedCount + ' 行\n' +
    '・論理削除を取り消し: ' + deletedCount + ' 行\n' +
    '・人手追加のコマを削除: ' + manualCount + ' 行\n\n' +
    '続けますか？',
    ui.ButtonSet.OK_CANCEL
  );
  if (answer !== ui.Button.OK) return;

  // 画面の間に行が変わっていることがあるので、ロックの中で読み直した位置で消す（別のコマの行を消さない）
  var removedRows = withNovelEditLock_(function () {
    return revertManualBboxRows_(sheet);
  });

  clearViewerCache();
  ui.alert(
    '破棄しました',
    'bbox の人手修正 ' + editedCount + ' 件を破棄し、' +
    '人手追加のコマ ' + removedRows + ' 行を削除しました。',
    ui.ButtonSet.OK
  );
}

/**
 * シート内の重複行の行番号を返す。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {number} width 読み取る列数
 * @param {function(Array):string} keyOf 行からキーを作る関数
 * @param {function(Array):boolean=} isExempt 判定から外す行（重複とも、まとまりの
 *     切れ目ともみなさない）
 * @return {number[]} 重複行の行番号（1始まり・昇順）
 * @private
 */
function findDuplicateRows_(sheet, width, keyOf, isExempt) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  var data = sheet.getRange(2, 1, lastRow - 1, width).getValues();
  var targets = [];
  data.forEach(function (row, index) {
    if (isExempt && isExempt(row)) return;
    targets.push({ key: keyOf(row), rowNumber: index + 2 });
  });
  // 空行はキーを作らず、重複判定から外す
  return duplicateIndices(targets.map(function (target) { return target.key; }))
    .map(function (index) { return targets[index]; })
    .filter(function (target) {
      return String(target.key).replace(/\u0000/g, '') !== '';
    })
    .map(function (target) { return target.rowNumber; });
}

/**
 * 指定した行番号の行を削除する。
 *
 * 後ろから消して行番号のずれを避ける。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {number[]} rowNumbers 削除する行番号（昇順）
 * @private
 */
function deleteRowsAt_(sheet, rowNumbers) {
  for (var i = rowNumbers.length - 1; i >= 0; i--) {
    sheet.deleteRow(rowNumbers[i]);
  }
}

/**
 * 人手追加のコマ（bbox_ai が空）の行を消し、残った行の bbox_final と論理削除を戻す。ロックの中で呼ぶ。
 * @return {number} 消した行の数
 * @private
 */
function revertManualBboxRows_(sheet) {
  if (sheet.getLastRow() < 2) return 0;
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT).getValues();
  // 人手追加のコマ（bbox_ai が空）は行ごと消す。後ろから消して行ずれを避ける
  var removedRows = 0;
  for (var i = data.length - 1; i >= 0; i--) {
    if (String(data[i][PANELS_COL.BBOX_AI - 1] || '') === '') {
      sheet.deleteRow(i + 2);
      data.splice(i, 1);
      removedRows += 1;
    }
  }

  // 残った行の bbox_final を空にし、論理削除を解除する
  data.forEach(function (row) {
    row[PANELS_COL.BBOX_FINAL - 1] = '';
    row[PANELS_COL.DELETED - 1] = false;
  });
  if (data.length > 0) {
    writeColumn_(sheet, data, PANELS_COL.BBOX_FINAL);
    writeColumn_(sheet, data, PANELS_COL.DELETED);
  }

  return removedRows;
}
