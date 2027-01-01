/**
 * メニュー「伝播の影響を戻す」（docs/PROPAGATION_74.md の案 A）。
 *
 * 1. 比べる（読むだけ）: 分析者が、変更履歴から作った「伝播の前の版のコピー」の
 *    URL を貼る。怪しいシーンの怪しい列を、コマごとに今の値・版の値で並べて見せる
 * 2. 書き戻す（承認の後）: 承認者が確かめたあと、スクリプトのプロパティ
 *    PROPAGATION_RESTORE_APPROVED に TRUE を入れたときだけ動く。「版の値に戻す」の
 *    欄だけを panel_id で書き、印は1回で消す（既定では書かない）
 * 判定は PropagationRestoreLogic.gs。
 */

var RESTORE_SOURCE_PROPERTY_ = 'PROPAGATION_RESTORE_SOURCE';
var RESTORE_APPROVED_PROPERTY_ = 'PROPAGATION_RESTORE_APPROVED';

// 判定の項目 → コマの列
var RESTORE_COLUMNS_ = {
  subject: 'SUBJECT', midCat: 'MID_CAT', subCat: 'SUB_CAT', object: 'OBJECT',
  synopsis: 'SYNOPSIS', sceneChars: 'SCENE_CHARS', sceneEmotion: 'SCENE_EMOTION'
};

/**
 * メニュー「伝播の影響を戻す: 版と比べる（読むだけ）」。
 */
function comparePropagationRestore() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var response = ui.prompt('伝播の影響を戻す: 版と比べる（読むだけ）',
    '「ファイル」→「変更履歴」で、最初に「シーン値を伝播」を実行する前の版を開き、' +
    '「この版のコピーを作成」で作ったコピーの URL を貼ってください。\n' +
    '今のシートは変えません。', ui.ButtonSet.OK_CANCEL);
  if (response.getSelectedButton() !== ui.Button.OK) return;
  var id = spreadsheetIdFromText(response.getResponseText());
  if (!id) {
    ui.alert('スプレッドシートの URL として読めませんでした。コピーを開いて、アドレス欄の URL をそのまま貼ってください。');
    return;
  }
  var plans = planRestoreFromCopy_(SpreadsheetApp.openById(id));
  PropertiesService.getDocumentProperties().setProperty(RESTORE_SOURCE_PROPERTY_, id);
  if (plans.length === 0) {
    ui.alert('伝播の影響を戻す', '怪しいシーンはありませんでした。戻すものはありません。', ui.ButtonSet.OK);
    return;
  }

  var summary = plans.map(function (entry) {
    return entry.work + ': ' + Object.keys(RESTORE_STATUS_LABELS_).map(function (status) {
      // 件数の行は短い名前（括弧の前）にする。詳しい名前は表の判定の列に出る
      return RESTORE_STATUS_LABELS_[status].split('（')[0] + ' ' + entry.plan.counts[status];
    }).join(' / ');
  });
  var tsv = plans.map(function (entry, i) {
    var text = propagationRestoreTsv(entry.work, entry.plan.entries);
    return i === 0 ? text : text.split('\n').slice(1).join('\n');
  }).join('\n');
  var html =
    '<div style="font-family: sans-serif; font-size: 13px">' +
    '<p>シートの値は変えていません。書き戻すのは、承認者が確かめた後です' +
    '（メニュー「伝播の影響を戻す: 書き戻す（承認の後）」）。</p>' +
    '<p>' + summary.map(escapeHtml_).join('<br>') + '</p>' +
    '<p>「版も同じ値」が多いときは、選んだ版が伝播の後かもしれません。もっと前の版で比べ直してください。 ' +
    '<button onclick="var t = document.getElementById(\'restore\'); t.focus(); t.select()">' +
    '表を全部選ぶ</button>（そのあと Ctrl+C / ⌘C）</p>' +
    '<textarea id="restore" readonly wrap="off" style="width: 100%; height: 300px; font-size: 12px">' +
    escapeHtml_(tsv) + '</textarea></div>';
  ui.showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(900).setHeight(560),
    '伝播の影響を戻す: 版と比べる（読むだけ）'
  );
}

/**
 * メニュー「伝播の影響を戻す: 書き戻す（承認の後）」。
 */
function restorePropagationValues() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var scriptProps = PropertiesService.getScriptProperties();
  if (scriptProps.getProperty(RESTORE_APPROVED_PROPERTY_) !== 'TRUE') {
    ui.alert('伝播の影響を戻す',
      'まだ承認されていません。先に「版と比べる」の表を承認者に見せ、承認を得てください。\n' +
      '承認の後に、スクリプトのプロパティ ' + RESTORE_APPROVED_PROPERTY_ + ' に TRUE を入れると動きます' +
      '（1回書き戻すと消えます）。', ui.ButtonSet.OK);
    return;
  }
  var id = PropertiesService.getDocumentProperties().getProperty(RESTORE_SOURCE_PROPERTY_);
  if (!id) {
    ui.alert('先にメニュー「伝播の影響を戻す: 版と比べる（読むだけ）」で、版のコピーと比べてください。');
    return;
  }
  var plans = planRestoreFromCopy_(SpreadsheetApp.openById(id));
  var total = plans.reduce(function (sum, entry) { return sum + entry.plan.counts.restore; }, 0);
  if (total === 0) {
    ui.alert('伝播の影響を戻す', '「版の値に戻す」の欄がありません。何も書きませんでした。', ui.ButtonSet.OK);
    return;
  }
  var answer = ui.alert('伝播の影響を戻す',
    plans.map(function (e) { return e.work + ': ' + e.plan.counts.restore + ' 欄'; }).join('\n') +
    '\n\nを版の値に戻します。戻す前の値は、スプレッドシートの変更履歴に残ります。続けますか？',
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;

  var written = plans.map(function (entry) {
    return entry.work + ': ' + writeRestore_(entry.sheet, propagationRestoreWrites(entry.plan.entries)) + ' 欄';
  });
  scriptProps.deleteProperty(RESTORE_APPROVED_PROPERTY_);
  ui.alert('伝播の影響を戻しました',
    written.join('\n') + '\n\nもう一度「伝播の影響を調べる（読むだけ）」を押し、確度高が減ったことを確かめてください。',
    ui.ButtonSet.OK);
}

/**
 * 全ての漫画の作品について、版のコピーと今の値を比べる。
 * @param {Spreadsheet} copy 版のコピー
 * @return {Array<{work: string, sheet: Sheet, plan: Object}>} 怪しいシーンのある作品
 * @private
 */
function planRestoreFromCopy_(copy) {
  var out = [];
  readWorks().forEach(function (work) {
    if (isNovelWork(work)) return;
    var sheet = existingWorkSheet_('panels', work.name);
    if (!sheet || sheet.getLastRow() < 2) return;
    var current = readDamageRows_(sheet);
    var items = findPropagationDamage(current);
    if (items.length === 0) return;
    // 作品ごとにシートを分ける前の版は、1つの panels シートに全作品がある
    var oldSheet = copy.getSheetByName(sheet.getName()) || copy.getSheetByName('panels');
    var oldByPanel = {};
    if (oldSheet && oldSheet.getLastRow() >= 2) {
      var width = oldSheet.getLastColumn();
      oldByPanel = oldRowsByPanel(oldSheet.getRange(1, 1, 1, width).getValues()[0],
        oldSheet.getRange(2, 1, oldSheet.getLastRow() - 1, width).getValues(), work.name);
    }
    out.push({ work: work.name, sheet: sheet, plan: planPropagationRestore(items, current, oldByPanel) });
  });
  return out;
}

/**
 * 版の値を panel_id で書く。触った列だけを書き戻す。
 * @param {Sheet} sheet コマのシート
 * @param {Object<string, Object<string, string>>} writes propagationRestoreWrites の結果
 * @return {number} 書いた欄の数
 * @private
 */
function writeRestore_(sheet, writes) {
  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・保存）が割り込まないよう、同じロックの中で読んで書く
  return withNovelEditLock_(function () { return writeRestoreUnlocked_(sheet, writes); });
}

/** writeRestore_ の本体（ロックの中で呼ぶ）。 @private */
function writeRestoreUnlocked_(sheet, writes) {
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT).getValues();
  var touched = {};
  var count = 0;
  data.forEach(function (row) {
    var values = writes[String(row[PANELS_COL.PANEL_ID - 1])];
    if (!values) return;
    Object.keys(values).forEach(function (field) {
      var column = PANELS_COL[RESTORE_COLUMNS_[field]];
      row[column - 1] = values[field];
      touched[column] = true;
      count += 1;
    });
  });
  writeColumns_(sheet, data, Object.keys(touched).map(Number));
  return count;
}
