/**
 * #74 の不具合（シーン値の伝播が、別の話の同じシーン番号へ値を写していた）の
 * 影響を数える純粋関数。読むだけで、シートの値は変えない。
 *
 * 不具合のあった伝播は、シーン番号ごとに、シートの上から見て最初に出た空でない
 * 値を、項目ごとに全ての話の同じ番号のシーンへ写していた（値のある欄も上書き）。
 * そこで、出どころと違う話にあって、その値と全く同じ値を持つシーンを怪しいとする。
 * あらすじまで同じなら、別の話で偶然そろうことはまず無いので「確度高」とする。
 */

// 伝播が写していた項目と、表示の名前（Scene.gs の SCENE_FIELDS と同じ並び）
var DAMAGE_FIELDS_ = [
  ['subject', '主語'], ['midCat', '中カテゴリ'], ['subCat', '小カテゴリ'],
  ['object', '目的語'], ['synopsis', 'あらすじ'], ['sceneChars', 'シーンの登場人物'],
  ['sceneEmotion', 'シーンの感情']
];

/**
 * 怪しいシーンの一覧を返す。
 *
 * @param {Array<{volume: string, title: string, scene: *, subject: string,
 *     midCat: string, subCat: string, object: string, synopsis: string,
 *     sceneChars: string, sceneEmotion: string}>} rows コマのシートの行（シートの順）
 * @return {Array<{volume: string, title: string, scene: *, sourceVolume: string,
 *     sourceTitle: string, fields: string[], sure: boolean, rows: number}>}
 *     怪しいシーン（シートに出た順）
 */
function findPropagationDamage(rows) {
  var text = function (value) { return String(value == null ? '' : value).trim(); };
  var groupOf = function (row) { return text(row.volume) + '\t' + text(row.title); };

  // シーン番号ごと・項目ごとに、最初に出た空でない値と、その話
  var adopted = {};
  // （話, シーン番号）ごとの行
  var scenes = [];
  var sceneIndex = {};
  rows.forEach(function (row) {
    var scene = text(row.scene);
    if (scene === '') return;
    if (!adopted[scene]) adopted[scene] = {};
    DAMAGE_FIELDS_.forEach(function (pair) {
      var value = text(row[pair[0]]);
      if (value !== '' && adopted[scene][pair[0]] === undefined) {
        adopted[scene][pair[0]] = { value: value, group: groupOf(row), row: row };
      }
    });
    var key = groupOf(row) + '\t' + scene;
    if (sceneIndex[key] === undefined) {
      sceneIndex[key] = scenes.length;
      scenes.push({ row: row, scene: scene, rows: [] });
    }
    scenes[sceneIndex[key]].rows.push(row);
  });

  var out = [];
  scenes.forEach(function (entry) {
    var group = groupOf(entry.row);
    var fields = [];
    var source = null;
    DAMAGE_FIELDS_.forEach(function (pair) {
      var origin = adopted[entry.scene][pair[0]];
      if (!origin || origin.group === group) return;
      var same = entry.rows.every(function (row) { return text(row[pair[0]]) === origin.value; });
      if (!same) return;
      fields.push(pair[1]);
      // 出どころは、あらすじがあればその話、無ければ最初に見つかった項目の話
      if (!source || pair[0] === 'synopsis') source = origin.row;
    });
    if (fields.length === 0) return;
    out.push({
      volume: text(entry.row.volume), title: text(entry.row.title), scene: entry.row.scene,
      sourceVolume: text(source.volume), sourceTitle: text(source.title),
      fields: fields, sure: fields.indexOf('あらすじ') >= 0, rows: entry.rows.length
    });
  });
  return out;
}

/**
 * 作品ごとの一覧を、表計算に貼れるタブ区切りの文にする。
 * @param {Array<{work: string, items: Array<Object>}>} byWork 作品ごとの一覧
 * @return {string} 見出しつきの TSV
 */
function propagationDamageTsv(byWork) {
  var lines = ['作品\t巻\t話\tシーン\t同じだった列\t確度\tコマ数\t値の出どころ'];
  byWork.forEach(function (entry) {
    entry.items.forEach(function (item) {
      lines.push([
        entry.work, item.volume, item.title, item.scene, item.fields.join('・'),
        item.sure ? '高' : '低', item.rows, item.sourceVolume + ' ' + item.sourceTitle
      ].join('\t'));
    });
  });
  return lines.join('\n');
}
