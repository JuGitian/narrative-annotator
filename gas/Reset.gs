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
  // 確認の画面を出した時点の人手追加のコマ。画面の間に足されたコマには触れない
  var manualIds = {};
  // 確認の時点の自動検出のコマの枠と論理削除。画面の間に変わっていたら、戻さずに止める
  var autoSnapshot = {};
  data.forEach(function (row) {
    var manual = String(row[PANELS_COL.BBOX_AI - 1] || '') === '';
    if (manual) {
      // 論理削除した人手のコマは、枠も印も残すので数えない
      if (row[PANELS_COL.DELETED - 1] !== true) {
        manualCount += 1;
        manualIds[String(row[PANELS_COL.PANEL_ID - 1])] = true;
      }
      return;
    }
    autoSnapshot[String(row[PANELS_COL.PANEL_ID - 1])] = autoRevertKey_(row);
    if (String(row[PANELS_COL.BBOX_FINAL - 1] || '') !== '') editedCount += 1;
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
    '・人手追加のコマを論理削除: ' + manualCount + ' 行\n\n' +
    '続けますか？',
    ui.ButtonSet.OK_CANCEL
  );
  if (answer !== ui.Button.OK) return;

  // 画面の間に行が変わっていることがあるので、ロックの中で読み直し、panel_id で見分ける
  var removedRows = withNovelEditLock_(function () {
    return revertManualBboxRows_(sheet, manualIds, autoSnapshot);
  });
  if (removedRows < 0) {
    ui.alert('シートが変わりました',
      '確認の画面を開いている間に、AI が検出したコマの枠か論理削除が変わりました。何も戻していません。\n' +
      'もう一度「人手修正を破棄」を選んでください。', ui.ButtonSet.OK);
    return;
  }

  clearViewerCache();
  ui.alert(
    '破棄しました',
    'bbox の人手修正 ' + editedCount + ' 件を破棄し、' +
    '人手追加のコマ ' + removedRows + ' 行を論理削除しました（行は残しています）。',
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
 * 確認の時点の人手追加のコマ（manualIds）を論理削除にし、AI が検出したコマの bbox_final と論理削除を戻す。
 * 行は物理削除しない（CLAUDE.md）。確認の後に足された人手のコマには触れない。ロックの中で呼ぶ。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet コマのシート
 * @param {Object<string, boolean>} manualIds 確認の時点の人手追加のコマの panel_id
 * @param {Object<string, string>} autoSnapshot 確認の時点の自動検出のコマの枠と論理削除（autoRevertKey_）
 * @return {number} 論理削除にした行の数。自動検出のコマが確認の時点から変わっていれば -1（何も書かない）
 * @private
 */
function revertManualBboxRows_(sheet, manualIds, autoSnapshot) {
  if (sheet.getLastRow() < 2) return 0;
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT).getValues();
  // 確認の時点から自動検出のコマの枠か論理削除が変わっていれば、何も書かない（人が直した値を戻さない）
  var changed = data.some(function (row) {
    if (String(row[PANELS_COL.BBOX_AI - 1] || '') === '') return false;
    var id = String(row[PANELS_COL.PANEL_ID - 1]);
    return Object.prototype.hasOwnProperty.call(autoSnapshot, id) && autoSnapshot[id] !== autoRevertKey_(row);
  });
  if (changed) return -1;
  var removedRows = 0;
  data.forEach(function (row) {
    var manual = String(row[PANELS_COL.BBOX_AI - 1] || '') === '';
    if (!manual) {
      // 確認の後に新しく検出されたコマ（確認の時点の記録に無い）は、人が直した値を含めてそのまま残す
      if (!Object.prototype.hasOwnProperty.call(autoSnapshot, String(row[PANELS_COL.PANEL_ID - 1]))) return;
      // AI が検出したコマは、bbox_final を空にし、論理削除を解除する
      row[PANELS_COL.BBOX_FINAL - 1] = '';
      row[PANELS_COL.DELETED - 1] = false;
      return;
    }
    if (Object.prototype.hasOwnProperty.call(manualIds, String(row[PANELS_COL.PANEL_ID - 1])) &&
        row[PANELS_COL.DELETED - 1] !== true) {
      row[PANELS_COL.DELETED - 1] = true;
      removedRows += 1;
    }
  });
  if (data.length > 0) {
    writeColumn_(sheet, data, PANELS_COL.BBOX_FINAL);
    writeColumn_(sheet, data, PANELS_COL.DELETED);
  }

  return removedRows;
}

/** 自動検出のコマの、破棄で戻す値（枠と論理削除）をつないだもの。確認の時点と比べる。 @private */
function autoRevertKey_(row) {
  return String(row[PANELS_COL.BBOX_FINAL - 1] || '') + '\u0000' + String(row[PANELS_COL.DELETED - 1] === true);
}
