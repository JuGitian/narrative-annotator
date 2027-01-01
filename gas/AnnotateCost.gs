/**
 * 漫画の AI 分析の費用: 始める前の確認（計算は AnnotateCostLogic.gs、
 * 上限・実績の記録は小説と共通で NovelCost.gs）。
 */

/**
 * 分析を始める・再開する前に、残りの量と費用の見込みを示して確かめる。
 *
 * 確かめたら、上限と比べる額を 0 円に戻す。漫画の分析はトリガーで自動で再開するので、
 * 人が確かめてから次に確かめるまでを、上限の1回分と数える。
 *
 * @param {GoogleAppsScript.Base.Ui} ui 画面
 * @param {{work: string, title: string, volume: string, pageIndex: number, lastPage: (number|undefined)}} target
 *     対象の話と、済んだ所（remainingAnnotatePages）
 * @param {Array<Object>} chapters 作品の話の一覧（listAnnotateChapters_ の結果）
 * @return {boolean} 始めてよければ true
 * @private
 */
function confirmAnnotateCost_(ui, target, chapters) {
  var work = annotateCostWork_(target.work);
  var pages = remainingAnnotatePages(
    listPagesForTitle_(target.title, target.work, target.volume), target);
  // 送るページが無ければ費用もかからない（番号の振り直しだけをして終わる）
  if (pages.length === 0) return true;

  var yenOf = function (list, model, day) {
    return annotatePageChunks(list, ANNOTATE_PAGES_PER_CALL).reduce(function (sum, chunk) {
      return sum + estimateAnnotatePagesYen(chunk, model, day);
    }, 0);
  };
  var others = chapters.filter(function (chapter) {
    return chapter.filled === 0 && chapter.pageCount > 0 &&
      !(chapter.title === target.title && chapter.volume === target.volume);
  });
  var confirmed = confirmCost_(ui, work, {
    title: 'AIで物語構造を分析',
    remaining: '残り 1 話・' + pages.length + ' ページ（API の呼び出し ' +
      Math.ceil(pages.length / ANNOTATE_PAGES_PER_CALL) + ' 回）',
    estimate: function (model, day) { return yenOf(pages, model, day); },
    note: function (model, day) {
      if (others.length === 0) return '';
      var count = 0;
      var yen = 0;
      others.forEach(function (chapter) {
        count += chapter.pageCount;
        yen += yenOf(new Array(chapter.pageCount), model, day);
      });
      return 'ほかに、まだ何も入っていない話が ' + others.length + ' 話・' + count +
        ' ページ（約 ' + Math.ceil(yen) + ' 円）あります。話ごとに確かめます\n';
    },
    stopUnit: '続き'
  });
  // 上限と比べる額を 0 に戻すのは、実行中の印を付けた後（呼び出す側）。ここで戻すと、確認の画面の間に
  // 始まった別の実行の積み上げまで消える
  return confirmed;
}

/** 費用の計算に使う作品。登録の無い作品（古いデータ）は、既定のモデルとみなす。 @private */
function annotateCostWork_(name) {
  return findWork_(name) || { name: name, model: '' };
}
