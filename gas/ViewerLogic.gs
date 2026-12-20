/**
 * ビューワーのページ一覧を組み立てる純粋関数。
 *
 * 作品構造の読み取りは全ページ分の `pages` 行を作る（ページ種別と話
 * タイトルを記録するため）。そのままビューワーに渡すと、表紙・目次・
 * 奥付や、まだコマ検出が届いていないページまで選べてしまい、選んでも
 * 画像もコマも出ない。何が起きているのか分からないので、コマを持つ
 * ページだけを残す。
 *
 * 突き合わせは巻の完全一致にしてはいけない。列を足す前のデータは巻が
 * 空で、`pages` 側だけが空・`panels` 側だけが空のどちらも起こりうる。
 * 完全一致にすると、その食い違いで**全ページが消える**（[[sameVolume]]
 * と同じ考え方で、片方が空なら受け入れる）。
 *
 * シートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

/**
 * コマを持つページだけに絞る。
 *
 * 論理削除されたコマしか無いページも残す。編集モードでコマを描き直せる
 * ようにするためで、到達できなくなると直す手段が無くなる。
 *
 * @param {Array<{volume: string, page: number}>} pages ページ一覧
 * @param {Object<number, string[]>} hasPanels ページ番号 → コマを持つ巻の一覧
 * @return {Array<Object>} 絞り込んだ一覧
 */
function pagesWithPanels(pages, hasPanels) {
  var known = hasPanels || {};
  return (pages || []).filter(function (entry) {
    var volumes = known[Number(entry.page)];
    if (!volumes || volumes.length === 0) return false;
    return volumes.some(function (volume) {
      return sameVolume(volume, entry.volume);
    });
  });
}
