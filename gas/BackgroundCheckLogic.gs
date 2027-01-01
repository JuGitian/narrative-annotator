/**
 * 背景史の検査の純粋関数（JUL-650 の④）。SpreadsheetApp に触れない。
 *
 * 値は直さず、見つけた所を一覧にするだけ（表記の揺れは候補を添え、人が選ぶ）。消した行は見ない。
 */

// 検査の一覧のシート（_bg_check_<作品>）の見出し。実行のたびに作り直し、頒布では配らない
var BACKGROUND_CHECK_HEADERS = ['シート', 'ID', '項目', '値', '問題', '候補', '重さ'];

// 語彙の印の種類ごとの、検査の一覧の問題と重さ（語彙外は要確認、親の大の無い小は注意）
var BACKGROUND_REVIEW_PROBLEMS = {
  unknown_major: { problem: '語彙に無い大カテゴリ', level: '要確認' },
  other_element: { problem: '別の要素の語', level: '要確認' },
  unknown_minor: { problem: '語彙に無い小カテゴリ', level: '要確認' },
  missing_parent: { problem: '親の大カテゴリが大の欄に無い小カテゴリ', level: '注意' }
};

// 4 要素の大・小の列の名前（シートの見出し）。key は BACKGROUND_ELEMENTS の key
var BACKGROUND_ELEMENT_COLUMNS = {
  content: { major: '物語内容大', minor: '物語内容小', label: '物語内容' },
  method: { major: '描写手法大', minor: '描写手法小', label: '描写手法' },
  function: { major: '機能大', minor: '機能小', label: '機能' },
  acceptance: { major: '受容大', minor: '受容小', label: '受容過程' }
};

/**
 * 背景史の 1 作品分を検査する。
 *
 * @param {{vocab: Object, story: {mids: Array<string>, subs: Array<string>},
 *     links: Array<Object>, chains: Array<Object>, stories: Array<Object>, scenes: Array<Object>}} input
 *     行は見出しの名前をキーにした形。vocab は readBackgroundVocabulary の結果、story は物語の語彙
 * @return {Array<{sheet: string, id: string, item: string, value: string, problem: string,
 *     candidates: Array<string>}>} 見つけた所（シートの並びの順）
 */
function backgroundCheck(input) {
  var issues = [];
  var add = function (sheet, id, item, value, problem, candidates, level) {
    issues.push({ sheet: sheet, id: String(id || ''), item: item, value: String(value === undefined ? '' : value),
      problem: problem, candidates: candidates || [], level: level || '要確認' });
  };
  var live = function (rows) {
    return (rows || []).filter(function (row) { return String(row.deleted).toUpperCase() !== 'TRUE'; });
  };
  var text = function (value) { return String(value === undefined || value === null ? '' : value).trim(); };
  var mids = {};
  var subs = {};
  (input.story.mids || []).forEach(function (word) { mids[word] = true; });
  (input.story.subs || []).forEach(function (word) { subs[word] = true; });

  // 物語の中・小カテゴリ（書き出しと BHG のパターンに使う）
  var checkStory = function (sheet, id, row) {
    var mid = text(row['中カテゴリ']);
    var sub = text(row['小カテゴリ']);
    if (mid !== '' && !mids[mid]) add(sheet, id, '中カテゴリ', mid, '物語の語彙に無い中カテゴリ',
      backgroundCandidates(mid, input.story.mids || []));
    if (sub === '') add(sheet, id, '小カテゴリ', '', '小カテゴリが空（書き出せない）');
    else if (!subs[sub]) add(sheet, id, '小カテゴリ', sub, '物語の語彙に無い小カテゴリ',
      backgroundCandidates(sub, input.story.subs || []));
  };

  var chains = {};
  live(input.chains).forEach(function (chain) {
    chains[text(chain['連鎖ID'])] = chain;
    if (text(chain['背景史主体']) === '') add('_bg_chains', chain['連鎖ID'], '背景史主体', '', '背景史主体が空');
  });
  var scenes = {};
  var liveScenes = live(input.scenes);
  liveScenes.forEach(function (scene) {
    scenes[text(scene['全編シーン'])] = scene;
    checkStory('_bg_scenes', scene.scene_id, scene);
  });

  var seen = {};
  live(input.links).forEach(function (link) {
    var id = link.link_id;
    var signature = backgroundRowSignature_(link, 'link_id');
    if (seen[signature]) {
      add('_bg_links', id, '', '', '前の行と全列が同じ（' + seen[signature] + '）');
      return;
    }
    seen[signature] = id;

    var subject = text(link['背景史主体']);
    var chainId = text(link['連鎖ID']);
    if (subject === '') add('_bg_links', id, '背景史主体', '', '背景史主体が空');
    if (chainId !== '' && !chains[chainId]) add('_bg_links', id, '連鎖ID', chainId, '連鎖の一覧に無い連鎖');
    else if (chainId !== '' && subject !== '' && text(chains[chainId]['背景史主体']) !== subject) {
      add('_bg_links', id, '背景史主体', subject, '連鎖の一覧と背景史主体が違う');
    }

    // 本編シーンの無い作品（コマのシートで分析する作品）では、通し番号を突き合わせない
    if (liveScenes.length > 0) {
      var scene = scenes[text(link['シーン'])];
      if (!scene) add('_bg_links', id, 'シーン', link['シーン'], '本編シーンに無い通し番号');
      else if (text(scene['中カテゴリ']) !== text(link['中カテゴリ'])) {
        add('_bg_links', id, '中カテゴリ', link['中カテゴリ'], '本編シーンと中カテゴリが違う');
      }
    }
    checkStory('_bg_links', id, link);

    BACKGROUND_ELEMENTS.forEach(function (element) {
      var columns = BACKGROUND_ELEMENT_COLUMNS[element.key];
      var majors = splitBackgroundList(link[columns.major]);
      backgroundReview(input.vocab, element.key, link[columns.major], link[columns.minor]).forEach(function (mark) {
        var spec = BACKGROUND_REVIEW_PROBLEMS[mark.kind];
        // 別の要素の語は、大・小のどちらの欄に書かれていたかで項目を分ける
        var item = mark.kind === 'unknown_major' || (mark.kind === 'other_element' && majors.indexOf(mark.word) >= 0)
          ? columns.major : columns.minor;
        add('_bg_links', id, item, mark.word, spec.problem, [], spec.level);
      });
    });
  });

  live(input.stories).forEach(function (story) { checkStory('_bg_stories', story.story_id, story); });
  return issues;
}

/** 行の値を、鍵と確認済・備考を除いてつないだもの（全列が同じかを見る）。 @private */
function backgroundRowSignature_(row, idName) {
  return Object.keys(row).filter(function (name) {
    return name !== idName && name !== '確認済' && name !== '備考';
  }).sort().map(function (name) { return name + '=' + String(row[name]); }).join('\u0000');
}

/**
 * 語彙から、似た語を近い順に 3 つまで返す（表記の揺れの候補。置き換えは人が選ぶ）。
 * 1 文字ずつの重なり（Dice 係数）で測り、0.25 以上のものだけ。日本語の語は短く、1 字違い
 * （再開と再会）や助詞の有無（目標提示と目標の提示）が多いので、2 文字ずつでは拾えない。
 * @param {string} word 語彙に無い語
 * @param {Array<string>} words 語彙
 * @return {Array<string>} 候補
 */
function backgroundCandidates(word, words) {
  var a = String(word).split('');
  return words.map(function (candidate, index) {
    var rest = String(candidate).split('');
    var size = rest.length;
    var hit = 0;
    a.forEach(function (ch) {
      var at = rest.indexOf(ch);
      if (at >= 0) { hit += 1; rest.splice(at, 1); }
    });
    return { word: candidate, index: index, score: 2 * hit / (a.length + size) };
  }).filter(function (item) { return item.score >= 0.25 && item.word !== word; })
    .sort(function (x, y) { return y.score - x.score || x.index - y.index; })
    .slice(0, 3)
    .map(function (item) { return item.word; });
}
