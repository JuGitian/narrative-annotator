/**
 * 小説の分析の費用の見込みの純粋関数（docs/NOVEL_DESIGN.md §4）。
 *
 * 見込みは、送る字数・段落の数・話者のある段落の数から出す。係数は 12/25 の実績
 * （ゴーシュ 6.80 円・ランプ 4.87 円）を下回らないように決めた、やや多めの値。
 *
 * 単価の表・出力の倍率・円の換算・上限は、漫画の分析（AnnotateCostLogic.gs）でも使う。
 */

// 単価（ドル / 100 万トークン）。api/annotator/vertex.py の KNOWN_MODELS と同じにする
// （api/tests/test_novel_cost.py が食い違いを見つける）。JSON の形で書く
var NOVEL_MODEL_PRICES = {
  "gemini-3.5-flash-lite": {"input": 0.30, "output": 2.50, "changes": []},
  "gemini-3.1-flash-lite": {"input": 0.25, "output": 1.50, "changes": []},
  "gemini-3.8-flash": {"input": 0.75, "output": 3.75,
    "changes": [{"from": "2027-01-01", "input": 1.50, "output": 7.50}]},
  "gemini-3.5-flash": {"input": 1.50, "output": 9.00, "changes": []},
  "gemini-3.1-pro-preview": {"input": 2.00, "output": 12.00, "changes": []},
  "gemini-4-hydrogen": {"input": 1.50, "output": 7.50, "changes": []},
  "gemini-helium": {"input": 1.50, "output": 7.50, "changes": []}
};

// 作品のモデルが空のときに API が使うモデル（api/annotator/models.py の FALLBACK_MODEL）
var NOVEL_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

// 円の換算。docs の費用の記録と同じ
var NOVEL_YEN_PER_USD = 160;

// 上限の既定（円）。文庫 1 冊（10 万字で約 40〜70 円）は通り、数冊をまとめて流すと止まる
var NOVEL_COST_LIMIT_DEFAULT_YEN = 100;

// 入力: 1 回ごとに決まって送る分（指示・カテゴリの体系・出力の型・名簿）と、本文 1 字あたり
var NOVEL_INPUT_TOKENS_PER_CALL = 6500;
var NOVEL_INPUT_TOKENS_PER_CHAR = 1;
// 出力: シーン（約 1,000 字に 1 つ）・段落・話者のある段落の 1 つあたり
var NOVEL_CHARS_PER_SCENE = 1000;
var NOVEL_OUTPUT_TOKENS_PER_SCENE = 400;
var NOVEL_OUTPUT_TOKENS_PER_PARAGRAPH = 38;
var NOVEL_OUTPUT_TOKENS_PER_SPEECH = 25;

// 出力の倍率。flash-lite 以外は考える分の出力があり、走れメロスの実績で 3.8-flash の出力は
// flash-lite の 2.0 倍だった（docs/NOVEL_DESIGN.md §4）。測っていないモデルは、少なく見込んで
// 上限を超えるよりは早めに止まる方がよいので、3.8-flash と同じ 2.1 倍にする
var NOVEL_OUTPUT_FACTORS = { 'gemini-3.5-flash-lite': 1 };
var NOVEL_OUTPUT_FACTOR_DEFAULT = 2.1;

/**
 * モデルの出力のトークン数の倍率（flash-lite を 1 とする）。
 * @param {string} model モデル。空なら既定のモデル
 * @return {number} 倍率
 */
function novelOutputFactor(model) {
  var name = String(model || '').trim() || NOVEL_DEFAULT_MODEL;
  return Object.prototype.hasOwnProperty.call(NOVEL_OUTPUT_FACTORS, name)
    ? NOVEL_OUTPUT_FACTORS[name] : NOVEL_OUTPUT_FACTOR_DEFAULT;
}

/**
 * その日のモデルの単価を返す。
 * @param {string} model モデル。空なら既定のモデル
 * @param {string} day 日付（YYYY-MM-DD）
 * @return {?{input: number, output: number}} 単価。知らないモデルなら null
 */
function novelModelPrice(model, day) {
  var name = String(model || '').trim() || NOVEL_DEFAULT_MODEL;
  if (!Object.prototype.hasOwnProperty.call(NOVEL_MODEL_PRICES, name)) return null;
  var info = NOVEL_MODEL_PRICES[name];
  return info.changes.reduce(function (price, change) {
    return day >= change.from ? { input: change.input, output: change.output } : price;
  }, { input: info.input, output: info.output });
}

/** 送る段落の本文の字数。 */
function textChunkChars(chunk) {
  return chunk.paragraphs.reduce(function (sum, paragraph) {
    return sum + String(paragraph.text || '').length;
  }, 0);
}

/**
 * 1 回の分析の費用の見込み（円）。
 * @param {{paragraphs: Array<{text: string, kind: string}>}} chunk 送る段落（nextTextChunk の結果）
 * @param {string} model モデル。空・知らない名前なら既定のモデルの単価
 * @param {string} day 日付（YYYY-MM-DD）
 * @return {number} 円
 */
function estimateTextChunkYen(chunk, model, day) {
  var price = novelModelPrice(model, day) || novelModelPrice('', day);
  var chars = textChunkChars(chunk);
  var speeches = chunk.paragraphs.filter(function (paragraph) {
    return paragraph.kind && paragraph.kind !== '地の文';
  }).length;
  var input = NOVEL_INPUT_TOKENS_PER_CALL + chars * NOVEL_INPUT_TOKENS_PER_CHAR;
  var output = (Math.ceil(chars / NOVEL_CHARS_PER_SCENE) * NOVEL_OUTPUT_TOKENS_PER_SCENE +
    chunk.paragraphs.length * NOVEL_OUTPUT_TOKENS_PER_PARAGRAPH +
    speeches * NOVEL_OUTPUT_TOKENS_PER_SPEECH) * novelOutputFactor(model);
  return (input * price.input + output * price.output) / 1e6 * NOVEL_YEN_PER_USD;
}

/**
 * 残りの段落を、実際に送るのと同じ分け方で分ける。
 * @param {Array<Object>} volumes nextTextChunk と同じ
 * @param {Object<string, Object>} state nextTextChunk と同じ（書き換えない）
 * @param {number} maxChars 1 回に送る字数の目安
 * @return {Array<Object>} 送る分の一覧
 */
function remainingTextChunks(volumes, state, maxChars) {
  var rest = {};
  Object.keys(state).forEach(function (id) { rest[id] = state[id]; });
  var chunks = [];
  for (;;) {
    var chunk = nextTextChunk(volumes, rest, maxChars);
    if (!chunk) return chunks;
    chunks.push(chunk);
    chunk.paragraphs.forEach(function (paragraph) {
      rest[paragraph.paragraph_id] = { scene: 1, deleted: false };
    });
  }
}

/**
 * スクリプト プロパティの上限（円）を読む。空・数でない・負なら既定の値。
 * @param {?string} text NOVEL_COST_LIMIT_YEN の値
 * @return {number} 上限（円）。0 なら始めない
 */
function novelCostLimitYen(text) {
  var value = String(text === null || text === undefined ? '' : text).trim();
  var yen = Number(value);
  return value === '' || !isFinite(yen) || yen < 0 ? NOVEL_COST_LIMIT_DEFAULT_YEN : yen;
}

// 分析にかかる時間（秒 / 字）。12/25 の実測（1 万字で約 25〜40 秒）の多い方
var NOVEL_SECONDS_PER_CHAR = 0.004;
// 1 回の実行で分析を続ける時間（秒）。Novel.gs の TEXT_ANNOTATE_DEADLINE_MS と同じ
var NOVEL_RUN_SECONDS = 270;

/**
 * 分析にかかる時間の見込みを、画面に出す文にする。
 * @param {number} chars 送る字数
 * @return {string} 「時間の見込み 約 40 秒」など。1 回の実行で終わらなければ、一時停止のことも書く
 */
function estimateTextTimeText(chars) {
  var seconds = Math.max(10, Math.ceil(chars * NOVEL_SECONDS_PER_CHAR / 10) * 10);
  var text = '時間の見込み ' + (seconds < 60 ? '約 ' + seconds + ' 秒' : '約 ' + Math.ceil(seconds / 60) + ' 分');
  if (seconds > NOVEL_RUN_SECONDS) {
    text += '（約 4 分半ごとに一時停止します。そのたびに同じメニューをもう一度選ぶと続きから進みます）';
  }
  return text;
}


// 文字起こし（画像・文字の層の無い PDF）の 1 ページあたりの費用（円）。既定のモデルでの実績
// （12/25、走れメロスなど。docs/novel-quality-1225.md）。API は文字起こしの使用量を返さないので、見込みで数える
var NOVEL_TRANSCRIBE_YEN_PER_PAGE = 0.28;

/**
 * 文字起こしの費用の見込み（円）。既定のモデルの実績を、単価の比で直す。
 * 入力と出力の比率は測っていないので、入力・出力（考える分の倍率つき）の比の大きいほうを使い、少なく見込まない。
 * @param {number} pages ページ数
 * @param {string} model モデル。空なら既定のモデル
 * @param {string} day 'YYYY-MM-DD'
 * @return {?number} 見込み（円）。単価の分からないモデルなら null
 */
function estimateTranscriptionYen(pages, model, day) {
  var price = novelModelPrice(model, day);
  if (!price) return null;
  var base = novelModelPrice(NOVEL_DEFAULT_MODEL, day);
  var ratio = Math.max(price.input / base.input, price.output / base.output * novelOutputFactor(model));
  return pages * NOVEL_TRANSCRIBE_YEN_PER_PAGE * ratio;
}

/**
 * 取り込みの 1 回分（画像 1 枚、または PDF の範囲）のページ数。
 * 範囲の分からない PDF（最初の 1 回）は、1 回で送る上限のページ数とする。
 * @param {{filename: string, page_range: (Array<number>|undefined)}} unit 取り込みの 1 回分
 * @return {number} ページ数
 */
function transcriptionUnitPages(unit) {
  if (unit.page_range) return unit.page_range[1] - unit.page_range[0] + 1;
  return novelSourceKind(unit.filename) === 'pdf' ? PDF_PAGES_PER_CALL : 1;
}
