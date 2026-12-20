/**
 * ビューワー ⇔ シートのフォーカス同期。
 *
 * Day 1 スパイクの実測（focusRow 往復 中央値 1693ms）を踏まえ、
 * シート操作を最小化する:
 * - 全行クリアはしない。前回ハイライトした 1 行だけをクリアする
 *   （前回の panel_id はビューワー側が覚えて引数で渡す）
 * - setActiveRange と背景色ハイライトの両方を行う（ダイアログの裏に
 *   隠れても分かるように。スパイク項目3の保険）
 */

var HIGHLIGHT_BACKGROUND = '#fff2a8';

/**
 * panel_id の行へフォーカスを移し、背景色でハイライトする。
 *
 * @param {string} panelId フォーカス先のコマの panel_id
 * @param {string|null} prevPanelId 前回ハイライトしていた panel_id（あれば解除）
 * @return {string} フォーカスした panelId（ビューワー側の応答確認用）
 */
function focusRow(panelId, prevPanelId) {
  var sheet = panelsSheetFor_(null);
  if (!sheet) throw new Error('panels シートがありません');

  // panel_id → 行番号はキャッシュ済みのマップを引く（列の走査をしない）
  var rowIndex = getPanelRowIndex();

  if (prevPanelId && prevPanelId !== panelId) {
    var prevRow = rowIndex[prevPanelId];
    if (prevRow) {
      sheet.getRange(prevRow, 1, 1, PANELS_COLUMN_COUNT).setBackground(null);
    }
  }

  var row = rowIndex[panelId];
  if (!row) {
    // キャッシュが古い可能性があるので作り直して再確認する
    clearViewerCache();
    row = getPanelRowIndex()[panelId];
  }
  if (!row) throw new Error('panel_id が見つかりません: ' + panelId);

  var range = sheet.getRange(row, 1, 1, PANELS_COLUMN_COUNT);
  range.setBackground(HIGHLIGHT_BACKGROUND);
  sheet.setActiveRange(sheet.getRange(row, 1));
  return panelId;
}

/**
 * panels シートで現在選択されている行のコマを返す。
 *
 * 逆方向同期（シート→ビューワー）用。ビューワーがポーリングで呼ぶ。
 * 巻とページ番号も返すのは、別ページの行が選ばれたときにビューワーが
 * そのページへ移動できるようにするため（panel_id だけでは移動先が
 * 分からず、表示中のページにあるコマしか選択できなかった）。
 * 巻をまたぐとページ番号が重なるので、巻も無いと行き先が定まらない。
 *
 * ポーリングで繰り返し呼ばれるので、シートの読み取りは1回にまとめる。
 *
 * @return {?{panelId: string, work: string, volume: string, page: number}}
 *     選択行のコマ。panels シート以外の選択やヘッダ行選択なら null
 */
function getSelectedPanel() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = spreadsheet.getActiveSheet();
  // シート名は作品ごとに変わるので、種類で見分ける（WorkSheets.gs）
  if (!isWorkSheetName_('panels', sheet.getName())) return null;

  var cell = spreadsheet.getActiveRange();
  if (!cell) return null;
  var row = cell.getRow();
  if (row < 2 || row > sheet.getLastRow()) return null;

  // panel_id とページを1回の読み取りで取る（往復を増やさない）
  var values = sheet.getRange(row, 1, 1, PANELS_COLUMN_COUNT).getValues()[0];
  var panelId = String(values[PANELS_COL.PANEL_ID - 1]);
  if (!isValidPanelId(panelId)) return null;

  return {
    panelId: panelId,
    work: String(values[PANELS_COL.WORK - 1] || ''),
    volume: String(values[PANELS_COL.VOLUME - 1] || ''),
    page: Number(values[PANELS_COL.PAGE - 1])
  };
}

