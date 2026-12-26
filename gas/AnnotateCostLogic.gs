/**
 * 漫画の AI 分析の費用の見込みの純粋関数。
 *
 * 単価・出力の倍率・上限の読み方は小説と同じもの（NovelCostLogic.gs）を使う。
 *
 * 係数は、第1話の実績（58 ページ・15 回で入力 95,437・出力 8,471 トークン。
 * scripts/estimate_cost.py）を下回らず、3 割増しまでになるように決めた。実績の後に
 * カテゴリの判断の目安など送る文が増えたので、範囲の中で多めにしてある。
 */

// 入力: 1 回ごとに決まって送る分（指示・カテゴリの体系・出力の型・名簿）と、画像 1 ページあたり
var ANNOTATE_INPUT_TOKENS_PER_CALL = 3000;
var ANNOTATE_INPUT_TOKENS_PER_PAGE = 1300;
// 出力: 1 ページあたり（flash-lite のとき）
var ANNOTATE_OUTPUT_TOKENS_PER_PAGE = 180;

/**
 * 1 回で送るトークン数の見込み。出力は flash-lite のとき（モデルの倍率を掛ける前）。
 * @param {number} pageCount 1 回に送るページ数
 * @return {{input: number, output: number}} トークン数
 */
function annotatePagesTokens(pageCount) {
  return {
    input: ANNOTATE_INPUT_TOKENS_PER_CALL + pageCount * ANNOTATE_INPUT_TOKENS_PER_PAGE,
    output: pageCount * ANNOTATE_OUTPUT_TOKENS_PER_PAGE
  };
}

/**
 * 1 回の分析の費用の見込み（円）。
 * @param {Array<Object>} pages 1 回に送るページ
 * @param {string} model モデル。空・知らない名前なら既定のモデルの単価
 * @param {string} day 日付（YYYY-MM-DD）
 * @return {number} 円
 */
function estimateAnnotatePagesYen(pages, model, day) {
  var price = novelModelPrice(model, day) || novelModelPrice('', day);
  var tokens = annotatePagesTokens(pages.length);
  return (tokens.input * price.input + tokens.output * novelOutputFactor(model) * price.output) /
    1e6 * NOVEL_YEN_PER_USD;
}

/**
 * ページを、実際に送るのと同じ数ずつに分ける。
 * @param {Array<Object>} pages 送る順のページ
 * @param {number} size 1 回に送るページ数
 * @return {Array<Array<Object>>} 送る分の一覧
 */
function annotatePageChunks(pages, size) {
  var chunks = [];
  for (var start = 0; start < pages.length; start += size) {
    chunks.push(pages.slice(start, start + size));
  }
  return chunks;
}
