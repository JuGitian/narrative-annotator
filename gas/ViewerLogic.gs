/**
 * ビューワーに出すもの（ページ一覧・出典・シーンの始まりの番号）を
 * 組み立てる純粋関数。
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

/**
 * 配布条件で出典の表示が求められている作品の、既定の出典。
 *
 * works の「著作者名」「出典URL」が空のとき（列を足す移行の前のシートなど）に使う。
 * 以前のビューワーはこの文を固定で出していたので、移行前のシートでも出典が消えないようにする。
 */
var KNOWN_WORK_CREDITS = {
  'ブラックジャックによろしく': 'ブラックジャックによろしく　佐藤秀峰（出典: 電書バト https://densho810.com/free/）'
};

/**
 * ビューワーの下に出す出典の文を作る。
 *
 * 著作者名も出典URL も無い作品では、既定の出典（KNOWN_WORK_CREDITS）があればそれを、
 * 無ければ空を返す（作品名だけでは出典にならない）。
 * 「備考」は分析者の自由記述なので使わない。
 *
 * @param {?{name: string, author: string, sourceUrl: string}} work works の1件
 * @return {string} 出典の文。出すものが無ければ空文字
 */
function workCreditText(work) {
  if (!work) return '';
  var author = String(work.author || '').trim();
  var url = String(work.sourceUrl || '').trim();
  if (author === '' && url === '') return KNOWN_WORK_CREDITS[String(work.name || '').trim()] || '';
  return String(work.name || '') + (author ? '　' + author : '') +
    (url ? '（出典: ' + url + '）' : '');
}

/**
 * シーンモードを始めるときのシーン番号を決める。
 *
 * そのページにシーンがあれば一番大きい番号。無ければ、同じ話の前のページの
 * 一番大きい番号から始める。1 から始めると、同じ話のシーン 1 と混ざる。
 * 次の番号（＋1）にしないのは、ページをまたいで続くシーンがあり、画面には
 * 番号を戻すボタンが無いため。新しいシーンなら「次のシーンへ」で進められる。
 *
 * @param {Array<{page: number, title: string, scene: (string|number),
 *     order: number}>} rows 同じ巻の、論理削除していないコマ
 * @param {number} page 開くページ
 * @return {number} 始まりのシーン番号（1 以上）
 */
function viewerStartScene(rows, page) {
  var maxScene = function (targets) {
    return targets.reduce(function (max, row) {
      return Math.max(max, parseInt(row.scene, 10) || 0);
    }, 0);
  };

  var own = rows.filter(function (row) { return row.page === page; });
  if (own.length === 0) return 1;
  var ownMax = maxScene(own);
  if (ownMax > 0) return ownMax;

  // 話の境目のページは、読み順で最初のコマの話で決める
  var title = own.reduce(function (first, row) {
    return row.order < first.order ? row : first;
  }).title;
  return maxScene(rows.filter(function (row) {
    return row.page < page && row.title === title;
  })) || 1;
}
