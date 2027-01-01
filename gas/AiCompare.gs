/**
 * メニュー「AI と人の値を比べる」。
 *
 * AI 分析のたびに Drive に残した「AI の記録」（AiLog.gs）と、分析者が直した今の
 * シートを比べ、一致率の表をダイアログで見せる。直された所の一覧は
 * `_ai_compare_<作品>` シートに書く（実行のたびに作り直す）。
 *
 * コマ・段落のシートは読むだけで、何も書き換えない。API も呼ばない。
 * 比べ方は AiCompareLogic.gs。
 */
function compareAiWithSheet() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var title = 'AI と人の値を比べる';
  var work = findWork_(getActiveWork());
  if (!work) {
    ui.alert('分析対象がありません', '先に「コマ注釈 → 分析対象 → 追加」で作品を登録してください。',
      ui.ButtonSet.OK);
    return;
  }

  var kind = isNovelWork(work) ? 'paragraphs' : 'panels';
  var found;
  try {
    found = readAiLogs_(work, kind);
  } catch (error) {
    ui.alert(title, '「' + work.name + '」の AI の記録のフォルダを開けませんでした。\n' +
      'Drive の元データフォルダが共有されているか確かめてください。\n\n' + error.message, ui.ButtonSet.OK);
    return;
  }
  if (found.logs.length === 0) {
    ui.alert(title, '「' + work.name + '」には、比べられる AI の記録がありません。\n' +
      'AI 分析をすると記録が残ります。' +
      (found.unreadable.length > 0 ? '\n\n読めなかった記録: ' + found.unreadable.join('、') : ''),
      ui.ButtonSet.OK);
    return;
  }

  var headers = kind === 'panels' ? PANELS_HEADERS : PARAGRAPHS_HEADERS;
  // 比べるだけなので、シートが無くても作らない
  var sheet = existingWorkSheet_(kind, work.name);
  var rows = sheet && sheet.getLastRow() >= 2
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues()
    : [];
  var since = aiCompareSince(work.addedAt);
  var records = latestAiRecords(found.logs, since);
  if (Object.keys(records).length === 0 && Object.keys(latestAiRecords(found.logs)).length > 0) {
    ui.alert(title, '「' + work.name + '」の AI の記録は、どれも作品の登録日より前のものです。\n' +
      '同じ名前の作品を消して足し直す前の記録とみなして、比べませんでした。\n' +
      'この作品で AI 分析をすると、比べられる記録が残ります。', ui.ButtonSet.OK);
    return;
  }
  var result = compareAiHuman(records, aiCompareUnits(kind, headers, rows));
  var listName = writeAiCompareSheet_(work.name, aiCompareRows(kind, result));

  ui.showModalDialog(
    HtmlService.createHtmlOutput(aiCompareHtml_(work.name, kind, result, listName, found.unreadable))
      .setWidth(680).setHeight(600),
    title
  );
}

/**
 * 作品の「AIの記録」フォルダの JSON をすべて読む（フォルダが無くても作らない）。
 *
 * @param {Object} work works の1件
 * @param {string} kind 'panels' か 'paragraphs'。違う種類の記録は使わない
 * @return {{logs: Array<Object>, unreadable: Array<string>}} 記録と、読めなかったファイルの名前
 * @private
 */
function readAiLogs_(work, kind) {
  var result = { logs: [], unreadable: [] };
  if (!work.sourceFolderId) return result;
  var folders = DriveApp.getFolderById(work.sourceFolderId).getFoldersByName(AI_LOG_FOLDER_NAME);
  while (folders.hasNext()) {
    var files = folders.next().getFiles();
    while (files.hasNext()) {
      var file = files.next();
      if (!/\.json$/.test(file.getName())) continue;
      var log = null;
      try {
        log = JSON.parse(file.getBlob().getDataAsString());
      } catch (error) {
        // 1つ壊れていても、残りの記録で比べる。名前は画面に出す
      }
      if (!log || log.format !== AI_LOG_FORMAT) {
        result.unreadable.push(file.getName());
      } else if (log.kind === kind) {
        result.logs.push(log);
      }
    }
  }
  return result;
}

/**
 * 直された所の一覧を `_ai_compare_<作品>` シートに書き直す。
 *
 * @param {string} work 作品名
 * @param {Array<Array<*>>} rows 行（AI_COMPARE_HEADERS の並び）
 * @return {string} シート名
 * @private
 */
function writeAiCompareSheet_(work, rows) {
  var sheet = workSheetFor_('_ai_compare', work);
  deleteDataRows_(sheet);
  if (rows.length > 0) {
    ensureDataRows_(sheet, rows.length);
    sheet.getRange(2, 1, rows.length, AI_COMPARE_HEADERS.length).setValues(rows);
  }
  return sheet.getName();
}

/** 結果のダイアログの HTML を作る。 @private */
function aiCompareHtml_(work, kind, result, listName, unreadable) {
  var unit = AI_COMPARE_KINDS[kind].unit;
  // 比べた数が 0 のときの「0%」は、全部違ったように読めるので出さない
  var percent = function (rate) { return (rate * 100).toFixed(1) + '%'; };
  var row = function (label, stats, blank) {
    return '<tr><td>' + label + '</td>' +
      [stats.compared, stats.agree, stats.compared ? percent(stats.rate) : '－', blank]
        .map(function (value) { return '<td class="n">' + value + '</td>'; }).join('') + '</tr>';
  };
  var boundary = result.boundary;

  return '<style>body { font-family: sans-serif; font-size: 13px } table { border-collapse: collapse }' +
    ' th, td { border: 1px solid #ccc; padding: 3px 10px } .n { text-align: right }' +
    ' .note { background: #fff8e1; padding: 8px }</style>' +
    '<p>作品: ' + escapeHtml_(work) + '<br>' +
    '突き合わせた' + unit + ': ' + result.matched + '（AI の記録だけにある ' + result.aiOnly +
    '・シートだけにある ' + result.sheetOnly + '）</p>' +
    '<p class="note">人は AI の値を見て直しているので、一致率は甘めに出ます。' +
    '直されなかった所が正しいとは限りません。</p>' +
    '<table><tr><th>項目</th><th>比べた数</th><th>一致</th><th>一致率</th><th>人の値が空</th></tr>' +
    result.fields.map(function (stats) {
      return row(aiCompareHeader(kind, stats.field), stats, stats.blank);
    }).join('') +
    row('中+小カテゴリの両方', result.midSub, '－') + '</table>' +
    '<p>数は' + unit + 'ごとです。シーンの値を1つ直すと、そのシーンの' + unit + 'の数だけ数えます。<br>' +
    '「人の値が空」の' + unit + 'は、一致率に入れていません。</p>' +
    (result.matched > 0
      ? '<p>シーンの区切り: F1 ' + percent(boundary.f1) + '<br>' +
        'AI の区切りのうち人の区切りと同じ所（適合率）' + percent(boundary.precision) +
        '・人の区切りのうち AI も区切った所（再現率）' + percent(boundary.recall) + '</p>'
      : '') +
    '<p>直された所: ' + result.corrections.length + ' 件。一覧はシート「' + escapeHtml_(listName) +
    '」にあります（実行のたびに作り直します）。' + unit + 'のシートは変えていません。</p>' +
    (unreadable.length > 0
      ? '<p>読めなかった記録（飛ばしました）: ' + escapeHtml_(unreadable.join('、')) + '</p>'
      : '');
}
