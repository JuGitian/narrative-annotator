/**
 * 背景史の語彙と検査の純粋関数（JUL-650）。SpreadsheetApp に触れない。
 *
 * 語彙（_background_categories）は作品をまたいで 1 つ。1 行 =（要素・大・小・説明・典型例・境界例）。
 * 小が空の行は、大そのものの説明の行。語の中身は研究室の資産なのでリポジトリに入れない。
 */

var BACKGROUND_CATEGORIES_SHEET_NAME = '_background_categories';
var BACKGROUND_CATEGORY_HEADERS = ['要素', '大カテゴリ', '小カテゴリ', '説明', '典型例', '境界例'];

// 作品ごとの分析のシート（WORK_SHEET_KINDS に入れ、解決層で引く）。どれも分析データなので頒布では配らない。
// 行の鍵（*_id）は取り込みで付け、何度流しても重ならないようにする（1 つのシーンに複数の主体・背景史が付くので、
// panels に列を足さず、通し番号（シーン・全編シーン）で結ぶ）
var BACKGROUND_SHEET_KINDS = ['_bg_links', '_bg_chains', '_bg_stories', '_bg_scenes'];
var BACKGROUND_SHEET_HEADERS = {
  // 背景史: 1 行 = 主体 × 連鎖 × シーン。4 要素の大・小はどれも「,」区切りで複数可
  _bg_links: ['連鎖ID', '背景史主体', '連鎖名', 'シーン', '背景史ID', '関連描写ID', '追加ID',
    '中カテゴリ', '小カテゴリ', '物語内容大', '物語内容小', '描写手法大', '描写手法小',
    '機能大', '機能小', '受容大', '受容小', '描写の文章', '確認済', '備考', 'link_id', 'deleted', '作品'],
  // 連鎖の一覧。類型は「,」区切りで複数可（空もある）
  _bg_chains: ['連鎖ID', '背景史主体', '連鎖名', '類型', '備考', 'deleted', '作品'],
  // 背景史の物語（時系列順）。第二分析の値は、採用を決めずに残す
  _bg_stories: ['登場人物', '背景史シーン', '文章', '出典', '主語', '中カテゴリ', '小カテゴリ', '目的語',
    'シーンの登場人物', '備考', '第二分析の値', '確認済', 'story_id', 'deleted', '作品'],
  // 本編シーン（コマの画像が無い作品）。全編シーンが作品の中の通し番号
  _bg_scenes: ['巻数', 'タイトル', 'シーン', '全編シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語',
    '備考', '確認済', 'scene_id', 'deleted', '作品']
};

// 4 要素。key は BHG への書き出しの名前（categories.content など）と同じ
var BACKGROUND_ELEMENTS = [
  { key: 'content', label: '物語内容' },
  { key: 'method', label: '描写手法' },
  { key: 'function', label: '機能' },
  { key: 'acceptance', label: '受容過程' }
];

/**
 * 語彙のシートの行を読む。
 *
 * @param {Array<string>} headers 見出し（名前で列を探す）
 * @param {Array<Array<*>>} rows データ行
 * @return {{elements: Object<string, {majors: Array<string>, minors: Object<string, Array<string>>,
 *     notes: Object<string, Object>, minorNotes: Object<string, Object>}>,
 *     errors: Array<{row: number, reason: string}>}} 要素ごとの語彙と、読めなかった行（row はシートの行番号）
 * @throws {Error} 要素か大カテゴリの列が無いとき
 */
function readBackgroundVocabulary(headers, rows) {
  var index = {};
  BACKGROUND_CATEGORY_HEADERS.forEach(function (header) { index[header] = headers.indexOf(header); });
  ['要素', '大カテゴリ'].forEach(function (header) {
    if (index[header] < 0) throw new Error('背景史の語彙に「' + header + '」の列がありません');
  });
  var cell = function (row, header) {
    return index[header] < 0 ? '' : String(row[index[header]] === undefined || row[index[header]] === null
      ? '' : row[index[header]]).trim();
  };
  var byLabel = {};
  var elements = {};
  BACKGROUND_ELEMENTS.forEach(function (element) {
    byLabel[element.label] = element.key;
    elements[element.key] = { majors: [], minors: {}, notes: {}, minorNotes: {} };
  });

  var errors = [];
  var seen = {};
  rows.forEach(function (row, i) {
    var sheetRow = i + 2;
    var label = cell(row, '要素');
    var major = cell(row, '大カテゴリ');
    var minor = cell(row, '小カテゴリ');
    if (label === '' && major === '' && minor === '') return;
    var key = byLabel[label];
    if (!key) {
      errors.push({ row: sheetRow, reason: '要素は ' + BACKGROUND_ELEMENTS.map(function (e) {
        return e.label; }).join('・') + ' のどれかにしてください: ' + label });
      return;
    }
    if (major === '') {
      errors.push({ row: sheetRow, reason: '大カテゴリが空です' });
      return;
    }
    var id = key + '\u0000' + major + '\u0000' + minor;
    if (bgHas_(seen, id)) {
      errors.push({ row: sheetRow, reason: '前の行と重なりがあります（' + seen[id] + ' 行目）' });
      return;
    }
    seen[id] = sheetRow;

    var vocab = elements[key];
    if (!bgHas_(vocab.minors, major)) {
      vocab.majors.push(major);
      vocab.minors[major] = [];
    }
    var note = {
      description: cell(row, '説明'), typical: cell(row, '典型例'), boundary: cell(row, '境界例')
    };
    if (minor === '') {
      vocab.notes[major] = note;
    } else {
      vocab.minors[major].push(minor);
      vocab.minorNotes[minor] = note;
    }
  });
  return { elements: elements, errors: errors };
}

/**
 * 選んだ大の下の小を、大の並び（語彙の順）でつないで返す。
 * @param {Object} vocab readBackgroundVocabulary の結果
 * @param {string} key 要素（content など）
 * @param {Array<string>} majors 選んだ大
 * @return {Array<string>} 小の候補
 */
function backgroundMinorChoices(vocab, key, majors) {
  var element = vocab.elements[key];
  if (!element) return [];
  var chosen = {};
  majors.forEach(function (major) { chosen[major] = true; });
  var result = [];
  element.majors.forEach(function (major) {
    if (bgHas_(chosen, major)) result = result.concat(element.minors[major]);
  });
  return result;
}

/**
 * 「,」か「、」で区切った値を分ける（前後の空白と重なりを除く）。
 * @param {*} text セルの値
 * @return {Array<string>} 値の並び
 */
function splitBackgroundList(text) {
  var seen = {};
  return String(text === undefined || text === null ? '' : text).split(/[,、]/)
    .map(function (part) { return part.trim(); })
    .filter(function (part) {
      if (part === '' || bgHas_(seen, part)) return false;
      seen[part] = true;
      return true;
    });
}

/**
 * 1 つの要素の大・小の値を、語彙と突き合わせる。
 * @param {Object} vocab readBackgroundVocabulary の結果
 * @param {string} key 要素（content など）
 * @param {*} majorsText 大の値（「,」区切り）
 * @param {*} minorsText 小の値（「,」区切り）
 * @return {{majors: Array<string>, minors: Array<string>, misplaced: Array<string>}}
 *     語彙に無い大、語彙（この要素）に無い小、選んだ大の下に無い小
 */
function backgroundOutOfVocabulary(vocab, key, majorsText, minorsText) {
  var element = vocab.elements[key];
  var majors = splitBackgroundList(majorsText);
  var minors = splitBackgroundList(minorsText);
  var known = {};
  element.majors.forEach(function (major) {
    element.minors[major].forEach(function (minor) { known[minor] = true; });
  });
  var allowed = {};
  backgroundMinorChoices(vocab, key, majors).forEach(function (minor) { allowed[minor] = true; });
  return {
    majors: majors.filter(function (major) { return !bgHas_(element.minors, major); }),
    minors: minors.filter(function (minor) { return !bgHas_(known, minor); }),
    misplaced: minors.filter(function (minor) { return bgHas_(known, minor) && !bgHas_(allowed, minor); })
  };
}

/**
 * 1 つの要素の大・小の値に付ける語彙の印（書き出しの review と、検査の一覧で使う）。
 *
 * 従来データの語は、直すと Java の入力との一致が崩れるので、元の語のまま印を付ける（全体 PMO と BHG と決めた扱い）。
 * - unknown_major: 大の欄の語が、どの要素の大にも無い（BHG はファイルごと取り込まないので、書き出しを止める）
 * - other_element: 語彙にある語だが、別の要素の欄に書かれている（大・小のどちらの欄でも）
 * - unknown_minor: 小の欄の語が、どの要素の小にも無い（大の語や、中カテゴリの名前が小の欄にある場合を含む）
 * - missing_parent: この要素の小だが、その親の大が大の欄に無い（word は小の語）
 *
 * @param {Object} vocab readBackgroundVocabulary の結果
 * @param {string} key 要素（content など）
 * @param {*} majorsText 大の値（「,」区切り）
 * @param {*} minorsText 小の値（「,」区切り）
 * @return {Array<{element: string, word: string, kind: string}>} 印（大の欄、小の欄の順。欄の中は書かれた順）
 */
function backgroundReview(vocab, key, majorsText, minorsText) {
  var majors = splitBackgroundList(majorsText);
  var element = vocab.elements[key];
  // 同じ小が複数の大の下にあることがあるので、親は並びで持つ
  var parentsOf = {};
  element.majors.forEach(function (major) {
    element.minors[major].forEach(function (minor) {
      if (!bgHas_(parentsOf, minor)) parentsOf[minor] = [];
      parentsOf[minor].push(major);
    });
  });
  var inOther = function (word, isMinor) {
    return BACKGROUND_ELEMENTS.some(function (other) {
      if (other.key === key) return false;
      var vocabOf = vocab.elements[other.key];
      if (!isMinor) return bgHas_(vocabOf.minors, word);
      return vocabOf.majors.some(function (major) { return vocabOf.minors[major].indexOf(word) >= 0; });
    });
  };
  var marks = [];
  majors.forEach(function (word) {
    if (bgHas_(element.minors, word)) return;
    marks.push({ element: key, word: word, kind: inOther(word, false) ? 'other_element' : 'unknown_major' });
  });
  splitBackgroundList(minorsText).forEach(function (word) {
    if (bgHas_(parentsOf, word)) {
      var chosen = parentsOf[word].some(function (parent) { return majors.indexOf(parent) >= 0; });
      if (!chosen) marks.push({ element: key, word: word, kind: 'missing_parent' });
      return;
    }
    marks.push({ element: key, word: word, kind: inOther(word, true) ? 'other_element' : 'unknown_minor' });
  });
  return marks;
}

/**
 * 語が辞書の自分の項目にあるか（constructor などの、継承した名前を取り違えない）。
 * @private
 */
function bgHas_(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// 背景史の大カテゴリの数。BHG の語彙（31 語）と同じにする。語そのものは研究室の資産なのでリポジトリに書かず、数だけで確かめる
var BACKGROUND_MAJOR_COUNT = 31;

/**
 * 語彙の大カテゴリ（要素をまたいで重なりを除く）。
 * @param {Object} vocab readBackgroundVocabulary の結果
 * @return {Array<string>} 大カテゴリ
 */
function backgroundVocabularyMajors(vocab) {
  var seen = {};
  var result = [];
  BACKGROUND_ELEMENTS.forEach(function (element) {
    vocab.elements[element.key].majors.forEach(function (major) {
      if (bgHas_(seen, major)) return;
      seen[major] = true;
      result.push(major);
    });
  });
  return result;
}

/**
 * 語彙のシートが書き出しに使える形かを確かめる（大カテゴリの数が BHG と同じか）。
 * @param {Object} vocab readBackgroundVocabulary の結果
 * @param {number} expected 大カテゴリの数
 * @return {Array<string>} 問題（無ければ空）
 */
function backgroundVocabularyProblems(vocab, expected) {
  var count = backgroundVocabularyMajors(vocab).length;
  if (count === expected) return [];
  return ['語彙のシートの大カテゴリが ' + count + ' 語あります。BHG と同じ ' + expected + ' 語にしてください' +
    '（BHG は、31 語に無い大カテゴリのあるファイルを取り込みません）'];
}

/**
 * 背景史のシートの見出しが、想定の並びかを確かめる（ツールは列の位置で読み書きするため）。
 * 右に足した列は許す。
 * @param {string} kind シートの種類（_bg_links など）
 * @param {Array<*>} headers シートの 1 行目
 * @return {string} 問題（無ければ空の文字）
 */
function backgroundHeaderProblem(kind, headers) {
  var expected = BACKGROUND_SHEET_HEADERS[kind];
  var actual = headers.map(function (header) { return String(header === undefined || header === null ? '' : header).trim(); });
  if (actual.length < expected.length) {
    return '見出しの列が足りません（' + expected.length + ' 列のはずが ' + actual.length + ' 列）';
  }
  for (var i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      return '見出しの ' + (i + 1) + ' 列目が「' + actual[i] + '」です（「' + expected[i] + '」のはず）';
    }
  }
  return '';
}
