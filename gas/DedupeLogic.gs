/**
 * 重複取込の検出（純粋関数）。
 *
 * GAS の UrlFetchApp が待ちきれずに諦めても、サーバー側は処理を終えて
 * いることがある。その場合 GAS は失敗とみなして同じチャンクを再試行
 * するため、同じページが二重に書き込まれる。
 *
 * 予防（取込時に既存ページを飛ばす）と修復（既に入った重複を消す）の
 * 両方をここで支える。gas/tests/run_tests.js（Node）でテストする。
 */

/**
 * 同じキーが2回目以降に現れたまとまりの位置を返す。
 *
 * 同一ページのコマ行は連続して並ぶため、「キーが切り替わったあとに
 * 再び現れたら重複」と判定する。最初のまとまりは残す。
 *
 * @param {string[]} keys 行順に並んだキー（例: 巻数+ページ）
 * @return {number[]} 重複行の位置（0始まり・昇順）
 */
function duplicateIndices(keys) {
  var finished = {};   // そのキーの最初のまとまりが終わったか
  var current = null;  // 直前の行のキー
  var duplicates = [];

  keys.forEach(function (key, index) {
    if (key !== current) {
      if (current !== null) finished[current] = true;
      current = key;
    }
    if (finished[key]) duplicates.push(index);
  });
  return duplicates;
}

/**
 * まだ取り込まれていないページだけを返す。
 *
 * 再試行で同じチャンクが再送されても二重に書き込まないための予防。
 *
 * @param {Object<string, boolean>} importedPages 取込済みページの集合
 * @param {Array<{page: number}>} pages 取り込もうとしているページ
 * @return {Array<{page: number}>} 未取込のページ
 */
function pagesNotYetImported(importedPages, pages) {
  return pages.filter(function (page) {
    return !importedPages[page.page];
  });
}
