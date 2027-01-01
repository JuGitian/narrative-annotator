/**
 * 背景史の AI 下書きの費用の歯止め（JUL-650。純粋関数）。
 *
 * 承認者の決め（全体 PMO 経由）:
 * - 実行の前に見込み額を出し、承認者が押すまで AI を呼ばない（呼び出し側）
 * - 1 回の実行の上限は 100 円。背景史の AI の月の合計の上限は 300 円。確認で OK を押しても月の合計は
 *   0 に戻さない（月が替わったときだけ 0 から数える）
 * - 1 日 500 回の上限も同じ記録で数える。開発と精度の確認に使う額は、合計 100 円まで（戻さない）
 * - 上限はスクリプト プロパティで変えられる
 */

var BACKGROUND_AI_LIMIT_DEFAULTS = { perRun: 100, monthly: 300, dailyCalls: 500, evalTotal: 100 };

// 見込みの目安。入力は送る文字 1 字を 1 トークン、ほかに指示と出力の型の分。
// 出力は当てるシーン 1 つあたり（多くは「無し」だが、連鎖と理由を書くシーンもあるので多めに見る）
var BACKGROUND_AI_INPUT_TOKENS_PER_CALL = 1500;
var BACKGROUND_AI_OUTPUT_TOKENS_PER_TARGET = 300;

/**
 * 1 回分の費用の見込み（円）。
 * @param {number} chars 入力のトークン数の上限（backgroundAiMaxInputTokens）。古い呼び出しでは送る JSON の長さ
 * @param {number} targets 当てるシーンの数
 * @param {string} model モデル。空・知らない名前なら既定のモデルの単価
 * @param {string} day 日付（YYYY-MM-DD）
 * @return {number} 円
 */
function backgroundAiEstimateYen(chars, targets, model, day) {
  var price = novelModelPrice(model, day) || novelModelPrice('', day);
  var input = BACKGROUND_AI_INPUT_TOKENS_PER_CALL + chars;
  var output = backgroundAiMaxOutputTokens(targets, model);
  return (input * price.input + output * price.output) / 1e6 * NOVEL_YEN_PER_USD;
}

// 入力の上限の決まった分（指示の文・見出し・出力の型の枠など。送る内容のバイト数に足す）
var BACKGROUND_AI_INPUT_FIXED_TOKENS = 4000;

/**
 * 文字の UTF-8 のバイト数。トークンは 1 バイト以上なので、トークン数の上限として使う。
 * @param {string} text 文字
 * @return {number} バイト数
 */
function bgUtf8Bytes(text) {
  var bytes = 0;
  var s = String(text);
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xD800 && code <= 0xDBFF) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

/**
 * 1 回分の入力のトークン数の上限。送る内容と語彙（出力の型にも入るので、もう 1 度）の UTF-8 のバイト数に、
 * 決まった分を足す。API はこれを超える入力なら、呼ばずに断る。
 * @param {string} payloadText 送る内容の JSON
 * @param {string} vocabText 語彙の JSON
 * @return {number} トークン数
 */
function backgroundAiMaxInputTokens(payloadText, vocabText) {
  return bgUtf8Bytes(payloadText) + bgUtf8Bytes(vocabText) + BACKGROUND_AI_INPUT_FIXED_TOKENS;
}

/**
 * 1 回分の出力のトークン数の上限。見込みに使う出力の量と同じにして API に送る
 * （生成の設定の max_output_tokens。実費の出力が見込みを超えないようにする）。
 * @param {number} targets 当てるシーンの数
 * @param {string} model モデル
 * @return {number} トークン数
 */
function backgroundAiMaxOutputTokens(targets, model) {
  return Math.ceil(targets * BACKGROUND_AI_OUTPUT_TOKENS_PER_TARGET * novelOutputFactor(model));
}

/**
 * 1 回分の実績（円）。API の使用量（cost_usd）があればそれ、無ければトークン数から、
 * どちらも無ければ見込みで数える（少なく数えない）。使用量の取れない呼び出しの割合は、見込みで補う。
 * @param {?Object} usage API の usage（input_tokens・cached_tokens・output_tokens・thinking_tokens・cost_usd・
 *     calls・missing_calls）
 * @param {string} model モデル
 * @param {string} day 日付
 * @param {number} estimated その回の見込み（円）
 * @return {number} 円
 */
function backgroundAiActualYen(usage, model, day, estimated) {
  if (!usage) return estimated;
  var usd = Number(usage.cost_usd) || 0;
  var price = novelModelPrice(model, day) || novelModelPrice('', day);
  // キャッシュの分（cached_tokens）は input_tokens の内数。足さずに、入力の全部を通常の単価で数える（安い単価で少なく数えない）
  var input = Number(usage.input_tokens) || 0;
  var output = (Number(usage.output_tokens) || 0) + (Number(usage.thinking_tokens) || 0);
  if (usd <= 0 && input + output === 0) return estimated;
  // 使用量の額（ドルの小数 6 桁に丸めてある）とトークン数から出した額の、大きいほう（丸めで少なく数えない）
  var yen = Math.max(usd * NOVEL_YEN_PER_USD, (input * price.input + output * price.output) / 1e6 * NOVEL_YEN_PER_USD);
  var calls = Number(usage.calls) || 0;
  var missing = Number(usage.missing_calls) || 0;
  if (calls > 0 && missing > 0) yen += estimated * Math.min(1, missing / calls);
  return yen;
}

/**
 * 記録を、その日の形にする（月が替われば月の合計を、日が替われば回数を 0 から数える）。
 * 開発と精度の確認の合計（evalYen）と、全部の合計（totalYen）は戻さない。
 * @param {?Object} record 保存した記録
 * @param {string} day 日付（YYYY-MM-DD）
 * @return {{month: string, monthYen: number, day: string, dayCalls: number, evalYen: number, totalYen: number}} 記録
 */
function backgroundCostLedger(record, day) {
  var saved = record || {};
  var month = day.slice(0, 7);
  return {
    month: month,
    monthYen: saved.month === month ? Number(saved.monthYen) || 0 : 0,
    day: day,
    dayCalls: saved.day === day ? Number(saved.dayCalls) || 0 : 0,
    evalYen: Number(saved.evalYen) || 0,
    totalYen: Number(saved.totalYen) || 0
  };
}

/** 円の表示（小数 1 桁）。 @private */
function bgCostYen_(yen) {
  return String(Math.round(yen * 10) / 10);
}

/**
 * これから使う分が、上限の内か。
 * @param {Object} ledger backgroundCostLedger の結果
 * @param {{perRun: number, monthly: number, dailyCalls: number, evalTotal: number}} limits 上限
 * @param {{yen: number, calls: number, evaluation: boolean}} plan これから使う分（evaluation は開発・精度の確認か）
 * @return {{ok: boolean, reasons: Array<string>}} 超える理由
 */
function backgroundCostAllows(ledger, limits, plan) {
  var reasons = [];
  // 1e-6 は、小数の計算の誤差の分
  if (plan.yen > limits.perRun + 1e-6) {
    reasons.push('1 回の上限（' + limits.perRun + ' 円）を超えます（見込み ' + bgCostYen_(plan.yen) + ' 円）');
  }
  if (ledger.monthYen + plan.yen > limits.monthly + 1e-6) {
    reasons.push('この月の合計が上限（' + limits.monthly + ' 円）を超えます（' + bgCostYen_(ledger.monthYen) +
      ' 円 + ' + bgCostYen_(plan.yen) + ' 円）');
  }
  if (ledger.dayCalls + plan.calls > limits.dailyCalls) {
    reasons.push('1 日の回数が上限（' + limits.dailyCalls + ' 回）を超えます（' + ledger.dayCalls + ' 回 + ' + plan.calls + ' 回）');
  }
  if (plan.evaluation && ledger.evalYen + plan.yen > limits.evalTotal + 1e-6) {
    reasons.push('開発と精度の確認の合計が上限（' + limits.evalTotal + ' 円）を超えます（' + bgCostYen_(ledger.evalYen) +
      ' 円 + ' + bgCostYen_(plan.yen) + ' 円）');
  }
  return { ok: reasons.length === 0, reasons: reasons };
}

/**
 * 今の日。記録の日と比べて新しいほう（呼び出し側の日付が古くても、記録の期間を戻さない）。
 * @param {?Object} record 保存した記録
 * @param {string} day 呼び出し側の日付（YYYY-MM-DD）
 * @return {string} 日付
 */
function backgroundCostCurrentDay(record, day) {
  return record && record.day && String(record.day) > day ? String(record.day) : day;
}

/**
 * 使った分を足した記録。記録の期間は後ろへ戻さない（前の日・前の月の分を後から足しても、
 * 新しい日・月の合計を 0 から数え直さない）。
 * - 使った日が記録より新しければ、その日の形にしてから足す
 * - 前の月の分は、月の合計と日の回数に入れない（全部の合計と、開発・確認の合計には入れる）
 * - 同じ月の前の日の分は、月の合計に入れ、その日の回数には入れない
 * @param {?Object} ledger 記録（backgroundCostLedger の形でなくてもよい）
 * @param {{yen: number, calls: number, evaluation: boolean}} spent 使った分
 * @param {string} day 使った日（YYYY-MM-DD）
 * @return {Object} 新しい記録
 */
function backgroundCostAfter(ledger, spent, day) {
  var current = backgroundCostCurrentDay(ledger, day);
  var next = backgroundCostLedger(ledger, current);
  if (day.slice(0, 7) === next.month) next.monthYen += spent.yen;
  if (day === next.day) next.dayCalls += spent.calls;
  next.totalYen += spent.yen;
  if (spent.evaluation) next.evalYen += spent.yen;
  return next;
}

/**
 * 2 つの上限の、項目ごとの小さいほう（承認した後に設定を下げたら、下げた値で確かめる）。
 * @param {Object} approved 承認したときの上限
 * @param {Object} current 今の設定の上限
 * @return {Object} 上限
 */
function backgroundCostTighter(approved, current) {
  var limits = {};
  Object.keys(BACKGROUND_AI_LIMIT_DEFAULTS).forEach(function (key) {
    limits[key] = Math.min(Number(approved[key]), Number(current[key]));
  });
  return limits;
}

/**
 * 上限を、設定の値から読む（読めない・空の値は既定）。0 は「使わない」として認める。
 * @param {Object<string, *>} values perRun・monthly・dailyCalls・evalTotal の設定の値
 * @return {{perRun: number, monthly: number, dailyCalls: number, evalTotal: number}} 上限
 */
function backgroundCostLimits(values) {
  var limits = {};
  Object.keys(BACKGROUND_AI_LIMIT_DEFAULTS).forEach(function (key) {
    var text = String(values && values[key] !== undefined && values[key] !== null ? values[key] : '').trim();
    var number = Number(text);
    limits[key] = text !== '' && isFinite(number) && number >= 0 ? number : BACKGROUND_AI_LIMIT_DEFAULTS[key];
  });
  return limits;
}
