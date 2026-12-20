/**
 * 品質警告（シート側の条件付き書式）。
 *
 * 低信頼度かつ未確認のコマを着色し、`確認済` にチェックを入れると
 * 色が消える。進捗が視覚的に減っていく運用を意図している。
 *
 * **並べ替えは行わない。** 物語構造分析はページを順に読む行為が本質で、
 * 怪しさ順にソートすると文脈が切れる（実装計画 §1.4）。
 */

// この conf を下回るコマを警告対象にする。quality.html の
// CONF_LOW_THRESHOLD と揃える
var CONF_WARNING_THRESHOLD = 0.6;

// 低信頼度・未確認セルの背景色
var CONF_WARNING_BACKGROUND = '#f8d7da';

/**
 * 登録済みの全作品のコマのシートに、品質警告の書式を設定する。
 *
 * シートは作品ごとにあるので、1枚だけに設定しても足りない。
 */
function applyQualityFormatting() {
  eachWorkSheet_('panels', function (sheet) {
    applyQualityFormattingTo_(sheet);
  });
}

/**
 * 1枚のコマのシートの conf 列に条件付き書式を設定する。
 *
 * 着色対象を conf セルに限っているのは、行全体を塗ると条件付き書式が
 * 直接指定の背景色に優先し、`focusRow` の行ハイライト（ビューワーからの
 * クリックで該当行を黄色にする中核機能）が低 conf 行で見えなくなるため。
 *
 * 同じ条件の既存ルールは貼り直す（重複登録を避ける）。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象のコマのシート
 * @private
 */
function applyQualityFormattingTo_(sheet) {
  if (!sheet) return;

  var target = sheet.getRange(
    2, PANELS_COL.CONF, Math.max(sheet.getMaxRows() - 1, 1), 1
  );

  // 低信頼度（conf < 0.6）かつ未確認の行だけを着色する。
  // $ で列を固定し、行は相対参照にして各行で評価させる。
  // 列文字は自前で計算せず Sheets API から得る（off-by-one を避ける）
  var confCol = columnLetterOf_(sheet, PANELS_COL.CONF);
  var checkedCol = columnLetterOf_(sheet, PANELS_COL.CHECKED);
  var formula = '=AND($' + confCol + '2<>"", $' + confCol + '2<' +
    CONF_WARNING_THRESHOLD + ', $' + checkedCol + '2=FALSE)';

  var rule = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(formula)
    .setBackground(CONF_WARNING_BACKGROUND)
    .setRanges([target])
    .build();

  // 自分が過去に設定した同種のルールを取り除いてから足す
  var kept = sheet.getConditionalFormatRules().filter(function (existing) {
    var condition = existing.getBooleanCondition();
    if (!condition) return true;
    var values = condition.getCriteriaValues() || [];
    return String(values[0] || '').indexOf(CONF_WARNING_THRESHOLD) === -1;
  });
  kept.push(rule);
  sheet.setConditionalFormatRules(kept);

}

/**
 * 列番号に対応する A1 記法の列文字を Sheets API から得る。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 対象シート
 * @param {number} column 列番号（1始まり）
 * @return {string} 列文字（例: 11 → "K"）
 * @private
 */
function columnLetterOf_(sheet, column) {
  return sheet.getRange(1, column).getA1Notation().replace(/\d+$/, '');
}
