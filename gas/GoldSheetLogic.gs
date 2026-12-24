/**
 * 正解の入力シート（評価セットを作るためのシート）の純粋関数。
 *
 * 分析者が AI の結果を見ずに正解を付けられるよう、場面の一覧だけを並べた
 * 空欄のシートを作る（docs/EVALUATION.md「評価セットの作り方」）。
 * シーンごとに1行で、コマは panel_ids 列に「,」区切りで持たせる。
 * 書き出した CSV は、scripts/check_gold.py と eval_annotation.py が
 * コマごとの行に広げて読む（api/eval/annotation.py の expand_scene_rows）。
 */

/** 正解の入力シートの見出し。名前は panels と同じにして、評価側で同じく読む。 */
var GOLD_HEADERS = [
  '巻数', 'タイトル', 'シーン', 'ページ', 'コマ',
  '主語', '中カテゴリ', '小カテゴリ', '目的語', '確認済', '備考',
  '作品', 'panel_ids'
];

/**
 * 正解を付けられる話（シーン番号のあるコマを含む話）の一覧を返す。
 *
 * @param {Array<Object>} panels コマ `{volume, title, scene, page, koma, panelId, deleted}`
 * @return {Array<{volume: string, title: string, scenes: number}>} 出た順
 */
function goldEntryTitles(panels) {
  var order = [];
  var byKey = {};
  panels.forEach(function (panel) {
    if (!isGoldTarget_(panel)) return;
    var key = String(panel.volume) + '\u0000' + String(panel.title);
    if (!byKey[key]) {
      byKey[key] = { volume: String(panel.volume), title: String(panel.title), seen: {} };
      order.push(key);
    }
    byKey[key].seen[String(panel.scene)] = true;
  });
  return order.map(function (key) {
    var entry = byKey[key];
    return { volume: entry.volume, title: entry.title, scenes: Object.keys(entry.seen).length };
  });
}

/**
 * 1つの話のコマから、正解の入力シートの行（シーンごとに1行）を作る。
 *
 * 入力欄（主語〜備考）は空にする。AI や人が panels に入力済みの値を写すと、
 * 正解が AI に引きずられ、一致率が上振れするため。
 *
 * @param {Array<Object>} panels コマ（読む順）
 * @param {string} work 作品名
 * @param {string} volume 巻
 * @param {string} title 話のタイトル
 * @return {Array<Array<*>>} GOLD_HEADERS の並びの行。シーン番号の順
 */
function buildGoldEntryRows(panels, work, volume, title) {
  var scenes = {};
  panels.forEach(function (panel) {
    if (!isGoldTarget_(panel)) return;
    if (String(panel.volume) !== String(volume) || String(panel.title) !== String(title)) return;
    var scene = Number(panel.scene);
    if (!scenes[scene]) scenes[scene] = [];
    scenes[scene].push(panel);
  });

  return Object.keys(scenes)
    .map(Number)
    .sort(function (a, b) { return a - b; })
    .map(function (scene) {
      var members = scenes[scene];
      var row = GOLD_HEADERS.map(function () { return ''; });
      var set = function (name, value) { row[GOLD_HEADERS.indexOf(name)] = value; };
      set('巻数', volume);
      set('タイトル', title);
      set('シーン', scene);
      set('ページ', goldRange_(members.map(function (panel) { return Number(panel.page); })));
      set('コマ', goldRange_(members.map(function (panel) { return Number(panel.koma); })));
      set('確認済', false);
      set('作品', work);
      set('panel_ids', members.map(function (panel) { return String(panel.panelId); }).join(','));
      return row;
    });
}

/**
 * 正解の入力シートに載せるコマか（削除済み・シーン番号の無いコマは除く）。
 * @param {Object} panel コマ
 * @return {boolean} 載せるなら true
 * @private
 */
function isGoldTarget_(panel) {
  if (panel.deleted === true || String(panel.deleted).toUpperCase() === 'TRUE') return false;
  if (String(panel.panelId || '') === '') return false;
  var scene = String(panel.scene === undefined || panel.scene === null ? '' : panel.scene).trim();
  return scene !== '' && !isNaN(Number(scene));
}

/**
 * 数の並びを「最小〜最大」の文字にする（同じなら1つだけ）。
 * @param {number[]} values 数
 * @return {string} 範囲
 * @private
 */
function goldRange_(values) {
  var numbers = values.filter(function (value) { return !isNaN(value); });
  if (numbers.length === 0) return '';
  var min = Math.min.apply(null, numbers);
  var max = Math.max.apply(null, numbers);
  return min === max ? String(min) : min + '〜' + max;
}
