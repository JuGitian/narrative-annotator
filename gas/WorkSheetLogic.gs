/**
 * 作品ごとのシート名を決める（純粋関数）。
 *
 * 1つのスプレッドシートで複数作品を扱うため、コマ・ページ・話構成・
 * 登場人物は作品ごとのシートに分ける。カテゴリと感情は作品をまたいで
 * 比較するための共通語彙なので分けない。
 *
 * シート名は作品名から作るが、そのままでは使えないことがある。
 *
 *   ・Google スプレッドシートは `: \ / ? * [ ]` をシート名に使えない
 *   ・シート名は 100 文字まで
 *   ・置き換えや切り詰めの結果、別の作品と同じ名前になることがある
 *
 * 決めた接尾辞は works シートに残す。作品名を書き換えてもシートを
 * 見失わないようにするため、名前から毎回作り直すのではなく記録を頼る。
 *
 * シートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

// シート名に使えない文字
var SHEET_NAME_FORBIDDEN = /[:\\\/\?\*\[\]]/g;

// シート名の上限。種類の中で最も長い `_characters` と区切り文字を見込む
var SHEET_NAME_MAX = 100;
var SHEET_KIND_MAX = '_characters'.length + 1;

// 作品名から名前を作れなかったときに使う
var SHEET_SUFFIX_FALLBACK = '作品';

/**
 * 種類と接尾辞からシート名を作る。
 *
 * @param {string} kind シートの種類（panels / pages / chapters / _characters）
 * @param {string} suffix 作品ごとの接尾辞
 * @return {string} シート名
 */
function workSheetName(kind, suffix) {
  return kind + '_' + suffix;
}

/**
 * 作品名から、シート名に使える接尾辞を決める。
 *
 * @param {string} name 作品名
 * @param {Array<string>} taken 既に使われている接尾辞
 * @return {string} 接尾辞
 */
function workSheetSuffix(name, taken) {
  var base = String(name === null || name === undefined ? '' : name)
    .replace(SHEET_NAME_FORBIDDEN, '-')
    .replace(/^[\s']+|[\s']+$/g, '');
  if (base === '') base = SHEET_SUFFIX_FALLBACK;

  var used = {};
  (taken || []).forEach(function (suffix) { used[String(suffix)] = true; });

  // 連番を足しても上限を超えないよう、先に胴体を切り詰める
  var limit = SHEET_NAME_MAX - SHEET_KIND_MAX;
  var candidate = base.slice(0, limit);
  if (!used[candidate]) return candidate;

  for (var n = 2; ; n++) {
    var tail = String(n);
    var next = base.slice(0, limit - tail.length) + tail;
    if (!used[next]) return next;
  }
}
