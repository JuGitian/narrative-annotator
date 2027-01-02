/**
 * GAS の純粋関数のテストランナー（Node で実行）。
 *
 * .gs ファイルは素の JavaScript なので、SpreadsheetApp 等に触れない
 * 純粋関数だけを vm で読み込んでテストする（CLAUDE.md の方針）。
 *
 * 実行: node gas/tests/run_tests.js
 */

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// テスト対象の .gs ファイル（純粋関数を含むもののみ）
const GS_FILES = ['PanelId.gs', 'Scene.gs', 'EditLogic.gs', 'BatchLogic.gs', 'Structure.gs', 'StructureLogic.gs', 'DedupeLogic.gs', 'CharacterLogic.gs', 'VolumeListLogic.gs', 'ViewerLogic.gs', 'CompactLogic.gs', 'ImageLogic.gs', 'MigrateLogic.gs', 'TidyLogic.gs', 'WorkSheetLogic.gs', 'GoldSheetLogic.gs', 'NovelLogic.gs', 'NovelCostLogic.gs', 'AnnotateCostLogic.gs', 'NovelEditLogic.gs', 'PropagationDamageLogic.gs', 'PropagationRestoreLogic.gs', 'AiLogLogic.gs', 'AiCompareLogic.gs', 'ApproverCheckLogic.gs', 'ApiErrorLogic.gs', 'BackgroundLogic.gs', 'BackgroundImportLogic.gs', 'BackgroundCheckLogic.gs', 'BackgroundExportLogic.gs', 'BackgroundEditLogic.gs', 'BackgroundAiLogic.gs', 'BackgroundEvalLogic.gs', 'BackgroundCostLogic.gs', 'BgReviewLogic.gs'];
// クライアント共有ロジック（<script> タグを剥がして読み込む）
const HTML_LOGIC_FILES = ['editgeom.html', 'quality.html', 'noveledit.html', 'bgedit.html', 'bgreviewui.html'];

const context = vm.createContext({ console });

// vm の別レルムで生成された配列・オブジェクトはプロトタイプが異なり
// deepStrictEqual が落ちるため、JSON 経由で正規化して比較する
const norm = (value) => JSON.parse(JSON.stringify(value));
for (const file of GS_FILES) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  vm.runInContext(source, context, { filename: file });
}
for (const file of HTML_LOGIC_FILES) {
  const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const source = html.replace(/<\/?script[^>]*>/g, '');
  vm.runInContext(source, context, { filename: file });
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ---- computeScenePropagation ----
// 入力: [{scene, subject, midCat, subCat, object}] の配列（行順）
// 出力: {values: 同じ長さの配列（伝播後の4項目）, conflicts: [{scene, field}]}

test('伝播: 同一シーンの空欄行に値が複製される', () => {
  const rows = [
    { scene: 1, subject: '斉藤', midCat: '葛藤', subCat: '', object: '' },
    { scene: 1, subject: '', midCat: '', subCat: '', object: '' },
    { scene: 1, subject: '', midCat: '', subCat: '', object: '' },
  ];
  const result = context.computeScenePropagation(rows);
  for (const value of result.values) {
    assert.strictEqual(value.subject, '斉藤');
    assert.strictEqual(value.midCat, '葛藤');
  }
  assert.deepStrictEqual(norm(result.conflicts), []);
});

test('伝播: 論理削除した行は、値を渡しも受け取りもしない', () => {
  const rows = [
    { scene: 1, subject: '消した行', midCat: '', subCat: '', object: '', deleted: true },
    { scene: 1, subject: '', midCat: '葛藤', subCat: '', object: '' },
    { scene: 1, subject: '斉藤', midCat: '', subCat: '', object: '' }
  ];
  const result = context.computeScenePropagation(rows);
  assert.deepStrictEqual(norm(result.values).map((v) => v.subject), ['消した行', '斉藤', '斉藤']);
  assert.strictEqual(result.values[0].midCat, '');
  assert.deepStrictEqual(norm(result.conflicts), []);
});

test('伝播: シーンが違う行には波及しない', () => {
  const rows = [
    { scene: 1, subject: '斉藤', midCat: '', subCat: '', object: '' },
    { scene: 2, subject: '', midCat: '', subCat: '', object: '' },
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].subject, '');
});

test('伝播: シーン未設定（空）の行は対象外', () => {
  const rows = [
    { scene: '', subject: '斉藤', midCat: '', subCat: '', object: '' },
    { scene: '', subject: '', midCat: '', subCat: '', object: '' },
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].subject, '');
});

test('伝播: 値の入った行が後方にあっても拾う', () => {
  const rows = [
    { scene: 3, subject: '', midCat: '', subCat: '', object: '' },
    { scene: 3, subject: '出世畑', midCat: '', subCat: '', object: '患者' },
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[0].subject, '出世畑');
  assert.strictEqual(result.values[0].object, '患者');
});

test('伝播: 同一シーン内で異なる非空値は競合として報告し、先勝ちで揃える', () => {
  const rows = [
    { scene: 1, subject: '斉藤', midCat: '', subCat: '', object: '' },
    { scene: 1, subject: '出世畑', midCat: '', subCat: '', object: '' },
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[0].subject, '斉藤');
  assert.strictEqual(result.values[1].subject, '斉藤');
  assert.deepStrictEqual(norm(result.conflicts), [{ scene: 1, field: 'subject' }]);
});

test('伝播: シーン番号は文字列でも数値でも同一視する', () => {
  const rows = [
    { scene: '2', subject: '佐藤', midCat: '', subCat: '', object: '' },
    { scene: 2, subject: '', midCat: '', subCat: '', object: '' },
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].subject, '佐藤');
});

// ---- computeKomaNumbers ----
// 入力: [{page, order}] の配列（行順・同一話の非削除行）
// 出力: 各行に対応する話内通し番号（ページ→ページ内読み順でソート）

test('コマ採番: ページ→読み順の昇順で1始まりの通し番号', () => {
  const rows = [
    { page: 4, order: 2 },
    { page: 3, order: 1 },
    { page: 3, order: 2 },
    { page: 4, order: 1 },
  ];
  const result = context.computeKomaNumbers(rows);
  assert.deepStrictEqual(norm(result), [4, 1, 2, 3]);
});

test('コマ採番: 単一ページ', () => {
  const rows = [
    { page: 1, order: 3 },
    { page: 1, order: 1 },
    { page: 1, order: 2 },
  ];
  assert.deepStrictEqual(norm(context.computeKomaNumbers(rows)), [3, 1, 2]);
});

test('コマ採番: 空入力は空配列', () => {
  assert.deepStrictEqual(norm(context.computeKomaNumbers([])), []);
});

// ---- 編集ジオメトリ（editgeom.html / クライアント共有） ----

test('ドラッグ矩形: 逆向きドラッグでも正の幅高さに正規化', () => {
  const rect = context.normRectFromDrag(0.8, 0.9, 0.2, 0.3);
  assert.deepStrictEqual(norm(rect), [0.2, 0.3, 0.6, 0.6]);
});

test('ドラッグ矩形: ページ外は 0〜1 に切り詰める', () => {
  const rect = context.normRectFromDrag(-0.5, 0.5, 1.5, 1.5);
  assert.deepStrictEqual(norm(rect), [0, 0.5, 1, 0.5]);
});

test('最小サイズ: 幅か高さが 0.02 未満なら不可', () => {
  assert.strictEqual(context.isBboxLargeEnough([0, 0, 0.02, 0.02]), true);
  assert.strictEqual(context.isBboxLargeEnough([0, 0, 0.019, 0.5]), false);
  assert.strictEqual(context.isBboxLargeEnough([0, 0, 0.5, 0.019]), false);
});

test('クライアント panel_id: GAS/Python と同一形式', () => {
  const id = context.newClientPanelId(7, () => 0.5);
  assert.match(id, /^p007-[0-9a-z]{4}$/);
  assert.match(context.newClientPanelId(1234, () => 0.999), /^p1234-[0-9a-z]{4}$/);
});

// ---- キー判定（editgeom.html / OS 間の互換性） ----
// Mac のキーボードには Delete キーが無く、delete キーは 'Backspace' を送る。
// Windows の Delete キーは 'Delete'。両方を受け付ける必要がある。

test('削除キー: Windows の Delete', () => {
  assert.strictEqual(context.isDeletePanelKey({ key: 'Delete' }), true);
});

test('削除キー: Mac の delete（Backspace）', () => {
  assert.strictEqual(context.isDeletePanelKey({ key: 'Backspace' }), true);
});

test('削除キー: 旧 IE/Edge の Del 表記', () => {
  assert.strictEqual(context.isDeletePanelKey({ key: 'Del' }), true);
});

test('削除キー: key 未対応環境は keyCode で判定', () => {
  assert.strictEqual(context.isDeletePanelKey({ keyCode: 46 }), true); // Delete
  assert.strictEqual(context.isDeletePanelKey({ keyCode: 8 }), true);  // Backspace
});

test('削除キー: 無関係なキーは false', () => {
  assert.strictEqual(context.isDeletePanelKey({ key: 'a' }), false);
  assert.strictEqual(context.isDeletePanelKey({ key: 'Enter' }), false);
  assert.strictEqual(context.isDeletePanelKey({}), false);
});

test('削除キー: 修飾キー併用は OS 側の操作なので false', () => {
  // Mac の Cmd+delete は「行頭まで削除」、Windows の Ctrl+Delete は「単語削除」
  assert.strictEqual(context.isDeletePanelKey({ key: 'Backspace', metaKey: true }), false);
  assert.strictEqual(context.isDeletePanelKey({ key: 'Delete', ctrlKey: true }), false);
  assert.strictEqual(context.isDeletePanelKey({ key: 'Backspace', altKey: true }), false);
});

test('Undo キー: Mac は Cmd+Z / Windows は Ctrl+Z', () => {
  assert.strictEqual(context.isUndoKey({ key: 'z', metaKey: true }), true);
  assert.strictEqual(context.isUndoKey({ key: 'z', ctrlKey: true }), true);
  assert.strictEqual(context.isUndoKey({ key: 'Z', metaKey: true }), true);
});

test('Undo キー: 修飾キー無しや Shift 併用（Redo）は false', () => {
  assert.strictEqual(context.isUndoKey({ key: 'z' }), false);
  assert.strictEqual(context.isUndoKey({ key: 'z', metaKey: true, shiftKey: true }), false);
  assert.strictEqual(context.isUndoKey({ key: 'y', ctrlKey: true }), false);
});

test('Undo キー: key 未対応環境は keyCode で判定', () => {
  assert.strictEqual(context.isUndoKey({ keyCode: 90, ctrlKey: true }), true);
  assert.strictEqual(context.isUndoKey({ keyCode: 90 }), false);
});

// ---- 移動・リサイズ（editgeom.html / Day 5b） ----
// bbox は正規化 [x, y, w, h]。ページ枠（0〜1）を出ない・最小サイズを割らない。

test('移動: 枠内なら大きさを保って平行移動する', () => {
  assert.deepStrictEqual(
    norm(context.moveBbox([0.1, 0.1, 0.2, 0.2], 0.1, 0.05)),
    [0.2, 0.15, 0.2, 0.2]
  );
});

test('移動: 左上にはみ出す分は端で止まり、大きさは変わらない', () => {
  assert.deepStrictEqual(
    norm(context.moveBbox([0.1, 0.1, 0.2, 0.3], -0.5, -0.5)),
    [0, 0, 0.2, 0.3]
  );
});

test('移動: 右下にはみ出す分も端で止まる', () => {
  assert.deepStrictEqual(
    norm(context.moveBbox([0.7, 0.6, 0.2, 0.3], 0.5, 0.5)),
    [0.8, 0.7, 0.2, 0.3]
  );
});

test('移動: 4桁に丸める', () => {
  const moved = context.moveBbox([0.1, 0.1, 0.2, 0.2], 0.123456, 0);
  assert.strictEqual(moved[0], 0.2235);
});

test('リサイズ: se ハンドルは右下だけを動かす', () => {
  assert.deepStrictEqual(
    norm(context.resizeBbox([0.1, 0.1, 0.2, 0.2], 'se', 0.5, 0.6)),
    [0.1, 0.1, 0.4, 0.5]
  );
});

test('リサイズ: nw ハンドルは左上を動かし、右下を固定する', () => {
  assert.deepStrictEqual(
    norm(context.resizeBbox([0.2, 0.2, 0.3, 0.3], 'nw', 0.05, 0.1)),
    [0.05, 0.1, 0.45, 0.4]
  );
});

test('リサイズ: n ハンドルは縦だけ変え、x と幅を保つ', () => {
  assert.deepStrictEqual(
    norm(context.resizeBbox([0.1, 0.2, 0.3, 0.3], 'n', 0.9, 0.05)),
    [0.1, 0.05, 0.3, 0.45]
  );
});

test('リサイズ: e ハンドルは横だけ変え、y と高さを保つ', () => {
  assert.deepStrictEqual(
    norm(context.resizeBbox([0.1, 0.2, 0.3, 0.3], 'e', 0.8, 0.9)),
    [0.1, 0.2, 0.7, 0.3]
  );
});

test('リサイズ: ページ外へのドラッグは 0〜1 に収める', () => {
  assert.deepStrictEqual(
    norm(context.resizeBbox([0.5, 0.5, 0.2, 0.2], 'se', 1.5, 1.5)),
    [0.5, 0.5, 0.5, 0.5]
  );
});

test('リサイズ: 最小サイズを割る操作は最小サイズで止まる', () => {
  // se を左上へ大きく引いても幅・高さは MIN_PANEL_SIZE_CLIENT を下回らない
  const resized = context.resizeBbox([0.1, 0.1, 0.3, 0.3], 'se', 0.0, 0.0);
  assert.deepStrictEqual(norm(resized), [0.1, 0.1, 0.02, 0.02]);
});

test('リサイズ: nw で反転させようとしても最小サイズで止まる', () => {
  // 右下 (0.4, 0.4) は固定。nw を右下より先に動かしても反転しない
  const resized = context.resizeBbox([0.1, 0.1, 0.3, 0.3], 'nw', 0.9, 0.9);
  assert.deepStrictEqual(norm(resized), [0.38, 0.38, 0.02, 0.02]);
});

test('リサイズ: 未知のハンドルは元の bbox を返す', () => {
  assert.deepStrictEqual(
    norm(context.resizeBbox([0.1, 0.1, 0.2, 0.2], 'xx', 0.5, 0.5)),
    [0.1, 0.1, 0.2, 0.2]
  );
});

test('ハンドル位置: 8方向が正しい座標に並ぶ', () => {
  const handles = context.handlePositions([0.2, 0.4, 0.4, 0.2]);
  const byName = {};
  handles.forEach((h) => { byName[h.handle] = [h.x, h.y]; });
  assert.strictEqual(handles.length, 8);
  assert.deepStrictEqual(norm(byName.nw), [0.2, 0.4]);
  assert.deepStrictEqual(norm(byName.n), [0.4, 0.4]);   // 上辺の中央
  assert.deepStrictEqual(norm(byName.ne), [0.6, 0.4]);
  assert.deepStrictEqual(norm(byName.e), [0.6, 0.5]);   // 右辺の中央
  assert.deepStrictEqual(norm(byName.se), [0.6, 0.6]);
  assert.deepStrictEqual(norm(byName.s), [0.4, 0.6]);
  assert.deepStrictEqual(norm(byName.sw), [0.2, 0.6]);
  assert.deepStrictEqual(norm(byName.w), [0.2, 0.5]);   // 左辺の中央
});

// ---- computeEditPlan（EditLogic.gs / 保存時のマージ計画） ----
// existing: [{panelId, bbox, deleted}]（対象ページの全行）
// edits:    [{panelId, bbox, deleted}]（クライアントの表示順 = 読み順）
// 返り値:   {updates: [{panelId, deleted, order, bboxFinal}], appends: [{panelId, bbox, order}]}

const EXISTING = [
  { panelId: 'p003-aaaa', bbox: [0.5, 0.0, 0.5, 0.5], deleted: false },
  { panelId: 'p003-bbbb', bbox: [0.0, 0.0, 0.5, 0.5], deleted: false },
];

test('編集計画: 変更なしなら bboxFinal は付かず order のみ振り直し', () => {
  const plan = context.computeEditPlan(EXISTING, [
    { panelId: 'p003-aaaa', bbox: [0.5, 0.0, 0.5, 0.5], deleted: false },
    { panelId: 'p003-bbbb', bbox: [0.0, 0.0, 0.5, 0.5], deleted: false },
  ]);
  assert.deepStrictEqual(norm(plan.updates), [
    { panelId: 'p003-aaaa', deleted: false, order: 1, bboxFinal: null },
    { panelId: 'p003-bbbb', deleted: false, order: 2, bboxFinal: null },
  ]);
  assert.deepStrictEqual(norm(plan.appends), []);
});

test('編集計画: 削除行は deleted=true で order は据え置き（null）', () => {
  const plan = context.computeEditPlan(EXISTING, [
    { panelId: 'p003-aaaa', bbox: [0.5, 0.0, 0.5, 0.5], deleted: true },
    { panelId: 'p003-bbbb', bbox: [0.0, 0.0, 0.5, 0.5], deleted: false },
  ]);
  assert.strictEqual(plan.updates[0].deleted, true);
  assert.strictEqual(plan.updates[0].order, null);
  // 生き残りは 1 から振り直す
  assert.strictEqual(plan.updates[1].order, 1);
});

test('編集計画: 新規コマは appends に入り末尾の order を得る', () => {
  const plan = context.computeEditPlan(EXISTING, [
    { panelId: 'p003-aaaa', bbox: [0.5, 0.0, 0.5, 0.5], deleted: false },
    { panelId: 'p003-bbbb', bbox: [0.0, 0.0, 0.5, 0.5], deleted: false },
    { panelId: 'p003-zzzz', bbox: [0.0, 0.6, 0.9, 0.3], deleted: false },
  ]);
  assert.deepStrictEqual(norm(plan.appends), [
    { panelId: 'p003-zzzz', bbox: [0.0, 0.6, 0.9, 0.3], order: 3 },
  ]);
});

test('編集計画: bbox が動いた既存コマだけ bboxFinal が付く', () => {
  const plan = context.computeEditPlan(EXISTING, [
    { panelId: 'p003-aaaa', bbox: [0.55, 0.05, 0.4, 0.4], deleted: false },
    { panelId: 'p003-bbbb', bbox: [0.0, 0.0, 0.5, 0.5], deleted: false },
  ]);
  assert.deepStrictEqual(norm(plan.updates[0].bboxFinal), [0.55, 0.05, 0.4, 0.4]);
  assert.strictEqual(plan.updates[1].bboxFinal, null);
});

test('編集計画: 最小サイズ未満の bbox はエラー', () => {
  assert.throws(() => {
    context.computeEditPlan(EXISTING, [
      { panelId: 'p003-aaaa', bbox: [0.5, 0.0, 0.01, 0.5], deleted: false },
      { panelId: 'p003-bbbb', bbox: [0.0, 0.0, 0.5, 0.5], deleted: false },
    ]);
  });
});

test('編集計画: 編集に含まれない既存 panel_id はエラー（全置換の契約）', () => {
  assert.throws(() => {
    context.computeEditPlan(EXISTING, [
      { panelId: 'p003-aaaa', bbox: [0.5, 0.0, 0.5, 0.5], deleted: false },
    ]);
  });
});

// ---- 品質判定（quality.html / Day 6） ----

test('conf 色分け: 0.85 以上は high（緑）', () => {
  assert.strictEqual(context.confColorLevel(0.99), 'high');
  assert.strictEqual(context.confColorLevel(0.85), 'high');
});

test('conf 色分け: 0.6〜0.85 未満は mid（黄）', () => {
  assert.strictEqual(context.confColorLevel(0.84), 'mid');
  assert.strictEqual(context.confColorLevel(0.6), 'mid');
});

test('conf 色分け: 0.6 未満は low（赤）', () => {
  assert.strictEqual(context.confColorLevel(0.59), 'low');
  assert.strictEqual(context.confColorLevel(0.25), 'low');
});

test('conf 色分け: 人手追加コマ（conf 無し）は none で赤扱いしない', () => {
  // 検出の閾値は 0.25 なので 0 や空は人手作成のコマを意味する
  assert.strictEqual(context.confColorLevel(0), 'none');
  assert.strictEqual(context.confColorLevel(''), 'none');
  assert.strictEqual(context.confColorLevel(null), 'none');
  assert.strictEqual(context.confColorLevel(undefined), 'none');
});

test('被覆率警告: 閾値未満は検出漏れの可能性を知らせる', () => {
  const text = context.coverageWarningText(0.62);
  assert.match(text, /62%/);
  assert.match(text, /検出漏れ/);
});

test('被覆率警告: 端数は切り捨てて表示する', () => {
  // 0.695 を四捨五入すると「被覆率70%なのに警告」と矛盾して見える
  assert.match(context.coverageWarningText(0.695), /69%/);
});

test('被覆率警告: 閾値以上は警告しない', () => {
  assert.strictEqual(context.coverageWarningText(0.7), null);
  assert.strictEqual(context.coverageWarningText(0.95), null);
  assert.strictEqual(context.coverageWarningText(1), null);
});

test('被覆率警告: 被覆率が不明なページは警告しない', () => {
  assert.strictEqual(context.coverageWarningText(null), null);
  assert.strictEqual(context.coverageWarningText(undefined), null);
  assert.strictEqual(context.coverageWarningText(''), null);
});

// ---- バッチ検出の進捗管理（BatchLogic.gs） ----
// GAS の実行時間上限（6分）を跨いで1巻（200ページ超）を処理するため、
// 進捗を保存して再開する。

test('次チャンク: 未開始なら開始ページから', () => {
  assert.deepStrictEqual(
    norm(context.nextDetectChunk({ startPage: 3, endPage: 20, nextPage: 3 }, 3)),
    { from: 3, to: 5 }
  );
});

test('次チャンク: 途中からの再開', () => {
  assert.deepStrictEqual(
    norm(context.nextDetectChunk({ startPage: 3, endPage: 20, nextPage: 12 }, 3)),
    { from: 12, to: 14 }
  );
});

test('次チャンク: 終端をまたがない', () => {
  assert.deepStrictEqual(
    norm(context.nextDetectChunk({ startPage: 3, endPage: 13, nextPage: 12 }, 3)),
    { from: 12, to: 13 }
  );
});

test('次チャンク: 完了済みなら null', () => {
  assert.strictEqual(
    context.nextDetectChunk({ startPage: 3, endPage: 20, nextPage: 21 }, 3),
    null
  );
});

test('進捗率: 処理済みページ数から算出する', () => {
  assert.strictEqual(
    context.detectProgressRatio({ startPage: 3, endPage: 12, nextPage: 3 }), 0
  );
  assert.strictEqual(
    context.detectProgressRatio({ startPage: 3, endPage: 12, nextPage: 8 }), 0.5
  );
  assert.strictEqual(
    context.detectProgressRatio({ startPage: 3, endPage: 12, nextPage: 13 }), 1
  );
});

test('進捗率: 1ページだけの範囲でも壊れない', () => {
  assert.strictEqual(
    context.detectProgressRatio({ startPage: 5, endPage: 5, nextPage: 5 }), 0
  );
  assert.strictEqual(
    context.detectProgressRatio({ startPage: 5, endPage: 5, nextPage: 6 }), 1
  );
});

test('ページ範囲の解析: "3-20" を範囲に変換する', () => {
  assert.deepStrictEqual(norm(context.parsePageRange('3-20')), { startPage: 3, endPage: 20 });
  assert.deepStrictEqual(norm(context.parsePageRange(' 3 - 20 ')), { startPage: 3, endPage: 20 });
});

test('ページ範囲の解析: 単一ページ指定も許す', () => {
  assert.deepStrictEqual(norm(context.parsePageRange('7')), { startPage: 7, endPage: 7 });
});

test('ページ範囲の解析: 不正な入力は null', () => {
  assert.strictEqual(context.parsePageRange('20-3'), null);   // 逆順
  assert.strictEqual(context.parsePageRange('0-5'), null);    // 0 始まり
  assert.strictEqual(context.parsePageRange('abc'), null);
  assert.strictEqual(context.parsePageRange(''), null);
});

// ---- バッチの失敗回復（BatchLogic.gs） ----
// 一時的な失敗（コールドスタートのタイムアウト等）で処理が永久に
// 止まらないよう、退避時間を空けて再試行し、続かない場合だけ諦める。

test('再試行の待ち時間: 失敗が続くほど長くする', () => {
  assert.strictEqual(context.retryDelaySeconds(0), 60);
  assert.strictEqual(context.retryDelaySeconds(1), 120);
  assert.strictEqual(context.retryDelaySeconds(2), 240);
});

test('再試行の待ち時間: 上限で頭打ちにする', () => {
  assert.strictEqual(context.retryDelaySeconds(10), 600);
});

test('チャンク幅: 失敗が続いたら小さくして通しやすくする', () => {
  assert.strictEqual(context.effectiveChunkSize(3, 0), 3);
  assert.strictEqual(context.effectiveChunkSize(3, 1), 2);
  assert.strictEqual(context.effectiveChunkSize(3, 2), 1);
});

test('チャンク幅: 1 を下回らない', () => {
  assert.strictEqual(context.effectiveChunkSize(3, 9), 1);
  assert.strictEqual(context.effectiveChunkSize(1, 5), 1);
});

test('中断判定: 連続失敗が上限に達したら諦める', () => {
  assert.strictEqual(context.shouldAbortBatch(0), false);
  assert.strictEqual(context.shouldAbortBatch(4), false);
  assert.strictEqual(context.shouldAbortBatch(5), true);
  assert.strictEqual(context.shouldAbortBatch(9), true);
});

// ---- 採番の範囲（Scene.gs） ----
// コマ番号は巻全体で一意、シーン番号は話ごとに1から振り直す。

test('コマ採番: 話をまたいでも巻全体で通し番号になる', () => {
  const rows = [
    { page: 4, order: 1 }, { page: 4, order: 2 },   // 第1話
    { page: 62, order: 1 }, { page: 62, order: 2 }, // 第2話
  ];
  assert.deepStrictEqual(norm(context.computeKomaNumbers(rows)), [1, 2, 3, 4]);
});

test('シーン採番: 話ごとに1から振り直す', () => {
  // 話が変わったら、シーン番号は 1 に戻る
  const rows = [
    { title: '第1話', scene: 1 }, { title: '第1話', scene: 1 },
    { title: '第1話', scene: 2 },
    { title: '第2話', scene: 1 }, { title: '第2話', scene: 2 },
  ];
  assert.deepStrictEqual(
    norm(context.renumberScenesPerChapter(rows)),
    [1, 1, 2, 1, 2]
  );
});

test('シーン採番: 連番に隙間があっても詰めて振り直す', () => {
  const rows = [
    { title: '第1話', scene: 3 }, { title: '第1話', scene: 7 },
    { title: '第1話', scene: 7 }, { title: '第1話', scene: 12 },
  ];
  assert.deepStrictEqual(norm(context.renumberScenesPerChapter(rows)), [1, 2, 2, 3]);
});

test('シーン採番: 未設定の行は空のまま残す', () => {
  const rows = [
    { title: '第1話', scene: '' }, { title: '第1話', scene: 5 },
    { title: '第1話', scene: '' },
  ];
  assert.deepStrictEqual(norm(context.renumberScenesPerChapter(rows)), ['', 1, '']);
});

test('シーン採番: 同じ話が離れて現れても同じ採番系列になる', () => {
  // 行順が話ごとにまとまっていない場合でも話単位で一貫させる
  const rows = [
    { title: '第1話', scene: 1 }, { title: '第2話', scene: 1 },
    { title: '第1話', scene: 2 },
  ];
  assert.deepStrictEqual(norm(context.renumberScenesPerChapter(rows)), [1, 1, 2]);
});

test('シーンの振り直し: 同じ題でも巻が違えば、別々に1から振る', () => {
  const rows = [
    { volume: '1巻', title: '第1話', scene: 4 },
    { volume: '2巻', title: '第1話', scene: 4 },
    { volume: '2巻', title: '第1話', scene: 6 }
  ];
  assert.deepStrictEqual(norm(context.renumberScenesPerChapter(rows)), [1, 1, 2]);
});

test('シーンの振り直し: 末尾の行に描き足したコマのシーンも、読む順（ページ・ページの中の順）で番号が付く', () => {
  const rows = [
    { title: 'A', scene: 1, page: 2, order: 1 },
    { title: 'A', scene: 3, page: 3, order: 2 },
    { title: 'A', scene: 4, page: 4, order: 1 },
    { title: 'A', scene: 2, page: 3, order: 1 }
  ];
  assert.deepStrictEqual(norm(context.renumberScenesPerChapter(rows)), [1, 3, 4, 2]);
});

test('漫画の分析の残り: 最後に送ったページより後ろを返す。前の版の進捗は、済んだページ数で決める', () => {
  const pages = [3, 4, 7].map((page) => ({ page }));
  const rest = (progress) => norm(context.remainingAnnotatePages(pages, progress)).map((p) => p.page);
  assert.deepStrictEqual(rest({ pageIndex: 0, lastPage: 0 }), [3, 4, 7]);
  assert.deepStrictEqual(rest({ pageIndex: 2, lastPage: 3 }), [4, 7]);
  assert.deepStrictEqual(rest({ pageIndex: 2 }), [7]);
  assert.deepStrictEqual(rest({ pageIndex: 3, lastPage: 7 }), []);
});

test('小説のシーン番号: 今回の結果が前からあるシーンと重なる章だけを、読む順に振り直す', () => {
  const C = context.PARAGRAPHS_COL;
  const row = (id, title, number, scene, deleted) => {
    const cells = new Array(context.PARAGRAPHS_HEADERS.length).fill('');
    Object.assign(cells, {
      [C.VOLUME - 1]: '1巻', [C.TITLE - 1]: title, [C.PARAGRAPH - 1]: number,
      [C.SCENE - 1]: scene, [C.PARAGRAPH_ID - 1]: id, [C.DELETED - 1]: Boolean(deleted)
    });
    return cells;
  };
  const scenesAfter = (rows, ids) => {
    context.separateTextScenes(rows, ids.map((id) => ({ paragraph_id: id, scene: 2 })));
    return rows.map((cells) => cells[C.SCENE - 1]);
  };
  // 行が読む順に並んでいなくても、段落の番号の順で振る。消した行と、まだシーンの無い行は触らない
  assert.deepStrictEqual(scenesAfter([
    row('d', '一', 4, 3), row('a', '一', 1, 1), row('b', '一', 2, 2), row('c', '一', 3, 2),
    row('x', '一', 5, 2, true), row('e', '一', 6, ''), row('z', '二', 1, 7)
  ], ['b']), [4, 1, 2, 3, 2, '', 7]);
  // 重ならなければ、人が付けた飛び番号も変えない
  assert.deepStrictEqual(scenesAfter([
    row('a', '一', 1, 1), row('b', '一', 2, 2), row('c', '一', 3, 5)
  ], ['b']), [1, 2, 5]);
});

test('シーンの振り直し: 削除だけに残る番号は変えず、生きているシーンの番号を取らない', () => {
  const rows = [
    { title: 'A', scene: 9, deleted: true },
    { title: 'A', scene: 3 },
    { title: 'A', scene: 3, deleted: true }
  ];
  assert.deepStrictEqual(norm(context.renumberScenesPerChapter(rows)), [9, 1, 1]);
});

test('実行の見分け: 中止済み・選び直し後の進捗は、同じ実行とみなさない', () => {
  assert.strictEqual(context.isSameRun({ startedAt: 1 }, { startedAt: 1 }), true);
  assert.strictEqual(context.isSameRun({ startedAt: 2 }, { startedAt: 1 }), false);
  assert.strictEqual(context.isSameRun(null, { startedAt: 1 }), false);
});

test('実行の見分け: 同じミリ秒に始めた別の話・巻は、同じ実行とみなさない（速い実行で取り違えた）', () => {
  const first = { startedAt: 5, work: '作品', volume: '1巻', title: '第1話' };
  assert.strictEqual(context.isSameRun(first, { startedAt: 5, work: '作品', volume: '1巻', title: '第2話' }), false);
  assert.strictEqual(context.isSameRun(first, { startedAt: 5, work: '作品', volume: '2巻', title: '第1話' }), false);
  assert.strictEqual(context.isSameRun(first, Object.assign({}, first)), true);
  // 古い控えには話・巻が無い。そのときは開始時刻だけで見る
  assert.strictEqual(context.isSameRun({ startedAt: 5 }, first), true);
});

test('同じ PDF: 別の巻数なら見つけ、同じ巻数のやり直しは通す', () => {
  const imported = [{ fileId: 'f1', volume: '1巻' }];
  assert.strictEqual(
    context.findSamePdfInOtherVolume([{ fileId: 'f1', volume: '1巻' }], imported), null);
  assert.deepStrictEqual(
    norm(context.findSamePdfInOtherVolume([{ fileId: 'f1', volume: '2巻' }], imported)),
    { volume: '2巻', other: '1巻' });
});

// ---- 話タイトルの割り当て（Structure.gs） ----

const CHAPTERS = [
  { title: '第1話 研修医の夜', startPage: 4, endPage: 61 },
  { title: '第2話 うなぎとゴッドハンド', startPage: 62, endPage: 87 },
];

test('話タイトル: 範囲内のページは対応する話になる', () => {
  assert.strictEqual(context.chapterTitleForPage(CHAPTERS, 4), '第1話 研修医の夜');
  assert.strictEqual(context.chapterTitleForPage(CHAPTERS, 61), '第1話 研修医の夜');
  assert.strictEqual(context.chapterTitleForPage(CHAPTERS, 62), '第2話 うなぎとゴッドハンド');
});

test('話タイトル: どの範囲にも入らないページは null', () => {
  // 表紙・目次など本編前のページ
  assert.strictEqual(context.chapterTitleForPage(CHAPTERS, 1), null);
  assert.strictEqual(context.chapterTitleForPage(CHAPTERS, 200), null);
});

test('話タイトル: 話構成が未取得なら null（従来どおりの動作に落ちる）', () => {
  assert.strictEqual(context.chapterTitleForPage([], 4), null);
});

// ---- 話構成の組み立て（StructureLogic.gs） ----
// ページ単位の読み取り結果から chapters を作る。API 側 api/structure.py と
// 同じ規則（扉ページを起点に、次話の直前まで）。

const pageInfo = (page, type, title, conf) =>
  ({ page, pageType: type, chapterTitle: title || '', confidence: conf === undefined ? 0.9 : conf });

test('話構成: 扉ページが話の開始になる', () => {
  const pages = [
    pageInfo(1, '表紙'), pageInfo(2, '目次'),
    pageInfo(3, '扉', '第1話'), pageInfo(4, '本編'), pageInfo(5, '本編'),
    pageInfo(6, '扉', '第2話'), pageInfo(7, '本編'),
  ];
  assert.deepStrictEqual(
    norm(context.buildChapters(pages).map((c) => [c.number, c.title, c.startPage, c.endPage])),
    [[1, '第1話', 3, 5], [2, '第2話', 6, 7]]
  );
});

test('話構成: 最終話の終端は本文の最後（奥付は含めない）', () => {
  const pages = [
    pageInfo(1, '扉', '第1話'), pageInfo(2, '本編'), pageInfo(3, '本編'),
    pageInfo(4, '奥付'),
  ];
  assert.strictEqual(context.buildChapters(pages)[0].endPage, 3);
});

test('話構成: ページ順が乱れていても正しく組み立てる', () => {
  const pages = [pageInfo(5, '本編'), pageInfo(3, '扉', '第1話'), pageInfo(4, '本編')];
  const c = context.buildChapters(pages)[0];
  assert.deepStrictEqual(norm([c.startPage, c.endPage]), [3, 5]);
});

test('話構成: 扉が無ければ話は作られない', () => {
  assert.deepStrictEqual(norm(context.buildChapters([pageInfo(1, '本編')])), []);
});

test('目次照合: 一致した話は確信度が上がる', () => {
  const chapters = context.buildChapters([pageInfo(3, '扉', '第1話 研修医の夜', 0.6), pageInfo(4, '本編')]);
  const checked = context.crossCheckWithToc(chapters, ['第1話 研修医の夜']);
  assert.strictEqual(checked[0].confidence, 1);
  assert.strictEqual(checked[0].tocMatched, true);
});

test('目次照合: 全角空白などの表記ゆれは吸収する', () => {
  const chapters = context.buildChapters([pageInfo(3, '扉', '第1話　研修医の夜'), pageInfo(4, '本編')]);
  assert.strictEqual(context.crossCheckWithToc(chapters, ['第1話 研修医の夜'])[0].tocMatched, true);
});

test('目次照合: 話数が目次と食い違えば取りこぼしとして報告する', () => {
  const chapters = context.buildChapters([
    pageInfo(3, '扉', '第1話'), pageInfo(4, '本編'),
    pageInfo(5, '扉', '第2話'), pageInfo(6, '本編'),
  ]);
  // 目次には3話あるのに2話しか見つかっていない
  const checked = context.crossCheckWithToc(chapters, ['第1話', '第2話', '第3話']);
  assert.ok(checked.every((c) => c.countMatchesToc === false));
});

test('目次照合: 目次が読めなければ補正しない', () => {
  const chapters = context.buildChapters([pageInfo(3, '扉', '第1話', 0.7), pageInfo(4, '本編')]);
  const checked = context.crossCheckWithToc(chapters, []);
  assert.strictEqual(checked[0].confidence, 0.7);
  assert.strictEqual(checked[0].tocMatched, null);
});

// ---- 重複行の検出（DedupeLogic.gs） ----
// GAS がタイムアウトして同じチャンクを再試行すると、サーバーは成功して
// いるため同じページが二重に書き込まれる。

test('重複検出: 同じキーの2回目以降のまとまりを重複とする', () => {
  // p4のコマ2行 → p5のコマ2行 → p4がもう一度（再試行による二重取込）
  const keys = ['p4', 'p4', 'p5', 'p5', 'p4', 'p4'];
  assert.deepStrictEqual(norm(context.duplicateIndices(keys)), [4, 5]);
});

test('隣り合う重複: 直前の行と同じキーで、対象にできる行だけを返す', () => {
  // null は論理削除済みの行。比べる相手にも、切れ目にもならない
  const keys = ['a', 'a', 'b', null, 'b', 'c', 'c', 'c'];
  const eligible = [true, true, true, true, true, true, false, true];
  assert.deepStrictEqual(norm(context.adjacentDuplicateIndices(keys, eligible)), [1, 4, 7],
    '人が書いた行（対象外）は残し、その次の同じキーの行は重複とする');
});

test('隣り合う重複: 離れて現れた同じキーは重複としない', () => {
  assert.deepStrictEqual(norm(context.adjacentDuplicateIndices(['a', 'b', 'a'], [true, true, true])), []);
});

test('整える内容: 隣り合う二重取込は論理削除として示す', () => {
  assert.deepStrictEqual(norm(context.describeTidyPlan({ adjacentDuplicates: 3 })),
    ['隣り合って二重に入ったコマ: 3行（論理削除。行は残す）']);
});

test('重複検出: 重複が無ければ空', () => {
  assert.deepStrictEqual(norm(context.duplicateIndices(['p4', 'p4', 'p5'])), []);
});

test('重複検出: 同じページが3回現れたら2回目と3回目を重複とする', () => {
  assert.deepStrictEqual(
    norm(context.duplicateIndices(['p4', 'p5', 'p4', 'p6', 'p4'])), [2, 4]
  );
});

test('重複検出: 空入力', () => {
  assert.deepStrictEqual(norm(context.duplicateIndices([])), []);
});

test('未取込ページの抽出: 既にあるページは除く', () => {
  const existing = { 4: true, 5: true };
  const incoming = [{ page: 4 }, { page: 6 }, { page: 7 }];
  assert.deepStrictEqual(
    norm(context.pagesNotYetImported(existing, incoming).map((p) => p.page)),
    [6, 7]
  );
});

test('未取込ページの抽出: 既存が空なら全部返す', () => {
  const incoming = [{ page: 4 }, { page: 5 }];
  assert.strictEqual(context.pagesNotYetImported({}, incoming).length, 2);
});

test('未取込ページの抽出: 全部取込済みなら空', () => {
  assert.deepStrictEqual(
    norm(context.pagesNotYetImported({ 4: true }, [{ page: 4 }])), []
  );
});

// ---- 名簿への追記（CharacterLogic.gs） ----
// _characters を人手で用意しなくても分析できるよう、AI が読み取った
// 人物名をそのまま名簿にする。チャンクをまたいで重複させない。

test('名簿追記: 既存に無い名前だけを返す', () => {
  assert.deepStrictEqual(
    norm(context.newCharacterNames(['斉藤'], ['斉藤', '院長'])), ['院長']
  );
});

test('名簿追記: 同じ名前が複数来ても1つにする', () => {
  assert.deepStrictEqual(
    norm(context.newCharacterNames([], ['院長', '院長'])), ['院長']
  );
});

test('名簿追記: 「不明」と空文字は名簿に入れない', () => {
  assert.deepStrictEqual(
    norm(context.newCharacterNames([], ['不明', '', '  ', '斉藤'])), ['斉藤']
  );
});

test('名簿追記: 前後の空白を除いて比較する', () => {
  assert.deepStrictEqual(norm(context.newCharacterNames([' 斉藤'], ['斉藤 '])), []);
});

test('名簿追記: 追記すべきものが無ければ空', () => {
  assert.deepStrictEqual(norm(context.newCharacterNames(['斉藤'], [])), []);
});

// ---- 複数巻の入力解析（VolumeListLogic.gs） ----
// 1行に1巻ずつ貼り付けて、まとめて検出できるようにする。

test('複数巻: 1行1URL なら行の順に巻数を振る', () => {
  const entries = context.parseVolumeList(
    'https://drive.google.com/file/d/AAA/view\nhttps://drive.google.com/file/d/BBB/view'
  );
  assert.deepStrictEqual(norm(entries.map((e) => e.volume)), ['1巻', '2巻']);
  assert.ok(entries[0].source.indexOf('AAA') >= 0);
});

test('複数巻: カンマの前に巻数を書けば優先する', () => {
  const entries = context.parseVolumeList('5巻, https://drive.google.com/file/d/AAA/view');
  assert.strictEqual(entries[0].volume, '5巻');
  assert.strictEqual(entries[0].source, 'https://drive.google.com/file/d/AAA/view');
});

test('複数巻: タブ区切りでも巻数を読む', () => {
  const entries = context.parseVolumeList('3巻\thttps://drive.google.com/file/d/AAA/view');
  assert.strictEqual(entries[0].volume, '3巻');
  assert.strictEqual(entries[0].source, 'https://drive.google.com/file/d/AAA/view');
});

test('複数巻: 空行と前後の空白は無視する', () => {
  const entries = context.parseVolumeList('\n  https://x/d/AAA/view  \n\n  \n');
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].source, 'https://x/d/AAA/view');
});

test('複数巻: 自動採番は空行を飛ばして詰める', () => {
  const entries = context.parseVolumeList('https://x/AAA\n\nhttps://x/BBB');
  assert.deepStrictEqual(norm(entries.map((e) => e.volume)), ['1巻', '2巻']);
});

test('複数巻: 指定と省略が混ざっても行の位置で採番する', () => {
  const entries = context.parseVolumeList('https://x/AAA\n7巻,https://x/BBB\nhttps://x/CCC');
  assert.deepStrictEqual(norm(entries.map((e) => e.volume)), ['1巻', '7巻', '3巻']);
});

test('複数巻: 空入力なら空配列', () => {
  assert.deepStrictEqual(norm(context.parseVolumeList('')), []);
  assert.deepStrictEqual(norm(context.parseVolumeList('   \n  ')), []);
});

test('複数巻: URL にカンマが無くても巻数指定と誤認しない', () => {
  const entries = context.parseVolumeList('https://drive.google.com/file/d/A,B/view');
  assert.strictEqual(entries[0].volume, '1巻');
  assert.strictEqual(entries[0].source, 'https://drive.google.com/file/d/A,B/view');
});

// ---- 巻の切り替え（BatchLogic.gs） ----
// 複数巻を順番に処理する。1巻終わるごとに次の巻の初期状態へ移る。

test('巻切替: 次の巻があれば構造読み取りからやり直す', () => {
  const progress = {
    queue: [{ fileId: 'AAA', volume: '1巻' }, { fileId: 'BBB', volume: '2巻' }],
    queueIndex: 0,
    phase: 'images', fileId: 'AAA', volume: '1巻',
    nextPage: 210, structureNextPage: 210, imageIndex: 9, panelCount: 1200
  };
  assert.strictEqual(context.advanceToNextVolume(progress), true);
  assert.strictEqual(progress.queueIndex, 1);
  assert.strictEqual(progress.fileId, 'BBB');
  assert.strictEqual(progress.volume, '2巻');
  assert.strictEqual(progress.phase, 'structure');
  assert.strictEqual(progress.structureNextPage, 1);
  assert.strictEqual(progress.imageIndex, 0);
});

test('巻切替: コマ数は巻をまたいで積み上げる', () => {
  const progress = {
    queue: [{ fileId: 'AAA', volume: '1巻' }, { fileId: 'BBB', volume: '2巻' }],
    queueIndex: 0, panelCount: 1200
  };
  context.advanceToNextVolume(progress);
  assert.strictEqual(progress.panelCount, 1200);
});

test('巻切替: 最後の巻なら false を返して何も変えない', () => {
  const progress = {
    queue: [{ fileId: 'AAA', volume: '1巻' }],
    queueIndex: 0, phase: 'images', fileId: 'AAA', volume: '1巻'
  };
  assert.strictEqual(context.advanceToNextVolume(progress), false);
  assert.strictEqual(progress.queueIndex, 0);
  assert.strictEqual(progress.phase, 'images');
});

test('巻切替: queue が無い旧い進捗でも壊れない', () => {
  const progress = { phase: 'images', fileId: 'AAA', volume: '1巻' };
  assert.strictEqual(context.advanceToNextVolume(progress), false);
});

test('巻切替: 失敗回数は巻ごとに数え直す', () => {
  const progress = {
    queue: [{ fileId: 'AAA', volume: '1巻' }, { fileId: 'BBB', volume: '2巻' }],
    queueIndex: 0, failureCount: 2, lastError: '前の巻のエラー'
  };
  context.advanceToNextVolume(progress);
  assert.strictEqual(progress.failureCount, 0);
  assert.strictEqual(progress.lastError, '');
});

test('複数巻: 巻数の重複を検出する', () => {
  // コマ番号は巻の中で一意に振られるため、同じ巻数が2つあると混ざる
  assert.deepStrictEqual(
    norm(context.duplicateVolumeNames([
      { volume: '1巻' }, { volume: '2巻' }, { volume: '1巻' }
    ])),
    ['1巻']
  );
});

test('複数巻: 重複が無ければ空', () => {
  assert.deepStrictEqual(
    norm(context.duplicateVolumeNames([{ volume: '1巻' }, { volume: '2巻' }])), []
  );
});

test('複数巻: 同じ巻数が3つあっても1回だけ報告する', () => {
  assert.deepStrictEqual(
    norm(context.duplicateVolumeNames([
      { volume: '1巻' }, { volume: '1巻' }, { volume: '1巻' }
    ])),
    ['1巻']
  );
});

test('巻切替: 画像だけの処理なら画像フェーズから始める', () => {
  const progress = {
    queue: [{ fileId: 'AAA', volume: '1巻' }, { fileId: 'BBB', volume: '2巻' }],
    queueIndex: 0, imagesOnly: true, phase: 'images'
  };
  context.advanceToNextVolume(progress);
  assert.strictEqual(progress.phase, 'images');
});

// ---- 巻の突き合わせ（VolumeListLogic.gs） ----
// 巻の列を足す前のデータは巻が空。どちら側が空でも突き合わせられないと、
// 既存データのコマが1つも表示されなくなる。

test('巻の一致: 同じ巻なら true', () => {
  assert.strictEqual(context.sameVolume('1巻', '1巻'), true);
});

test('巻の一致: 違う巻なら false', () => {
  assert.strictEqual(context.sameVolume('1巻', '2巻'), false);
});

test('巻の一致: 行の巻が空なら受け入れる（古いデータ）', () => {
  assert.strictEqual(context.sameVolume('', '1巻'), true);
});

test('巻の一致: 求める巻が空でも受け入れる（古い pages 行からの問い合わせ）', () => {
  // これが false だと、既存データでコマが1つも表示されなくなる
  assert.strictEqual(context.sameVolume('1巻', ''), true);
});

test('巻の一致: 両方空なら true', () => {
  assert.strictEqual(context.sameVolume('', ''), true);
});

test('巻の一致: null や undefined は空として扱う', () => {
  assert.strictEqual(context.sameVolume(null, '1巻'), true);
  assert.strictEqual(context.sameVolume('1巻', undefined), true);
});

// ---- 作品の識別とフォルダ名（VolumeListLogic.gs） ----
// 1つのスプレッドシートで複数作品を扱うため、ページは
// （作品, 巻, ページ番号）で識別する。

test('作品の一致: 同じ作品なら true', () => {
  assert.strictEqual(context.sameWork('ブラよろ', 'ブラよろ'), true);
});

test('作品の一致: 違う作品なら false', () => {
  assert.strictEqual(context.sameWork('ブラよろ', '絶望に効くクスリ'), false);
});

test('作品の一致: 作品列を足す前の行（空）は受け入れる', () => {
  assert.strictEqual(context.sameWork('', 'ブラよろ'), true);
  assert.strictEqual(context.sameWork('ブラよろ', ''), true);
});

test('ページキー: 作品・巻・ページの3つで一意になる', () => {
  const a = context.pageKey('ブラよろ', '1巻', 3);
  const b = context.pageKey('絶望に効くクスリ', '1巻', 3);
  assert.notStrictEqual(a, b);
  assert.strictEqual(a, context.pageKey('ブラよろ', '1巻', 3));
});

test('ページキー: 巻とページの境界が混ざらない', () => {
  // '1' + '23' と '12' + '3' が同じキーにならないこと
  assert.notStrictEqual(
    context.pageKey('W', '1', 23), context.pageKey('W', '12', 3)
  );
});

test('フォルダ名: Drive が嫌う文字を落とす', () => {
  assert.strictEqual(context.sanitizeFolderName('ブラ/よろ'), 'ブラよろ');
  assert.strictEqual(context.sanitizeFolderName('a\\b:c*d?e'), 'abcde');
});

test('フォルダ名: 前後の空白を除き、連続する空白を1つにする', () => {
  assert.strictEqual(context.sanitizeFolderName('  ブラ   よろ  '), 'ブラ よろ');
});

test('フォルダ名: 実体が無ければ空文字（呼び出し側で弾く）', () => {
  assert.strictEqual(context.sanitizeFolderName('   '), '');
  assert.strictEqual(context.sanitizeFolderName('///'), '');
});

test('フォルダ名: 長すぎる名前は切り詰める', () => {
  const long = 'あ'.repeat(200);
  assert.ok(context.sanitizeFolderName(long).length <= 100);
});

// ---- ビューワーのページ一覧（ViewerLogic.gs） ----
// 構造読み取りは全ページ分の pages 行を作るため、まだ検出が届いて
// いないページや表紙・目次も一覧に出てしまう。コマの無いページは
// 選べても何も表示できないので外す。

test('一覧: コマが1つも無いページを外す', () => {
  const pages = [
    { volume: '1巻', page: 1 },   // 表紙
    { volume: '1巻', page: 3 },
    { volume: '1巻', page: 70 }   // 未検出
  ];
  const hasPanels = { 3: ['1巻'] };
  assert.deepStrictEqual(
    norm(context.pagesWithPanels(pages, hasPanels).map((p) => p.page)), [3]
  );
});

test('一覧: 巻が違えば別のページとして扱う', () => {
  const pages = [
    { volume: '1巻', page: 3 },
    { volume: '2巻', page: 3 }
  ];
  const hasPanels = { 3: ['2巻'] };
  assert.deepStrictEqual(
    norm(context.pagesWithPanels(pages, hasPanels).map((p) => p.volume)), ['2巻']
  );
});

test('一覧: 論理削除だけのページは残す（編集で戻せるように）', () => {
  const pages = [{ volume: '1巻', page: 5 }];
  const hasPanels = { 5: ['1巻'] };
  assert.strictEqual(context.pagesWithPanels(pages, hasPanels).length, 1);
});

test('一覧: 巻が空の古いデータも拾う', () => {
  const pages = [{ volume: '', page: 3 }];
  const hasPanels = { 3: [''] };
  assert.strictEqual(context.pagesWithPanels(pages, hasPanels).length, 1);
});

test('一覧: コマが1つも無ければ空', () => {
  const pages = [{ volume: '1巻', page: 3 }];
  assert.deepStrictEqual(norm(context.pagesWithPanels(pages, {})), []);
});

test('一覧: 空入力', () => {
  assert.deepStrictEqual(norm(context.pagesWithPanels([], {})), []);
});

test('一覧: pages に巻があり panels が空でも拾う（鍵の完全一致にしない）', () => {
  // 列を足す前後が混ざった状態。ここを外すと全ページが消える
  const pages = [{ volume: '1巻', page: 3 }];
  const hasPanels = { 3: [''] };
  assert.strictEqual(context.pagesWithPanels(pages, hasPanels).length, 1);
});

test('一覧: panels に巻があり pages が空でも拾う', () => {
  const pages = [{ volume: '', page: 3 }];
  const hasPanels = { 3: ['1巻'] };
  assert.strictEqual(context.pagesWithPanels(pages, hasPanels).length, 1);
});

test('一覧: 巻が両方入っていて食い違うなら外す', () => {
  const pages = [{ volume: '1巻', page: 3 }];
  const hasPanels = { 3: ['2巻'] };
  assert.deepStrictEqual(norm(context.pagesWithPanels(pages, hasPanels)), []);
});

test('一覧: 同じページ番号が複数巻にあっても、合う巻だけ拾う', () => {
  const pages = [
    { volume: '1巻', page: 3 },
    { volume: '2巻', page: 3 }
  ];
  const hasPanels = { 3: ['2巻'] };
  assert.deepStrictEqual(
    norm(context.pagesWithPanels(pages, hasPanels).map((p) => p.volume)), ['2巻']
  );
});

// ---- 行の整理（CompactLogic.gs） ----
// 検出は panels の末尾に追記する。初期セットアップがチェックボックスを
// 全行に入れて getLastRow を膨らませるため、データが下の方から始まり
// 空行の帯ができていた。整理で空行を落とし、読む順に並べ替える。

test('整理: panel_id の無い行を落とす', () => {
  const rows = [
    { panelId: '', work: 'W', volume: '1巻', page: 0, koma: 0 },
    { panelId: 'p003-aa', work: 'W', volume: '1巻', page: 3, koma: 1 }
  ];
  assert.deepStrictEqual(
    norm(context.compactPanelRows(rows).map((r) => r.panelId)), ['p003-aa']
  );
});

test('整理: 作品 → 巻 → ページ → コマ の順に並べる', () => {
  const rows = [
    { panelId: 'a', work: 'B', volume: '1巻', page: 3, koma: 1 },
    { panelId: 'b', work: 'A', volume: '2巻', page: 1, koma: 1 },
    { panelId: 'c', work: 'A', volume: '1巻', page: 5, koma: 2 },
    { panelId: 'd', work: 'A', volume: '1巻', page: 5, koma: 1 },
    { panelId: 'e', work: 'A', volume: '1巻', page: 4, koma: 9 }
  ];
  assert.deepStrictEqual(
    norm(context.compactPanelRows(rows).map((r) => r.panelId)),
    ['e', 'd', 'c', 'b', 'a']
  );
});

test('整理: 巻は数値として並べる（10巻が2巻の前に来ない）', () => {
  const rows = [
    { panelId: 'a', work: 'A', volume: '10巻', page: 1, koma: 1 },
    { panelId: 'b', work: 'A', volume: '2巻', page: 1, koma: 1 }
  ];
  assert.deepStrictEqual(
    norm(context.compactPanelRows(rows).map((r) => r.panelId)), ['b', 'a']
  );
});

test('整理: 論理削除された行も残す（履歴を消さない）', () => {
  const rows = [
    { panelId: 'p003-aa', work: 'W', volume: '1巻', page: 3, koma: 1, deleted: true }
  ];
  assert.strictEqual(context.compactPanelRows(rows).length, 1);
});

test('整理: 既に整っていれば順序を変えない', () => {
  const rows = [
    { panelId: 'a', work: 'W', volume: '1巻', page: 3, koma: 1 },
    { panelId: 'b', work: 'W', volume: '1巻', page: 3, koma: 2 }
  ];
  assert.deepStrictEqual(
    norm(context.compactPanelRows(rows).map((r) => r.panelId)), ['a', 'b']
  );
});

test('整理: 空入力', () => {
  assert.deepStrictEqual(norm(context.compactPanelRows([])), []);
});

test('巻の数値化: 先頭の数字を取る', () => {
  assert.strictEqual(context.volumeSortKey('10巻'), 10);
  assert.strictEqual(context.volumeSortKey('第2巻'), 2);
});

test('巻の数値化: 数字が無ければ0（文字列側で比較される）', () => {
  assert.strictEqual(context.volumeSortKey('上巻'), 0);
  assert.strictEqual(context.volumeSortKey(''), 0);
});

// ---- コマ番号の振り直し（CompactLogic.gs） ----
// 検出は「既存の最大値＋1」で採番するため、取り込みが前後に分かれると
// 番号が取り込み順になる（p.70〜が1〜636、後から入ったp.4〜が637〜）。
// コマ番号は巻の中でページ順の通し番号でなければならない。

test('コマ番号: 巻の中でページ順に振り直す', () => {
  const rows = [
    { work: 'W', volume: '1巻', page: 70, order: 1, koma: 1 },
    { work: 'W', volume: '1巻', page: 4, order: 1, koma: 637 },
    { work: 'W', volume: '1巻', page: 4, order: 2, koma: 638 },
    { work: 'W', volume: '1巻', page: 70, order: 2, koma: 2 }
  ];
  assert.deepStrictEqual(
    norm(context.assignKomaNumbers(rows)), [3, 1, 2, 4]
  );
});

test('コマ番号: 巻ごとに1から振り直す', () => {
  const rows = [
    { work: 'W', volume: '1巻', page: 3, order: 1, koma: 0 },
    { work: 'W', volume: '2巻', page: 3, order: 1, koma: 0 },
    { work: 'W', volume: '2巻', page: 4, order: 1, koma: 0 }
  ];
  assert.deepStrictEqual(norm(context.assignKomaNumbers(rows)), [1, 1, 2]);
});

test('コマ番号: 作品が違えば別に振る', () => {
  const rows = [
    { work: 'A', volume: '1巻', page: 3, order: 1, koma: 0 },
    { work: 'B', volume: '1巻', page: 3, order: 1, koma: 0 }
  ];
  assert.deepStrictEqual(norm(context.assignKomaNumbers(rows)), [1, 1]);
});

test('コマ番号: 同じページ内はページ内読み順で並ぶ', () => {
  const rows = [
    { work: 'W', volume: '1巻', page: 5, order: 3, koma: 0 },
    { work: 'W', volume: '1巻', page: 5, order: 1, koma: 0 },
    { work: 'W', volume: '1巻', page: 5, order: 2, koma: 0 }
  ];
  assert.deepStrictEqual(norm(context.assignKomaNumbers(rows)), [3, 1, 2]);
});

test('コマ番号: 論理削除された行は番号を持たない', () => {
  // 削除済みに番号を振ると、生きているコマの通し番号に穴が開く
  const rows = [
    { work: 'W', volume: '1巻', page: 3, order: 1, koma: 0 },
    { work: 'W', volume: '1巻', page: 3, order: 2, koma: 0, deleted: true },
    { work: 'W', volume: '1巻', page: 3, order: 3, koma: 0 }
  ];
  assert.deepStrictEqual(norm(context.assignKomaNumbers(rows)), [1, '', 2]);
});

test('コマ番号: 空入力', () => {
  assert.deepStrictEqual(norm(context.assignKomaNumbers([])), []);
});

// ---- ページ画像の重複（ImageLogic.gs） ----
// 画像の保存は常に新規作成していたため、同じページを取り込み直すたびに
// 同名のファイルが増えていた。どれを残してどれを捨てるかを決める。

test('画像重複: 同名が複数あれば、シートが参照している1つを残す', () => {
  const files = [
    { id: 'old', name: 'W_1巻_page_004.jpg' },
    { id: 'new', name: 'W_1巻_page_004.jpg' }
  ];
  assert.deepStrictEqual(
    norm(context.duplicateImageFileIds(files, { new: true })), ['old']
  );
});

test('画像重複: 参照が無ければ最後の1つを残す', () => {
  const files = [
    { id: 'a', name: 'p.jpg' },
    { id: 'b', name: 'p.jpg' },
    { id: 'c', name: 'p.jpg' }
  ];
  assert.deepStrictEqual(norm(context.duplicateImageFileIds(files, {})), ['a', 'b']);
});

test('画像重複: 名前が違えば捨てない', () => {
  const files = [
    { id: 'a', name: 'p004.jpg' },
    { id: 'b', name: 'p005.jpg' }
  ];
  assert.deepStrictEqual(norm(context.duplicateImageFileIds(files, {})), []);
});

test('画像重複: 参照されているものが複数あれば1つだけ残す', () => {
  // シート側が壊れている場合でも、残すのは1つ
  const files = [
    { id: 'a', name: 'p.jpg' },
    { id: 'b', name: 'p.jpg' }
  ];
  const trashed = context.duplicateImageFileIds(files, { a: true, b: true });
  assert.strictEqual(trashed.length, 1);
});

test('画像重複: 1つだけなら捨てない', () => {
  assert.deepStrictEqual(
    norm(context.duplicateImageFileIds([{ id: 'a', name: 'p.jpg' }], {})), []
  );
});

test('画像重複: 空入力', () => {
  assert.deepStrictEqual(norm(context.duplicateImageFileIds([], {})), []);
  assert.deepStrictEqual(norm(context.duplicateImageFileIds(null, null)), []);
});

test('画像の名前: 作品・巻・ページで一意になる', () => {
  const a = context.pageImageName('ブラよろ', '1巻', 4, 'image/jpeg');
  const b = context.pageImageName('ブラよろ', '2巻', 4, 'image/jpeg');
  const c = context.pageImageName('別作品', '1巻', 4, 'image/jpeg');
  assert.notStrictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.ok(a.indexOf('004') >= 0, a);
});

test('画像の名前: 拡張子が MIME に従う', () => {
  assert.ok(context.pageImageName('W', '1巻', 4, 'image/png').endsWith('.png'));
  assert.ok(context.pageImageName('W', '1巻', 4, 'image/jpeg').endsWith('.jpg'));
});

// ---- シーン単位の登場人物・感情の伝播（Scene.gs） ----
// シーンの登場人物とシーンの感情もシーン単位の項目なので、同一シーンの
// 全行に複製する（コマ単位の項目は複製しない）。

test('伝播: シーンの登場人物を同一シーンの全行に複製する', () => {
  const rows = [
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '斉藤,患者1', sceneEmotion: '' },
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '', sceneEmotion: '' }
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].sceneChars, '斉藤,患者1');
});

test('伝播: シーンの感情を同一シーンの全行に複製する', () => {
  const rows = [
    { scene: '2', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '', sceneEmotion: '斉藤:気配り:患者1' },
    { scene: '2', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '', sceneEmotion: '' }
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].sceneEmotion, '斉藤:気配り:患者1');
});

test('伝播: 別のシーンには広げない', () => {
  const rows = [
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '斉藤', sceneEmotion: '' },
    { scene: '2', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '', sceneEmotion: '' }
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].sceneChars, '');
});

test('伝播: 同一シーンで値が食い違えば衝突として報告する', () => {
  const rows = [
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '斉藤', sceneEmotion: '' },
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      sceneChars: '院長', sceneEmotion: '' }
  ];
  const result = context.computeScenePropagation(rows);
  const fields = result.conflicts.map((c) => c.field);
  assert.ok(fields.indexOf('sceneChars') >= 0, JSON.stringify(fields));
});

// ---- 列の並べ替え（MigrateLogic.gs） ----
// 列の順番を変えると、既存の行は中身が別の列に読まれてしまう。
// 見出しの名前で対応づけて並べ替える。

test('列移行: 見出しの名前で値を移す', () => {
  const oldHeaders = ['巻数', '備考', 'conf'];
  const newHeaders = ['巻数', '備考', 'あらすじ', 'conf'];
  const rows = [['1巻', 'メモ', 0.9]];
  assert.deepStrictEqual(
    norm(context.remapRowsByHeader(oldHeaders, newHeaders, rows)),
    [['1巻', 'メモ', '', 0.9]]
  );
});

test('列移行: 並びが入れ替わっても中身が付いていく', () => {
  const oldHeaders = ['conf', '巻数'];
  const newHeaders = ['巻数', 'conf'];
  assert.deepStrictEqual(
    norm(context.remapRowsByHeader(oldHeaders, newHeaders, [[0.9, '1巻']])),
    [['1巻', 0.9]]
  );
});

test('列移行: 新しい列は空で埋める', () => {
  const result = context.remapRowsByHeader(['巻数'], ['巻数', 'あらすじ'], [['1巻']]);
  assert.strictEqual(result[0][1], '');
});

test('列移行: 無くなった列は捨てる', () => {
  const result = context.remapRowsByHeader(
    ['巻数', '不要'], ['巻数'], [['1巻', '捨てる値']]
  );
  assert.deepStrictEqual(norm(result), [['1巻']]);
});

test('列移行: 値が false でも保つ（確認済のチェックボックス）', () => {
  const result = context.remapRowsByHeader(
    ['確認済', '巻数'], ['巻数', '確認済'], [[false, '1巻']]
  );
  assert.strictEqual(result[0][1], false);
});

test('列移行: 見出しの前後の空白を無視して突き合わせる', () => {
  const result = context.remapRowsByHeader(
    [' 巻数 '], ['巻数'], [['1巻']]
  );
  assert.strictEqual(result[0][0], '1巻');
});

test('列移行: 行が短くても落ちない', () => {
  const result = context.remapRowsByHeader(
    ['巻数', '備考'], ['備考', '巻数'], [['1巻']]
  );
  assert.deepStrictEqual(norm(result), [['', '1巻']]);
});

test('列移行: 空入力', () => {
  assert.deepStrictEqual(norm(context.remapRowsByHeader(['A'], ['A'], [])), []);
});

test('列移行: 並べ替えが要るかを判定する', () => {
  assert.strictEqual(context.needsColumnMigration(['A', 'B'], ['A', 'B']), false);
  assert.strictEqual(context.needsColumnMigration(['A', 'B'], ['B', 'A']), true);
  assert.strictEqual(context.needsColumnMigration(['A'], ['A', 'B']), true);
  assert.strictEqual(context.needsColumnMigration([], ['A']), false);
});

test('伝播: あらすじを同一シーンの全行に複製する', () => {
  const rows = [
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      synopsis: '斉藤が患者を診る', sceneChars: '', sceneEmotion: '' },
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      synopsis: '', sceneChars: '', sceneEmotion: '' }
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].synopsis, '斉藤が患者を診る');
});

test('伝播: あらすじは別のシーンへ広げない', () => {
  const rows = [
    { scene: '1', subject: '', midCat: '', subCat: '', object: '',
      synopsis: '診察', sceneChars: '', sceneEmotion: '' },
    { scene: '2', subject: '', midCat: '', subCat: '', object: '',
      synopsis: '', sceneChars: '', sceneEmotion: '' }
  ];
  const result = context.computeScenePropagation(rows);
  assert.strictEqual(result.values[1].synopsis, '');
});

// ---- _meta の項目整理 ----

test('meta移行: 残す項目の値を引き継ぐ', () => {
  const rows = [['著作者名', '佐藤秀峰'], ['モデル名', 'yolov8']];
  assert.deepStrictEqual(
    norm(context.remapMetaRows(rows, ['著作者名', 'モデル名'])),
    [['著作者名', '佐藤秀峰'], ['モデル名', 'yolov8']]
  );
});

test('meta移行: 並びが変わっても名前で値を追う', () => {
  const rows = [['モデル名', 'yolov8'], ['著作者名', '佐藤秀峰']];
  assert.deepStrictEqual(
    norm(context.remapMetaRows(rows, ['著作者名', 'モデル名'])),
    [['著作者名', '佐藤秀峰'], ['モデル名', 'yolov8']]
  );
});

test('meta移行: 無くなった項目は落とす', () => {
  const rows = [['作品名', 'ブラよろ'], ['モデル名', 'yolov8']];
  assert.deepStrictEqual(
    norm(context.remapMetaRows(rows, ['モデル名'])),
    [['モデル名', 'yolov8']]
  );
});

test('meta移行: 増えた項目は空で足す', () => {
  const rows = [['モデル名', 'yolov8']];
  assert.deepStrictEqual(
    norm(context.remapMetaRows(rows, ['モデル名', '検出実行日時'])),
    [['モデル名', 'yolov8'], ['検出実行日時', '']]
  );
});

test('meta移行: 空のシートからでも項目を作れる', () => {
  assert.deepStrictEqual(
    norm(context.remapMetaRows([], ['モデル名'])),
    [['モデル名', '']]
  );
});

test('meta移行: 日時などの型を壊さない', () => {
  const at = new Date('2026-09-23T00:00:00Z');
  const result = context.remapMetaRows([['検出実行日時', at]], ['検出実行日時']);
  assert.strictEqual(result[0][1], at);
});

// ---- 「データを整える」の内容の説明 ----

test('整える: 直すものが無ければ空の一覧', () => {
  assert.deepStrictEqual(norm(context.describeTidyPlan({
    duplicatePanels: [], duplicatePages: [],
    blankRows: 0, reordered: false, renumbered: false, duplicateImages: []
  })), []);
});

test('整える: 見つかったものだけを並べる', () => {
  assert.deepStrictEqual(norm(context.describeTidyPlan({
    duplicatePanels: [3, 4], duplicatePages: [],
    blankRows: 0, reordered: false, renumbered: false, duplicateImages: []
  })), ['二重に取り込まれた行: panels 2行']);
});

test('整える: 空行・並べ替え・コマ番号をそれぞれ挙げる', () => {
  assert.deepStrictEqual(norm(context.describeTidyPlan({
    duplicatePanels: [], duplicatePages: [],
    blankRows: 999, reordered: true, renumbered: true, duplicateImages: []
  })), ['空行: 999行', '読む順への並べ替え', 'コマ番号の振り直し']);
});

test('整える: 画像の重複も同じ一覧に載せる', () => {
  assert.deepStrictEqual(norm(context.describeTidyPlan({
    duplicatePanels: [], duplicatePages: [2],
    blankRows: 0, reordered: false, renumbered: false,
    duplicateImages: ['a', 'b', 'c']
  })), ['二重に取り込まれた行: pages 1行', '重複したページ画像: 3ファイル']);
});

// ---- 作品ごとのシート名 ----

test('シート名: 種類と接尾辞をつなぐ', () => {
  assert.strictEqual(context.workSheetName('panels', 'ブラよろ'), 'panels_ブラよろ');
  assert.strictEqual(
    context.workSheetName('_characters', 'ブラよろ'), '_characters_ブラよろ'
  );
});

test('接尾辞: 使える名前はそのまま使う', () => {
  assert.strictEqual(
    context.workSheetSuffix('ブラックジャックによろしく', []),
    'ブラックジャックによろしく'
  );
});

test('接尾辞: シート名に使えない文字を置き換える', () => {
  // : \ / ? * [ ] は Excel 形式で書き出すと壊れるので避ける
  assert.strictEqual(context.workSheetSuffix('君の名は?', []), '君の名は-');
  assert.strictEqual(context.workSheetSuffix('A/B', []), 'A-B');
  assert.strictEqual(context.workSheetSuffix('[試作]', []), '-試作-');
});

test('接尾辞: 全角の記号はそのまま残す', () => {
  // 作品名の見た目を変えないため、避けるのは半角の記号だけにする
  assert.strictEqual(context.workSheetSuffix('君の名は？', []), '君の名は？');
  assert.strictEqual(context.workSheetSuffix('ブラック・ジャック', []), 'ブラック・ジャック');
});

test('接尾辞: 前後の空白と引用符を落とす', () => {
  assert.strictEqual(context.workSheetSuffix("  'ブラよろ'  ", []), 'ブラよろ');
});

test('接尾辞: 空になる名前には既定の名前を使う', () => {
  assert.strictEqual(context.workSheetSuffix('', []), '作品');
  assert.strictEqual(context.workSheetSuffix('   ', []), '作品');
});

test('接尾辞: 既に使われていれば連番を足す', () => {
  assert.strictEqual(context.workSheetSuffix('ブラよろ', ['ブラよろ']), 'ブラよろ2');
  assert.strictEqual(
    context.workSheetSuffix('ブラよろ', ['ブラよろ', 'ブラよろ2']), 'ブラよろ3'
  );
});

test('接尾辞: 置き換えで衝突した場合も連番で分ける', () => {
  assert.strictEqual(context.workSheetSuffix('A:B', ['A-B']), 'A-B2');
});

test('接尾辞: 100文字の上限に収まる長さに切る', () => {
  // 最も長い種類は _characters（11文字）+ 区切り1文字
  const long = 'あ'.repeat(200);
  const suffix = context.workSheetSuffix(long, []);
  assert.strictEqual(context.workSheetName('_characters', suffix).length <= 100, true,
    '長さ ' + context.workSheetName('_characters', suffix).length);
});

test('接尾辞: 切り詰めたあとで衝突しても連番が付く', () => {
  const long = 'あ'.repeat(200);
  const first = context.workSheetSuffix(long, []);
  const second = context.workSheetSuffix(long, [first]);
  assert.notStrictEqual(second, first);
  assert.strictEqual(context.workSheetName('_characters', second).length <= 100, true);
});

// ---- 正解の入力シート（GoldSheetLogic） ----
// 入力: コマの一覧 [{volume, title, scene, page, koma, panelId, deleted}]
// 出力: シーンごとに1行。AI や人が入力済みの値は写さない

function goldPanel(scene, page, koma, extra) {
  return Object.assign({
    volume: '1巻', title: '第1話', scene: scene, page: page, koma: koma,
    panelId: 'p' + page + '-' + koma, deleted: false
  }, extra || {});
}

test('正解の入力シート: シーンごとに1行で、コマの範囲と panel_ids を持つ', () => {
  const rows = norm(context.buildGoldEntryRows([
    goldPanel(1, 4, 1), goldPanel(1, 4, 2), goldPanel(1, 5, 3), goldPanel(2, 5, 4)
  ], '架空作品', '1巻', '第1話'));
  const col = (name) => context.GOLD_HEADERS.indexOf(name);

  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0][col('シーン')], 1);
  assert.strictEqual(rows[0][col('ページ')], '4〜5');
  assert.strictEqual(rows[0][col('コマ')], '1〜3');
  assert.strictEqual(rows[0][col('panel_ids')], 'p4-1,p4-2,p5-3');
  assert.strictEqual(rows[0][col('作品')], '架空作品');
  assert.strictEqual(rows[1][col('ページ')], '5');
  assert.strictEqual(rows[1][col('コマ')], '4');
});

test('正解の入力シート: 入力欄は空で、確認済は FALSE（AI の結果を見せない）', () => {
  const rows = norm(context.buildGoldEntryRows([
    goldPanel(1, 4, 1, { midCat: 'AIの値', subject: 'AIの主語' })
  ], '架空作品', '1巻', '第1話'));
  const col = (name) => context.GOLD_HEADERS.indexOf(name);

  ['主語', '中カテゴリ', '小カテゴリ', '目的語', '備考'].forEach((name) => {
    assert.strictEqual(rows[0][col(name)], '', name);
  });
  assert.strictEqual(rows[0][col('確認済')], false);
});

test('正解の入力シート: 別の話・別の巻・削除済み・シーン番号の無いコマは入れない', () => {
  const rows = norm(context.buildGoldEntryRows([
    goldPanel(1, 4, 1),
    goldPanel(1, 4, 2, { title: '第2話' }),
    goldPanel(1, 4, 3, { volume: '2巻' }),
    goldPanel(1, 4, 4, { deleted: true }),
    goldPanel('', 4, 5)
  ], '架空作品', '1巻', '第1話'));

  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][context.GOLD_HEADERS.indexOf('panel_ids')], 'p4-1');
});

test('正解の入力シート: シーン番号の順に並ぶ（文字列の 10 が 2 より前に来ない）', () => {
  const rows = norm(context.buildGoldEntryRows([
    goldPanel('10', 9, 1), goldPanel('2', 3, 1)
  ], '架空作品', '1巻', '第1話'));
  const scene = context.GOLD_HEADERS.indexOf('シーン');

  assert.deepStrictEqual(rows.map((row) => row[scene]), [2, 10]);
});

test('正解の入力シート: 話の一覧は、シーン番号のあるコマの（巻, タイトル）を出た順に返す', () => {
  const titles = norm(context.goldEntryTitles([
    goldPanel(1, 4, 1), goldPanel(1, 4, 2),
    goldPanel(1, 30, 1, { title: '第2話' }),
    goldPanel('', 60, 1, { title: '第3話' })
  ]));

  assert.deepStrictEqual(titles, [
    { volume: '1巻', title: '第1話', scenes: 1 },
    { volume: '1巻', title: '第2話', scenes: 1 }
  ]);
});

// ---- 小説: 段落の行・次に送る分・結果の書き戻し（NovelLogic.gs） ----

function novelDoc() {
  return {
    title: '試しの話',
    chapters: [
      {
        title: '',
        paragraphs: [
          { paragraph_id: 'ta', number: 1, text: '太郎は怒った。'.repeat(10), kind: '地の文', break_before: false },
          { paragraph_id: 'tb', number: 2, text: '「待て」', kind: '会話', break_before: false },
          { paragraph_id: 'tc', number: 3, text: '空は青い。', kind: '地の文', break_before: true }
        ]
      },
      {
        title: '二',
        paragraphs: [
          { paragraph_id: 'td', number: 1, text: '次の朝。', kind: '地の文', break_before: false }
        ]
      }
    ]
  };
}

const NCOL = () => context.PARAGRAPHS_COL;

test('小説: 取り込んだ段落が、1段落1行になる（本文は冒頭だけ）', () => {
  const rows = norm(context.buildParagraphRows(novelDoc(), { work: '試し', volume: '上', existingIds: {} }));
  const col = NCOL();
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(rows[0].length, context.PARAGRAPHS_HEADERS.length);
  assert.strictEqual(rows[0][col.VOLUME - 1], '上');
  // 章の題が無ければ作品の題を使う
  assert.strictEqual(rows[0][col.TITLE - 1], '試しの話');
  assert.strictEqual(rows[3][col.TITLE - 1], '二');
  assert.strictEqual(rows[1][col.PARAGRAPH - 1], 2);
  assert.strictEqual(rows[1][col.KIND - 1], '会話');
  assert.strictEqual(rows[0][col.OPENING - 1].length, 40);
  assert.strictEqual(rows[0][col.PARAGRAPH_ID - 1], 'ta');
  assert.strictEqual(rows[0][col.WORK - 1], '試し');
  assert.strictEqual(rows[0][col.DELETED - 1], false);
  assert.strictEqual(rows[0][col.CHECKED - 1], false);
});

test('小説: 取り込み直しでは、もうある段落の行を足さない', () => {
  const rows = norm(context.buildParagraphRows(novelDoc(), { work: '試し', volume: '上', existingIds: { ta: true, tb: true } }));
  assert.deepStrictEqual(rows.map((row) => row[NCOL().PARAGRAPH_ID - 1]), ['tc', 'td']);
});

test('小説: 段落の列は panels と同じ名前を使い、システムの列は末尾に置く', () => {
  const headers = Array.from(context.PARAGRAPHS_HEADERS);
  ['巻数', 'タイトル', 'シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考',
   'あらすじ', 'シーンの登場人物', 'シーンの感情', '確認済', '作品'].forEach((name) => {
    assert.ok(headers.includes(name), name);
  });
  assert.deepStrictEqual(headers.slice(-4), ['paragraph_id', 'deleted', '作品', '本文の直し']);
});

function volumes() {
  const doc = novelDoc();
  return [{ volume: '上', chapters: doc.chapters.map((c) => ({ title: c.title || doc.title, paragraphs: c.paragraphs })) }];
}

function state(entries) {
  const base = { ta: {}, tb: {}, tc: {}, td: {} };
  return Object.assign(base, entries);
}

test('小説: 次に送る分は、まだシーンの無い最初の段落から、章の中で字数まで', () => {
  const chunk = norm(context.nextTextChunk(volumes(), state({}), 6000));
  assert.deepStrictEqual(chunk.paragraphs.map((p) => p.paragraph_id), ['ta', 'tb', 'tc']);
  assert.strictEqual(chunk.volume, '上');
  assert.strictEqual(chunk.title, '試しの話');
  assert.strictEqual(chunk.startScene, 1);
  assert.strictEqual(chunk.context, '');
});

test('小説: 字数を超えるなら段落の切れ目で切る（1段落は必ず送る）', () => {
  const chunk = norm(context.nextTextChunk(volumes(), state({}), 10));
  assert.deepStrictEqual(chunk.paragraphs.map((p) => p.paragraph_id), ['ta']);
});

test('小説: 済んだ段落の続きから送り、シーン番号と直前の流れを引き継ぐ', () => {
  const chunk = norm(context.nextTextChunk(volumes(), state({
    ta: { scene: 1, summary: '太郎が怒る', mid: '衝突', sub: '口論' },
    tb: { scene: 2, summary: '呼び止める', mid: '到来', sub: '初出' }
  }), 6000));
  assert.deepStrictEqual(chunk.paragraphs.map((p) => p.paragraph_id), ['tc']);
  assert.strictEqual(chunk.startScene, 3);
  assert.strictEqual(chunk.context, 'S1: 太郎が怒る（衝突/口論）\nS2: 呼び止める（到来/初出）');
});

test('小説: 章が変わればシーン番号は 1 から、流れも引き継がない', () => {
  const chunk = norm(context.nextTextChunk(volumes(), state({
    ta: { scene: 1, summary: 'a' }, tb: { scene: 1, summary: 'a' }, tc: { scene: 2, summary: 'b' }
  }), 6000));
  assert.deepStrictEqual(chunk.paragraphs.map((p) => p.paragraph_id), ['td']);
  assert.strictEqual(chunk.title, '二');
  assert.strictEqual(chunk.startScene, 1);
  assert.strictEqual(chunk.context, '');
});

test('小説の費用: 見込みは、実績（12/25 のゴーシュ 6.80 円・ランプ 4.87 円）を下回らず、3 割増しまで', () => {
  // 字数・段落・話者のある段落の数は実測。2 回に分けて送った
  const work = (chars, paragraphs, speeches) => [0, 1].map(() => ({
    paragraphs: Array.from({ length: Math.round(paragraphs / 2) }, (_, i) => ({
      text: 'あ'.repeat(Math.round(chars / paragraphs)), kind: i < speeches / 2 ? '会話' : '地の文'
    }))
  }));
  const yen = (chunks) => chunks.reduce(
    (sum, chunk) => sum + context.estimateTextChunkYen(chunk, 'gemini-3.5-flash-lite', '2026-12-25'), 0);
  const gauche = yen(work(11632, 191, 114));
  const lamp = yen(work(11842, 158, 41));
  assert.ok(gauche >= 6.80 && gauche <= 6.80 * 1.3, 'ゴーシュ ' + gauche);
  assert.ok(lamp >= 4.87 && lamp <= 4.87 * 1.3, 'ランプ ' + lamp);
});

test('小説の費用: 別の作品（走れメロス）の実績も、flash-lite と 3.8-flash の両方で下回らず 3 割増しまで', () => {
  // 12/25 0:42 のモデル比較。Google 側の記録をモデルごとに分けた実績（flash-lite 4.09 円・3.8-flash 11.92 円）。
  // 3.8-flash は考える分の出力があり、同じ本文で出力が flash-lite の 2.0 倍だった
  const chunks = [46, 29].map((count) => ({
    paragraphs: Array.from({ length: count }, (_, i) => ({
      text: 'あ'.repeat(Math.round(9814 / 75)), kind: i < Math.round(48 * count / 75) ? '会話' : '地の文'
    }))
  }));
  const yen = (model) => chunks.reduce(
    (sum, chunk) => sum + context.estimateTextChunkYen(chunk, model, '2026-12-25'), 0);
  const lite = yen('gemini-3.5-flash-lite');
  const flash = yen('gemini-3.8-flash');
  assert.ok(lite >= 4.09 && lite <= 4.09 * 1.3, 'flash-lite ' + lite);
  assert.ok(flash >= 11.92 && flash <= 11.92 * 1.3, '3.8-flash ' + flash);
});

test('小説の費用: 出力の倍率は flash-lite だけ 1。測っていないモデルは多めに見て 3.8-flash と同じ', () => {
  assert.strictEqual(context.novelOutputFactor('gemini-3.5-flash-lite'), 1);
  assert.strictEqual(context.novelOutputFactor(''), 1, '空は既定のモデル');
  assert.strictEqual(context.novelOutputFactor('gemini-3.8-flash'), 2.1);
  assert.strictEqual(context.novelOutputFactor('gemini-3.1-pro-preview'), 2.1);
});

test('小説の費用: 単価は日付で変わり（3.8-flash は 2027-01-01 から倍）、知らないモデルは null', () => {
  assert.strictEqual(context.novelModelPrice('gemini-3.8-flash', '2026-12-31').output, 3.75);
  assert.strictEqual(context.novelModelPrice('gemini-3.8-flash', '2027-01-01').output, 7.5);
  assert.strictEqual(context.novelModelPrice('', '2026-12-31').output, 2.5);
  assert.strictEqual(context.novelModelPrice('toString', '2026-12-31'), null);
});

test('小説の費用: 上限の設定が空・数でない・負なら既定の 100 円。0 は「始めない」', () => {
  [null, '', ' ', 'たくさん', '-5'].forEach((text) => assert.strictEqual(context.novelCostLimitYen(text), 100, String(text)));
  assert.strictEqual(context.novelCostLimitYen('250'), 250);
  assert.strictEqual(context.novelCostLimitYen('0'), 0);
});

test('小説の費用: 残りの分け方は、実際に送る分け方と同じ', () => {
  const chunks = norm(context.remainingTextChunks(volumes(), state({}), 10));
  assert.deepStrictEqual(chunks.map((c) => c.paragraphs.map((p) => p.paragraph_id)), [['ta'], ['tb', 'tc'], ['td']]);
  const original = state({});
  context.remainingTextChunks(volumes(), original, 6000);
  assert.deepStrictEqual(norm(original), norm(state({})), '元の状態を書き換えない');
});

test('小説: シートに無い段落と、消した段落は送らない', () => {
  const s = state({ tb: { deleted: true } });
  delete s.ta;
  const chunk = norm(context.nextTextChunk(volumes(), s, 6000));
  assert.deepStrictEqual(chunk.paragraphs.map((p) => p.paragraph_id), ['tc']);
});

test('小説: すべて済んでいれば null', () => {
  const done = { scene: 1, summary: 'x' };
  assert.strictEqual(context.nextTextChunk(volumes(), state({ ta: done, tb: done, tc: done, td: done }), 6000), null);
});

function paragraphRow(id, values) {
  const col = NCOL();
  const row = new Array(context.PARAGRAPHS_HEADERS.length).fill('');
  row[col.PARAGRAPH_ID - 1] = id;
  Object.keys(values || {}).forEach((key) => { row[col[key] - 1] = values[key]; });
  return row;
}

function textResult(id, extra) {
  return Object.assign({
    paragraph_id: id, scene: 5, subject: 'メロス', mid_category: '衝突', sub_category: '口論',
    object: '王', summary: '王に怒る', scene_characters: 'メロス,王', paragraph_characters: 'メロス',
    scene_emotions: 'メロス:怒り:王', paragraph_emotions: '', viewpoint: '語り手', flashback: true, speaker: 'メロス'
  }, extra || {});
}

test('小説: 結果を paragraph_id で突き合わせて、空欄に書く', () => {
  const rows = [paragraphRow('ta'), paragraphRow('tb')];
  const result = norm(context.applyTextResults(rows, [textResult('tb')]));
  const col = NCOL();
  assert.strictEqual(result.updated, 1);
  const row = result.rows[1];
  assert.strictEqual(row[col.SCENE - 1], 5);
  assert.strictEqual(row[col.SUBJECT - 1], 'メロス');
  assert.strictEqual(row[col.MID_CAT - 1], '衝突');
  assert.strictEqual(row[col.SYNOPSIS - 1], '王に怒る');
  assert.strictEqual(row[col.PARAGRAPH_CHARS - 1], 'メロス');
  assert.strictEqual(row[col.SCENE_EMOTION - 1], 'メロス:怒り:王');
  assert.strictEqual(row[col.VIEWPOINT - 1], '語り手');
  assert.strictEqual(row[col.FLASHBACK - 1], true);
  assert.strictEqual(row[col.SPEAKER - 1], 'メロス');
  assert.strictEqual(result.rows[0][col.SCENE - 1], '');
});

test('小説: 人が入力済みの値は上書きしない。備考には書かない', () => {
  const rows = [paragraphRow('ta', { SUBJECT: '人の主語', SPEAKER: '人の話者', NOTE: 'メモ' })];
  const result = norm(context.applyTextResults(rows, [textResult('ta')]));
  const col = NCOL();
  assert.strictEqual(result.rows[0][col.SUBJECT - 1], '人の主語');
  assert.strictEqual(result.rows[0][col.SPEAKER - 1], '人の話者');
  assert.strictEqual(result.rows[0][col.NOTE - 1], 'メモ');
  assert.strictEqual(result.rows[0][col.MID_CAT - 1], '衝突');
});

test('小説: シーンの無い結果と、知らない段落は飛ばす', () => {
  const rows = [paragraphRow('ta')];
  const result = norm(context.applyTextResults(rows, [textResult('ta', { scene: null }), textResult('zz')]));
  assert.strictEqual(result.updated, 0);
});

test('小説: 種別が「小説」の作品だけを小説として扱う（空は漫画）', () => {
  assert.strictEqual(context.isNovelWork({ kind: '小説' }), true);
  assert.strictEqual(context.isNovelWork({ kind: '' }), false);
  assert.strictEqual(context.isNovelWork({ kind: '漫画' }), false);
  assert.strictEqual(context.isNovelWork(null), false);
});

// ---- 伝播: 話ごとに振り直したシーン番号を混ぜない ----

test('伝播: 別の話の同じシーン番号には波及しない（group で見分ける）', () => {
  const rows = [
    { group: '1巻\t第1話', scene: 1, subject: '斉藤', midCat: '葛藤', subCat: '', object: '' },
    { group: '1巻\t第2話', scene: 1, subject: '出久', midCat: '到来', subCat: '', object: '' },
    { group: '1巻\t第2話', scene: 1, subject: '', midCat: '', subCat: '', object: '' },
  ];
  const result = context.computeScenePropagation(rows);
  assert.deepStrictEqual(result.values.map((v) => v.subject), ['斉藤', '出久', '出久']);
  assert.deepStrictEqual(norm(result.conflicts), []);
});

// ---- 小説: 画像・PDF の取り込み（NovelLogic.gs） ----

test('小説の取り込み: 拡張子で形式を見分ける', () => {
  assert.deepStrictEqual(['a.txt', 'b.PDF', 'c.png', 'd.jpeg', 'e.webp', 'f.paragraphs.json', 'g.docx', 'h.EPUB']
    .map((name) => context.novelSourceKind(name)), ['txt', 'pdf', 'image', 'image', 'image', '', '', 'epub']);
});

test('小説の取り込み: 文字起こし（AI）を使うのは PDF と画像だけ', () => {
  assert.deepStrictEqual(['txt', 'epub', 'pdf', 'image'].map((kind) => context.novelNeedsTranscription(kind)),
    [false, false, true, true]);
});

test('小説の取り込み: 選択肢は TXT・PDF は1つずつ、画像はまとめて1つ（名前の順）', () => {
  const choices = norm(context.novelIngestChoices([
    { id: '1', name: 'b.png' }, { id: '2', name: 'melos.txt' }, { id: '3', name: 'a.png' },
    { id: '4', name: 'melos.pdf' }, { id: '5', name: 'melos.paragraphs.json' }, { id: '6', name: 'melos.epub' }
  ]));
  assert.deepStrictEqual(choices.map((c) => [c.kind, c.volume, c.files.map((f) => f.name)]), [
    ['txt', 'melos', ['melos.txt']],
    ['epub', 'melos', ['melos.epub']],
    ['pdf', 'melos', ['melos.pdf']],
    ['image', '画像', ['a.png', 'b.png']]
  ]);
  assert.ok(choices[3].label.includes('2 枚'));
});

test('小説の取り込み: PDF は決まったページ数ずつに分ける（最後は端数）', () => {
  assert.deepStrictEqual(norm(context.pdfPageRanges(20, 8)), [[1, 8], [9, 16], [17, 20]]);
  assert.deepStrictEqual(norm(context.pdfPageRanges(8, 8)), [[1, 8]]);
  assert.deepStrictEqual(norm(context.pdfPageRanges(0, 8)), []);
});

function partDoc(title, chapters) {
  return { title, author: '', colophon: '', chapters: chapters.map(([t, ids]) => ({
    title: t, paragraphs: ids.map((id, i) => ({ paragraph_id: id, number: i + 1, text: id, kind: '地の文', break_before: false }))
  })) };
}

test('小説の取り込み: 分けて起こした結果を1つにまとめる（題の無い章は前の章の続き）', () => {
  const merged = norm(context.mergeNovelDocs([
    partDoc('走れメロス', [['一', ['a', 'b']]]),
    partDoc('走れメロス', [['', ['c']], ['二', ['d']]])
  ]));
  assert.deepStrictEqual(merged.chapters.map((c) => [c.title, c.paragraphs.map((p) => [p.paragraph_id, p.number])]), [
    ['一', [['a', 1], ['b', 2], ['c', 3]]],
    ['二', [['d', 1]]]
  ]);
  assert.strictEqual(merged.paragraph_count, 4);
  assert.strictEqual(merged.title, '走れメロス');
});

test('小説の取り込み: まとめるときに同じ paragraph_id が出たら、番号を付けて分ける', () => {
  const merged = norm(context.mergeNovelDocs([
    partDoc('t', [['', ['x']]]), partDoc('t', [['', ['x']]]), partDoc('t', [['', ['x']]])
  ]));
  assert.deepStrictEqual(merged.chapters[0].paragraphs.map((p) => p.paragraph_id), ['x', 'x-2', 'x-3']);
});

test('小説の取り込み: 1つだけならそのまま（TXT と同じ形）', () => {
  const doc = partDoc('t', [['一', ['a']]]);
  const merged = norm(context.mergeNovelDocs([doc]));
  assert.deepStrictEqual(merged.chapters, norm(doc.chapters));
});

/** 文字起こしの応答の形。見出しが無いと、API はファイル名を章の題にする。 */
function scanDoc(name, texts, part, heading) {
  return {
    title: name, author: '', colophon: '',
    chapters: texts.length === 0 ? [] : [{ title: heading || name, paragraphs: texts.map((text, i) => ({
      paragraph_id: name + '-' + i, number: i + 1, text, kind: '地の文', rubies: [], break_before: false
    })) }],
    part: Object.assign({ head: 'new', tail_break: false, name_counts: {} }, part)
  };
}
const mergeScans = (docs) => norm(context.mergeNovelDocs(docs.map((d) => context.nameNovelPart(d, '架空の峠'))));
const chapterTexts = (merged) => merged.chapters.map((c) => [c.title, c.paragraphs.map((p) => p.text)]);
const LONG = '太郎は長い峠の道を朝から夕方まで休まずに歩いて、足の';

test('小説の取り込み: 画像のファイル名が付いた章は、見出しとみなさず前の章の続きにする', () => {
  const merged = mergeScans([
    scanDoc('p001', ['朝。']), scanDoc('p002', ['昼。']),
    scanDoc('p003', ['夜。'], {}, '二'), scanDoc('p004', ['次の朝。'])
  ]);
  assert.deepStrictEqual(chapterTexts(merged), [['', ['朝。', '昼。']], ['二', ['夜。', '次の朝。']]]);
  assert.strictEqual(merged.title, '架空の峠');
  assert.deepStrictEqual(merged.chapters[0].paragraphs.map((p) => p.number), [1, 2]);
});

test('小説の取り込み: 分け目をまたぐ段落をつなぐ（ID は前の段落のまま、ルビの位置をずらす）', () => {
  const next = scanDoc('p002', ['裏が痛い。', '夜。'], { head: 'continues' });
  next.chapters[0].paragraphs[0].rubies = [{ base: '裏', reading: 'うら', start: 0 }];
  const merged = mergeScans([scanDoc('p001', ['朝。', LONG]), next]);
  assert.deepStrictEqual(chapterTexts(merged), [['', ['朝。', LONG + '裏が痛い。', '夜。']]]);
  const joined = merged.chapters[0].paragraphs[1];
  assert.strictEqual(joined.paragraph_id, 'p001-1');
  assert.deepStrictEqual(joined.rubies, [{ base: '裏', reading: 'うら', start: LONG.length }]);
  assert.deepStrictEqual(merged.chapters[0].paragraphs.map((p) => p.number), [1, 2, 3]);
  assert.strictEqual(merged.paragraph_count, 3);
});

test('小説の取り込み: 分け目で段落をつなぐかの判断', () => {
  const joins = (last, first, part) =>
    mergeScans([scanDoc('p001', [last]), scanDoc('p002', [first], part)]).chapters[0].paragraphs.length === 1;
  const continues = { head: 'continues' };
  assert.ok(joins('太郎は峠を', '越えた。', continues), '文の途中で、続きと答えていればつなぐ');
  assert.ok(joins('「待て。', '行くな。」', continues), '会話が閉じていなければつなぐ');
  assert.ok(!joins('それでよい。', 'すぐに歩け。', continues), '文が終わっていれば、続きと答えていてもつながない');
  assert.ok(joins(LONG, '裏が痛い。', { head: 'new' }), '文の途中なら、続きでないと答えていてもつなぐ');
  assert.ok(!joins('架空太郎', '朝になった。', { head: 'new' }), '短い行（扉の著者名など）はつながない');
  assert.ok(!joins('朝。', '昼。', { head: 'new' }));
  assert.ok(!joins('「待て。」', '太郎は走った。', continues), '会話の段落は終わっている');
  assert.ok(!joins('太郎は言った。', '「待て。」', continues), '会話は新しい段落');
  assert.ok(!joins(LONG, '裏が痛い。', { head: 'break' }), '空行の後はつながない');
  const old = scanDoc('p002', ['裏が痛い。']);
  delete old.part; // 前の版の API の応答
  assert.strictEqual(mergeScans([scanDoc('p001', [LONG]), old]).chapters[0].paragraphs.length, 2);
});

test('小説の取り込み: 分け目の空行を、シーンの区切りの候補として残す', () => {
  const breakBefore = (tail, head) => mergeScans([
    scanDoc('p001', [LONG], { tail_break: tail }), scanDoc('p002', ['次の朝。'], { head })
  ]).chapters[0].paragraphs.map((p) => p.break_before);
  assert.deepStrictEqual(breakBefore(true, 'continues'), [false, true]);
  assert.deepStrictEqual(breakBefore(false, 'break'), [false, true]);
  // 挿絵だけのページを挟んでも残る。まとめたものに足しても残る（1回ずつ保存して足していく）
  const first = mergeScans([scanDoc('p001', ['朝。'], { tail_break: true }), scanDoc('p002', [])]);
  const merged = norm(context.mergeNovelDocs([first, context.nameNovelPart(scanDoc('p003', ['夜。']), '架空の峠')]));
  assert.deepStrictEqual(merged.chapters[0].paragraphs.map((p) => p.break_before), [false, true]);
});

test('小説の取り込み: 前の回までに何度も出た名前を、名簿と一緒に送る', () => {
  const merged = mergeScans([
    scanDoc('p001', ['朝。'], { name_counts: { 巳之助: 3, 己之助: 1 } }),
    scanDoc('p002', ['昼。'], { name_counts: { 巳之助: 2 } })
  ]);
  assert.deepStrictEqual(merged.part.name_counts, { 巳之助: 5, 己之助: 1 });
  assert.deepStrictEqual(norm(context.novelNamesToSend(['太郎'], merged)), ['太郎', '巳之助']);
  assert.deepStrictEqual(norm(context.novelNamesToSend(['巳之助'], merged)), ['巳之助']);
  assert.deepStrictEqual(norm(context.novelNamesToSend(['太郎'], null)), ['太郎']);
});

// ---- 伝播の影響を調べる（#74 の不具合。読むだけ） ----

function dmgRow(volume, title, scene, values) {
  return Object.assign({ volume, title, scene, subject: '', midCat: '', subCat: '', object: '',
    synopsis: '', sceneChars: '', sceneEmotion: '' }, values || {});
}

test('伝播の影響: 別の話の同じシーン番号で、最初に出た値と全く同じなら怪しい', () => {
  const rows = [
    dmgRow('1巻', '第1話', 1, { subject: '斉藤', midCat: '葛藤', synopsis: '研修医の夜' }),
    dmgRow('1巻', '第1話', 1, { subject: '斉藤', midCat: '葛藤', synopsis: '研修医の夜' }),
    dmgRow('1巻', '第2話', 1, { subject: '斉藤', midCat: '葛藤', synopsis: '研修医の夜' }),
    dmgRow('1巻', '第2話', 2, { subject: '出久', midCat: '到来', synopsis: '別の話' }),
  ];
  const result = norm(context.findPropagationDamage(rows));
  assert.deepStrictEqual(result, [{
    volume: '1巻', title: '第2話', scene: 1, sourceVolume: '1巻', sourceTitle: '第1話',
    fields: ['主語', '中カテゴリ', 'あらすじ'], sure: true, rows: 1
  }]);
});

test('伝播の影響: あらすじが違えば「確度低」（カテゴリが同じなのは普通にある）', () => {
  const rows = [
    dmgRow('1巻', '第1話', 1, { midCat: '葛藤', synopsis: 'A' }),
    dmgRow('1巻', '第2話', 1, { midCat: '葛藤', synopsis: 'B' }),
  ];
  const result = norm(context.findPropagationDamage(rows));
  assert.strictEqual(result.length, 1);
  assert.deepStrictEqual(result[0].fields, ['中カテゴリ']);
  assert.strictEqual(result[0].sure, false);
});

test('伝播の影響: 値が違う・空・シーンが空なら数えない。同じ話の中は数えない', () => {
  const rows = [
    dmgRow('1巻', '第1話', 1, { subject: '斉藤' }),
    dmgRow('1巻', '第1話', 1, { subject: '斉藤' }),
    dmgRow('1巻', '第2話', 1, { subject: '出久' }),
    dmgRow('1巻', '第3話', 1, {}),
    dmgRow('1巻', '第3話', '', { subject: '斉藤' }),
  ];
  assert.deepStrictEqual(norm(context.findPropagationDamage(rows)), []);
});

test('伝播の影響: 値の出どころは、項目ごとにシートの上から最初の空でない値（巻をまたいでも）', () => {
  const rows = [
    dmgRow('1巻', '第1話', 3, { subject: '' , synopsis: 'X' }),
    dmgRow('1巻', '第2話', 3, { subject: '王', synopsis: 'Y' }),
    dmgRow('2巻', '第9話', 3, { subject: '王', synopsis: 'X' }),
  ];
  const result = norm(context.findPropagationDamage(rows));
  assert.deepStrictEqual(result.map((r) => [r.volume, r.title, r.fields, r.sure]), [
    ['2巻', '第9話', ['主語', 'あらすじ'], true]
  ]);
});

test('伝播の影響: 一覧を、作品・巻・話・シーン・列・確度の表にする', () => {
  const lines = context.propagationDamageTsv([{ work: 'BJ', items: [{
    volume: '1巻', title: '第2話', scene: 1, sourceVolume: '1巻', sourceTitle: '第1話',
    fields: ['主語', 'あらすじ'], sure: true, rows: 5 }] }]).split('\n');
  assert.strictEqual(lines[0], '作品\t巻\t話\tシーン\t同じだった列\t確度\tコマ数\t値の出どころ');
  assert.strictEqual(lines[1], 'BJ\t1巻\t第2話\t1\t主語・あらすじ\t高\t5\t1巻 第1話');
});

// ---- 小説のビューワー: 区切りの置き直しとシーン単位の項目（noveledit.html） ----

function vrow(id, scene, values) {
  return Object.assign({ paragraph_id: id, scene, subject: '', midCat: '', subCat: '', object: '',
    synopsis: '', sceneChars: '', sceneEmotion: '', viewpoint: '', flashback: false }, values || {});
}

function viewerRows() {
  return [
    vrow('a', 1, { subject: 'メロス', midCat: '衝突', synopsis: '激怒する' }),
    vrow('b', 1, { subject: 'メロス', midCat: '衝突', synopsis: '激怒する' }),
    vrow('c', 1, { subject: 'メロス', midCat: '衝突', synopsis: '激怒する' }),
    vrow('d', 2, { subject: '王', midCat: '秩序', synopsis: '王と対峙' }),
    vrow('e', 2, { subject: '王', midCat: '秩序', synopsis: '王と対峙' })
  ];
}

test('小説のビューワー: 区切りを置くと、シーンが分かれて後ろの番号が振り直される', () => {
  const rows = norm(context.novelEditToggleBreak(viewerRows(), 2));
  assert.deepStrictEqual(rows.map((r) => r.scene), [1, 1, 2, 3, 3]);
  // 新しいシーンには、元のシーンの値が複製される（そのあと直す）
  assert.strictEqual(rows[2].synopsis, '激怒する');
  assert.strictEqual(rows[3].synopsis, '王と対峙');
});

test('小説のビューワー: 区切りを外すと、前のシーンに入り、前のシーンの値がそろう', () => {
  const rows = norm(context.novelEditToggleBreak(viewerRows(), 3));
  assert.deepStrictEqual(rows.map((r) => r.scene), [1, 1, 1, 1, 1]);
  assert.deepStrictEqual(rows.map((r) => r.subject), ['メロス', 'メロス', 'メロス', 'メロス', 'メロス']);
  assert.strictEqual(rows[4].synopsis, '激怒する');
});

test('小説のビューワー: 章の先頭の区切りは外せない', () => {
  assert.deepStrictEqual(norm(context.novelEditToggleBreak(viewerRows(), 0)), norm(viewerRows()));
});

test('小説のビューワー: 元の配列は変えない（保存前に閉じてもシートの値は元のまま）', () => {
  const original = viewerRows();
  context.novelEditToggleBreak(original, 2);
  assert.deepStrictEqual(norm(original), norm(viewerRows()));
});

test('小説のビューワー: シーン単位の項目の修正は、同じシーンの全段落に入る', () => {
  const rows = norm(context.novelEditSetSceneField(viewerRows(), 4, 'midCat', '到来'));
  assert.deepStrictEqual(rows.map((r) => r.midCat), ['衝突', '衝突', '衝突', '到来', '到来']);
});

// 分析は、シーンの番号が入った段落を「分析済み」と見なす（nextTextChunk）。分析の前に
// 画面で番号を振って保存すると、AI の分析が飛ばされ「分析の済んでいない段落はありません」になる
test('小説のビューワー: 分析前の段落（シーンが空）の前では、区切りを置けない', () => {
  const rows = [vrow('a', 1), vrow('b', ''), vrow('c', '')];
  assert.deepStrictEqual(norm(context.novelEditToggleBreak(rows, 1)).map((r) => r.scene), [1, '', '']);
  assert.deepStrictEqual(norm(context.novelEditToggleBreak(rows, 2)).map((r) => r.scene), [1, '', '']);
});

test('小説のビューワー: 全部が分析前なら、どこでも区切れない', () => {
  const rows = [vrow('a', ''), vrow('b', ''), vrow('c', '')];
  assert.deepStrictEqual(norm(context.novelEditToggleBreak(rows, 1)).map((r) => r.scene), ['', '', '']);
});

test('小説のビューワー: 途中まで分析した章で区切っても、分析前の段落は空のまま（続きの分析が進む）', () => {
  const rows = [vrow('a', 1), vrow('b', 1), vrow('c', 2), vrow('d', ''), vrow('e', '')];
  assert.deepStrictEqual(norm(context.novelEditToggleBreak(rows, 1)).map((r) => r.scene), [1, 2, 3, '', '']);
  assert.deepStrictEqual(norm(context.novelEditToggleBreak(rows, 2)).map((r) => r.scene), [1, 1, 1, '', '']);
});

test('小説のビューワー: シーン単位の項目は、分析前の段落には入らない', () => {
  const rows = [vrow('a', 1), vrow('b', ''), vrow('c', '')];
  assert.deepStrictEqual(norm(context.novelEditSetSceneField(rows, 1, 'midCat', '到来')).map((r) => r.midCat), ['', '', '']);
  assert.deepStrictEqual(norm(context.novelEditSetSceneField(rows, 0, 'midCat', '到来')).map((r) => r.midCat), ['到来', '', '']);
});

test('小説のビューワー: 分析前の段落は、前のシーンとは別のまとまり（未分析）として出す', () => {
  const rows = [vrow('a', 1), vrow('b', 1), vrow('c', ''), vrow('d', '')];
  assert.deepStrictEqual(norm(context.novelEditSceneStarts(rows)), [true, false, true, false]);
  assert.strictEqual(context.novelEditIsUnanalyzed(rows[2]), true);
  assert.strictEqual(context.novelEditIsUnanalyzed(rows[0]), false);
});

test('小説のビューワー: 保存するのは、変わった段落の変わった項目だけ', () => {
  const edited = context.novelEditSetSceneField(context.novelEditToggleBreak(viewerRows(), 2), 2, 'synopsis', '走り出す');
  const changes = norm(context.novelEditChanges(viewerRows(), edited));
  assert.deepStrictEqual(changes, [
    { paragraph_id: 'c', values: { scene: 2, synopsis: '走り出す' } },
    { paragraph_id: 'd', values: { scene: 3 } },
    { paragraph_id: 'e', values: { scene: 3 } }
  ]);
});

// ---- 小説の本文の直し（NovelEditLogic.gs・noveledit.html） ----

/** 段落の id と本文から、1章だけの本文を作る。 */
function editDoc(paragraphs, title) {
  return { title: '話', chapters: [{ title: title || '一', paragraphs: paragraphs.map((p, i) => Object.assign(
    { number: i + 1, kind: '地の文', rubies: [], break_before: false }, p)) }] };
}

test('本文の直し: 種類は取り込みの規則（api/novel/aozora.py）と同じに決める', () => {
  assert.strictEqual(context.novelParagraphKind('「待て」'), '会話');
  assert.strictEqual(context.novelParagraphKind('『待て』'), '会話');
  assert.strictEqual(context.novelParagraphKind('（困った）'), '心の声');
  assert.strictEqual(context.novelParagraphKind('(困った)'), '心の声');
  assert.strictEqual(context.novelParagraphKind('空は青い。'), '地の文');
});

test('本文の直し: ルビは直した所より前ならそのまま、後ろなら位置をずらし、直した所なら外す', () => {
  const rubies = [
    { base: '激怒', reading: 'げきど', start: 4 }, { base: '王', reading: 'おう', start: 9 },
    { base: '除', reading: 'のぞ', start: 11 }];
  // 「メロスは激怒した。王を除く」の「王」を「暴君」に直す
  assert.deepStrictEqual(norm(context.moveNovelRubies('メロスは激怒した。王を除く', 'メロスは激怒した。暴君を除く', rubies)), [
    { base: '激怒', reading: 'げきど', start: 4 }, { base: '除', reading: 'のぞ', start: 12 }]);
});

test('本文の直し: 繰り返しの字を足し引きしても、ルビの位置は本文と合う', () => {
  const rubies = [{ base: '山', reading: 'やま', start: 3 }];
  const moved = norm(context.moveNovelRubies('あああ山', 'ああ山', rubies));
  assert.deepStrictEqual(moved, [{ base: '山', reading: 'やま', start: 2 }]);
});

test('本文の直し: 書き換えは元の本文の変数を変えず、直しの種類を1度だけ記録する', () => {
  const doc = editDoc([{ paragraph_id: 'a', text: '空は青い。' }]);
  const first = context.applyNovelEditOps(doc, doc, [
    { op: 'text', id: 'a', text: '「空は青い」' }, { op: 'text', id: 'a', text: '「空は赤い」' }], {});
  const paragraph = norm(first.doc.chapters[0].paragraphs[0]);
  assert.strictEqual(doc.chapters[0].paragraphs[0].text, '空は青い。');
  assert.strictEqual(paragraph.text, '「空は赤い」');
  assert.strictEqual(paragraph.kind, '会話');
  assert.deepStrictEqual(paragraph.edits, ['本文']);
  assert.strictEqual(first.touched.a.kind, '会話');
});

test('本文の直し: 規則で決まる種類が変わらなければ、種類には触らない（人が直した種類を残す）', () => {
  const doc = editDoc([{ paragraph_id: 'a', text: '空は青い。', kind: '心の声' }]);
  const result = context.applyNovelEditOps(doc, doc, [{ op: 'text', id: 'a', text: '空は赤い。' }], {});
  assert.strictEqual(result.doc.chapters[0].paragraphs[0].kind, '心の声');
  assert.strictEqual(result.touched.a.kind, undefined);
});

test('本文の直し: 空・改行入り・無い段落・知らない操作は、理由を付けて止める', () => {
  const doc = editDoc([{ paragraph_id: 'a', text: '空は青い。' }]);
  const run = (op) => () => context.applyNovelEditOps(doc, doc, [op], {});
  assert.throws(run({ op: 'text', id: 'a', text: ' 　' }), /空/);
  assert.throws(run({ op: 'text', id: 'a', text: '一\n二' }), /改行/);
  assert.throws(run({ op: 'text', id: 'z', text: '一' }), /見つかりません/);
  assert.throws(run({ op: 'zzz', id: 'a' }), /操作/);
});

test('本文の直し（画面）: 書き換えは元の配列を変えず、シーンの差分には数えない', () => {
  const rows = [Object.assign(vrow('a', 1), { text: '元', rubies: [{ base: '元', reading: 'もと', start: 0 }] })];
  const edited = context.novelEditSetText(rows, 0, '直した');
  assert.strictEqual(rows[0].text, '元');
  assert.strictEqual(edited[0].text, '直した');
  // 保存前の画面では、位置の合わなくなるルビを出さない（保存するとサーバーが位置を直す）
  assert.deepStrictEqual(norm(edited[0].rubies), []);
  assert.deepStrictEqual(norm(context.novelEditChanges(rows, edited)), []);
});

test('本文の直し（画面）: 書けない本文は、理由を返す', () => {
  assert.strictEqual(context.novelEditTextError('直した'), '');
  assert.match(context.novelEditTextError(' 　'), /空/);
  assert.match(context.novelEditTextError('一\n二'), /改行/);
});

test('段落をつなぐ・分ける: ルビの位置が本文と合い、続けて操作できる', () => {
  const doc = editDoc([
    { paragraph_id: 'a', text: '王は', rubies: [{ base: '王', reading: 'おう', start: 0 }] },
    { paragraph_id: 'b', text: '激怒した。朝だ。', rubies: [{ base: '激怒', reading: 'げきど', start: 0 }, { base: '朝', reading: 'あさ', start: 5 }] }]);
  const result = context.applyNovelEditOps(doc, doc, [
    { op: 'merge', id: 'b', into: 'a' }, { op: 'split', id: 'a', at: 7, newId: 'a-s1' }], {});
  const [first, second] = norm(result.doc.chapters[0].paragraphs);
  assert.deepStrictEqual([first.text, second.text], ['王は激怒した。', '朝だ。']);
  assert.deepStrictEqual(first.rubies, [{ base: '王', reading: 'おう', start: 0 }, { base: '激怒', reading: 'げきど', start: 2 }]);
  assert.deepStrictEqual(second.rubies, [{ base: '朝', reading: 'あさ', start: 0 }]);
  assert.deepStrictEqual([first.number, second.number], [1, 2]);
  assert.strictEqual(result.doc.paragraph_count, 2);
});

test('段落をつなぐ・分ける: できない操作は、理由を付けて止める', () => {
  const doc = editDoc([{ paragraph_id: 'a', text: '一二' }, { paragraph_id: 'b', text: '三' }, { paragraph_id: 'c', text: '四' }]);
  const run = (op, options) => () => context.applyNovelEditOps(doc, doc, [op], options || {});
  assert.throws(run({ op: 'merge', id: 'a', into: 'c' }), /前の段落/);
  assert.throws(run({ op: 'merge', id: 'c', into: 'a' }), /前の段落/);
  assert.throws(run({ op: 'split', id: 'a', at: 0, newId: 'a-s1' }), /空/);
  assert.throws(run({ op: 'split', id: 'a', at: 2, newId: 'a-s1' }), /空/);
  assert.throws(run({ op: 'split', id: 'a', at: 1, newId: 'b' }), /ID/);
  assert.throws(run({ op: 'split', id: 'a', at: 1, newId: 'a-s1' }, { usedIds: { 'a-s1': true } }), /ID/);
  assert.throws(run({ op: 'unmerge', id: 'a' }), /つなぐ前/);
});

test('つなぐ前に戻す: 直してからつないだ段落も、つなぐ直前の形に戻る', () => {
  const doc = editDoc([{ paragraph_id: 'a', text: '一' }, { paragraph_id: 'b', text: '二' }, { paragraph_id: 'c', text: '三' }]);
  const ops = [{ op: 'text', id: 'b', text: '弐' }, { op: 'merge', id: 'b', into: 'a' }, { op: 'merge', id: 'c', into: 'a' }];
  const joined = context.applyNovelEditOps(doc, doc, ops, {}).doc;
  assert.strictEqual(joined.chapters[0].paragraphs[0].text, '一弐三');
  const back = norm(context.applyNovelEditOps(joined, doc, [{ op: 'unmerge', id: 'a' }, { op: 'unmerge', id: 'a' }], {}).doc);
  assert.deepStrictEqual(back.chapters[0].paragraphs.map((p) => [p.paragraph_id, p.text, p.edits]),
    [['a', '一', undefined], ['b', '弐', ['本文']], ['c', '三', undefined]]);
});

/** 画面の行（本文つき）。 */
function trow(id, text, scene, values) {
  return Object.assign(vrow(id, scene), { text, rubies: [], kind: '地の文', speaker: '', mark: '' }, values || {});
}

test('つなぐ前に戻す: 書き換えた段落に戻したら、「切れ目」の記録だけが消える', () => {
  const doc = editDoc([{ paragraph_id: 'a', text: '一' }, { paragraph_id: 'b', text: '二' }]);
  const result = context.applyNovelEditOps(doc, doc, [
    { op: 'text', id: 'a', text: '壱' }, { op: 'merge', id: 'b', into: 'a' }, { op: 'unmerge', id: 'a' }], {});
  assert.deepStrictEqual(norm(result.doc.chapters[0].paragraphs[0].edits), ['本文']);
});

test('段落をつなぐ（画面）: 1つだけのシーンが消えたら、番号を詰める', () => {
  const rows = [trow('a', '一', 1, { synopsis: 'x' }), trow('b', '二', 2, { synopsis: 'y' }), trow('c', '三', 3, { synopsis: 'z' })];
  const out = norm(context.novelEditMerge(rows, 1));
  assert.deepStrictEqual(out.map((r) => [r.paragraph_id, r.text, r.scene, r.synopsis]), [['a', '一二', 1, 'x'], ['c', '三', 2, 'z']]);
  assert.deepStrictEqual(norm(context.novelEditChanges(rows, out)), [{ paragraph_id: 'c', values: { scene: 2 } }]);
  assert.strictEqual(rows.length, 3, '元の配列は変えない');
});

test('段落をつなぐ（画面）: 間のシーンが消えて同じ番号が隣り合っても、1つのシーンに混ぜない', () => {
  const rows = [trow('a', '一', 1), trow('b', '二', 2), trow('c', '三', 1)];
  assert.deepStrictEqual(norm(context.novelEditMerge(rows, 1)).map((r) => r.scene), [1, 2]);
});

test('段落を分ける（画面）: 後半は同じシーンに入り、段落ごとの値は引き継がない', () => {
  const rows = [trow('a', '一二三', 1, { synopsis: 'x', speaker: '王', mark: '本文' }), trow('b', '四', 1, { synopsis: 'x' })];
  const out = context.novelEditSplit(rows, 0, 1, 'a-s1');
  assert.deepStrictEqual(norm(out).map((r) => [r.paragraph_id, r.text, r.scene, r.synopsis, r.speaker]),
    [['a', '一', 1, 'x', '王'], ['a-s1', '二三', 1, 'x', ''], ['b', '四', 1, 'x', '']]);
  // 分けただけなら、シーンの差分は無い（後半の値は、サーバーが前半から写す）
  assert.deepStrictEqual(norm(context.novelEditChanges(rows, out)), []);
  // 分けた後半の前で区切ると、後半の差分も送る
  assert.deepStrictEqual(norm(context.novelEditChanges(rows, context.novelEditToggleBreak(out, 1))),
    [{ paragraph_id: 'a-s1', values: { scene: 2 } }, { paragraph_id: 'b', values: { scene: 2 } }]);
});

test('段落を分ける（画面）: 前半のシーンを直してから分けても、後半の差分を落とさない', () => {
  const rows = [trow('a', '一二', 1, { synopsis: 'x' })];
  const edited = context.novelEditSplit(context.novelEditSetSceneField(rows, 0, 'synopsis', 'y'), 0, 1, 'a-s1');
  assert.deepStrictEqual(norm(context.novelEditChanges(rows, edited)), [
    { paragraph_id: 'a', values: { synopsis: 'y' } }, { paragraph_id: 'a-s1', values: { synopsis: 'y' } }]);
});

test('段落を分ける（画面）: 新しい ID は、使った番号を避ける', () => {
  assert.strictEqual(context.novelEditNewId('a', []), 'a-s1');
  assert.strictEqual(context.novelEditNewId('a', ['a-s1', 'a-s2', 'b-s3']), 'a-s3');
});

test('つなぐ前に戻す（画面）: 戻した段落がシーンの途中なら、そのシーンの値にそろえる', () => {
  const joined = context.novelEditMerge([trow('a', '一', 1, { synopsis: 'x' }), trow('b', '二', 1, { synopsis: 'x' }),
    trow('c', '三', 1, { synopsis: 'x' })], 1);
  const changed = context.novelEditSetSceneField(joined, 0, 'synopsis', 'y');
  const back = norm(context.novelEditUnmerge(changed, 0));
  assert.deepStrictEqual(back.map((r) => [r.paragraph_id, r.text, r.scene, r.synopsis]),
    [['a', '一', 1, 'y'], ['b', '二', 1, 'y'], ['c', '三', 1, 'y']]);
});

test('つなぐ前に戻す（画面）: 別のシーンだった段落は、別のシーンとして戻る', () => {
  const rows = [trow('a', '一', 1, { synopsis: 'x' }), trow('b', '二', 2, { synopsis: 'y' }), trow('c', '三', 3, { synopsis: 'z' })];
  const back = context.novelEditUnmerge(context.novelEditMerge(rows, 1), 0);
  assert.deepStrictEqual(norm(back).map((r) => [r.paragraph_id, r.scene, r.synopsis]), [['a', 1, 'x'], ['b', 2, 'y'], ['c', 3, 'z']]);
  assert.deepStrictEqual(norm(context.novelEditChanges(rows, back)), []);
});

test('つなぐ前に戻す（画面）: つないだ後に末尾を書き換えていたら、戻せない', () => {
  const joined = context.novelEditMerge([trow('a', '一', 1), trow('b', '二', 1)], 1);
  assert.strictEqual(context.novelEditCanUnmerge(joined[0]), true);
  assert.strictEqual(context.novelEditCanUnmerge(context.novelEditSetText(joined, 0, '一弐')[0]), false);
  assert.strictEqual(context.novelEditCanUnmerge(trow('a', '一', 1)), false);
});

test('段落の直し: 画面とサーバーで同じ操作を続けても、段落の並び・本文・シートの行が一致する', () => {
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const C = context.PARAGRAPHS_COL;
  for (let round = 0; round < 200; round++) {
    const source = Array.from({ length: 5 }, (_, i) => ({ paragraph_id: 't' + i, text: '一二三四五'.slice(0, 2 + random(4)) + i }));
    const doc = editDoc(source);
    let rows = source.map((p, i) => trow(p.paragraph_id, p.text, 1 + Math.floor(i / 2), { synopsis: 'S' + Math.floor(i / 2) }));
    const start = rows;
    const ops = [];
    for (let step = 0; step < 8; step++) {
      const i = random(rows.length);
      const id = rows[i].paragraph_id;
      const kind = random(4);
      if (kind === 0) {
        rows = context.novelEditSetText(rows, i, rows[i].text + '字');
        ops.push({ op: 'text', id, text: rows[i].text });
      } else if (kind === 1 && i > 0) {
        ops.push({ op: 'merge', id, into: rows[i - 1].paragraph_id });
        rows = context.novelEditMerge(rows, i);
      } else if (kind === 2 && rows[i].text.length > 1) {
        const at = 1 + random(rows[i].text.length - 1);
        const newId = context.novelEditNewId(id, ops.map((op) => op.newId));
        ops.push({ op: 'split', id, at, newId });
        rows = context.novelEditSplit(rows, i, at, newId);
      } else if (kind === 3 && context.novelEditCanUnmerge(rows[i])) {
        ops.push({ op: 'unmerge', id });
        rows = context.novelEditUnmerge(rows, i);
      }
    }
    const result = context.applyNovelEditOps(doc, doc, ops, {});
    const view = (list) => norm(list).map((p) => p.paragraph_id + ':' + p.text);
    assert.deepStrictEqual(view(result.doc.chapters[0].paragraphs), view(rows), JSON.stringify(ops));

    // シートの行に当てて、画面の差分を書いた後の値が、画面と同じになる
    const sheet = start.map((r) => {
      const row = new Array(context.PARAGRAPHS_HEADERS.length).fill('');
      row[C.VOLUME - 1] = '巻'; row[C.PARAGRAPH_ID - 1] = r.paragraph_id; row[C.DELETED - 1] = false;
      row[C.SCENE - 1] = r.scene; row[C.SYNOPSIS - 1] = r.synopsis;
      return row;
    });
    const plan = context.syncNovelRows(sheet, result.doc, doc, { volume: '巻', touched: result.touched });
    const after = Array.from(plan.rows).map((row, i) => [row].concat(
      Array.from(plan.inserts).filter((insert) => insert.after === i).map((insert) => insert.row))).flat();
    const live = after.filter((row) => row[C.DELETED - 1] === false);
    const byId = Object.fromEntries(live.map((row) => [row[C.PARAGRAPH_ID - 1], row]));
    context.novelEditChanges(start, rows).forEach((change) => {
      if ('scene' in change.values) byId[change.paragraph_id][C.SCENE - 1] = change.values.scene;
      if ('synopsis' in change.values) byId[change.paragraph_id][C.SYNOPSIS - 1] = change.values.synopsis;
    });
    assert.deepStrictEqual(live.map((r) => [r[C.PARAGRAPH_ID - 1], r[C.SCENE - 1], r[C.SYNOPSIS - 1]]),
      norm(rows).map((r) => [r.paragraph_id, r.scene, r.synopsis]), JSON.stringify(ops));
  }
});

test('章の直し（画面）: 分ける・つなぐ・題を、サーバーが順に当てられる形にする', () => {
  const rows = [trow('a', '一', 1), trow('b', '二', 1, { newChapter: '後編' }), trow('c', '三', 2)];
  assert.deepStrictEqual(norm(context.novelEditChapterOps(rows, {})), [{ op: 'splitChapter', id: 'b', title: '後編' }]);
  // 後ろの章とつなぐのは最後の段落から、前の章とつなぐ・題は最初の段落から数える（分けた後でも合う）
  assert.deepStrictEqual(norm(context.novelEditChapterOps(rows, { through: 'p003', title: '前編' })), [
    { op: 'splitChapter', id: 'b', title: '後編' },
    { op: 'mergeChapters', id: 'c', throughTitle: 'p003' },
    { op: 'title', id: 'a', title: '前編' }]);
  assert.deepStrictEqual(norm(context.novelEditChapterOps([rows[0]], { from: 'p001' })), [
    { op: 'mergeChapters', fromTitle: 'p001', through: 'a' }]);
  assert.deepStrictEqual(norm(context.novelEditChapterOps([rows[0]], {})), []);
});

test('章の直し（画面）: 題が空・同じ巻にある・ほかで付けたばかりなら、理由を返す', () => {
  const rows = [trow('a', '一', 1), trow('b', '二', 1, { newChapter: '後編' })];
  assert.strictEqual(context.novelEditTitleError('新', ['前編'], rows), '');
  assert.match(context.novelEditTitleError(' ', ['前編'], rows), /空/);
  assert.match(context.novelEditTitleError('前編', ['前編'], rows), /同じ題/);
  assert.match(context.novelEditTitleError('後編', ['前編'], rows), /同じ題/);
});

test('小説のビューワー: ルビを読みつきの区切りに分ける（付く字の位置は本文の何文字目か）', () => {
  const parts = norm(context.novelEditRubyParts('メロスは激怒した。', [{ base: '激怒', reading: 'げきど', start: 4 }]));
  assert.deepStrictEqual(parts, [
    { text: 'メロスは' }, { text: '激怒', reading: 'げきど' }, { text: 'した。' }
  ]);
  // 位置が本文と合わないルビは付けない（壊れた JSON でも本文は出す）
  assert.deepStrictEqual(norm(context.novelEditRubyParts('あいう', [{ base: 'x', reading: 'y', start: 1 }])), [{ text: 'あいう' }]);
});

// ---- 実行 ----

// ---- 伝播の影響を戻す（PropagationRestoreLogic.gs） ----

test('戻す: コピーの URL・ID から、スプレッドシートの ID を取り出す', () => {
  assert.strictEqual(context.spreadsheetIdFromText('https://docs.google.com/spreadsheets/d/abcDEF_123-xyz456789012/edit#gid=0'), 'abcDEF_123-xyz456789012');
  assert.strictEqual(context.spreadsheetIdFromText('  abcDEF_123-xyz456789012 '), 'abcDEF_123-xyz456789012');
  assert.strictEqual(context.spreadsheetIdFromText('https://example.com/'), '');
  assert.strictEqual(context.spreadsheetIdFromText(''), '');
});

test('戻す: 版のコピーの行を、見出しの名前で読み、panel_id で引けるようにする（列の位置が今と違ってもよい）', () => {
  const headers = ['panel_id', 'タイトル', 'あらすじ', '主語', '作品'];
  const values = [
    ['p1', '第2話', '元のあらすじ', '出久', '作品A'],
    ['p2', '第2話', '別作品', '某', '作品B'],
    ['', '第2話', 'ID なし', '某', '作品A'],
  ];
  const byPanel = norm(context.oldRowsByPanel(headers, values, '作品A'));
  assert.deepStrictEqual(Object.keys(byPanel), ['p1']);
  assert.strictEqual(byPanel.p1.synopsis, '元のあらすじ');
  assert.strictEqual(byPanel.p1.subject, '出久');
  assert.strictEqual(byPanel.p1.midCat, '');
  // 作品の列が無い古い版は、全ての行を使う
  const old = norm(context.oldRowsByPanel(['panel_id', '主語'], [['p9', '某']], '作品A'));
  assert.deepStrictEqual(Object.keys(old), ['p9']);
});

function curRow(panelId, title, scene, values) {
  return Object.assign(dmgRow('1巻', title, scene, values), { panelId });
}

test('戻す: 怪しいシーンの、怪しい列だけを、コマごとに「今の値・版の値」で並べて判定する', () => {
  const current = [
    curRow('a1', '第1話', 1, { subject: '斉藤', synopsis: '研修医の夜' }),
    curRow('b1', '第2話', 1, { subject: '斉藤', synopsis: '研修医の夜' }),
    curRow('b2', '第2話', 1, { subject: '斉藤', synopsis: '研修医の夜' }),
    curRow('b3', '第2話', 1, { subject: '斉藤', synopsis: '研修医の夜' }),
    curRow('b4', '第2話', 1, { subject: '斉藤', synopsis: '研修医の夜' }),
    curRow('c1', '第2話', 2, { subject: '出久', synopsis: '関係ない' }),
  ];
  const items = context.findPropagationDamage(current);
  const old = {
    a1: { subject: '斉藤', synopsis: '研修医の夜' },
    b1: { subject: '出久', synopsis: '元の夜' },
    b2: { subject: '斉藤', synopsis: '' },
    b3: { subject: '斉藤', synopsis: '研修医の夜' },
    c1: { subject: '出久', synopsis: '関係ない' },
  };
  const plan = norm(context.planPropagationRestore(items, current, old));
  const pick = (id, field) => plan.entries.find((e) => e.panelId === id && e.field === field);
  assert.deepStrictEqual(pick('b1', 'synopsis'), {
    volume: '1巻', title: '第2話', scene: 1, panelId: 'b1', field: 'synopsis', label: 'あらすじ',
    current: '研修医の夜', old: '元の夜', status: 'restore'
  });
  assert.strictEqual(pick('b1', 'subject').status, 'restore');
  assert.strictEqual(pick('b2', 'synopsis').status, 'old-empty');
  assert.strictEqual(pick('b2', 'subject').status, 'same');
  assert.strictEqual(pick('b3', 'synopsis').status, 'same');
  assert.strictEqual(pick('b4', 'synopsis').status, 'missing');
  // 出どころの話と、怪しくないシーンは並べない
  assert.ok(!plan.entries.some((e) => e.panelId === 'a1' || e.panelId === 'c1'));
  assert.deepStrictEqual(plan.counts, { restore: 2, same: 3, 'old-empty': 1, missing: 2 });
});

test('戻す: 比べた表は、表計算に貼れるタブ区切りで、判定は日本語で出す', () => {
  const tsv = context.propagationRestoreTsv('作品A', [{
    volume: '1巻', title: '第2話', scene: 1, panelId: 'b1', field: 'synopsis', label: 'あらすじ',
    current: '研修医の夜', old: '元の\t夜', status: 'restore'
  }]);
  const lines = tsv.split('\n');
  assert.strictEqual(lines[0], '作品\t巻\t話\tシーン\tpanel_id\t列\t今の値\t版の値\t判定');
  assert.strictEqual(lines[1], '作品A\t1巻\t第2話\t1\tb1\tあらすじ\t研修医の夜\t元の 夜\t版の値に戻す');
});

test('戻す: 書き戻すのは「版の値に戻す」の行だけで、panel_id ごとにまとめる', () => {
  const writes = norm(context.propagationRestoreWrites([
    { panelId: 'b1', field: 'synopsis', old: '元の夜', status: 'restore' },
    { panelId: 'b1', field: 'subject', old: '出久', status: 'restore' },
    { panelId: 'b2', field: 'synopsis', old: '', status: 'old-empty' },
    { panelId: 'b3', field: 'synopsis', old: 'x', status: 'same' },
  ]));
  assert.deepStrictEqual(writes, { b1: { synopsis: '元の夜', subject: '出久' } });
});


// ---- AI の記録（AiLogLogic.gs）: 分析者が直す前の AI の値を残す ----

test('AI の記録: ファイル名は種類と開始時刻（UTC）で決まる', () => {
  assert.strictEqual(context.aiLogFileName('panels', Date.UTC(2026, 11, 25, 12, 40, 5)),
    'ai_panels_20261225-124005Z.json');
  assert.strictEqual(context.aiLogFileName('paragraphs', Date.UTC(2026, 0, 2, 3, 4, 5)),
    'ai_paragraphs_20260102-030405Z.json');
});

test('AI の記録: コマは panel_id と、AI が返した項目を残す（人が直す列の元の値）', () => {
  const records = norm(context.aiLogRecords('panels', [{
    panel_id: 'P1', scene: 3, subject: 'メロス', mid_category: '衝突', sub_category: '口論',
    object: '王', summary: '王と言い争う', scene_characters: 'メロス,王', panel_characters: 'メロス',
    scene_emotions: 'メロス:怒り:王', panel_emotions: '', confidence: 0.8, category_status: 'OK',
    reason: '理由', extra: '残さない'
  }], { model: 'gemini-3.5-flash-lite', at: '2026-12-25T12:40:05Z' }));
  assert.deepStrictEqual(records, [{
    id: 'P1', scene: 3, subject: 'メロス', mid_category: '衝突', sub_category: '口論', object: '王',
    summary: '王と言い争う', scene_characters: 'メロス,王', unit_characters: 'メロス',
    scene_emotions: 'メロス:怒り:王', unit_emotions: '', confidence: 0.8, category_status: 'OK',
    reason: '理由', model: 'gemini-3.5-flash-lite', at: '2026-12-25T12:40:05Z'
  }]);
});

test('AI の記録: 段落は paragraph_id と、話者・視点・回想も残す', () => {
  const [record] = norm(context.aiLogRecords('paragraphs', [{
    paragraph_id: 't1', scene: 1, subject: 'メロス', mid_category: '衝突', sub_category: '口論',
    paragraph_characters: 'メロス', paragraph_emotions: 'メロス:怒り', speaker: 'メロス',
    viewpoint: '語り手', flashback: true
  }], { model: 'm', at: 't' }));
  assert.strictEqual(record.id, 't1');
  assert.strictEqual(record.unit_characters, 'メロス');
  assert.strictEqual(record.unit_emotions, 'メロス:怒り');
  assert.strictEqual(record.speaker, 'メロス');
  assert.strictEqual(record.viewpoint, '語り手');
  assert.strictEqual(record.flashback, true);
});

test('AI の記録: ID の無い行とシーンの無い行は残さない', () => {
  const records = context.aiLogRecords('panels', [{ scene: 1 }, { panel_id: 'P2', scene: null }], { model: 'm', at: 't' });
  assert.strictEqual(records.length, 0);
});

test('AI の記録: 新しいファイルを作り、2回目以降は書き足す', () => {
  const header = { kind: 'panels', work: '作品', started_at: '2026-12-25T12:40:05Z' };
  const first = context.appendAiLog('', header, [{ id: 'P1' }]);
  const second = norm(JSON.parse(context.appendAiLog(first, header, [{ id: 'P2' }])));
  assert.deepStrictEqual(second, {
    format: 'narrative-annotator-ai-log', version: 1, kind: 'panels', work: '作品',
    started_at: '2026-12-25T12:40:05Z', records: [{ id: 'P1' }, { id: 'P2' }]
  });
});

test('AI の記録: 読めない中身は捨てずに、新しい記録の先頭に残す', () => {
  const header = { kind: 'panels', work: '作品', started_at: 's' };
  const log = norm(JSON.parse(context.appendAiLog('{壊れた', header, [{ id: 'P1' }])));
  assert.strictEqual(log.unreadable_previous, '{壊れた');
  assert.deepStrictEqual(log.records, [{ id: 'P1' }]);
});


// ---- 作品ごとのモデル（works の「モデル」列）を、文字起こしにも送る ----

test('小説の取り込み: 作品のモデルを、文字起こしの依頼に入れる（元の unit は変えない）', () => {
  const unit = { drive_file_id: 'f', filename: 'a.pdf', page_range: [1, 8] };
  assert.deepStrictEqual(norm(context.novelIngestPayload(unit, [], 'gemini-3.8-flash')),
    { drive_file_id: 'f', filename: 'a.pdf', page_range: [1, 8], model: 'gemini-3.8-flash' });
  assert.deepStrictEqual(norm(context.novelIngestPayload(unit, ['巳之助'], 'm')).characters, ['巳之助']);
  assert.strictEqual(unit.model, undefined);
});

test('小説の取り込み: モデルが空なら送らない（API の既定を使う）', () => {
  const unit = { drive_file_id: 'f', filename: 'a.pdf' };
  assert.deepStrictEqual(norm(context.novelIngestPayload(unit, [], '')), unit);
});


test('小説の取り込み直し: 前回の段落と、今回の本文の段落の違いを数える', () => {
  const doc = { chapters: [{ paragraphs: [{ paragraph_id: 'ta' }, { paragraph_id: 'tz' }] }, { paragraphs: [{ paragraph_id: 'td' }] }] };
  assert.deepStrictEqual(norm(context.novelDocChanges(['ta', 'tb', 'td'], doc)), { added: 1, missing: 1 });
  assert.deepStrictEqual(norm(context.novelDocChanges(['ta', 'tz', 'td'], doc)), { added: 0, missing: 0 });
});

// ---- AI と人の値の比較（AiCompareLogic.gs）: api/eval/ai_human.py と同じ比べ方 ----

const CMP_HEADERS = ['巻数', 'タイトル', 'シーン', 'ページ', 'コマ', '主語', '中カテゴリ', '小カテゴリ', '目的語',
  'シーンの登場人物', 'コマの登場人物', 'シーンの感情', 'コマの感情', 'panel_id', 'deleted'];

function cmpLog(kind, records, format) {
  return { format: format || 'narrative-annotator-ai-log', version: 1, kind, work: '架空', records };
}

function cmpRec(id, scene, extra) {
  return Object.assign({ id, scene, subject: '甲', mid_category: '導入', sub_category: '日常', object: '',
    scene_characters: '甲,乙', at: '2026-12-25T00:00:00Z' }, extra);
}

/** panels のシートの1行（既定は cmpRec と同じ値）。 */
function cmpRow(id, scene, extra) {
  const row = Object.assign({ '巻数': '1', 'タイトル': '第1話', 'シーン': scene, 'ページ': 4, 'コマ': 7, '主語': '甲',
    '中カテゴリ': '導入', '小カテゴリ': '日常', 'シーンの登場人物': '甲,乙', panel_id: id, deleted: false }, extra);
  return CMP_HEADERS.map((header) => (row[header] === undefined ? '' : row[header]));
}

function cmpRun(records, rows) {
  return norm(context.compareAiHuman(
    context.latestAiRecords([cmpLog('panels', records)]),
    context.aiCompareUnits('panels', CMP_HEADERS, rows)));
}

test('AI と人の比較: 同じ ID は at が最も新しい行を使う（ファイルの順によらない）', () => {
  const old = cmpLog('panels', [cmpRec('p1', 1, { mid_category: '導入', at: '2026-12-25T00:00:00Z' })]);
  const fresh = cmpLog('panels', [cmpRec('p1', 1, { mid_category: '展開', at: '2026-12-25T03:00:00Z' })]);
  assert.strictEqual(context.latestAiRecords([fresh, old]).p1.mid_category, '展開');
  assert.strictEqual(context.latestAiRecords([old, fresh]).p1.mid_category, '展開');
});

test('AI と人の比較: 形式の違う記録・種類の混ざった記録はエラーにする', () => {
  assert.throws(() => context.latestAiRecords([cmpLog('panels', [], 'other')]), /形式/);
  assert.throws(() => context.latestAiRecords([cmpLog('panels', []), cmpLog('paragraphs', [])]), /混ざって/);
});

test('AI と人の比較: 削除した行と ID の無い行は除く（TRUE は真偽値でも文字でも）', () => {
  const units = norm(context.aiCompareUnits('panels', CMP_HEADERS, [
    cmpRow('p1', 1), cmpRow('p2', 1, { deleted: true }), cmpRow('p3', 1, { deleted: 'true' }), cmpRow('', 1)]));
  assert.deepStrictEqual(units.map((u) => u.id), ['p1']);
  assert.strictEqual(units[0].position, 'p.4 コマ7');
});

test('AI と人の比較: 小説は paragraph_id と段落の列で読む', () => {
  const headers = ['巻数', 'タイトル', 'シーン', '段落', '段落の登場人物', '段落の感情', 'paragraph_id', 'deleted'];
  const [unit] = norm(context.aiCompareUnits('paragraphs', headers, [['a', '一', 2, 3, '乙', '乙:喜ぶ', 't1', '']]));
  assert.strictEqual(unit.id, 't1');
  assert.strictEqual(unit.unit_characters, '乙');
  assert.strictEqual(unit.unit_emotions, '乙:喜ぶ');
  assert.strictEqual(unit.position, '段落 3');
});

test('AI と人の比較: ID の列が無ければエラーにする', () => {
  assert.throws(() => context.aiCompareUnits('panels', ['シーン'], [[1]]), /panel_id/);
});

test('AI と人の比較: 行の突き合わせと項目ごとの一致率', () => {
  const result = cmpRun(
    [cmpRec('p1', 1), cmpRec('p2', 1), cmpRec('p3', 2, { mid_category: '展開', sub_category: '対立' }), cmpRec('p9', 3)],
    [cmpRow('p1', 1), cmpRow('p2', 1, { '小カテゴリ': '回想' }),
      cmpRow('p3', 2, { '中カテゴリ': '山場', '小カテゴリ': '対決' }), cmpRow('p4', 2)]);
  assert.strictEqual(result.matched, 3);
  assert.strictEqual(result.aiOnly, 1);
  assert.strictEqual(result.sheetOnly, 1);
  const mid = result.fields.find((f) => f.field === 'mid_category');
  assert.deepStrictEqual(mid, { field: 'mid_category', compared: 3, agree: 2, rate: 0.667, blank: 0 });
  assert.deepStrictEqual(result.midSub, { compared: 3, agree: 1, rate: 0.333 });
});

test('AI と人の比較: 人の値が空の項目は数えず、件数だけ出す', () => {
  const result = cmpRun([cmpRec('p1', 1), cmpRec('p2', 1)],
    [cmpRow('p1', 1, { '主語': '' }), cmpRow('p2', 1, { '主語': '乙' })]);
  assert.deepStrictEqual(result.fields.find((f) => f.field === 'subject'),
    { field: 'subject', compared: 1, agree: 0, rate: 0, blank: 1 });
  assert.ok(!result.fields.some((f) => f.field === 'object'), 'どちらも空の項目は出さない');
});

test('AI と人の比較: 登場人物は並び・空白・重なりを無視して比べる', () => {
  const result = cmpRun([cmpRec('p1', 1)], [cmpRow('p1', 1, { 'シーンの登場人物': ' 乙 , 甲,乙,' })]);
  assert.strictEqual(result.fields.find((f) => f.field === 'scene_characters').agree, 1);
});

test('AI と人の比較: 区切りは番号ではなく位置で比べる', () => {
  const same = cmpRun([cmpRec('p1', 5), cmpRec('p2', 5), cmpRec('p3', 6)],
    [cmpRow('p1', 1), cmpRow('p2', 1), cmpRow('p3', 2)]);
  assert.deepStrictEqual(same.boundary, { precision: 1, recall: 1, f1: 1 });
  const added = cmpRun([cmpRec('p1', 1), cmpRec('p2', 1), cmpRec('p3', 2)],
    [cmpRow('p1', 1), cmpRow('p2', 2), cmpRow('p3', 3)]);
  assert.deepStrictEqual(added.boundary, { precision: 1, recall: 0.5, f1: 0.667 });
});

test('AI と人の比較: 話（章）をまたぐ所は、区切りに数えない', () => {
  const result = cmpRun([cmpRec('p1', 1), cmpRec('p2', 1)],
    [cmpRow('p1', 1), cmpRow('p2', 2, { 'タイトル': '第2話' })]);
  assert.deepStrictEqual(result.boundary, { precision: 1, recall: 1, f1: 1 });
});

test('AI と人の比較: 巻をまたぐ所は、同じ題でも区切りに数えない（JUL-659 の B13）', () => {
  // AI は通し番号、人は巻ごとに 1 から振る。巻の境目は、どちらの区切りでもない
  const result = cmpRun([cmpRec('p1', 1), cmpRec('p2', 2)],
    [cmpRow('p1', 1), cmpRow('p2', 1, { '巻数': '2' })]);
  assert.deepStrictEqual(result.boundary, { precision: 1, recall: 1, f1: 1 }, '区切りは無い（どちらも 0 件）');
});

test('AI と人の比較: 直された所の一覧（項目の順、その中はシートの順）を、シートの行にする', () => {
  const result = cmpRun([cmpRec('p2', 1), cmpRec('p1', 1)],
    [cmpRow('p2', 1, { '中カテゴリ': '展開' }), cmpRow('p1', 1, { '主語': '丙', '中カテゴリ': '展開' })]);
  assert.deepStrictEqual(result.corrections.map((c) => [c.field, c.unit.id]),
    [['subject', 'p1'], ['mid_category', 'p2'], ['mid_category', 'p1']]);
  assert.deepStrictEqual(norm(context.aiCompareRows('panels', result))[0],
    ['1', '第1話', 1, 'p.4 コマ7', '主語', '甲', '丙', 'p1']);
  assert.strictEqual(norm(vm.runInContext('AI_COMPARE_HEADERS', context)).length, 8);
});

test('AI と人の比較: 突き合わせが0件でも落ちない', () => {
  const result = cmpRun([], [cmpRow('p1', 1)]);
  assert.strictEqual(result.matched, 0);
  assert.strictEqual(result.midSub.rate, 0);
  assert.deepStrictEqual(result.boundary, { precision: 0, recall: 0, f1: 0 });
});

// ---- ビューワーの下の出典（workCreditText） ----

test('出典: 作品名・著作者名・出典URL を並べる', () => {
  assert.strictEqual(
    context.workCreditText({ name: '走る話', author: '作者甲', sourceUrl: 'https://example.com/a' }),
    '走る話　作者甲（出典: https://example.com/a）');
});

test('出典: 片方だけ入っていれば、入っている分だけを出す', () => {
  assert.strictEqual(
    context.workCreditText({ name: '走る話', author: ' 作者甲 ', sourceUrl: '' }), '走る話　作者甲');
  assert.strictEqual(
    context.workCreditText({ name: '走る話', author: '', sourceUrl: 'https://example.com/a' }),
    '走る話（出典: https://example.com/a）');
});

test('出典: 著作者名も出典URL も無い作品・未登録の作品では何も出さない', () => {
  assert.strictEqual(context.workCreditText({ name: '走る話', author: '', sourceUrl: ' ' }), '');
  assert.strictEqual(context.workCreditText(null), '');
});

// ---- シーンモードの始まりの番号（viewerStartScene） ----

const sceneRow = (page, title, scene, order) => ({ page, title, scene, order: order || 1 });

test('始まりのシーン: そのページにシーンがあれば、一番大きい番号', () => {
  const rows = [sceneRow(4, '第1話', 7), sceneRow(5, '第1話', 2), sceneRow(5, '第1話', '3', 2)];
  assert.strictEqual(context.viewerStartScene(rows, 5), 3);
});

test('始まりのシーン: シーンの無いページは、同じ話の前のページの最後の番号から', () => {
  const rows = [
    sceneRow(4, '第1話', 1), sceneRow(5, '第1話', 2), sceneRow(6, '第1話', ''),
    sceneRow(7, '第1話', ''), sceneRow(8, '第1話', 9)
  ];
  assert.strictEqual(context.viewerStartScene(rows, 7), 2, '後ろのページの番号は見ない');
});

test('始まりのシーン: 話の最初のページは、前の話の番号を引き継がず 1 から', () => {
  const rows = [sceneRow(4, '第1話', 5), sceneRow(5, '第2話', '')];
  assert.strictEqual(context.viewerStartScene(rows, 5), 1);
});

test('始まりのシーン: 話の境目のページは、読み順で最初のコマの話で決める', () => {
  const rows = [
    sceneRow(4, '第1話', 5), sceneRow(5, '第2話', '', 2), sceneRow(5, '第1話', '', 1)
  ];
  assert.strictEqual(context.viewerStartScene(rows, 5), 5);
});

test('始まりのシーン: 数字でないシーンや行の無いページでも 1 を返す', () => {
  assert.strictEqual(
    context.viewerStartScene([sceneRow(4, '第1話', '回想'), sceneRow(5, '第1話', '')], 5), 1);
  assert.strictEqual(context.viewerStartScene([], 5), 1);
});


test('出典: works に著作者名も出典URL も無いとき、配布条件の分かっている作品は既定の出典を出す（列の移行前のシートで出典が消えないように）', () => {
  const text = context.workCreditText({ name: 'ブラックジャックによろしく', author: '', sourceUrl: '' });
  assert.match(text, /佐藤秀峰/);
  assert.match(text, /densho810\.com/);
  // works に書いてあれば、そちらを使う
  assert.strictEqual(context.workCreditText({ name: 'ブラックジャックによろしく', author: '著者X', sourceUrl: '' }),
    'ブラックジャックによろしく　著者X');
  // ほかの作品は、空なら出さない
  assert.strictEqual(context.workCreditText({ name: '架空の作品', author: '', sourceUrl: '' }), '');
});


// ---- 承認者の確認（ApproverCheckLogic.gs） ----

function approverFacts(overrides) {
  return Object.assign({
    legacyKinds: [],
    works: [{ name: '作品A', kind: '', author: '著者', url: 'https://example.com', volumes: ['1巻'],
      analyzedLaterVolumes: [], damage: { total: 0, sure: 0 } }]
  }, overrides || {});
}

test('承認者の確認: 移行が済んでいなければ、★ を押すことだけを示す', () => {
  const result = context.approverCheckSteps(approverFacts({ legacyKinds: ['panels'] }));
  assert.strictEqual(result.done, false);
  assert.match(result.next, /★ 最初にこれを押す/);
  assert.strictEqual(result.items.length, 1);
});

test('承認者の確認: 何も無ければ、ここで終わりと示す', () => {
  const result = context.approverCheckSteps(approverFacts());
  assert.strictEqual(result.done, true);
  assert.match(result.next, /ここで終わり/);
  assert.ok(result.items.every((item) => item.ok));
});

test('承認者の確認: 出典が空の作品があれば、works に書くことを示す', () => {
  const facts = approverFacts();
  facts.works[0].author = '';
  const result = context.approverCheckSteps(facts);
  assert.strictEqual(result.done, false);
  assert.match(result.next, /works/);
  assert.ok(result.items.some((item) => !item.ok && item.label.includes('作品A')));
});

test('承認者の確認: 2 巻目以降に分析の値があれば、その巻を示す', () => {
  const facts = approverFacts();
  facts.works[0].volumes = ['1巻', '2巻'];
  facts.works[0].analyzedLaterVolumes = ['2巻'];
  const result = context.approverCheckSteps(facts);
  assert.strictEqual(result.done, false);
  assert.ok(result.items.some((item) => !item.ok && item.detail.includes('2巻')));
  assert.match(result.next, /ビューワー/);
});

test('承認者の確認: 複数巻でも 2 巻目以降が未分析なら、問題にしない', () => {
  const facts = approverFacts();
  facts.works[0].volumes = ['1巻', '2巻'];
  const result = context.approverCheckSteps(facts);
  assert.strictEqual(result.done, true);
});

test('承認者の確認: 伝播の影響があれば、版のコピーを作る手順を示す', () => {
  const facts = approverFacts();
  facts.works[0].damage = { total: 3, sure: 2 };
  const result = context.approverCheckSteps(facts);
  assert.strictEqual(result.done, false);
  assert.match(result.next, /変更履歴/);
  assert.ok(result.items.some((item) => !item.ok && item.detail.includes('3')));
});

test('承認者の確認: API に繋がり鍵が通れば、API の行は ✓ で、次の手順は増えない', () => {
  const result = context.approverCheckSteps(approverFacts({ api: { status: 'ok' } }));
  assert.strictEqual(result.done, true);
  assert.ok(result.items.some((item) => item.ok && item.label === 'API'));
});

test('承認者の確認: API の鍵が違えば、API_KEY を直すことを示す（AI を使う前に分かる）', () => {
  const result = context.approverCheckSteps(approverFacts({ api: { status: 'badkey' } }));
  assert.strictEqual(result.done, false);
  assert.match(result.next, /API_KEY/);
  assert.ok(result.items.some((item) => !item.ok && item.label === 'API'));
});

test('承認者の確認: API の設定が無い・繋がらなければ、それぞれの直し方を示す', () => {
  assert.match(context.approverCheckSteps(approverFacts({ api: { status: 'unset' } })).next, /API_URL と API_KEY/);
  const down = context.approverCheckSteps(approverFacts({ api: { status: 'unreachable', detail: '503' } }));
  assert.match(down.next, /API_URL/);
  assert.ok(down.items.some((item) => !item.ok && item.detail.includes('503')));
});

test('承認者の確認: 出典と API の両方が要るなら、手順書の順（出典が先）で示す', () => {
  const facts = approverFacts({ api: { status: 'badkey' } });
  facts.works[0].author = '';
  const result = context.approverCheckSteps(facts);
  assert.match(result.next, /works/);
  assert.match(result.rest.join(' '), /API_KEY/);
});

test('承認者の確認: やることが複数あれば、手順書の順で最初のものを次に示す', () => {
  const facts = approverFacts();
  facts.works[0].author = '';
  facts.works[0].damage = { total: 1, sure: 1 };
  const result = context.approverCheckSteps(facts);
  assert.match(result.next, /works/);
});

// ---- 登場人物の別名（_characters の「別名」列） ----

test('別名: 名前ごとの別名を「、」「,」「/」で分けて、別名 → 名前の表にする', () => {
  const map = norm(context.characterAliasMap([
    ['巳之助', 'おじいさん、 巳之助少年'],
    ['区長', '村長,區長 / 長'],
    ['ランプ屋', ''],
    ['', '名前の無い別名']
  ]));
  assert.deepStrictEqual(map, {
    'おじいさん': '巳之助', '巳之助少年': '巳之助',
    '村長': '区長', '區長': '区長', '長': '区長'
  });
});

test('別名: ほかの人の名前と同じ別名・2 人が同じ別名・自分の名前は使わない', () => {
  const map = norm(context.characterAliasMap([
    ['巳之助', 'おじいさん、ランプ屋、巳之助'],
    ['ランプ屋', ''],
    ['区長', 'おじいさん']
  ]));
  assert.deepStrictEqual(map, {});
});

test('別名: AI の値の人物名を本名にそろえ、同じ人の重なりは 1 つにする', () => {
  const map = context.characterAliasMap([['巳之助', 'おじいさん、巳之助少年']]);
  const entry = {
    paragraph_id: 'p1', scene: 3, summary: 'おじいさんが昔を話す',
    subject: 'おじいさん', object: '巳之助少年',
    scene_characters: 'おじいさん,巳之助,東一君', paragraph_characters: '巳之助少年',
    scene_emotions: 'おじいさん&巳之助:懐かしむ:ランプ,東一君:驚く:おじいさん',
    paragraph_emotions: '巳之助少年:喜ぶ', speaker: 'おじいさん', viewpoint: '語り手'
  };
  const result = norm(context.canonicalizeAnnotationEntry(entry, map));
  assert.strictEqual(result.subject, '巳之助');
  assert.strictEqual(result.object, '巳之助');
  assert.strictEqual(result.scene_characters, '巳之助,東一君');
  assert.strictEqual(result.paragraph_characters, '巳之助');
  assert.strictEqual(result.scene_emotions, '巳之助:懐かしむ:ランプ,東一君:驚く:巳之助');
  assert.strictEqual(result.paragraph_emotions, '巳之助:喜ぶ');
  assert.strictEqual(result.speaker, '巳之助');
  assert.strictEqual(result.viewpoint, '語り手');
  // 人物名でない項目と、元の値は変えない
  assert.strictEqual(result.summary, 'おじいさんが昔を話す');
  assert.strictEqual(result.scene, 3);
  assert.strictEqual(entry.subject, 'おじいさん');
});

test('別名: 名前の一部だけが別名と同じでも変えない（「おじいさんの孫」は別の人）', () => {
  const map = context.characterAliasMap([['巳之助', 'おじいさん']]);
  const result = norm(context.canonicalizeAnnotationEntry({
    subject: 'おじいさんの孫', scene_characters: 'おじいさんの孫', scene_emotions: 'おじいさんの孫:喜ぶ'
  }, map));
  assert.strictEqual(result.subject, 'おじいさんの孫');
  assert.strictEqual(result.scene_characters, 'おじいさんの孫');
  assert.strictEqual(result.scene_emotions, 'おじいさんの孫:喜ぶ');
});

test('別名: 別名が無ければ、AI の値をそのまま返す', () => {
  const entry = { subject: 'メロス', scene_characters: 'メロス,王' };
  assert.deepStrictEqual(norm(context.canonicalizeAnnotationEntry(entry, {})), entry);
});

test('別名: AI が読み取った人物の一覧も本名にそろえる（名簿に別名を足さない）', () => {
  const map = context.characterAliasMap([['巳之助', 'おじいさん']]);
  assert.deepStrictEqual(
    norm(context.canonicalCharacterNames(['おじいさん', '巳之助', '区長', '区長'], map)),
    ['巳之助', '区長']
  );
});

/** 漫画の count ページ分。見込みはページの数だけで決まる。 */
const mangaPages = (count) => Array.from({ length: count }, (_, i) => ({ page: i + 1, panels: [] }));

/** 実際に送るのと同じ分け方（4 ページずつ）で足した、漫画の費用の見込み（円）。 */
const mangaYen = (count, model, day) => context.annotatePageChunks(mangaPages(count), 4).reduce(
  (sum, chunk) => sum + context.estimateAnnotatePagesYen(chunk, model, day || '2026-12-26'), 0);

test('漫画の費用: 見込みは、第1話（58 ページ・入力 95,437・出力 8,471 トークン）の実績を下回らず、3 割増しまで', () => {
  const actual = (95437 * 0.30 + 8471 * 2.50) / 1e6 * 160;
  const yen = mangaYen(58, 'gemini-3.5-flash-lite');
  assert.ok(yen >= actual && yen <= actual * 1.3, '見込み ' + yen + ' / 実績 ' + actual);
});

test('漫画の費用: 入力・出力のどちらも、単独で第1話の実績を下回らない（単価の比が違うモデルでも少なく見ない）', () => {
  const tokens = context.annotatePagesTokens;
  const total = context.annotatePageChunks(mangaPages(58), 4).map((chunk) => tokens(chunk.length))
    .reduce((sum, t) => ({ input: sum.input + t.input, output: sum.output + t.output }));
  assert.ok(total.input >= 95437 && total.input <= 95437 * 1.3, '入力 ' + total.input);
  assert.ok(total.output >= 8471 && total.output <= 8471 * 1.3, '出力 ' + total.output);
});

test('漫画の費用: flash-lite 以外は出力に倍率を掛け、単価は日付で変わる', () => {
  const t = context.annotatePagesTokens(4);
  const expected = (t.input * 0.75 + t.output * 2.1 * 3.75) / 1e6 * 160;
  assert.ok(Math.abs(mangaYen(4, 'gemini-3.8-flash') - expected) < 1e-9);
  assert.ok(Math.abs(mangaYen(4, 'gemini-3.8-flash', '2027-01-01') - expected * 2) < 1e-9);
  assert.strictEqual(mangaYen(4, ''), mangaYen(4, 'gemini-3.5-flash-lite'), '空は既定のモデル');
});

test('漫画の費用: ページは送る順に、端数も落とさず分ける', () => {
  const chunks = norm(context.annotatePageChunks(mangaPages(9), 4));
  assert.deepStrictEqual(chunks.map((c) => c.map((p) => p.page)), [[1, 2, 3, 4], [5, 6, 7, 8], [9]]);
  assert.deepStrictEqual(norm(context.annotatePageChunks([], 4)), []);
});


test('承認者の確認: 案内する手順の番号が手順書にあり、その手順に同じメニューの名前が書いてある', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'APPROVER_TODO.md'), 'utf8');
  const steps = {};
  doc.split('\n').forEach((line) => {
    const match = /^(\d+)\. (.*)$/.exec(line);
    if (match) steps[match[1]] = match[2];
  });
  const logic = fs.readFileSync(path.join(__dirname, '..', 'ApproverCheckLogic.gs'), 'utf8');
  const refs = [...logic.matchAll(/'([^']*)（手順 (\d+)）/g)];
  assert.ok(refs.length >= 4, '手順の番号を読み取れている');
  refs.forEach(([, text, number]) => {
    assert.ok(steps[number], '手順 ' + number + ' が手順書にある');
    // 案内の文に「」で書いたメニュー・シートの名前が、手順書のその手順にもある
    const names = [...text.matchAll(/「([^」]+)」/g)].map((m) => m[1]);
    names.forEach((name) => assert.ok(steps[number].includes(name),
      '手順 ' + number + ' に「' + name + '」がある（' + steps[number] + '）'));
  });
  const range = /手順 (\d+)〜(\d+) は要りません/.exec(logic);
  assert.ok(range && steps[range[1]] && steps[range[2]], '「要りません」の範囲が手順書にある');
});


test('API の失敗の文: 番号ごとに、何をすればよいかを書く。頭は「API エラー (番号)」のまま', () => {
  const text = (code) => vm.runInContext('apiErrorText(' + code + ', ' + JSON.stringify('{"detail":"x"}') + ')', context);
  assert.match(text(401), /^API エラー \(401\): /);
  assert.match(text(401), /API_KEY/);
  assert.match(text(404), /API_URL/);
  assert.match(text(403), /配布者/);
  assert.match(text(429), /0 時/);
  assert.match(text(500), /もう一度/);
  assert.match(text(503), /もう一度/);
  assert.match(text(400), /詳細/);
  // 詳細（API の応答）は 300 字までに切る
  const long = vm.runInContext('apiErrorText(500, ' + JSON.stringify('あ'.repeat(1000)) + ')', context);
  assert.ok(long.length < 500);
});

test('小説の時間の見込み: 1 万字で 40 秒ほど。4 分半を超えると、一時停止することも書く', () => {
  const text = (chars) => vm.runInContext('estimateTextTimeText(' + chars + ')', context);
  assert.match(text(10000), /約 40 秒/);
  assert.match(text(2000), /約 10 秒/);
  assert.match(text(100000), /約 7 分/);
  assert.match(text(100000), /一時停止/);
  assert.doesNotMatch(text(10000), /一時停止/);
});


test('承認者の確認: 確認が済んだら、残りの手順（3〜5）へ進むことを書く', () => {
  const result = vm.runInContext('approverCheckSteps({ legacyKinds: [], works: [] })', context);
  assert.strictEqual(result.done, true);
  assert.match(result.next, /手順書の 3〜5/);
});

test('文字起こしの費用: 既定のモデルは 1 ページ 0.28 円（12/25 の実績）。ほかのモデルは単価の比で多めに見る', () => {
  assert.ok(Math.abs(context.estimateTranscriptionYen(10, '', '2026-12-31') - 2.8) < 1e-9);
  assert.ok(Math.abs(context.estimateTranscriptionYen(10, 'gemini-3.5-flash-lite', '2026-12-31') - 2.8) < 1e-9);
  // 3.8-flash: 入力 2.5 倍・出力 1.5 倍 × 倍率 2.1 = 3.15 倍の大きいほう
  assert.ok(Math.abs(context.estimateTranscriptionYen(10, 'gemini-3.8-flash', '2026-12-31') - 2.8 * 3.15) < 1e-9);
  assert.strictEqual(context.estimateTranscriptionYen(0, '', '2026-12-31'), 0);
  assert.strictEqual(context.estimateTranscriptionYen(3, 'no-such-model', '2026-12-31'), null);
});

test('文字起こしの費用: 1 回分のページ数（画像は 1 枚、PDF は範囲。範囲の分からない PDF は 1 回の上限）', () => {
  assert.strictEqual(context.transcriptionUnitPages({ filename: 'p001.png' }), 1);
  assert.strictEqual(context.transcriptionUnitPages({ filename: 'a.pdf', page_range: [9, 16] }), 8);
  assert.strictEqual(context.transcriptionUnitPages({ filename: 'a.pdf', page_range: [17, 20] }), 4);
  assert.strictEqual(context.transcriptionUnitPages({ filename: 'a.pdf' }), context.PDF_PAGES_PER_CALL);
});

test('比べる候補の gemini-3.1-flash-lite を選べ、単価は 12/26 に確かめた値（入力 0.25・出力 1.50）', () => {
  const price = context.novelModelPrice('gemini-3.1-flash-lite', '2026-12-31');
  assert.ok(price, '単価の表に無い');
  assert.strictEqual(price.input, 0.25);
  assert.strictEqual(price.output, 1.5);
  // 出力の量は測っていないので、少なく見込まないよう既定の倍率（考える分を含む）を使う
  assert.strictEqual(context.novelOutputFactor('gemini-3.1-flash-lite'), context.NOVEL_OUTPUT_FACTOR_DEFAULT);
});

test('画像のページの抜け: 名前の番号の飛びを返す（番号の無い名前が混じれば調べない）', () => {
  const gaps = (names) => JSON.parse(JSON.stringify(context.imagePageGaps(names)));
  assert.deepStrictEqual(gaps(['p001.png', 'p002.png', 'p003.png']), []);
  assert.deepStrictEqual(gaps(['p001.png', 'p002.png', 'p004.png', 'p007.jpg']), [3, 5, 6]);
  assert.deepStrictEqual(gaps(['scan_10.png', 'scan_12.png']), [11]);
  assert.deepStrictEqual(gaps(['cover.png', 'p002.png']), []);
  assert.deepStrictEqual(gaps(['p002.png']), []);
  // 名前の途中の数（巻の番号など）ではなく、最後の数で数える
  assert.deepStrictEqual(gaps(['v2_p001.png', 'v2_p003.png']), [2]);
});

test('列のまとめ書き: 隣り合う列を 1 つの範囲にまとめ、間の列（備考など）は含めない', () => {
  const norm = (value) => JSON.parse(JSON.stringify(value));
  // 小説の分析で書く列: シーン 3・話者 6・主語〜目的語 8〜11・あらすじ〜回想 13〜19（備考 12 は書かない）
  assert.deepStrictEqual(norm(context.columnRuns([8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19, 6, 3])),
    [{ start: 3, count: 1 }, { start: 6, count: 1 }, { start: 8, count: 4 }, { start: 13, count: 7 }]);
  assert.deepStrictEqual(norm(context.columnRuns([5, 5, 4])), [{ start: 4, count: 2 }], '重なりは 1 つにする');
  assert.deepStrictEqual(norm(context.columnRuns([])), []);
});

test('AI と人の比較: シーンの区切りは読む順で数え、シートの並び（描き足したコマは末尾）によらない', () => {
  const records = [cmpRec('a', 1), cmpRec('b', 2), cmpRec('c', 2)];
  const a = cmpRow('a', 1, { 'ページ': 4, 'コマ': 1 });
  const b = cmpRow('b', 1, { 'ページ': 4, 'コマ': 2 });  // 描き足したコマ（シートの末尾にある）
  const c = cmpRow('c', 2, { 'ページ': 5, 'コマ': 1 });
  const sorted = cmpRun(records, [a, b, c]).boundary;
  const sheetOrder = cmpRun(records, [a, c, b]).boundary;
  assert.deepStrictEqual(sheetOrder, sorted);
  assert.deepStrictEqual(sorted, { precision: 0, recall: 0, f1: 0 });
});

test('AI と人の比較: 作品の登録より前の記録（同じ名前で消して足し直す前の作品の分）は使わない', () => {
  const old = cmpLog('panels', [cmpRec('p1', 1, { mid_category: '前の作品', at: '2026-12-20T00:00:00Z' })]);
  const fresh = cmpLog('panels', [cmpRec('p2', 1, { at: '2026-12-25T03:00:00Z' })]);
  const records = norm(context.latestAiRecords([old, fresh], '2026-12-24T00:00:00.000Z'));
  assert.deepStrictEqual(Object.keys(records), ['p2']);
  assert.deepStrictEqual(Object.keys(norm(context.latestAiRecords([old, fresh]))).sort(), ['p1', 'p2'], '登録の時刻が無ければ全部');
});

test('AI と人の比較: 登録日（日付だけ）から、どの時間帯でも登録の日の記録を落とさない時刻を出す', () => {
  assert.strictEqual(context.aiCompareSince('2026-12-24'), '2026-12-23T10:00:00.000Z');
  assert.strictEqual(context.aiCompareSince(''), '');
  assert.strictEqual(context.aiCompareSince('よく分からない'), '');
});

// ---- 背景史の語彙（BackgroundLogic.gs、JUL-650）。語はすべて架空 ----

const BG_HEADERS = ['要素', '大カテゴリ', '小カテゴリ', '説明', '典型例', '境界例'];
const BG_ROWS = [
  ['物語内容', '甲の出来事', '', '甲の説明', '甲の典型', '甲と乙の境'],
  ['物語内容', '甲の出来事', '甲の一', '', '', ''],
  ['物語内容', '甲の出来事', '甲の二', '甲の二の説明', '', ''],
  ['物語内容', '乙の出来事', '乙の一', '', '', ''],
  ['描写手法', '丙の手法', '丙の一', '', '', ''],
  ['機能', '丁の働き', '', '', '', ''],
  ['受容過程', '戊の受け止め', '戊の一', '', '', ''],
  ['', '', '', '', '', '']
];

test('背景史の語彙: 要素ごとに、大の並び・大ごとの小・説明を読む（空の行は飛ばす）', () => {
  const vocab = norm(context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS));
  assert.deepStrictEqual(vocab.errors, []);
  assert.deepStrictEqual(vocab.elements.content.majors, ['甲の出来事', '乙の出来事']);
  assert.deepStrictEqual(vocab.elements.content.minors['甲の出来事'], ['甲の一', '甲の二']);
  assert.deepStrictEqual(vocab.elements.content.notes['甲の出来事'],
    { description: '甲の説明', typical: '甲の典型', boundary: '甲と乙の境' });
  assert.strictEqual(vocab.elements.content.minorNotes['甲の二'].description, '甲の二の説明');
  assert.deepStrictEqual(vocab.elements.function.majors, ['丁の働き']);
  assert.deepStrictEqual(vocab.elements.function.minors['丁の働き'], []);
  assert.deepStrictEqual(Object.keys(vocab.elements), ['content', 'method', 'function', 'acceptance']);
});

test('背景史の語彙: 見出しの名前で列を探す（並びが違っても読む）。要素の名前が違う行・大の無い行・重なりは理由つきで返す', () => {
  const headers = ['大カテゴリ', '要素', '小カテゴリ'];
  const vocab = norm(context.readBackgroundVocabulary(headers, [
    ['甲', '物語内容', '甲の一'], ['甲', '物語内容', '甲の一'], ['乙', '知らない要素', ''], ['', '機能', '丁の一']]));
  assert.deepStrictEqual(vocab.elements.content.minors['甲'], ['甲の一']);
  assert.deepStrictEqual(vocab.errors.map((e) => e.row), [3, 4, 5]);
  assert.match(vocab.errors[0].reason, /重なり/);
  assert.match(vocab.errors[1].reason, /要素/);
  assert.match(vocab.errors[2].reason, /大カテゴリ/);
  assert.throws(() => context.readBackgroundVocabulary(['要素', '小カテゴリ'], []), /大カテゴリ/);
});

test('背景史の語彙: 大を選ぶと、その下の小だけを候補にする（複数の大なら、大の並びの順につなぐ）', () => {
  const vocab = context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS);
  assert.deepStrictEqual(norm(context.backgroundMinorChoices(vocab, 'content', ['乙の出来事', '甲の出来事'])),
    ['甲の一', '甲の二', '乙の一']);
  assert.deepStrictEqual(norm(context.backgroundMinorChoices(vocab, 'content', [])), []);
  assert.deepStrictEqual(norm(context.backgroundMinorChoices(vocab, 'content', ['無い大'])), []);
});

test('背景史の語彙: 値を「,」「、」で分け、前後の空白と重なりを除く', () => {
  assert.deepStrictEqual(norm(context.splitBackgroundList(' 甲 ,乙、甲,, ')), ['甲', '乙']);
  assert.deepStrictEqual(norm(context.splitBackgroundList('')), []);
  assert.deepStrictEqual(norm(context.splitBackgroundList(null)), []);
});

test('背景史の検査: 語彙に無い大・小と、選んだ大の下に無い小を見つける', () => {
  const vocab = context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS);
  assert.deepStrictEqual(norm(context.backgroundOutOfVocabulary(vocab, 'content', '甲の出来事', '甲の一,甲の二')),
    { majors: [], minors: [], misplaced: [] });
  assert.deepStrictEqual(norm(context.backgroundOutOfVocabulary(vocab, 'content', '甲の出来事,誤字の大', '乙の一,無い小')),
    { majors: ['誤字の大'], minors: ['無い小'], misplaced: ['乙の一'] });
  // 要素をまたいだ語も語彙外（物語内容の欄に描写手法の語）
  assert.deepStrictEqual(norm(context.backgroundOutOfVocabulary(vocab, 'content', '丙の手法', '')).majors, ['丙の手法']);
});

// ---- 背景史の従来データの取り込み（BackgroundImportLogic.gs、JUL-650 の③）。値はすべて架空 ----

test('背景史の取り込み: TSV を読む（CRLF・引用符で囲んだ改行とタブ・二重の引用符・末尾の空行）', () => {
  const text = '作品\t文章\r\n架空\t"一行目\n二行目\tタブ"\r\n架空\t"引用符 ""あり"""\n\n';
  assert.deepStrictEqual(norm(context.parseBackgroundTsv(text)),
    [['作品', '文章'], ['架空', '一行目\n二行目\tタブ'], ['架空', '引用符 "あり"']]);
});

const BG_LINK_SOURCE = ['作品', '連鎖ID', '背景史主体', '連鎖名', 'シーン', '背景史ID', '関連描写ID', '追加ID',
  '中カテゴリ', '小カテゴリ', '物語内容大', '物語内容小', '描写手法大', '描写手法小', '機能大', '機能小', '受容大', '受容小', '描写の文章'];
const bgLink = (work, chain, scene, extra) => {
  const row = Object.assign({ '作品': work, '連鎖ID': chain, '背景史主体': '甲', '連鎖名': '架空の連鎖', 'シーン': scene,
    '中カテゴリ': '導入', '小カテゴリ': '日常' }, extra);
  return BG_LINK_SOURCE.map((h) => (row[h] === undefined ? '' : row[h]));
};

test('背景史の取り込み: 作品ごとにシートの列の並びに直し、確認済にし、重なる行は出てくる順の番号で見分ける鍵を付ける', () => {
  const plan = norm(context.backgroundImportRows('_bg_links', BG_LINK_SOURCE, [
    bgLink('甲作', 'c1', 3), bgLink('甲作', 'c1', 3), bgLink('甲作', 'c1', 4), bgLink('乙作', 'c1', 3)]));
  const headers = norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
  const col = (name) => headers.indexOf(name);
  assert.deepStrictEqual(Object.keys(plan.byWork), ['甲作', '乙作']);
  const rows = plan.byWork['甲作'];
  assert.strictEqual(rows.length, 3, '全列が同じ行も残す（件数を合わせる）');
  assert.deepStrictEqual(rows.map((r) => r[col('link_id')]), ['甲作|c1|3#1', '甲作|c1|3#2', '甲作|c1|4#1']);
  assert.ok(rows.every((r) => r[col('確認済')] === true && r[col('deleted')] === false && r[col('作品')] === '甲作'));
  assert.strictEqual(rows[0][col('シーン')], 3);
  assert.strictEqual(rows[0][col('備考')], '', 'ツールは備考に書かない');
});

test('背景史の取り込み: 連鎖の一覧は（作品・連鎖ID）で、本編シーンは（作品・全編シーン）で見分ける', () => {
  const chains = norm(context.backgroundImportRows('_bg_chains', ['作品', '連鎖ID', '背景史主体', '連鎖名', '類型', 'シーン数'],
    [['甲作', 'c1', '甲', '架空', '解消,回復', 2]]));
  const chainHeaders = norm(context.BACKGROUND_SHEET_HEADERS._bg_chains);
  assert.strictEqual(chains.byWork['甲作'][0][chainHeaders.indexOf('類型')], '解消,回復');
  assert.deepStrictEqual(chains.ids['甲作'], ['甲作|c1']);
  const scenes = norm(context.backgroundImportRows('_bg_scenes', ['作品', '巻数', 'タイトル', 'シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考', '全編シーン'],
    [['甲作', 1, '第1話', 1, '甲', '導入', '日常', '', '元の備考', 1]]));
  const sceneHeaders = norm(context.BACKGROUND_SHEET_HEADERS._bg_scenes);
  assert.strictEqual(scenes.byWork['甲作'][0][sceneHeaders.indexOf('scene_id')], '甲作|1');
  assert.strictEqual(scenes.byWork['甲作'][0][sceneHeaders.indexOf('備考')], '元の備考', '元のデータの備考は移す');
});

test('背景史の取り込み: 元の列が足りなければ止め、作品の空の行は理由つきで返す', () => {
  assert.throws(() => context.backgroundImportRows('_bg_links', ['作品', '連鎖ID'], []), /シーン/);
  const plan = norm(context.backgroundImportRows('_bg_links', BG_LINK_SOURCE, [bgLink('', 'c1', 3)]));
  assert.deepStrictEqual(plan.byWork, {});
  assert.deepStrictEqual(plan.errors.map((e) => e.row), [2]);
});

test('背景史の取り込み: 何度流しても重ならない（シートにある鍵の行は足さない。消した行も足し直さない）', () => {
  const plan = context.backgroundImportRows('_bg_links', BG_LINK_SOURCE, [bgLink('甲作', 'c1', 3), bgLink('甲作', 'c1', 4)]);
  const headers = norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
  const existing = [plan.byWork['甲作'][0].slice()];
  existing[0][headers.indexOf('deleted')] = true;
  const add = norm(context.backgroundRowsToAppend('_bg_links', plan.byWork['甲作'], existing));
  assert.deepStrictEqual(add.map((r) => r[headers.indexOf('link_id')]), ['甲作|c1|4#1']);
});

test('背景史の取り込み: 作品ごとの件数を、元のデータとシートで照合する（消した行は数えない）', () => {
  const result = norm(context.backgroundCountCheck({ '甲作': 3, '乙作': 1 }, { '甲作': 3, '乙作': 0, '丙作': 2 }));
  assert.deepStrictEqual(result, {
    ok: false,
    rows: [{ work: '甲作', source: 3, sheet: 3, ok: true }, { work: '乙作', source: 1, sheet: 0, ok: false },
      { work: '丙作', source: 0, sheet: 2, ok: false }]
  });
});

// ---- 背景史の検査（BackgroundCheckLogic.gs、JUL-650 の④）。語はすべて架空 ----

const BGC_STORY = { mids: ['導入', '展開'], subs: ['日常の描写', '目標の提示', '再会'] };
const bgcVocab = () => context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS);
const bgcLink = (extra) => Object.assign({ link_id: 'L1', '連鎖ID': 'c1', '背景史主体': '甲', 'シーン': 1,
  '中カテゴリ': '導入', '小カテゴリ': '日常の描写', '物語内容大': '甲の出来事', '物語内容小': '甲の一',
  '描写手法大': '', '描写手法小': '', '機能大': '', '機能小': '', '受容大': '', '受容小': '', deleted: false }, extra);
const bgcInput = (extra) => Object.assign({
  vocab: bgcVocab(), story: BGC_STORY,
  links: [bgcLink()], chains: [{ '連鎖ID': 'c1', '背景史主体': '甲', deleted: false }],
  stories: [], scenes: [{ scene_id: 'S1', '全編シーン': 1, '中カテゴリ': '導入', '小カテゴリ': '日常の描写', deleted: false }]
}, extra);
const bgcProblems = (input) => norm(context.backgroundCheck(input)).map((issue) => issue.problem);

test('背景史の検査: 語彙どおりで番号も合っていれば、何も出さない', () => {
  assert.deepStrictEqual(norm(context.backgroundCheck(bgcInput())), []);
});

test('背景史の検査: 4 要素の語彙外の大・小と、親の大の無い小を、要素の名前つきで、書かれた順に出す', () => {
  const issues = norm(context.backgroundCheck(bgcInput({ links: [bgcLink({ '物語内容大': '甲の出来事,誤字の大', '物語内容小': '乙の一,無い小' })] })));
  assert.deepStrictEqual(issues.map((i) => [i.item, i.value, i.problem]), [
    ['物語内容大', '誤字の大', '語彙に無い大カテゴリ'],
    ['物語内容小', '乙の一', '親の大カテゴリが大の欄に無い小カテゴリ'],
    ['物語内容小', '無い小', '語彙に無い小カテゴリ']]);
  assert.strictEqual(issues[0].sheet, '_bg_links');
  assert.strictEqual(issues[0].id, 'L1');
});

test('背景史の検査: 物語の小カテゴリが語彙に無ければ、元の語のまま出し、似た語を候補に添える（置き換えない）', () => {
  const input = bgcInput({ links: [bgcLink({ '小カテゴリ': '目標提示' })] });
  const issues = norm(context.backgroundCheck(input));
  assert.deepStrictEqual(issues.map((i) => [i.item, i.value, i.problem]), [['小カテゴリ', '目標提示', '物語の語彙に無い小カテゴリ']]);
  assert.deepStrictEqual(issues[0].candidates, ['目標の提示']);
  assert.strictEqual(input.links[0]['小カテゴリ'], '目標提示', '元の値は変えない');
});

test('背景史の検査: 小カテゴリの空・主体の抜け・連鎖の一覧との食い違いを出す', () => {
  assert.deepStrictEqual(bgcProblems(bgcInput({ links: [bgcLink({ '小カテゴリ': '' })] })), ['小カテゴリが空（書き出せない）']);
  assert.deepStrictEqual(bgcProblems(bgcInput({ links: [bgcLink({ '背景史主体': '' })] })), ['背景史主体が空']);
  assert.deepStrictEqual(bgcProblems(bgcInput({ links: [bgcLink({ '連鎖ID': 'c9' })] })), ['連鎖の一覧に無い連鎖']);
  assert.deepStrictEqual(bgcProblems(bgcInput({ links: [bgcLink({ '背景史主体': '乙' })] })), ['連鎖の一覧と背景史主体が違う']);
  assert.deepStrictEqual(bgcProblems(bgcInput({ chains: [{ '連鎖ID': 'c1', '背景史主体': '', deleted: false }], links: [] })), ['背景史主体が空']);
});

test('背景史の検査: 本編シーンに無い通し番号と、本編シーンと違う中カテゴリを出す（本編シーンの無い作品では番号を見ない）', () => {
  assert.deepStrictEqual(bgcProblems(bgcInput({ links: [bgcLink({ 'シーン': 7 })] })), ['本編シーンに無い通し番号']);
  assert.deepStrictEqual(bgcProblems(bgcInput({ links: [bgcLink({ '中カテゴリ': '展開' })] })), ['本編シーンと中カテゴリが違う']);
  assert.deepStrictEqual(bgcProblems(bgcInput({ scenes: [], links: [bgcLink({ 'シーン': 7 })] })), []);
});

test('背景史の検査: 全列が同じ行（鍵を除く）を重なりとして出し、消した行は見ない', () => {
  const issues = norm(context.backgroundCheck(bgcInput({ links: [bgcLink(), bgcLink({ link_id: 'L2' }),
    bgcLink({ link_id: 'L3', '物語内容大': '誤字の大', deleted: true })] })));
  assert.deepStrictEqual(issues.map((i) => [i.id, i.problem]), [['L2', '前の行と全列が同じ（L1）']]);
});

test('背景史の検査: 候補は似た語を近い順に 3 つまで。似た語が無ければ空', () => {
  assert.deepStrictEqual(norm(context.backgroundCandidates('再開', ['再会', '再会の約束', '日常'])), ['再会', '再会の約束']);
  assert.deepStrictEqual(norm(context.backgroundCandidates('まったく違う', ['再会'])), []);
});

// ---- 背景史の BHG への書き出し（BackgroundExportLogic.gs、JUL-650 の④）。値はすべて架空 ----

const bgxScene = (no, extra) => Object.assign({ '巻数': '1巻', 'タイトル': '第1話', '全編シーン': no, '主語': '甲',
  '中カテゴリ': '導入', '小カテゴリ': '日常の描写', '目的語': '', '確認済': true, deleted: false }, extra);
const bgxLink = (chain, no, extra) => Object.assign({ link_id: chain + no, '連鎖ID': chain, '背景史主体': '甲', 'シーン': no,
  '背景史ID': '', '関連描写ID': '', '物語内容大': '甲の出来事', '物語内容小': '甲の一', '描写手法大': '', '描写手法小': '',
  '機能大': '丁の働き', '機能小': '', '受容大': '', '受容小': '', '確認済': true, deleted: false }, extra);
const bgxInput = (extra) => Object.assign({
  work: '架空の作品', exportedAt: '2027-01-01T00:00:00.000Z', vocab: context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS),
  scenes: [bgxScene(2), bgxScene(1, { '確認済': false })],
  chains: [{ '連鎖ID': 'c1', '背景史主体': '甲', '連鎖名': '架空の連鎖', '類型': '解消型,回復', deleted: false }],
  links: [bgxLink('c1', 1, { '背景史ID': '1-1', '関連描写ID': '5+1' }), bgxLink('c1', 2)],
  stories: [{ '登場人物': '甲', '背景史シーン': '1-2', '文章': '架空の文章', '出典': '1巻:第1話:3', '主語': '甲',
    '中カテゴリ': '導入', '小カテゴリ': '日常の描写', '目的語': '', 'シーンの登場人物': '甲,乙', '確認済': true, deleted: false }]
}, extra);

test('背景史の書き出し: BHG と決めた形にする（番号は数・並びは配列・類型は「型」を外す・確認済は真偽）', () => {
  const { doc, errors, warnings } = norm(context.backgroundExportDocument(bgxInput()));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(warnings, []);
  assert.strictEqual(doc.schema_version, 1);
  assert.strictEqual(doc.exported_at, '2027-01-01T00:00:00.000Z');
  assert.strictEqual(doc.work, '架空の作品');
  assert.deepStrictEqual(doc.scenes.map((s) => [s.no, s.confirmed]), [[1, false], [2, true]], '通し番号の順');
  assert.deepStrictEqual(doc.scenes[0], { no: 1, volume: '1巻', title: '第1話', subject: '甲', category: '導入',
    subcategory: '日常の描写', object: '', confirmed: false });
  const chain = doc.chains[0];
  assert.deepStrictEqual([chain.id, chain.subject, chain.name, chain.types], ['c1', '甲', '架空の連鎖', ['解消', '回復']]);
  assert.deepStrictEqual(chain.scenes[0], { no: 1,
    categories: { content: ['甲の出来事'], method: [], function: ['丁の働き'], acceptance: [] },
    subcategories: { content: ['甲の一'], method: [], function: [], acceptance: [] },
    background_ids: ['1-1'], related_ids: ['5+1'], confirmed: true });
  assert.deepStrictEqual(doc.background_stories[0], { character: '甲', no: '1-2', text: '架空の文章', source: '1巻:第1話:3',
    subject: '甲', category: '導入', subcategory: '日常の描写', object: '', characters: ['甲', '乙'], confirmed: true });
});

test('背景史の書き出し: 消した行は書き出さない', () => {
  const input = bgxInput();
  input.links.push(bgxLink('c1', 9, { deleted: true }));
  input.scenes.push(bgxScene(3, { deleted: 'TRUE' }));
  const { doc, errors } = norm(context.backgroundExportDocument(input));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(doc.scenes.map((s) => s.no), [1, 2]);
  assert.deepStrictEqual(doc.chains[0].scenes.map((s) => s.no), [1, 2]);
});

test('背景史の書き出し: BHG がファイルごと見送る形なら、理由を返して書き出さない', () => {
  const cases = [
    [{ scenes: [bgxScene('12-2')] }, /数/],
    [{ scenes: [bgxScene(1), bgxScene(1)] }, /重な/],
    [{ links: [bgxLink('c1', 5)] }, /本編シーンに無い/],
    [{ chains: [{ '連鎖ID': 'c1', deleted: false }, { '連鎖ID': 'c1', deleted: false }] }, /連鎖ID が重な/],
    [{ links: [bgxLink('c9', 1)] }, /連鎖の一覧に無い/],
    [{ links: [bgxLink('c1', 1, { '物語内容大': '誤字の大' })] }, /語彙に無い/]
  ];
  cases.forEach(([extra, pattern]) => {
    const result = norm(context.backgroundExportDocument(bgxInput(extra)));
    assert.strictEqual(result.doc, null, JSON.stringify(extra));
    assert.ok(result.errors.some((e) => pattern.test(e)), JSON.stringify(result.errors));
  });
});

test('背景史の書き出し: 知らない類型は書き出したうえで知らせる（BHG は取り込み、生成に使わない）', () => {
  const input = bgxInput({ chains: [{ '連鎖ID': 'c1', '類型': '解消・回復', deleted: false }] });
  const result = norm(context.backgroundExportDocument(input));
  assert.deepStrictEqual(result.errors, []);
  assert.deepStrictEqual(result.doc.chains[0].types, ['解消・回復']);
  assert.ok(result.warnings.some((e) => /類型/.test(e)), JSON.stringify(result.warnings));
});

// ---- 背景史を付ける画面の保存（BackgroundEditLogic.gs、JUL-650 の⑤）。語はすべて架空 ----

const BGE_LINK_HEADERS = () => norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
const bgeRow = (values) => BGE_LINK_HEADERS().map((h) => (values[h] === undefined ? '' : values[h]));
const bgeInput = (extra) => Object.assign({
  work: '架空の作品', vocab: context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS),
  scenes: [{ '全編シーン': 1, '中カテゴリ': '導入', '小カテゴリ': '日常の描写' }, { '全編シーン': 2, '中カテゴリ': '展開', '小カテゴリ': '再会' }],
  chains: [{ '連鎖ID': 'c1', '背景史主体': '甲', '連鎖名': '架空の連鎖', deleted: false }],
  links: [bgeRow({ link_id: 'L1', '連鎖ID': 'c1', '背景史主体': '甲', 'シーン': 1, '中カテゴリ': '導入', '小カテゴリ': '日常の描写',
    '物語内容大': '甲の出来事', '物語内容小': '甲の一', '描写の文章': '元の文章', '備考': '人の備考', '確認済': false, deleted: false, '作品': '架空の作品' })],
  edits: [], newChains: [], makeId: (() => { let n = 0; return () => 'new-' + (n += 1); })()
}, extra);
const bgeElements = (content) => ({ content: content || { majors: [], minors: [] }, method: { majors: [], minors: [] },
  function: { majors: [], minors: [] }, acceptance: { majors: [], minors: [] } });

test('背景史の画面の保存: 新しい背景史は、シーンの中・小カテゴリと連鎖の主体を写し、確認済にして足す', () => {
  const plan = norm(context.backgroundEditPlan(bgeInput({ edits: [{ link_id: '', chainId: 'c1', scene: 2,
    elements: bgeElements({ majors: ['乙の出来事'], minors: ['乙の一'] }) }] })));
  assert.deepStrictEqual(plan.errors, []);
  assert.strictEqual(plan.appends.length, 1);
  const h = BGE_LINK_HEADERS();
  const row = plan.appends[0];
  assert.deepStrictEqual([row[h.indexOf('link_id')], row[h.indexOf('背景史主体')], row[h.indexOf('シーン')], row[h.indexOf('中カテゴリ')],
    row[h.indexOf('小カテゴリ')], row[h.indexOf('物語内容大')], row[h.indexOf('物語内容小')], row[h.indexOf('確認済')], row[h.indexOf('deleted')], row[h.indexOf('作品')]],
  ['new-1', '甲', 2, '展開', '再会', '乙の出来事', '乙の一', true, false, '架空の作品']);
});

test('背景史の画面の保存: 今ある背景史は、付けた項目だけを書き換え、備考・描写の文章は残し、確認済にする', () => {
  const plan = norm(context.backgroundEditPlan(bgeInput({ edits: [{ link_id: 'L1', chainId: 'c1', scene: 1,
    elements: bgeElements({ majors: ['甲の出来事'], minors: ['甲の一', '甲の二'] }) }] })));
  assert.deepStrictEqual(plan.errors, []);
  assert.deepStrictEqual(plan.updates.map((u) => u.index), [0]);
  const h = BGE_LINK_HEADERS();
  const row = plan.updates[0].row;
  assert.strictEqual(row[h.indexOf('物語内容小')], '甲の一,甲の二');
  assert.strictEqual(row[h.indexOf('備考')], '人の備考');
  assert.strictEqual(row[h.indexOf('描写の文章')], '元の文章');
  assert.strictEqual(row[h.indexOf('確認済')], true);
});

test('背景史の画面の保存: 消すときは論理削除にする（行は残す）', () => {
  const plan = norm(context.backgroundEditPlan(bgeInput({ edits: [{ link_id: 'L1', deleted: true }] })));
  assert.deepStrictEqual(plan.errors, []);
  assert.strictEqual(plan.updates[0].row[BGE_LINK_HEADERS().indexOf('deleted')], true);
  assert.strictEqual(plan.appends.length, 0);
});

test('背景史の画面の保存: 新しい連鎖は、重ならない ID で連鎖の一覧に足し、その連鎖に付けられる', () => {
  const plan = norm(context.backgroundEditPlan(bgeInput({
    newChains: [{ tempId: 't1', subject: '乙', name: '新しい連鎖' }],
    edits: [{ link_id: '', chainId: 't1', scene: 1, elements: bgeElements({ majors: ['甲の出来事'], minors: [] }) }] })));
  assert.deepStrictEqual(plan.errors, []);
  const ch = norm(context.BACKGROUND_SHEET_HEADERS._bg_chains);
  assert.deepStrictEqual([plan.chainAppends[0][ch.indexOf('連鎖ID')], plan.chainAppends[0][ch.indexOf('背景史主体')], plan.chainAppends[0][ch.indexOf('連鎖名')]],
    ['new-1', '乙', '新しい連鎖']);
  const h = BGE_LINK_HEADERS();
  assert.deepStrictEqual([plan.appends[0][h.indexOf('連鎖ID')], plan.appends[0][h.indexOf('背景史主体')]], ['new-1', '乙']);
});

test('背景史の画面の保存: 誤りが 1 つでもあれば、何も書かない（語彙外・大の下に無い小・無いシーン・無い連鎖・無い行・主体や名前の空）', () => {
  const cases = [
    [{ edits: [{ link_id: '', chainId: 'c1', scene: 1, elements: bgeElements({ majors: ['誤字の大'], minors: [] }) }] }, /語彙に無い/],
    [{ edits: [{ link_id: '', chainId: 'c1', scene: 1, elements: bgeElements({ majors: ['甲の出来事'], minors: ['乙の一'] }) }] }, /下に無い/],
    [{ edits: [{ link_id: '', chainId: 'c1', scene: 9, elements: bgeElements() }] }, /シーン/],
    [{ edits: [{ link_id: '', chainId: 'c9', scene: 1, elements: bgeElements() }] }, /連鎖/],
    [{ edits: [{ link_id: 'L9', chainId: 'c1', scene: 1, elements: bgeElements() }] }, /見つかりません/],
    [{ newChains: [{ tempId: 't1', subject: '', name: '名前' }] }, /主体/],
    [{ newChains: [{ tempId: 't1', subject: '乙', name: '' }] }, /名前/]
  ];
  cases.forEach(([extra, pattern]) => {
    const plan = norm(context.backgroundEditPlan(bgeInput(Object.assign({ edits: [] }, extra))));
    assert.ok(plan.errors.some((e) => pattern.test(e)), JSON.stringify([extra, plan.errors]));
    assert.deepStrictEqual([plan.updates.length, plan.appends.length, plan.chainAppends.length], [0, 0, 0]);
  });
});

// ---- 背景史を付ける画面の操作（bgedit.html、JUL-650 の⑤）。語はすべて架空 ----

const bgVocabForClient = () => norm(context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS));
const bgEmpty = () => norm(context.bgEditEmptyElements());

test('背景史の画面: 大を選ぶと、その下の小だけが候補になる', () => {
  const vocab = bgVocabForClient();
  let state = bgEmpty();
  assert.deepStrictEqual(norm(context.bgEditMinorChoices(vocab, 'content', state.content.majors)), []);
  state = norm(context.bgEditToggleMajor(vocab, state, 'content', '甲の出来事'));
  assert.deepStrictEqual(state.content.majors, ['甲の出来事']);
  assert.deepStrictEqual(norm(context.bgEditMinorChoices(vocab, 'content', state.content.majors)), ['甲の一', '甲の二']);
});

test('背景史の画面: 大を外すと、その下の小も外す（ほかの大の下の小は残す）。元の状態は変えない', () => {
  const vocab = bgVocabForClient();
  let state = bgEmpty();
  state = norm(context.bgEditToggleMajor(vocab, state, 'content', '甲の出来事'));
  state = norm(context.bgEditToggleMajor(vocab, state, 'content', '乙の出来事'));
  state = norm(context.bgEditToggleMinor(state, 'content', '甲の一'));
  state = norm(context.bgEditToggleMinor(state, 'content', '乙の一'));
  const before = JSON.stringify(state);
  const next = norm(context.bgEditToggleMajor(vocab, state, 'content', '甲の出来事'));
  assert.deepStrictEqual(next.content, { majors: ['乙の出来事'], minors: ['乙の一'] });
  assert.strictEqual(JSON.stringify(state), before);
});

test('背景史の画面: 小をもう一度押すと外れる。要素をまたいで混ざらない', () => {
  let state = bgEmpty();
  state = norm(context.bgEditToggleMinor(state, 'method', '丙の一'));
  assert.deepStrictEqual(state.method.minors, ['丙の一']);
  assert.deepStrictEqual(state.content.minors, []);
  state = norm(context.bgEditToggleMinor(state, 'method', '丙の一'));
  assert.deepStrictEqual(state.method.minors, []);
});

test('背景史の画面: シートの行の値（「,」区切り）を、画面の状態にする', () => {
  const state = norm(context.bgEditElementsFromLink({ '物語内容大': '甲の出来事, 乙の出来事', '物語内容小': '甲の一', '機能大': '丁の働き' }));
  assert.deepStrictEqual(state.content, { majors: ['甲の出来事', '乙の出来事'], minors: ['甲の一'] });
  assert.deepStrictEqual(state.function, { majors: ['丁の働き'], minors: [] });
  assert.deepStrictEqual(state.acceptance, { majors: [], minors: [] });
});

test('背景史の画面: 大・小の説明・典型例・境界例を、その場で見る文にする（無い項目は出さない）', () => {
  const vocab = bgVocabForClient();
  assert.strictEqual(context.bgEditNoteText(vocab, 'content', '甲の出来事', false), '説明: 甲の説明\n典型例: 甲の典型\n境界例: 甲と乙の境');
  assert.strictEqual(context.bgEditNoteText(vocab, 'content', '甲の二', true), '説明: 甲の二の説明');
});

// ---- 背景史の語彙の印（review。JUL-650、全体 PMO と BHG と決めた扱い）。語はすべて架空 ----

test('背景史の語彙の印: 別の要素の語・どの小にも無い語・親の大の無い小を見分ける（31 語に無い大は unknown_major）', () => {
  const vocab = context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS);
  assert.deepStrictEqual(norm(context.backgroundReview(vocab, 'content', '甲の出来事', '甲の一')), []);
  assert.deepStrictEqual(norm(context.backgroundReview(vocab, 'content', '甲の出来事,丙の手法,誤字の大', '丙の一,乙の一,知らない小,甲の出来事')), [
    { element: 'content', word: '丙の手法', kind: 'other_element' },
    { element: 'content', word: '誤字の大', kind: 'unknown_major' },
    { element: 'content', word: '丙の一', kind: 'other_element' },
    { element: 'content', word: '乙の一', kind: 'missing_parent' },
    { element: 'content', word: '知らない小', kind: 'unknown_minor' },
    { element: 'content', word: '甲の出来事', kind: 'unknown_minor' }]);
});

test('背景史の書き出し: 31 語のどれかなら別の要素の欄でも止めず、印を付けて書き出す（印の無い行は review を省く）', () => {
  const input = bgxInput({ links: [bgxLink('c1', 1, { '物語内容大': '甲の出来事,丙の手法', '物語内容小': '乙の一' }), bgxLink('c1', 2)] });
  const { doc, errors } = norm(context.backgroundExportDocument(input));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(doc.chains[0].scenes[0].categories.content, ['甲の出来事', '丙の手法'], '元の語のまま');
  assert.deepStrictEqual(doc.chains[0].scenes[0].review, [
    { element: 'content', word: '丙の手法', kind: 'other_element' },
    { element: 'content', word: '乙の一', kind: 'missing_parent' }]);
  assert.ok(!('review' in doc.chains[0].scenes[1]), '印の無い行は review を省く');
});

test('背景史の検査: 語彙の問題に重さを付ける（語彙外は要確認、親の大の無い小は注意）', () => {
  const issues = norm(context.backgroundCheck(bgcInput({ links: [bgcLink({ '物語内容大': '甲の出来事,丙の手法', '物語内容小': '乙の一' })] })));
  assert.deepStrictEqual(issues.map((i) => [i.item, i.value, i.problem, i.level]), [
    ['物語内容大', '丙の手法', '別の要素の語', '要確認'],
    ['物語内容小', '乙の一', '親の大カテゴリが大の欄に無い小カテゴリ', '注意']]);
});

test('背景史の画面: 説明の無い語は「説明なし」と出す', () => {
  const vocab = bgVocabForClient();
  assert.strictEqual(context.bgEditNoteText(vocab, 'content', '乙の出来事', false), '説明なし');
  assert.strictEqual(context.bgEditNoteText(vocab, 'content', '甲の一', true), '説明なし');
});

// ---- 独立レビュー(1) の指摘の直し（JUL-650）。語はすべて架空 ----

test('背景史のシートの見出し: 想定の並びと違えば、どの列が違うかを返す（右に足した列は許す）', () => {
  const headers = norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
  assert.strictEqual(context.backgroundHeaderProblem('_bg_links', headers.concat(['分析者の列'])), '');
  const swapped = headers.slice();
  const a = swapped.indexOf('確認済'); const b = swapped.indexOf('deleted');
  [swapped[a], swapped[b]] = [swapped[b], swapped[a]];
  assert.match(context.backgroundHeaderProblem('_bg_links', swapped), /確認済/);
  assert.match(context.backgroundHeaderProblem('_bg_links', headers.slice(0, 3)), /見出し/);
});

test('背景史の取り込み: 鍵を 1 つにする種類（連鎖一覧・本編シーン）で、同じ鍵の行が 2 つあれば誤りにする', () => {
  const headers = ['作品', '巻数', 'タイトル', 'シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考', '全編シーン'];
  const result = norm(context.backgroundImportRows('_bg_scenes', headers, [
    ['作品A', 1, '第1話', 1, '甲', '', '', '', '', 1], ['作品A', 1, '第1話', 2, '甲', '', '', '', '', 1]]));
  assert.deepStrictEqual(result.errors, [{ row: 3, reason: '同じ鍵の行が前にあります（2 行目）: 作品A|1' }]);
});

test('背景史の取り込み: 1 度に足す行の中でも、同じ鍵は 1 つだけ足す', () => {
  const headers = norm(context.BACKGROUND_SHEET_HEADERS._bg_chains);
  const row = headers.map((h) => ({ '連鎖ID': 'c1', '作品': '作品A' }[h] || ''));
  assert.strictEqual(context.backgroundRowsToAppend('_bg_chains', [row, row.slice()], []).length, 1);
});

test('背景史の語: constructor のような語も、ふつうの語として扱う', () => {
  assert.deepStrictEqual(norm(context.splitBackgroundList('constructor,toString')), ['constructor', 'toString']);
  const vocab = context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS);
  assert.deepStrictEqual(norm(context.backgroundReview(vocab, 'content', 'constructor', 'hasOwnProperty')), [
    { element: 'content', word: 'constructor', kind: 'unknown_major' },
    { element: 'content', word: 'hasOwnProperty', kind: 'unknown_minor' }]);
});

test('背景史の語彙の印: 同じ小が 2 つの大の下にあるとき、どちらかの大が選ばれていれば missing_parent にしない', () => {
  const rows = BG_ROWS.concat([['物語内容', '乙の出来事', '甲の一', '', '', '']]);
  const vocab = context.readBackgroundVocabulary(BG_HEADERS, rows);
  assert.deepStrictEqual(norm(context.backgroundReview(vocab, 'content', '甲の出来事', '甲の一')), []);
  assert.deepStrictEqual(norm(context.backgroundReview(vocab, 'content', '乙の出来事', '甲の一')), []);
  assert.deepStrictEqual(norm(context.backgroundReview(vocab, 'content', '', '甲の一')),
    [{ element: 'content', word: '甲の一', kind: 'missing_parent' }]);
});

test('背景史の語彙: 大カテゴリの数が決めた数（BHG と同じ）でなければ、書き出しの前に知らせる', () => {
  const vocab = context.readBackgroundVocabulary(BG_HEADERS, BG_ROWS);
  const count = norm(context.backgroundVocabularyMajors(vocab)).length;
  assert.deepStrictEqual(norm(context.backgroundVocabularyProblems(vocab, count)), []);
  assert.match(norm(context.backgroundVocabularyProblems(vocab, count + 1))[0], new RegExp(String(count)));
});

test('背景史の画面の保存: 連鎖を変えたら連鎖名も写し、新しい行にも連鎖名を入れる', () => {
  const plan = norm(context.backgroundEditPlan(bgeInput({
    chains: [{ '連鎖ID': 'c1', '背景史主体': '甲', '連鎖名': '架空の連鎖', deleted: false },
      { '連鎖ID': 'c2', '背景史主体': '乙', '連鎖名': '別の連鎖', deleted: false }],
    newChains: [{ tempId: 't1', subject: '丙', name: '新しい連鎖' }],
    edits: [{ link_id: 'L1', chainId: 'c2', scene: 1, elements: bgeElements({ majors: ['甲の出来事'], minors: [] }) },
      { link_id: '', chainId: 't1', scene: 2, elements: bgeElements({ majors: ['乙の出来事'], minors: [] }) }] })));
  const col = (name) => BGE_LINK_HEADERS().indexOf(name);
  assert.deepStrictEqual(plan.errors, []);
  assert.strictEqual(plan.updates[0].row[col('連鎖名')], '別の連鎖');
  assert.strictEqual(plan.appends[0].row ? plan.appends[0].row[col('連鎖名')] : plan.appends[0][col('連鎖名')], '新しい連鎖');
});

test('背景史の画面: 保存が済んだら、送った編集を消し、開き直すまで保存できない状態にする', () => {
  const state = norm(context.bgEditAfterSave({ drafts: { a: {} }, newChains: [{ tempId: 't' }], locked: false }));
  assert.deepStrictEqual(state, { drafts: {}, newChains: [], locked: true });
  assert.strictEqual(context.bgEditCanSave({ drafts: { a: {} }, newChains: [], locked: true }), false);
  assert.strictEqual(context.bgEditCanSave({ drafts: { a: {} }, newChains: [], locked: false }), true);
  assert.strictEqual(context.bgEditCanSave({ drafts: {}, newChains: [], locked: false }), false);
});

// ---- #189 の確かめ（Codex）の残り。語はすべて架空 ----

test('背景史の取り込み: 通し番号の「1」と「01」は同じ鍵として扱う（書き出しではどちらも 1 になるため）', () => {
  const headers = ['作品', '巻数', 'タイトル', 'シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考', '全編シーン'];
  const result = norm(context.backgroundImportRows('_bg_scenes', headers, [
    ['作品A', 1, '第1話', 1, '甲', '', '', '', '', '1'], ['作品A', 1, '第1話', 2, '甲', '', '', '', '', '01']]));
  assert.deepStrictEqual(result.errors.map((e) => e.row), [3]);
});

test('背景史の画面: constructor のような語も、今ある行から読み取る', () => {
  const link = { '物語内容大': '甲の出来事,constructor', '物語内容小': 'toString' };
  const state = norm(context.bgEditElementsFromLink(link));
  assert.deepStrictEqual(state.content, { majors: ['甲の出来事', 'constructor'], minors: ['toString'] });
});

test('背景史の取り込み: 数に直すのは通し番号の列だけ（作品名・連鎖ID の「01」と「1」は別の値）', () => {
  const headers = ['作品', '巻数', 'タイトル', 'シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考', '全編シーン'];
  const scenes = norm(context.backgroundImportRows('_bg_scenes', headers, [
    ['01', 1, '第1話', 1, '甲', '', '', '', '', 1], ['1', 1, '第1話', 1, '甲', '', '', '', '', 1]]));
  assert.deepStrictEqual(scenes.errors, []);
  const chainHeaders = ['作品', '連鎖ID', '背景史主体', '連鎖名', '類型', 'シーン数'];
  const chains = norm(context.backgroundImportRows('_bg_chains', chainHeaders, [['甲', '01', '', '', '', 1], ['甲', '1', '', '', '', 1]]));
  assert.deepStrictEqual(chains.errors, []);
});

test('背景史の取り込み: 前の版で「01」のまま取り込んだ行も、同じ鍵として足し直さない', () => {
  const sceneHeaders = norm(context.BACKGROUND_SHEET_HEADERS._bg_scenes);
  const sceneRow = (values) => sceneHeaders.map((h) => (values[h] === undefined ? '' : values[h]));
  const old = sceneRow({ '作品': '甲', '全編シーン': '01', scene_id: '甲|01' });
  const fresh = sceneRow({ '作品': '甲', '全編シーン': 1, scene_id: '甲|1' });
  assert.strictEqual(context.backgroundRowsToAppend('_bg_scenes', [fresh], [old]).length, 0);

  const linkHeaders = norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
  const linkRow = (values) => linkHeaders.map((h) => (values[h] === undefined ? '' : values[h]));
  const oldLink = linkRow({ '作品': '甲', '連鎖ID': 'c1', 'シーン': '03', link_id: '甲|c1|03#1' });
  const freshLink = linkRow({ '作品': '甲', '連鎖ID': 'c1', 'シーン': 3, link_id: '甲|c1|3#1' });
  assert.strictEqual(context.backgroundRowsToAppend('_bg_links', [freshLink], [oldLink]).length, 0);
});

test('背景史の取り込み: 前の版の ID は末尾の通し番号だけを直す（連鎖ID に区切りの文字があっても比べられる）', () => {
  const linkHeaders = norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
  const linkRow = (values) => linkHeaders.map((h) => (values[h] === undefined ? '' : values[h]));
  const oldLink = linkRow({ '作品': '甲', '連鎖ID': 'a|b', 'シーン': '03', link_id: '甲|a|b|03#1' });
  const freshLink = linkRow({ '作品': '甲', '連鎖ID': 'a|b', 'シーン': 3, link_id: '甲|a|b|3#1' });
  assert.strictEqual(context.backgroundRowsToAppend('_bg_links', [freshLink], [oldLink]).length, 0);
});

test('背景史の取り込み: 前の版の行の鍵が直すとぶつかる（「03」と「3」が混ざる）なら、足さずに止める', () => {
  const linkHeaders = norm(context.BACKGROUND_SHEET_HEADERS._bg_links);
  const linkRow = (values) => linkHeaders.map((h) => (values[h] === undefined ? '' : values[h]));
  const existing = [linkRow({ link_id: '甲|c1|03#1' }), linkRow({ link_id: '甲|c1|3#1' })];
  assert.throws(() => context.backgroundRowsToAppend('_bg_links', [linkRow({ link_id: '甲|c1|3#2' })], existing), /ぶつか/);
});


// ---- 背景史の AI 下書きの入力（JUL-650） ----
const aiScene = (no, extra) => Object.assign({ '巻数': '1', 'タイトル': '第1話', 'シーン': no, '全編シーン': no,
  '主語': '甲', '中カテゴリ': '導入', '小カテゴリ': '日常', '目的語': '', 'scene_id': 's' + no, deleted: false, '作品': 'W' }, extra);
const aiLink = (chain, no, extra) => Object.assign({ '連鎖ID': chain, '背景史主体': '甲', '連鎖名': '甲の過去', 'シーン': no,
  '物語内容大': '出来事', '物語内容小': '別れ', '描写手法大': '', '描写手法小': '', '機能大': '', '機能小': '',
  '受容大': '', '受容小': '', '描写の文章': '甲が昔を思い出す', '確認済': true, link_id: chain + '|' + no, deleted: false, '作品': 'W' }, extra);
const aiChain = (id, extra) => Object.assign({ '連鎖ID': id, '背景史主体': '甲', '連鎖名': id + 'の名', deleted: false, '作品': 'W' }, extra);

test('背景史の AI の入力: 本編シーンを全編シーンの順にし、論理削除した行を除く', () => {
  const scenes = norm(context.backgroundAiScenes([aiScene(3), aiScene(1), aiScene(2, { deleted: true }), aiScene(4, { deleted: 'TRUE' })]));
  assert.deepStrictEqual(scenes.map((s) => s.no), [1, 3]);
  assert.deepStrictEqual(scenes[0], { no: 1, volume: '1', title: '第1話', subject: '甲', mid: '導入', sub: '日常', object: '', summary: '' });
});

test('背景史の AI の入力: 当てるシーンを区切り、前後のシーンを手がかりに付ける', () => {
  const scenes = [1, 2, 3, 4, 5, 6].map((no) => ({ no }));
  const batches = norm(context.backgroundAiBatches(scenes, [2, 3, 4, 5], { size: 2, context: 1 }));
  assert.deepStrictEqual(batches.map((b) => b.scenes.map((s) => (s.target ? 'T' : 'r') + s.no)),
    [['r1', 'T2', 'T3', 'r4'], ['r3', 'T4', 'T5', 'r6']]);
});

test('背景史の AI の入力: 連鎖は、当てるシーンの外に行がある物だけを渡す（答えが漏れない）', () => {
  const chains = [aiChain('C1'), aiChain('C2'), aiChain('C3', { deleted: true })];
  const links = [aiLink('C1', 1), aiLink('C1', 5), aiLink('C2', 5), aiLink('C3', 1), aiLink('C2', 2, { deleted: true })];
  assert.deepStrictEqual(norm(context.backgroundAiChains(chains, links, [5])),
    [{ id: 'C1', subject: '甲', name: 'C1の名' }], 'C2 の行は当てるシーン 5 だけ（消した行は数えない）。C3 は消した連鎖');
});

test('背景史の AI の入力: 人物の物語は、文章のある・消していない行だけを渡す', () => {
  const stories = [
    { '登場人物': '甲', '背景史シーン': '幼少', '文章': '村で育つ', deleted: false },
    { '登場人物': '乙', '背景史シーン': '青年', '文章': '', deleted: false },
    { '登場人物': '丙', '背景史シーン': '老年', '文章': '旅に出る', deleted: true }];
  assert.deepStrictEqual(norm(context.backgroundAiStories(stories)), [{ character: '甲', scene: '幼少', text: '村で育つ' }]);
});

test('背景史の AI の入力: 答え（人の行）をシーンごとにまとめる。消した行は除き、4 要素を大・小に分ける', () => {
  const truth = norm(context.backgroundAiTruth([aiLink('C1', 1, { '物語内容大': '出来事,変化' }), aiLink('C2', 1), aiLink('C1', 2, { deleted: true })]));
  assert.deepStrictEqual(Object.keys(truth), ['1']);
  assert.strictEqual(truth[1].length, 2);
  assert.deepStrictEqual(truth[1][0].content, { majors: ['出来事', '変化'], minors: ['別れ'] });
  assert.deepStrictEqual(truth[1][0].method, { majors: [], minors: [] });
  assert.strictEqual(truth[1][0].chain, 'C1');
});

test('背景史の AI の入力: 見本は、当たるシーンと当たらないシーンを決まった数だけ、番号の順に選ぶ', () => {
  const scenes = [1, 2, 3, 4, 5].map((no) => ({ no }));
  const truth = norm(context.backgroundAiTruth([aiLink('C1', 2), aiLink('C1', 4), aiLink('C1', 5)]));
  const examples = norm(context.backgroundAiExamples(scenes, truth, { linked: 2, none: 1 }));
  assert.deepStrictEqual(examples.map((e) => [e.scene.no, e.none]), [[1, true], [2, false], [4, false]]);
  assert.strictEqual(examples[1].links[0].chain, 'C1');
});

test('背景史の AI の精度: 見本と答え合わせは作品の単位で分け、同じ作品が両方に入らない', () => {
  const split = norm(context.backgroundEvalSplit(['丙', '甲', '乙', '丁'], 2));
  assert.deepStrictEqual(split, { examples: ['丁', '丙'], tests: ['乙', '甲'] });
  assert.throws(() => context.backgroundEvalSplit(['甲'], 1), /答え合わせ/);
});


// ---- 背景史の AI 下書きの精度（JUL-650） ----
const evLink = (content, extra) => Object.assign({ chain: 'C1', subject: '甲',
  content: { majors: content[0], minors: content[1] }, method: { majors: [], minors: [] },
  function: { majors: [], minors: [] }, acceptance: { majors: [], minors: [] } }, extra);

test('背景史の AI の精度: A の形は、当たる・当たらないの見分けと、当たるシーンの要素の一致を数える', () => {
  const truth = { 1: [evLink([['出来事'], ['別れ']])], 2: [evLink([['変化'], ['成長']])] };
  const predicted = {
    1: { none: false, links: [evLink([['出来事'], ['出会い']])] },
    2: { none: true, links: [] },
    3: { none: false, links: [evLink([['出来事'], ['別れ']])] },
    4: { none: true, links: [] },
    5: { none: null, links: [] }
  };
  const score = norm(context.backgroundEvalScore(truth, predicted, [1, 2, 3, 4, 5], 'A'));
  assert.strictEqual(score.scenes, 5);
  assert.strictEqual(score.answered, 4, '答えの無いシーン（none が null）は数えない');
  assert.deepStrictEqual(score.detect, { tp: 1, fp: 1, fn: 1, tn: 1, accuracy: 0.5, precision: 0.5, recall: 0.5 });
  assert.deepStrictEqual(score.elements.content.major, { compared: 2, exact: 1, rate: 0.5 }, '無しと答えたシーン 2 も外れに数える');
  assert.deepStrictEqual(score.elements.content.minor, { compared: 2, exact: 0, rate: 0 });
  assert.strictEqual(score.elements.method.major.compared, 0, '人の値が空の要素は数えない');
});

test('背景史の AI の精度: B の形は、当たると答えたシーンの 4 要素だけを数える（無しの見分けは出さない）', () => {
  const truth = { 1: [evLink([['出来事'], ['別れ']])], 2: [evLink([['変化'], ['成長']])] };
  const predicted = { 1: { none: false, links: [evLink([['出来事'], ['別れ']])] }, 2: { none: true, links: [] } };
  const score = norm(context.backgroundEvalScore(truth, predicted, [1, 2], 'B'));
  assert.strictEqual(score.detect, undefined);
  assert.deepStrictEqual(score.elements.content.major, { compared: 1, exact: 1, rate: 1 });
});

test('背景史の AI の精度: 1 つのシーンに複数の連鎖があれば、要素ごとに大・小を合わせた集まりで比べる', () => {
  const truth = { 1: [evLink([['出来事'], ['別れ']]), evLink([['変化'], []], { chain: 'C2' })] };
  const predicted = { 1: { none: false, links: [evLink([['変化', '出来事'], ['別れ']])] } };
  const score = norm(context.backgroundEvalScore(truth, predicted, [1], 'A'));
  assert.deepStrictEqual(score.elements.content.major, { compared: 1, exact: 1, rate: 1 });
});

test('背景史の AI の精度: 基準線は「すべて無し」と「見本で最も多い大・小だけ」の答え', () => {
  const examples = { 1: [evLink([['出来事'], ['別れ']])], 2: [evLink([['出来事'], ['出会い']])], 3: [evLink([['変化'], ['出会い']])] };
  const base = norm(context.backgroundEvalBaselines(examples, [7, 8]));
  assert.deepStrictEqual(base.allNone[7], { none: true, links: [] });
  assert.deepStrictEqual(base.mostFrequent[8].links[0].content, { majors: ['出来事'], minors: ['出会い'] });
  assert.deepStrictEqual(base.mostFrequent[8].links[0].method, { majors: [], minors: [] }, '見本に無い要素は空');
  assert.strictEqual(base.mostFrequent[8].none, false);
});

test('背景史の AI の精度: 物語の文章がある人物が主語のシーンに絞る（主語は & や , で複数）', () => {
  const scenes = [{ no: 1, subject: '甲' }, { no: 2, subject: '乙&甲' }, { no: 3, subject: '丙' }, { no: 4, subject: '' }];
  const stories = [{ character: '甲', text: 'x' }];
  assert.deepStrictEqual(norm(context.backgroundEvalStoryScenes(scenes, stories)), [1, 2]);
});


// ---- 背景史の AI 下書きの費用の歯止め（JUL-650） ----
const bgLimits = { perRun: 100, monthly: 300, dailyCalls: 500, evalTotal: 100 };

test('背景史の AI の費用: 見込みは、送る字数と当てるシーンの数から出し、知らないモデルは既定の単価', () => {
  const small = context.backgroundAiEstimateYen(1000, 5, '', '2027-01-01');
  const large = context.backgroundAiEstimateYen(10000, 5, '', '2027-01-01');
  const more = context.backgroundAiEstimateYen(1000, 20, '', '2027-01-01');
  assert.ok(small > 0 && large > small && more > small);
  assert.ok(context.backgroundAiEstimateYen(1000, 5, '知らない', '2027-01-01') >= small, '知らないモデルは少なく見込まない');
});

test('背景史の AI の費用: 実績は cost_usd があればそれ、無ければトークン数から、どちらも無ければ見込み', () => {
  assert.strictEqual(context.backgroundAiActualYen({ cost_usd: 0.01 }, '', '2027-01-01', 9), 1.6);
  const tokens = context.backgroundAiActualYen({ input_tokens: 1e6, output_tokens: 0 }, 'gemini-3.5-flash-lite', '2027-01-01', 9);
  assert.strictEqual(Math.round(tokens * 100) / 100, 48);
  assert.strictEqual(context.backgroundAiActualYen(null, '', '2027-01-01', 9), 9);
});

test('背景史の AI の費用: 1 回・月・1 日の回数・開発と精度の確認の合計の、どれかを超えるなら止める', () => {
  const ledger = norm(context.backgroundCostLedger({ month: '2027-01', monthYen: 250, day: '2027-01-01', dayCalls: 495, evalYen: 90 }, '2027-01-01'));
  assert.deepStrictEqual(norm(context.backgroundCostAllows(ledger, bgLimits, { yen: 60, calls: 1, evaluation: false })).reasons,
    ['この月の合計が上限（300 円）を超えます（250 円 + 60 円）']);
  assert.deepStrictEqual(norm(context.backgroundCostAllows(ledger, bgLimits, { yen: 120, calls: 10, evaluation: true })).reasons, [
    '1 回の上限（100 円）を超えます（見込み 120 円）',
    'この月の合計が上限（300 円）を超えます（250 円 + 120 円）',
    '1 日の回数が上限（500 回）を超えます（495 回 + 10 回）',
    '開発と精度の確認の合計が上限（100 円）を超えます（90 円 + 120 円）']);
  assert.strictEqual(context.backgroundCostAllows(ledger, bgLimits, { yen: 5, calls: 1, evaluation: true }).ok, true);
});

test('背景史の AI の費用: 月の合計は、確認で OK を押しても 0 に戻らず、月が替わったら 0 から数える', () => {
  let ledger = context.backgroundCostLedger(null, '2027-01-31');
  ledger = context.backgroundCostAfter(ledger, { yen: 120, calls: 3, evaluation: true }, '2027-01-31');
  ledger = context.backgroundCostAfter(ledger, { yen: 30, calls: 1, evaluation: false }, '2027-01-31');
  assert.deepStrictEqual(norm(ledger), { month: '2027-01', monthYen: 150, day: '2027-01-31', dayCalls: 4, evalYen: 120, totalYen: 150 });
  const next = norm(context.backgroundCostLedger(ledger, '2027-02-01'));
  assert.deepStrictEqual(next, { month: '2027-02', monthYen: 0, day: '2027-02-01', dayCalls: 0, evalYen: 120, totalYen: 150 },
    '開発と精度の確認の合計と、全部の合計は戻さない');
});

test('背景史の AI の費用: 出力の上限は、見込みに使った出力の量と同じ（API に送り、実費が見込みを超えないようにする）', () => {
  assert.strictEqual(context.backgroundAiMaxOutputTokens(5, ''), 1500);
  assert.strictEqual(context.backgroundAiMaxOutputTokens(5, '知らない'), Math.ceil(1500 * 2.1));
  const withCap = context.backgroundAiEstimateYen(0, 5, '', '2027-01-01');
  const price = context.novelModelPrice('', '2027-01-01');
  assert.strictEqual(Math.round(withCap * 1e6), Math.round((1500 * price.input + 1500 * price.output) / 1e6 * 160 * 1e6));
});

test('背景史の AI の費用: 前の日・前の月の分を後から足しても、記録の期間を戻さない（新しい日の分を落とさない）', () => {
  const ledger = { month: '2027-02', monthYen: 50, day: '2027-02-01', dayCalls: 3, evalYen: 10, totalYen: 200 };
  const sameMonth = norm(context.backgroundCostAfter(ledger, { yen: 5, calls: 0, evaluation: true }, '2027-01-31'));
  assert.deepStrictEqual(sameMonth, { month: '2027-02', monthYen: 50, day: '2027-02-01', dayCalls: 3, evalYen: 15, totalYen: 205 },
    '前の月の分は、この月の合計と日の回数に入れない（全部の合計と開発の合計には入れる）');
  const earlierDay = norm(context.backgroundCostAfter(
    { month: '2027-02', monthYen: 50, day: '2027-02-03', dayCalls: 3, evalYen: 0, totalYen: 50 },
    { yen: 5, calls: 1, evaluation: false }, '2027-02-02'));
  assert.deepStrictEqual(earlierDay, { month: '2027-02', monthYen: 55, day: '2027-02-03', dayCalls: 3, evalYen: 0, totalYen: 55 },
    '同じ月の前の日の分は、月の合計に入れ、その日の回数には入れない');
});

test('背景史の AI の費用: 入力の上限は、送る内容と語彙の UTF-8 のバイト数に決まった分を足す（トークン数の上限になる）', () => {
  assert.strictEqual(context.bgUtf8Bytes('aあ𠮷'), 1 + 3 + 4);
  assert.strictEqual(context.backgroundAiMaxInputTokens('{"a":"あ"}', '["い"]'), 11 + 7 + 4000);
});

test('背景史の AI の費用: 実績は、使用量の額とトークン数から出した額の大きいほう（丸めで少なく数えない）', () => {
  const yen = context.backgroundAiActualYen({ cost_usd: 0.000001, input_tokens: 1e6, output_tokens: 0 }, 'gemini-3.5-flash-lite', '2027-01-01', 9);
  assert.strictEqual(Math.round(yen * 100) / 100, 48);
  assert.strictEqual(context.backgroundAiActualYen({ cost_usd: 1, input_tokens: 1, output_tokens: 0 }, 'gemini-3.5-flash-lite', '2027-01-01', 9), 160);
});

test('背景史の AI の精度: 合計の数を作品に分ける（余りは前の作品から 1 つずつ）', () => {
  const norm = (v) => JSON.parse(JSON.stringify(v));
  assert.deepStrictEqual(norm(context.backgroundEvalShares(60, 6)), [10, 10, 10, 10, 10, 10]);
  assert.deepStrictEqual(norm(context.backgroundEvalShares(10, 3)), [4, 3, 3]);
  assert.deepStrictEqual(norm(context.backgroundEvalShares(2, 3)), [1, 1, 0]);
  assert.deepStrictEqual(norm(context.backgroundEvalShares(5, 0)), []);
});

test('背景史の AI の状況: 記録も精度も無ければ、まだ無いと書く', () => {
  const lines = Array.from(context.backgroundAiStatusLines(null, context.backgroundCostLimits({}), null, '2027-01-05'));
  assert.deepStrictEqual(lines, ['AI の費用: まだ使っていません（上限: 1 回 100 円・月 300 円・1 日 500 回）', 'AI の精度: まだ測っていません',
    'AI の下書きは精度が低いため、必ず人が確かめてください（確かめて保存するまで確認済にならず、書き出しにも出ません）']);
});

test('背景史の AI の状況: 今月の額・今日の回数・開発と確認の額を上限と並べ、A を件数つきで出す', () => {
  const ledger = { month: '2027-01', monthYen: 12.34, day: '2027-01-05', dayCalls: 7, evalYen: 3.21, totalYen: 20 };
  const report = {
    measuredAt: '2027-01-04 10:00',
    a: { answered: 60, detect: { accuracy: 0.8, precision: 0.5, recall: 0.25 } },
    allNone: { detect: { accuracy: 0.7 } }, mostFrequent: { detect: { accuracy: 0.65 } }
  };
  const lines = Array.from(context.backgroundAiStatusLines(ledger, context.backgroundCostLimits({}), report, '2027-01-05'));
  assert.deepStrictEqual(lines, [
    'AI の費用: 今月 12.3 / 300 円・今日 7 / 500 回・開発と確認 3.2 / 100 円',
    'AI の精度（A・無しの見分けを含む）: 一致 80%（60 シーン）・適合率 50%・再現率 25% ／ 基準線: すべて無し 70%・最も多い語だけ 65%（2027-01-04 10:00）',
    'AI の下書きは精度が低いため、必ず人が確かめてください（確かめて保存するまで確認済にならず、書き出しにも出ません）'
  ]);
});

test('背景史の AI の状況: 目安（一致が「すべて無し」を上回り、適合率 60% 以上・再現率 50% 以上）に届けば、注意の行を出さない', () => {
  const base = { measuredAt: 'x', allNone: { detect: { accuracy: 0.7 } }, mostFrequent: { detect: { accuracy: 0.2 } } };
  const at = (accuracy, precision, recall) => Object.assign({ a: { answered: 60, detect: { accuracy, precision, recall } } }, base);
  const lines = (report) => Array.from(context.backgroundAiStatusLines(null, context.backgroundCostLimits({}), report, '2027-01-05'));
  assert.strictEqual(lines(at(0.75, 0.6, 0.5)).length, 2);
  assert.strictEqual(lines(at(0.7, 0.9, 0.9)).length, 3, '一致が「すべて無し」と同じなら届かない');
  assert.strictEqual(lines(at(0.9, 0.59, 0.9)).length, 3);
  assert.strictEqual(lines(at(0.9, 0.9, 0.49)).length, 3);
});

test('背景史の画面: AI の下書き（link_id の頭が ai: で、確認済でない行）を見分ける', () => {
  assert.strictEqual(context.bgEditIsAiDraft({ link_id: 'ai:2:c1', '確認済': 'FALSE' }), true);
  assert.strictEqual(context.bgEditIsAiDraft({ link_id: 'ai:2:c1', '確認済': 'false' }), true);
  assert.strictEqual(context.bgEditIsAiDraft({ link_id: 'ai:2:c1', '確認済': 'TRUE' }), false, '人が確かめた行');
  assert.strictEqual(context.bgEditIsAiDraft({ link_id: 'L1', '確認済': 'FALSE' }), false);
  assert.strictEqual(context.bgEditIsAiDraft(undefined), false, '画面で足した新しい行');
});

test('背景史の AI の状況: 月や日が替わっていれば、今月・今日は 0 から数える', () => {
  const ledger = { month: '2026-12', monthYen: 50, day: '2026-12-31', dayCalls: 9, evalYen: 1, totalYen: 51 };
  const lines = Array.from(context.backgroundAiStatusLines(ledger, context.backgroundCostLimits({}), null, '2027-01-01'));
  assert.strictEqual(lines[0], 'AI の費用: 今月 0 / 300 円・今日 0 / 500 回・開発と確認 1 / 100 円');
});

test('背景史の AI の費用: キャッシュの分は入力の内数なので、二重に数えない', () => {
  const a = context.backgroundAiActualYen({ input_tokens: 1e6, cached_tokens: 5e5, output_tokens: 0 }, 'gemini-3.5-flash-lite', '2027-01-01', 9);
  const b = context.backgroundAiActualYen({ input_tokens: 1e6, output_tokens: 0 }, 'gemini-3.5-flash-lite', '2027-01-01', 9);
  assert.strictEqual(a, b);
});

test('背景史の AI の費用: 上限は、承認したときと今の設定の、小さいほう', () => {
  const merged = JSON.parse(JSON.stringify(context.backgroundCostTighter(
    { perRun: 100, monthly: 300, dailyCalls: 500, evalTotal: 100 },
    { perRun: 200, monthly: 50, dailyCalls: 0, evalTotal: 100 })));
  assert.deepStrictEqual(merged, { perRun: 100, monthly: 50, dailyCalls: 0, evalTotal: 100 });
});

test('背景史の AI の費用: 今の日は、記録の日と比べて新しいほう（古い日付で期間を戻さない）', () => {
  assert.strictEqual(context.backgroundCostCurrentDay({ day: '2027-02-01' }, '2027-01-31'), '2027-02-01');
  assert.strictEqual(context.backgroundCostCurrentDay({ day: '2027-01-31' }, '2027-02-01'), '2027-02-01');
  assert.strictEqual(context.backgroundCostCurrentDay(null, '2027-02-01'), '2027-02-01');
});

test('背景史の AI の費用: 上限は設定の値で変えられ、読めない値は既定にする', () => {
  assert.deepStrictEqual(norm(context.backgroundCostLimits({ perRun: '50', monthly: '', dailyCalls: 'x', evalTotal: '0' })),
    { perRun: 50, monthly: 300, dailyCalls: 500, evalTotal: 0 });
});


// ---- 背景史の AI 下書きの書き込みの計画（JUL-650） ----
const dfEl = (majors, minors) => ({ majors, minors });
const dfLink = (chain, extra) => Object.assign({ chain_id: chain, new_chain_subject: '', new_chain_name: '',
  content: dfEl(['出来事'], ['別れ']), method: dfEl([], []), function: dfEl(['動機'], []), acceptance: dfEl([], []),
  reason: '昔を思い出す', confidence: 0.8, review: [] }, extra);
const dfRow = (id, scene, chain, extra) => Object.assign({ link_id: id, 'シーン': scene, '連鎖ID': chain, '確認済': false, deleted: false }, extra);
const dfOptions = { work: 'W', model: 'm', runAt: '2027-01-01 19:30',
  scenes: { 5: { mid: '回想', sub: '過去' }, 6: { mid: '導入', sub: '日常' } },
  chains: { C1: { subject: '甲', name: '甲の過去' } } };

test('背景史の AI の書き込み: 候補を、確認していない AI の下書きの行にする（ai: の印と、シーンの構造の値）', () => {
  const plan = norm(context.backgroundAiDraftPlan([], [{ no: 5, none: false, links: [dfLink('C1')] }], dfOptions));
  assert.strictEqual(plan.append.length, 1);
  const row = plan.append[0];
  assert.strictEqual(row.link_id, 'ai:5:C1');
  assert.strictEqual(row['確認済'], false);
  assert.strictEqual(row.deleted, false);
  assert.deepStrictEqual([row['シーン'], row['連鎖ID'], row['背景史主体'], row['連鎖名'], row['中カテゴリ'], row['小カテゴリ'], row['作品']],
    [5, 'C1', '甲', '甲の過去', '回想', '過去', 'W']);
  assert.deepStrictEqual([row['物語内容大'], row['物語内容小'], row['機能大'], row['描写手法大'], row['描写の文章']], ['出来事', '別れ', '動機', '', '']);
  assert.deepStrictEqual(plan.deleteIds, []);
  assert.deepStrictEqual(plan.update, []);
});

test('背景史の AI の書き込み: 新しい連鎖の候補は連鎖ID を空にし、主体と名前を入れる', () => {
  const plan = norm(context.backgroundAiDraftPlan([], [{ no: 5, none: false,
    links: [dfLink('', { new_chain_subject: '乙', new_chain_name: '乙の旅' })] }], dfOptions));
  assert.deepStrictEqual([plan.append[0].link_id, plan.append[0]['連鎖ID'], plan.append[0]['背景史主体'], plan.append[0]['連鎖名']],
    ['ai:5:new:乙/乙の旅', '', '乙', '乙の旅']);
});

test('背景史の AI の書き込み: やり直すと、確認していない前の下書きだけを論理削除し、重ならない', () => {
  const existing = [dfRow('ai:5:C1', 5, 'C1'), dfRow('ai:5:C2', 5, 'C2'), dfRow('ai:6:C1', 6, 'C1', { '確認済': true }),
    dfRow('ai:6:C3', 6, 'C3', { deleted: true })];
  const plan = norm(context.backgroundAiDraftPlan(existing, [{ no: 5, none: false, links: [dfLink('C1')] },
    { no: 6, none: true, links: [] }], dfOptions));
  assert.deepStrictEqual(plan.deleteIds, ['ai:5:C2'], '当てたシーンの、確認していない下書きのうち、また出なかったものだけ（確認済・消した行は触れない）');
  assert.deepStrictEqual(plan.append, [], '同じ ID の行を 2 つにしない');
  assert.deepStrictEqual(plan.update.map((r) => r.link_id), ['ai:5:C1'], 'また出た下書きは、その行を書き換える');
  assert.strictEqual(plan.update[0]['物語内容大'], '出来事');
});

test('背景史の AI の書き込み: 人の行・取り込んだ行・確認済の下書きと同じシーン・同じ連鎖の候補は書かない', () => {
  const existing = [dfRow('C1|5', 5, 'C1', { '確認済': true }), dfRow('imp-7', 6, 'C1'), dfRow('ai:5:C2', 5, 'C2', { '確認済': 'TRUE' })];
  const plan = norm(context.backgroundAiDraftPlan(existing, [{ no: 5, none: false, links: [dfLink('C1'), dfLink('C2'), dfLink('C3')] },
    { no: 6, none: false, links: [dfLink('C1')] }], dfOptions));
  assert.deepStrictEqual(plan.append.map((r) => r.link_id), ['ai:5:C3']);
  assert.deepStrictEqual(plan.deleteIds, []);
});

test('背景史の AI の書き込み: 記録は、無しも含めてシーンごとに 1 行（理由・確信度・語彙外の語・モデル・時刻）', () => {
  const plan = norm(context.backgroundAiDraftPlan([], [
    { no: 5, none: false, links: [dfLink('C1', { review: [{ element: 'content', word: '謎', kind: 'unknown' }] }), dfLink('C2', { reason: '面影', confidence: 0.4 })] },
    { no: 6, none: true, links: [] }], dfOptions));
  assert.deepStrictEqual(plan.log, [
    { 'シーン': 5, '判定': '当たる', '候補': 'C1,C2', '理由': '昔を思い出す / 面影', '確信度': 0.4, '語彙外': '謎', 'モデル': 'm', '実行': '2027-01-01 19:30', '作品': 'W' },
    { 'シーン': 6, '判定': '無し', '候補': '', '理由': '', '確信度': '', '語彙外': '', 'モデル': 'm', '実行': '2027-01-01 19:30', '作品': 'W' }]);
});

test('背景史の AI の書き込み: 記録の語彙外は、語彙に無い語・親の大が違う語・小カテゴリ未決を見分けられる', () => {
  const review = [
    { element: 'content', word: '謎', kind: 'unknown_minor' },
    { element: 'content', word: '乙の一', kind: 'wrong_parent', expected: '乙の出来事' },
    { element: 'method', word: '回想', kind: 'minor_undecided' }];
  const plan = norm(context.backgroundAiDraftPlan([], [{ no: 5, none: false, links: [dfLink('C1', { review: review })] }], dfOptions));
  assert.strictEqual(plan.log[0]['語彙外'],
    '語彙に無い小: 謎,親の大が違う: 乙の一（正しい大: 乙の出来事）,小カテゴリ未決: 描写手法「回想」');
});

test('背景史の AI の書き込み: 当たると言いながら候補が無いシーンは、無しとして記録する', () => {
  const plan = norm(context.backgroundAiDraftPlan([], [{ no: 5, none: false, links: [] }], dfOptions));
  assert.strictEqual(plan.log[0]['判定'], '無し');
  assert.deepStrictEqual(plan.append, []);
});


test('背景史の書き出し: 確定していない AI の下書きは既定で出さず、連鎖ID の空の下書きでも止まらない（JUL-650）', () => {
  const draft = bgxLink('c1', 2, { link_id: 'ai:2:c1', '確認済': false });
  const newChain = bgxLink('', 1, { link_id: 'ai:1:new:乙/乙の旅', '確認済': false });
  const confirmedDraft = bgxLink('c1', 1, { link_id: 'ai:1:c1', '確認済': true });
  const { doc, errors } = norm(context.backgroundExportDocument(bgxInput({ links: [draft, newChain, confirmedDraft] })));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(doc.chains[0].scenes.map((s) => s.no), [1], '人が確認済にした下書きは出す');
  const withDrafts = norm(context.backgroundExportDocument(bgxInput({ links: [draft, confirmedDraft], includeDrafts: true })));
  assert.deepStrictEqual(withDrafts.doc.chains[0].scenes.map((s) => s.no).sort(), [1, 2], '選べば下書きも出す（並びは行の順）');
});


// ---- 背景史の AI 下書きの精度の実行（JUL-650） ----
test('背景史の AI の精度: 当てるシーンは、等間隔に決まった数だけ選ぶ（少なければ全部）', () => {
  assert.deepStrictEqual(norm(context.backgroundEvalSample([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4)), [1, 4, 6, 9]);
  assert.deepStrictEqual(norm(context.backgroundEvalSample([3, 1, 2], 5)), [1, 2, 3]);
  assert.deepStrictEqual(norm(context.backgroundEvalSample([1, 2], 0)), []);
});

test('背景史の AI の精度: 報告は A を件数つきで出し、基準線と並べる。B だけを出さない', () => {
  const score = (accuracy, rate, answered) => ({ scenes: 10, answered, detect: { tp: 1, fp: 1, fn: 1, tn: 7, accuracy, precision: 0.5, recall: 0.5 },
    elements: { content: { major: { compared: 2, exact: 1, rate }, minor: { compared: 2, exact: 0, rate: 0 } },
      method: { major: { compared: 0, exact: 0, rate: 0 }, minor: { compared: 0, exact: 0, rate: 0 } },
      function: { major: { compared: 0, exact: 0, rate: 0 }, minor: { compared: 0, exact: 0, rate: 0 } },
      acceptance: { major: { compared: 0, exact: 0, rate: 0 }, minor: { compared: 0, exact: 0, rate: 0 } } } });
  const text = context.backgroundEvalReportText({
    examples: ['甲'], tests: ['乙'], hasSummary: false, spent: 3.2,
    a: score(0.8, 0.5, 10), story: score(0.6, 0.5, 5), b: Object.assign(score(0, 1, 10), { detect: undefined }),
    allNone: score(0.7, 0, 10), mostFrequent: score(0.2, 0.5, 10)
  });
  assert.match(text, /A（無しの見分けを含む）/);
  assert.match(text, /当たる・当たらないの一致 80%（10 シーン）/);
  assert.match(text, /すべて無し 70%/);
  assert.match(text, /最も多い語だけ 20%/);
  assert.match(text, /物語内容 大 50%（2 件）/);
  assert.match(text, /物語の文章がある人物のシーン: 当たる・当たらないの一致 60%（5 シーン）/);
  assert.match(text, /B（4 要素だけ）/);
  assert.ok(text.indexOf('A（') < text.indexOf('B（'), 'B は A の後');
  assert.match(text, /あらすじの無い作品なので、精度は下がります/);
  assert.match(text, /見本: 甲 ／ 答え合わせ: 乙/);
  assert.match(text, /3.2 円/);
  assert.ok(!/描写手法 大/.test(text), '比べた件数の無い要素は出さない');
});

// ---- 背景史の AI の下書きを確かめる画面（BgReviewLogic.gs） ----

test('確認の画面: 対象のタブの種類を名前で見分ける', () => {
  assert.strictEqual(context.bgReviewTabKind('_bg_poc_claude_作品A'), 'poc');
  assert.strictEqual(context.bgReviewTabKind('_bg_ai_作品A'), 'ai');
  assert.strictEqual(context.bgReviewTabKind('_bg_links_作品A'), null);
});

test('確認の画面: 書いてよいのは控えのスプレッドシートだけ', () => {
  assert.strictEqual(context.isReviewCopyName('【控え・試し用】作品の分析'), true);
  assert.strictEqual(context.isReviewCopyName('作品の分析（控えではない）'), false);
});

test('確認の画面: 有りの行を確信度の低い順に先に、無しの行を元の順で後に並べる', () => {
  const rows = [{ 背景史: '無し' }, { 背景史: '有り', 確信度: 0.9 }, { 背景史: '有り', 確信度: 0.3 },
    { 背景史: '無し' }, { 背景史: '有り', 確信度: '' }];
  assert.deepStrictEqual(norm(context.orderBgReviewRows(rows)), [2, 1, 4, 0, 3], '確信度の無い行は有りの最後');
});

test('確認の画面: 根拠の文からページ・コマ・panel_id を読む', () => {
  assert.deepStrictEqual(norm(context.parseBgEvidence('12-3（p012-abcd）, 13-1')),
    [{ page: 12, panel: 3, panelId: 'p012-abcd' }, { page: 13, panel: 1, panelId: '' }]);
  assert.deepStrictEqual(norm(context.parseBgEvidence('')), []);
});

test('確認の画面: 直した値は機械が読める決まった形で書き、その形かどうかを見分ける', () => {
  const note = context.formatBgFixNote([{ field: '物語内容大', value: '甲,乙' }, { field: '機能小', value: '' }]);
  assert.strictEqual(note, '直す: 物語内容大 = 甲,乙\n直す: 機能小 = ');
  assert.strictEqual(context.isBgFixNote(note), true);
  assert.strictEqual(context.isBgFixNote('ここは違うと思う'), false);
  assert.strictEqual(context.isBgFixNote(''), true, '空の備考は画面が書いてよい');
});

test('確認の画面: 押したボタンから人の判定の値を決める', () => {
  assert.strictEqual(context.bgJudgeForButton('正しい', true), '正しい');
  assert.strictEqual(context.bgJudgeForButton('違う', true), '違う');
  assert.strictEqual(context.bgJudgeForButton('違う', false), '見落とし', 'AI が無しとした行で違うなら見落とし');
  assert.strictEqual(context.bgJudgeForButton('直す', true), '正しい', '有無は合っていて、要素だけが違う');
  assert.strictEqual(context.bgJudgeForButton('取り消し', true), '');
});

test('確認の画面: 空か、画面が書いたままの値だけを書き換える', () => {
  const blank = { judge: '', note: '', checked: false };
  const edit = { judge: '正しい', note: '', checked: true };
  assert.strictEqual(context.planBgReviewWrite(blank, null, edit).action, 'write');
  const mine = { judge: '正しい', note: '', checked: true };
  assert.strictEqual(context.planBgReviewWrite(mine, mine, blank).action, 'write', '画面で書いた値は取り消せる');
  assert.deepStrictEqual(norm(context.planBgReviewWrite({ judge: '違う', note: '', checked: true }, null, edit)),
    { action: 'skip', reason: 'シートに直接書いた値がある' });
  assert.deepStrictEqual(norm(context.planBgReviewWrite({ judge: '', note: 'ここは違う', checked: false }, null, edit)),
    { action: 'skip', reason: '備考に承認者の文がある' });
  assert.strictEqual(context.planBgReviewWrite({ judge: '違う', note: '', checked: true }, mine, edit).action, 'skip',
    '画面で書いた後にシートで直された値は上書きしない');
});

// ---- 背景史の AI の下書きを確かめる画面の操作（bgreviewui.html） ----

test('確認の画面の操作: 直した項目だけを、決まった形の備考にする', () => {
  const fields = { 物語内容大: '甲,乙', 物語内容小: '一', 機能大: '' };
  const edited = { 物語内容大: '甲', 物語内容小: '一', 機能大: '丙' };
  assert.deepStrictEqual(norm(context.bgReviewFixChanges(fields, edited)),
    [{ field: '物語内容大', value: '甲' }, { field: '機能大', value: '丙' }]);
  assert.deepStrictEqual(norm(context.bgReviewFixChanges(fields, { 物語内容大: ' 甲 , 乙 ' })), [],
    '区切りの前後の空白や「、」は、同じ値として扱う');
});

test('確認の画面の操作: ボタンで下書きを作り、取り消しで空に戻す', () => {
  const row = { key: 'k1', fields: { 背景史: '有り' } };
  let drafts = context.bgReviewApplyButton({}, row, '違う', '');
  assert.deepStrictEqual(norm(drafts), { k1: { key: 'k1', judge: '違う', note: '', checked: true } });
  drafts = context.bgReviewApplyButton(drafts, row, '直す', '直す: 機能大 = 丙');
  assert.deepStrictEqual(norm(drafts.k1), { key: 'k1', judge: '正しい', note: '直す: 機能大 = 丙', checked: true });
  drafts = context.bgReviewApplyButton(drafts, row, '取り消し', '');
  assert.deepStrictEqual(norm(drafts.k1), { key: 'k1', judge: '', note: '', checked: false });
  const none = { key: 'k2', fields: { 背景史: '無し' } };
  assert.strictEqual(context.bgReviewApplyButton({}, none, '違う', '').k2.judge, '見落とし');
});

test('確認の画面の操作: 絞り込みは並べた順を保つ', () => {
  const rows = [{ fields: { 背景史: '無し', 作中の出来事: '' } }, { fields: { 背景史: '有り', 作中の出来事: '作中' } },
    { fields: { 背景史: '有り', 作中の出来事: '' } }];
  const order = [2, 1, 0];
  assert.deepStrictEqual(norm(context.bgReviewVisible(rows, order, 'has')), [2, 1]);
  assert.deepStrictEqual(norm(context.bgReviewVisible(rows, order, 'all')), [2, 1, 0]);
  assert.deepStrictEqual(norm(context.bgReviewVisible(rows, order, 'in_story')), [1]);
});

test('確認の画面の操作: 一覧に出す状態', () => {
  const row = { judge: '', note: '', checked: false };
  assert.strictEqual(context.bgReviewStateLabel(row, undefined), '未判定');
  assert.strictEqual(context.bgReviewStateLabel(row, { judge: '正しい', note: '直す: 機能大 = 丙' }), '直す');
  assert.strictEqual(context.bgReviewStateLabel({ judge: '違う', note: '' }, undefined), '違う');
});

test('確認の画面の操作: 正規化した枠（x,y,幅,高さ）を、画像の上の位置（%）にする', () => {
  assert.deepStrictEqual(norm(context.bgReviewBoxStyle('0.1,0.2,0.3,0.4')),
    { left: '10%', top: '20%', width: '30%', height: '40%' });
  assert.strictEqual(context.bgReviewBoxStyle(''), null);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log('  ✓ ' + name);
  } catch (error) {
    failed += 1;
    console.error('  ✗ ' + name);
    console.error('    ' + error.message);
  }
}
console.log(failed === 0 ? `\n${tests.length} tests passed` : `\n${failed}/${tests.length} tests FAILED`);
process.exit(failed === 0 ? 0 : 1);

