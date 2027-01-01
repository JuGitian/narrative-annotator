/**
 * 背景史の BHG への書き出しの純粋関数（JUL-650 の④）。SpreadsheetApp に触れない。
 *
 * 形は BHG と決めたもの（schema_version 1）。BHG がファイルごと取り込みを見送る形
 * （番号が数でない・重なる・本編シーンに無い番号・連鎖 ID の重なり・4 要素の大カテゴリの語彙外）は、
 * 書き出さずに理由を返す。知らせるだけで取り込まれるもの（知らない類型など）は、書き出して注意を返す。
 */

var BACKGROUND_EXPORT_SCHEMA_VERSION = 1;
// BHG が受ける類型（書き出しは「型」を外した形）
var BACKGROUND_CHAIN_TYPES = ['解消', '回復', '教訓', '同情', '反省', '表明', '奮起'];

/**
 * 1 作品分の書き出しの中身を作る。
 *
 * @param {{work: string, exportedAt: string, vocab: Object, scenes: Array<Object>, chains: Array<Object>,
 *     links: Array<Object>, stories: Array<Object>, includeDrafts: (boolean|undefined)}} input 行は見出しの名前を
 *     キーにした形。includeDrafts が真なら、確定していない AI の下書きも出す
 * @return {{doc: ?Object, errors: Array<string>, warnings: Array<string>}}
 *     errors があれば doc は null（書き出さない）
 */
function backgroundExportDocument(input) {
  var errors = [];
  var warnings = [];
  var live = function (rows) {
    return (rows || []).filter(function (row) { return String(row.deleted).toUpperCase() !== 'TRUE'; });
  };
  var text = function (value) { return String(value === undefined || value === null ? '' : value).trim(); };
  var confirmed = function (row) { return row['確認済'] === true || String(row['確認済']).toUpperCase() === 'TRUE'; };
  var sceneNo = function (value, where) {
    var raw = text(value);
    if (!/^\d+$/.test(raw)) {
      errors.push(where + 'の通し番号が数ではありません: 「' + raw + '」');
      return null;
    }
    return Number(raw);
  };

  var scenes = [];
  var sceneNos = {};
  live(input.scenes).forEach(function (row) {
    var no = sceneNo(row['全編シーン'], '本編シーン');
    if (no === null) return;
    if (sceneNos[no]) errors.push('本編シーンの通し番号が重なっています: ' + no);
    sceneNos[no] = true;
    scenes.push({
      no: no, volume: text(row['巻数']), title: text(row['タイトル']), subject: text(row['主語']),
      category: text(row['中カテゴリ']), subcategory: text(row['小カテゴリ']), object: text(row['目的語']),
      confirmed: confirmed(row)
    });
  });
  scenes.sort(function (a, b) { return a.no - b.no; });

  var chains = [];
  var chainIndex = {};
  live(input.chains).forEach(function (row) {
    var id = text(row['連鎖ID']);
    if (chainIndex[id] !== undefined) {
      errors.push('連鎖ID が重なっています: ' + id);
      return;
    }
    var types = splitBackgroundList(row['類型']).map(function (word) { return word.replace(/型$/, ''); });
    types.forEach(function (word) {
      if (BACKGROUND_CHAIN_TYPES.indexOf(word) < 0) warnings.push('連鎖 ' + id + ' の類型を BHG は使いません: ' + word);
    });
    chainIndex[id] = chains.length;
    chains.push({ id: id, subject: text(row['背景史主体']), name: text(row['連鎖名']), types: types, scenes: [] });
  });

  // 確定していない AI の下書き（link_id の頭が ai: で、確認済でない行）は、選ばない限り出さない
  var exported = live(input.links).filter(function (row) {
    return input.includeDrafts || text(row.link_id).indexOf('ai:') !== 0 || confirmed(row);
  });
  exported.forEach(function (row) {
    var chainId = text(row['連鎖ID']);
    var where = '背景史 ' + text(row.link_id) + ' ';
    if (chainIndex[chainId] === undefined) {
      errors.push(where + 'の連鎖が連鎖の一覧に無い: ' + chainId);
      return;
    }
    var no = sceneNo(row['シーン'], where);
    if (no === null) return;
    if (!sceneNos[no]) errors.push(where + 'の通し番号が本編シーンに無い: ' + no);
    var categories = {};
    var subcategories = {};
    var review = [];
    BACKGROUND_ELEMENTS.forEach(function (element) {
      var columns = BACKGROUND_ELEMENT_COLUMNS[element.key];
      categories[element.key] = splitBackgroundList(row[columns.major]);
      subcategories[element.key] = splitBackgroundList(row[columns.minor]);
      backgroundReview(input.vocab, element.key, row[columns.major], row[columns.minor]).forEach(function (mark) {
        // どの要素の大にも無い語は、BHG がファイルごと取り込まないので止める。ほかは元の語のまま印を付ける
        if (mark.kind === 'unknown_major') {
          errors.push(where + 'の' + columns.label + 'の大カテゴリが語彙に無い: ' + mark.word);
        } else {
          review.push(mark);
        }
      });
    });
    var scene = {
      no: no, categories: categories, subcategories: subcategories,
      // ID は「1-1」「1+1」のような 1 つの識別子。数に直さず、元の文字のまま並べる
      background_ids: splitBackgroundList(row['背景史ID']),
      related_ids: splitBackgroundList(row['関連描写ID']),
      confirmed: confirmed(row)
    };
    // 印の無い行は review を省く（BHG は null を読めない）
    if (review.length > 0) scene.review = review;
    chains[chainIndex[chainId]].scenes.push(scene);
  });

  var stories = live(input.stories).map(function (row) {
    return {
      character: text(row['登場人物']), no: text(row['背景史シーン']), text: text(row['文章']),
      source: text(row['出典']), subject: text(row['主語']), category: text(row['中カテゴリ']),
      subcategory: text(row['小カテゴリ']), object: text(row['目的語']),
      characters: splitBackgroundList(row['シーンの登場人物']), confirmed: confirmed(row)
    };
  });

  if (errors.length > 0) return { doc: null, errors: errors, warnings: warnings };
  return {
    doc: {
      schema_version: BACKGROUND_EXPORT_SCHEMA_VERSION, exported_at: input.exportedAt, work: input.work,
      scenes: scenes, chains: chains, background_stories: stories
    },
    errors: [], warnings: warnings
  };
}
