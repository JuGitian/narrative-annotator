/**
 * メニュー「伝播の影響を調べる（読むだけ）」。
 *
 * #74 で直した不具合（シーン値の伝播が、別の話の同じシーン番号へ値を写して
 * いた）で、値がおかしくなった可能性のあるシーンを、全ての漫画の作品について
 * 数えて一覧にする。シートの値は読むだけで、何も書き換えない。
 * 判定のしかたは PropagationDamageLogic.gs。
 */
function checkPropagationDamage() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();

  var byWork = [];
  readWorks().forEach(function (work) {
    if (isNovelWork(work)) return;  // 小説の伝播は #74 から入ったので影響が無い
    var sheet = existingWorkSheet_('panels', work.name);
    if (!sheet || sheet.getLastRow() < 2) return;
    var rows = readDamageRows_(sheet);
    var items = findPropagationDamage(rows);
    if (items.length > 0) byWork.push({ work: work.name, items: items });
  });

  if (byWork.length === 0) {
    ui.alert('伝播の影響を調べる',
      '別の話の同じ番号のシーンと値が全く同じシーンは、見つかりませんでした。', ui.ButtonSet.OK);
    return;
  }

  var summary = byWork.map(function (entry) {
    var sure = entry.items.filter(function (item) { return item.sure; }).length;
    return entry.work + ': 怪しいシーン ' + entry.items.length +
      '（確度高 ' + sure + ' / 確度低 ' + (entry.items.length - sure) + '）';
  });
  var html =
    '<div style="font-family: sans-serif; font-size: 13px">' +
    '<p>シートの値は変えていません。<br>' +
    '「確度高」はあらすじまで同じで、ほぼ確実に上書きされたシーンです。' +
    '「確度低」はカテゴリなどだけが同じで、偶然そろったこともあり得ます。</p>' +
    '<p>' + summary.map(escapeHtml_).join('<br>') + '</p>' +
    '<p>下の表は、全部選んでコピーすると表計算に貼れます。 ' +
    '<button onclick="var t = document.getElementById(\'damage\'); t.focus(); t.select()">' +
    '表を全部選ぶ</button>（そのあと Ctrl+C / ⌘C）</p>' +
    '<textarea id="damage" readonly style="width: 100%; height: 300px; font-size: 12px">' +
    escapeHtml_(propagationDamageTsv(byWork)) + '</textarea></div>';
  ui.showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(760).setHeight(520),
    '伝播の影響を調べる（読むだけ）'
  );
}

/**
 * コマのシートの行を、影響の判定に使う形で読む（論理削除した行は除く）。
 * @param {Sheet} sheet コマのシート
 * @return {Array<Object>} 行（シートの順）
 * @private
 */
function readDamageRows_(sheet) {
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT).getValues()
    .filter(function (row) {
      return String(row[PANELS_COL.DELETED - 1]).toUpperCase() !== 'TRUE';
    })
    .map(function (row) {
      return {
        panelId: row[PANELS_COL.PANEL_ID - 1],
        volume: row[PANELS_COL.VOLUME - 1], title: row[PANELS_COL.TITLE - 1],
        scene: row[PANELS_COL.SCENE - 1],
        subject: row[PANELS_COL.SUBJECT - 1], midCat: row[PANELS_COL.MID_CAT - 1],
        subCat: row[PANELS_COL.SUB_CAT - 1], object: row[PANELS_COL.OBJECT - 1],
        synopsis: row[PANELS_COL.SYNOPSIS - 1], sceneChars: row[PANELS_COL.SCENE_CHARS - 1],
        sceneEmotion: row[PANELS_COL.SCENE_EMOTION - 1]
      };
    });
}

/** HTML に埋める文字を逃がす。 @private */
function escapeHtml_(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
