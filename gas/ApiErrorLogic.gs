/**
 * @fileoverview API の失敗の文（純粋関数）。
 *
 * 番号と API の応答だけでは、初めて使う人は何をすればよいか分からないので、番号ごとに
 * することを書く（docs/MANUAL.md の「エラーと対処」と同じ内容）。
 * 文の頭は「API エラー (番号): 」のままにする。費用の数え方（NovelCost.gs の
 * callWithCostMeter_）が、4xx を「AI を呼ぶ前に断られた」と見分けるのに使う。
 */

// 詳細（API の応答）を画面に出す長さ
var API_ERROR_DETAIL_CHARS = 300;

/**
 * API の失敗の文を作る。
 * @param {number} code HTTP の番号
 * @param {string} body API の応答の本文
 * @return {string} 画面に出す文
 */
function apiErrorText(code, body) {
  var hint = apiErrorHint_(code);
  return 'API エラー (' + code + '): ' + hint + '\n詳細: ' +
    String(body || '').slice(0, API_ERROR_DETAIL_CHARS);
}

/** 番号ごとにすること。 @private */
function apiErrorHint_(code) {
  if (code === 401) {
    return 'API の鍵が違います。スクリプト プロパティの API_KEY を、配布者から受け取った値にしてください';
  }
  if (code === 403) return 'API の公開の設定が外れています。配布者に連絡してください';
  if (code === 404) return 'API の URL が違います。スクリプト プロパティの API_URL を確かめてください';
  if (code === 429) {
    return 'AI の 1 日の上限に達しました。日本時間の 0 時を過ぎてから、同じメニューをもう一度選んでください';
  }
  if (code >= 500) {
    return 'API の側で失敗しました。少し待ってから同じメニューをもう一度選んでください。' +
      '続くときは、この文を写して配布者に連絡してください';
  }
  return '送った内容を API が受け付けませんでした。下の詳細を写して配布者に連絡してください';
}
