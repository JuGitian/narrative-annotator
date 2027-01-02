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
 * 直前の行と同じキーが続いた行の位置を返す（並べ替えの後に隣り合った二重取込）。
 *
 * duplicateIndices は、同じキーのまとまりが離れて再び現れたときだけを重複とする。
 * 並べ替えの後で同じコマが 1,1,2,2… と隣り合うと見分けられないため、こちらで拾う。
 * キーにはページだけでなく読み順と枠を含める前提（同じページの別のコマを重複にしない）。
 *
 * @param {Array<?string>} keys 行順のキー。null の行（論理削除済み）は比べる相手にも切れ目にもしない
 * @param {boolean[]} eligible 重複として外してよい行か（人が書いた行は false）
 * @return {number[]} 重複行の位置（0始まり・昇順）
 */
function adjacentDuplicateIndices(keys, eligible) {
  var previous = null;
  var duplicates = [];
  keys.forEach(function (key, index) {
    if (key === null) return;
    if (key === previous && eligible[index]) {
      duplicates.push(index);
      return;
    }
    previous = key;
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
