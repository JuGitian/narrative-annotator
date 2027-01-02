/**
 * 「データを整える」の説明文づくり（純粋関数）。
 *
 * 空行の除去・二重取込の削除・コマ番号の振り直し・画像の重複掃除は、
 * どれも「取り込みをやり直すと崩れるもの」を元に戻す作業で、利用者から
 * 見れば区別する意味がない。1つの操作にまとめ、何を直すのかだけを
 * 事前に見せる。
 *
 * シートに触れない部分だけを置く（テストのため。CLAUDE.md）。
 */

/**
 * 整える内容を、そのまま読める短い文の一覧にする。
 *
 * 見つからなかった項目は並べない。空の配列は「直すものが無い」を意味する。
 *
 * @param {{duplicatePanels: Array, duplicatePages: Array, blankRows: number,
 *     reordered: boolean, renumbered: boolean, duplicateImages: Array}} plan 調査結果
 * @return {string[]} 説明の一覧
 */
function describeTidyPlan(plan) {
  var lines = [];
  if (!plan) return lines;

  var panels = (plan.duplicatePanels || []).length;
  var pages = (plan.duplicatePages || []).length;
  if (panels > 0 || pages > 0) {
    var parts = [];
    if (panels > 0) parts.push('panels ' + panels + '行');
    if (pages > 0) parts.push('pages ' + pages + '行');
    lines.push('二重に取り込まれた行: ' + parts.join(' / '));
  }

  if (plan.adjacentDuplicates > 0) {
    lines.push('隣り合って二重に入ったコマ: ' + plan.adjacentDuplicates + '行（論理削除。行は残す）');
  }
  if (plan.blankRows > 0) lines.push('空行: ' + plan.blankRows + '行');
  if (plan.reordered) lines.push('読む順への並べ替え');
  if (plan.renumbered) lines.push('コマ番号の振り直し');

  var images = (plan.duplicateImages || []).length;
  if (images > 0) lines.push('重複したページ画像: ' + images + 'ファイル');

  return lines;
}
