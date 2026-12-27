/**
 * 編集モードの保存計画（純粋関数）。
 *
 * 保存は「ページ単位の全置換」だが、行位置ではなく panel_id で照合する
 * （実装計画 §5-4 ④）。bbox_ai は決して変更せず、動いた bbox は
 * bbox_final にのみ書く。gas/tests/run_tests.js（Node）でテストする。
 */

// コマの最小サイズ（正規化座標）。これ未満は誤操作とみなす（§5-4 ⑤）
var MIN_PANEL_SIZE = 0.02;

// bbox の同一判定の許容誤差
var BBOX_EPSILON = 1e-6;

/**
 * 編集結果とシート既存行から、保存すべき変更の計画を作る。
 *
 * @param {Array<{panelId: string, bbox: number[], deleted: boolean}>} existing
 *     対象ページの既存行（表示中の実効 bbox を持つ）
 * @param {Array<{panelId: string, bbox: number[], deleted: boolean}>} edits
 *     クライアントの現在状態。配列順 = ページ内の読み順
 * @return {{updates: Array<{panelId: string, deleted: boolean,
 *     order: (number|null), bboxFinal: (number[]|null)}>,
 *     appends: Array<{panelId: string, bbox: number[], order: number}>}}
 *     updates は既存行への変更、appends は新規行
 */
function computeEditPlan(existing, edits) {
  var existingById = {};
  existing.forEach(function (panel) {
    existingById[panel.panelId] = panel;
  });

  var editIds = {};
  edits.forEach(function (edit) {
    editIds[edit.panelId] = true;
    if (!edit.deleted && !isBboxLargeEnoughServer_(edit.bbox)) {
      throw new Error('コマが小さすぎます (最小 ' + MIN_PANEL_SIZE + '): ' + edit.panelId);
    }
  });

  // 全置換の契約: 既存の全コマが編集結果に含まれていること
  existing.forEach(function (panel) {
    if (!editIds[panel.panelId]) {
      throw new Error('編集結果に既存コマが含まれていません: ' + panel.panelId);
    }
  });

  var updates = [];
  var appends = [];
  var orderCounter = 0;

  edits.forEach(function (edit) {
    var current = existingById[edit.panelId];

    if (!current) {
      // 新規コマ（クライアントで panel_id 発行済み）
      orderCounter += 1;
      appends.push({ panelId: edit.panelId, bbox: edit.bbox, order: orderCounter });
      return;
    }

    var order = null;
    if (!edit.deleted) {
      orderCounter += 1;
      order = orderCounter;
    }

    updates.push({
      panelId: edit.panelId,
      deleted: Boolean(edit.deleted),
      order: order,
      bboxFinal: bboxDiffers_(current.bbox, edit.bbox) ? edit.bbox : null
    });
  });

  return { updates: updates, appends: appends };
}

/**
 * bbox が最小サイズ以上か（サーバー側の再検証）。
 * @param {number[]} bbox [x, y, w, h]
 * @return {boolean} 十分な大きさなら true
 * @private
 */
function isBboxLargeEnoughServer_(bbox) {
  return bbox && bbox[2] >= MIN_PANEL_SIZE && bbox[3] >= MIN_PANEL_SIZE;
}

/**
 * 2つの bbox が実質的に異なるか。
 * @param {number[]} a bbox
 * @param {number[]} b bbox
 * @return {boolean} 異なれば true
 * @private
 */
function bboxDiffers_(a, b) {
  if (!a || !b) return true;
  for (var i = 0; i < 4; i++) {
    if (Math.abs(Number(a[i]) - Number(b[i])) > BBOX_EPSILON) return true;
  }
  return false;
}

/**
 * 書く列の番号を、隣り合う所ごとの範囲にまとめる。
 *
 * 1 列ずつ setValues すると、列の数だけシートへの書き込みが起きて遅い。隣り合う列は
 * 1 つの範囲で書けば回数が減る。間の列（備考など、ツールが書かない列）は含めないので、
 * 分析者がその列に書いた値を上書きしない。
 * @param {Array<number>} columns 列の番号（1 始まり。順不同・重なりは可）
 * @return {Array<{start: number, count: number}>} 左から順の範囲
 */
function columnRuns(columns) {
  var sorted = columns.slice().sort(function (a, b) { return a - b; });
  var runs = [];
  sorted.forEach(function (column) {
    var last = runs[runs.length - 1];
    if (last && column <= last.start + last.count) {
      last.count = Math.max(last.count, column - last.start + 1);
      return;
    }
    runs.push({ start: column, count: 1 });
  });
  return runs;
}
