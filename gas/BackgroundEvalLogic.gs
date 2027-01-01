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

/**
 * 当てるシーンを、番号の順に等間隔で count 個選ぶ（少なければ全部）。費用の枠に収めるため。
 * @param {Array<number>} nos シーンの番号
 * @param {number} count 選ぶ数
 * @return {Array<number>} 選んだ番号（番号の順）
 */
function backgroundEvalSample(nos, count) {
  var sorted = nos.slice().sort(function (a, b) { return a - b; });
  if (sorted.length <= count) return sorted;
  var picked = [];
  for (var i = 0; i < count; i++) picked.push(sorted[Math.floor(i * sorted.length / count + 0.5)]);
  return picked;
}

/**
 * 合計の数を作品に分ける（余りは前の作品から 1 つずつ）。当てるシーンの数を、作品ごとではなく合計で決めるため。
 * @param {number} total 合計
 * @param {number} works 作品の数
 * @return {Array<number>} 作品ごとの数
 */
function backgroundEvalShares(total, works) {
  var shares = [];
  for (var i = 0; i < works; i++) shares.push(Math.floor(total / works) + (i < total % works ? 1 : 0));
  return shares;
}

/** 割合を % の文字にする。 @private */
function bgEvalPercent_(rate) {
  return Math.round(rate * 100) + '%';
}

/** 要素ごとの大・小の一致（比べた件数のある物だけ）。 @private */
function bgEvalElementLines_(score) {
  var labels = { content: '物語内容', method: '描写手法', 'function': '機能', acceptance: '受容過程' };
  var lines = [];
  BACKGROUND_EVAL_ELEMENTS.forEach(function (key) {
    [['major', '大'], ['minor', '小']].forEach(function (side) {
      var bucket = score.elements[key][side[0]];
      if (bucket.compared === 0) return;
      lines.push('  ' + labels[key] + ' ' + side[1] + ' ' + bgEvalPercent_(bucket.rate) + '（' + bucket.compared + ' 件）');
    });
  });
  return lines;
}

/**
 * 精度の報告の文。A（無しの見分けを含む）を先に件数つきで出し、基準線と並べる。B は A の後に添える。
 * @param {{examples: Array<string>, tests: Array<string>, hasSummary: boolean, spent: number, a: Object,
 *     story: Object, b: Object, allNone: Object, mostFrequent: Object}} report backgroundEvalScore の結果など
 * @return {string} 報告
 */
function backgroundEvalReportText(report) {
  var detect = function (score) {
    return '当たる・当たらないの一致 ' + bgEvalPercent_(score.detect.accuracy) + '（' + score.answered + ' シーン）';
  };
  var lines = ['見本: ' + report.examples.join('、') + ' ／ 答え合わせ: ' + report.tests.join('、'), ''];
  lines.push('A（無しの見分けを含む）');
  lines.push('  ' + detect(report.a) + '・適合率 ' + bgEvalPercent_(report.a.detect.precision) +
    '・再現率 ' + bgEvalPercent_(report.a.detect.recall));
  lines.push('  基準線: すべて無し ' + bgEvalPercent_(report.allNone.detect.accuracy) +
    ' ／ 最も多い語だけ ' + bgEvalPercent_(report.mostFrequent.detect.accuracy));
  lines = lines.concat(bgEvalElementLines_(report.a));
  var frequent = bgEvalElementLines_(report.mostFrequent);
  if (frequent.length > 0) lines.push('  基準線（最も多い語だけ）の要素:', frequent.map(function (l) { return '  ' + l; }).join('\n'));
  lines.push('  物語の文章がある人物のシーン: ' + detect(report.story));
  lines.push('');
  lines.push('B（4 要素だけ）: 人が当たると決めたシーンのうち、AI も当たると答えたもの');
  lines = lines.concat(bgEvalElementLines_(report.b));
  lines.push('');
  if (!report.hasSummary) lines.push('あらすじの無い作品なので、精度は下がります。');
  lines.push('使った額: 約 ' + bgCostYen_(report.spent) + ' 円');
  return lines.join('\n');
}

/**
 * 背景史の画面に出す、AI の費用と精度の状況（2 行）。
 * 費用は今月・今日・開発と確認の額を上限と並べ、精度は A（無しの見分けを含む）を件数つきで出す。
 * @param {?Object} record 費用の記録（無ければ null）
 * @param {Object} limits 上限（backgroundCostLimits の形）
 * @param {?Object} report 精度の報告（measureBackgroundAiAccuracy が残した形。無ければ null）
 * @param {string} day 今日（YYYY-MM-DD）
 * @return {Array<string>} 費用の行と精度の行
 */
// 下書きとして勧められる目安（全体 PMO、2027-01-02）。一致が「すべて無し」の基準線を上回り、適合率・再現率が次の値以上
var BACKGROUND_AI_TARGET_PRECISION = 0.6;
var BACKGROUND_AI_TARGET_RECALL = 0.5;
var BACKGROUND_AI_LOW_ACCURACY_NOTE =
  'AI の下書きは精度が低いため、必ず人が確かめてください（確かめて保存するまで確認済にならず、書き出しにも出ません）';

/**
 * 精度の報告が、下書きとして勧められる目安に届いているか。報告が無ければ届いていない。
 * @param {?Object} report 精度の報告（BACKGROUND_AI_EVAL）
 * @return {boolean}
 */
function backgroundAiMeetsTarget(report) {
  if (!report || !report.a || !report.allNone) return false;
  var a = report.a.detect;
  return a.accuracy > report.allNone.detect.accuracy &&
    a.precision >= BACKGROUND_AI_TARGET_PRECISION && a.recall >= BACKGROUND_AI_TARGET_RECALL;
}

function backgroundAiStatusLines(record, limits, report, day) {
  var cost = record
    ? (function () {
      var ledger = backgroundCostLedger(record, day);
      return 'AI の費用: 今月 ' + bgCostYen_(ledger.monthYen) + ' / ' + limits.monthly + ' 円・今日 ' +
        ledger.dayCalls + ' / ' + limits.dailyCalls + ' 回・開発と確認 ' + bgCostYen_(ledger.evalYen) + ' / ' +
        limits.evalTotal + ' 円';
    })()
    : 'AI の費用: まだ使っていません（上限: 1 回 ' + limits.perRun + ' 円・月 ' + limits.monthly + ' 円・1 日 ' +
      limits.dailyCalls + ' 回）';
  var note = backgroundAiMeetsTarget(report) ? [] : [BACKGROUND_AI_LOW_ACCURACY_NOTE];
  if (!report || !report.a) return [cost, 'AI の精度: まだ測っていません'].concat(note);
  var a = report.a.detect;
  var accuracy = 'AI の精度（A・無しの見分けを含む）: 一致 ' + bgEvalPercent_(a.accuracy) + '（' + report.a.answered +
    ' シーン）・適合率 ' + bgEvalPercent_(a.precision) + '・再現率 ' + bgEvalPercent_(a.recall) +
    ' ／ 基準線: すべて無し ' + bgEvalPercent_(report.allNone.detect.accuracy) + '・最も多い語だけ ' +
    bgEvalPercent_(report.mostFrequent.detect.accuracy) + '（' + report.measuredAt + '）';
  return [cost, accuracy].concat(note);
}
