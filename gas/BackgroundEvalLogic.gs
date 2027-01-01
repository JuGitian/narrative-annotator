/**
 * 背景史の AI 下書きの精度を数える（JUL-650。純粋関数）。
 *
 * 答え（人の行）は backgroundAiTruth の形、AI の答えは シーンの番号 → {none, links} の形で受け取る。
 * - A の形: 当たる・当たらない（無し）の見分けと、当たるシーンの 4 要素の大・小の一致を数える。
 *   無しと答えた当たるシーンも、要素の外れに数える
 * - B の形: 当たると答えたシーンの 4 要素だけを数える（人が書いた描写の文章があるときの目安）
 * 要素は、1 つのシーンの連鎖の行を合わせた大・小の集まりで比べる。人の値が空の要素は数えない。
 */

var BACKGROUND_EVAL_ELEMENTS = ['content', 'method', 'function', 'acceptance'];

/** 割合（小数 3 桁）。分母が 0 なら 0。 @private */
function bgEvalRate_(part, whole) {
  return whole > 0 ? Math.round(part / whole * 1000) / 1000 : 0;
}

/** 連鎖の行の、1 つの要素の大か小を合わせた集まり（並べた文字）。 @private */
function bgEvalSet_(links, key, side) {
  var seen = {};
  (links || []).forEach(function (link) {
    ((link[key] || {})[side] || []).forEach(function (word) { seen[word] = true; });
  });
  return Object.keys(seen).sort();
}

/**
 * 精度を数える。
 * @param {Object<string, Array<Object>>} truth シーンの番号 → 人の連鎖の行（backgroundAiTruth）
 * @param {Object<string, {none: ?boolean, links: Array<Object>}>} predicted シーンの番号 → AI の答え
 *     （none が null のシーンは、答えが無かったものとして数えない）
 * @param {Array<number>} nos 数えるシーンの番号
 * @param {string} mode 'A' か 'B'
 * @return {{scenes: number, answered: number, detect: (Object|undefined),
 *     elements: Object<string, {major: Object, minor: Object}>}} 件数・無しの見分け（A だけ）・要素ごとの一致
 */
function backgroundEvalScore(truth, predicted, nos, mode) {
  var detect = { tp: 0, fp: 0, fn: 0, tn: 0 };
  var elements = {};
  BACKGROUND_EVAL_ELEMENTS.forEach(function (key) {
    elements[key] = { major: { compared: 0, exact: 0 }, minor: { compared: 0, exact: 0 } };
  });
  var answered = 0;
  nos.forEach(function (no) {
    var answer = predicted[String(no)];
    if (!answer || answer.none === null || answer.none === undefined) return;
    answered += 1;
    var human = bgHas_(truth, String(no)) ? truth[String(no)] : [];
    var saysLinked = answer.none === false && (answer.links || []).length > 0;
    var isLinked = human.length > 0;
    if (isLinked && saysLinked) detect.tp += 1;
    else if (!isLinked && saysLinked) detect.fp += 1;
    else if (isLinked && !saysLinked) detect.fn += 1;
    else detect.tn += 1;
    if (!isLinked) return;
    if (mode === 'B' && !saysLinked) return;
    BACKGROUND_EVAL_ELEMENTS.forEach(function (key) {
      ['majors', 'minors'].forEach(function (side) {
        var expected = bgEvalSet_(human, key, side);
        if (expected.length === 0) return;
        var bucket = elements[key][side === 'majors' ? 'major' : 'minor'];
        bucket.compared += 1;
        if (bgEvalSet_(saysLinked ? answer.links : [], key, side).join('\u0000') === expected.join('\u0000')) {
          bucket.exact += 1;
        }
      });
    });
  });
  BACKGROUND_EVAL_ELEMENTS.forEach(function (key) {
    ['major', 'minor'].forEach(function (side) {
      var bucket = elements[key][side];
      bucket.rate = bgEvalRate_(bucket.exact, bucket.compared);
    });
  });
  var score = { scenes: nos.length, answered: answered, elements: elements };
  if (mode !== 'B') {
    score.detect = {
      tp: detect.tp, fp: detect.fp, fn: detect.fn, tn: detect.tn,
      accuracy: bgEvalRate_(detect.tp + detect.tn, answered),
      precision: bgEvalRate_(detect.tp, detect.tp + detect.fp),
      recall: bgEvalRate_(detect.tp, detect.tp + detect.fn)
    };
  }
  return score;
}

/** 数えた語のうち最も多い語（同じ数なら文字の順で先）。無ければ空の並び。 @private */
function bgEvalMostFrequent_(counts) {
  var words = Object.keys(counts).sort();
  if (words.length === 0) return [];
  var best = words[0];
  words.forEach(function (word) { if (counts[word] > counts[best]) best = word; });
  return [best];
}

/**
 * 基準線の答え。AI がこれを上回るかで判断する。
 * - allNone: すべてのシーンを「当たらない」と答える
 * - mostFrequent: すべてのシーンを「当たる」とし、要素ごとに見本で最も多い大・小だけを答える
 * @param {Object<string, Array<Object>>} exampleTruth 見本の作品の人の行（backgroundAiTruth）
 * @param {Array<number>} nos 答えるシーンの番号
 * @return {{allNone: Object, mostFrequent: Object}} シーンの番号 → 答え
 */
function backgroundEvalBaselines(exampleTruth, nos) {
  var link = { chain: '', subject: '' };
  BACKGROUND_EVAL_ELEMENTS.forEach(function (key) {
    var majors = {};
    var minors = {};
    Object.keys(exampleTruth).forEach(function (no) {
      exampleTruth[no].forEach(function (item) {
        ((item[key] || {}).majors || []).forEach(function (word) { majors[word] = (majors[word] || 0) + 1; });
        ((item[key] || {}).minors || []).forEach(function (word) { minors[word] = (minors[word] || 0) + 1; });
      });
    });
    link[key] = { majors: bgEvalMostFrequent_(majors), minors: bgEvalMostFrequent_(minors) };
  });
  var allNone = {};
  var mostFrequent = {};
  nos.forEach(function (no) {
    allNone[String(no)] = { none: true, links: [] };
    mostFrequent[String(no)] = { none: false, links: [link] };
  });
  return { allNone: allNone, mostFrequent: mostFrequent };
}

/**
 * 物語の文章がある人物が主語のシーンの番号（「無し」の見分けを、手がかりのあるシーンに絞って数えるため）。
 * @param {Array<{no: number, subject: string}>} scenes シーン
 * @param {Array<{character: string}>} stories 人物の背景史の物語（backgroundAiStories）
 * @return {Array<number>} シーンの番号
 */
function backgroundEvalStoryScenes(scenes, stories) {
  var characters = {};
  stories.forEach(function (story) { characters[String(story.character).trim()] = true; });
  return scenes.filter(function (scene) {
    return String(scene.subject || '').split(/[&,、]/).some(function (name) {
      return name.trim() !== '' && bgHas_(characters, name.trim());
    });
  }).map(function (scene) { return scene.no; });
}
