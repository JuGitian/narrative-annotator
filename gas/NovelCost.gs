/**
 * AI 分析の費用: 始める前の確認と、実績の積み上げ。小説と漫画で共用する
 * （計算は、小説が NovelCostLogic.gs、漫画が AnnotateCostLogic.gs）。
 */

// 上限（円）を決めるスクリプト プロパティ。名前は小説向けだが、漫画の分析にも使う
var NOVEL_COST_LIMIT_KEY = 'NOVEL_COST_LIMIT_YEN';

// 作品の元データフォルダに置く、実績の記録。
// total はその作品のすべて。since は上限と比べる分（分析が終わるか、上限で止まると 0 に戻る）
var NOVEL_COST_NAME = '分析の費用.json';

/** 上限（円）。 @private */
function readNovelCostLimit_() {
  return novelCostLimitYen(
    PropertiesService.getScriptProperties().getProperty(NOVEL_COST_LIMIT_KEY));
}

/** 単価を選ぶための今日の日付。 @private */
function novelCostDay_() {
  return new Date(Date.now()).toISOString().slice(0, 10);
}

/**
 * 小説の分析を始める前に、残りの量と費用の見込みを示して確かめる。上限を超えるなら始めない。
 * @param {GoogleAppsScript.Base.Ui} ui 画面
 * @param {Object} work works の1件
 * @param {Array<Object>} chunks 残りの送る分（remainingTextChunks の結果。1 つ以上）
 * @return {boolean} 始めてよければ true
 * @private
 */
function confirmNovelCost_(ui, work, chunks) {
  var chapters = {};
  var paragraphs = 0;
  var chars = 0;
  chunks.forEach(function (chunk) {
    chapters[JSON.stringify([chunk.volume, chunk.title])] = true;
    paragraphs += chunk.paragraphs.length;
    chars += textChunkChars(chunk);
  });
  return confirmCost_(ui, work, {
    title: 'AIで物語構造を分析（小説）',
    remaining: '残り ' + Object.keys(chapters).length + ' 章・' + paragraphs + ' 段落・約 ' +
      withThousands_(chars) + ' 字（API の呼び出し ' + chunks.length + ' 回）\n' + estimateTextTimeText(chars),
    estimate: function (model, day) {
      return chunks.reduce(function (sum, chunk) {
        return sum + estimateTextChunkYen(chunk, model, day);
      }, 0);
    },
    note: function () { return ''; },
    stopUnit: '次の章'
  });
}

/**
 * 画像・PDF の文字起こしを始める前に、ページ数と費用の見込みを示して確かめる。
 * @param {GoogleAppsScript.Base.Ui} ui 画面
 * @param {Object} work works の1件
 * @param {Array<Object>} units 残りの取り込みの単位
 * @param {boolean} pagesUnknown PDF の全ページ数がまだ分からない（最初の 1 回だけを見積もる）
 * @return {boolean} 始めてよければ true
 * @private
 */
function confirmTranscriptionCost_(ui, work, units, pagesUnknown) {
  var pages = units.reduce(function (sum, unit) { return sum + transcriptionUnitPages(unit); }, 0);
  // 画像のページの抜けは、起こしたあとでは気づきにくいので、始める前に知らせる
  var gaps = imagePageGaps(units.filter(function (unit) { return !unit.page_range; })
    .map(function (unit) { return unit.filename; }));
  var gapNote = gaps.length === 0 ? '' :
    '\n※ 画像の名前の番号の抜け: ' + gaps.slice(0, 10).join('、') + (gaps.length > 10 ? ' ほか ' + (gaps.length - 10) : '') +
    '。このまま進めると、そのページは本文に入りません。足すときは「キャンセル」で止め、フォルダに入れてから選び直してください';
  return confirmCost_(ui, work, {
    title: '小説を取り込む（AI で文字に起こす）',
    remaining: pagesUnknown
      ? '最初の ' + pages + ' ページを AI で文字に起こします。全体のページ数は、そのあとで分かるので、もう一度確かめます。\n' +
        '（文字の層があれば、AI を使わずに読むので 0 円です。横書きの PDF に多い）'
      : '残り ' + pages + ' ページを AI で文字に起こします（1 ページ約 ' + NOVEL_TRANSCRIBE_YEN_PER_PAGE + ' 円が目安）' +
        '\n※ 見開きの画像（横長）は 2 ページに分けて起こすので、1 枚で 2 ページ分かかります。見開きが多いと、見込みの倍近くになります' +
        gapNote,
    estimate: function (model, day) { return estimateTranscriptionYen(pages, model, day); },
    note: function () { return ''; },
    stopUnit: '次のページ'
  });
}

/** 文字起こしの費用の記録（openCostMeter_）。1 回分の見込みで数える。 @private */
function openTranscriptionMeter_(work) {
  return openCostMeter_(work, function (unit, model, day) {
    return estimateTranscriptionYen(transcriptionUnitPages(unit), model, day) || 0;
  }, undefined, { since: 'transcribeSince', ratio: 'transcribeRatio' });
}

/**
 * 残りの量と費用の見込みを示して確かめる（小説・漫画で共通）。
 * 単価の分からないモデルと、見込みが上限を超えるときは始めない。
 * @param {GoogleAppsScript.Base.Ui} ui 画面
 * @param {{name: string, model: string}} work 作品
 * @param {{title: string, remaining: string, estimate: function(string, string): number,
 *     note: function(string, string): string, stopUnit: string}} plan 画面の題・残りの量の文・
 *     見込み（円）・添える文・上限で送らずに止まるもの。関数はモデルと日付を受け取る
 * @return {boolean} 始めてよければ true
 * @private
 */
function confirmCost_(ui, work, plan) {
  var day = novelCostDay_();
  var model = String(work.model || '').trim();
  if (!novelModelPrice(model, day)) {
    ui.alert('モデルの単価が分かりません',
      'works の「モデル」列の「' + model + '」は、費用を見積もれないので始めません。\n' +
      '使えるモデル: ' + Object.keys(NOVEL_MODEL_PRICES).join('、'), ui.ButtonSet.OK);
    return false;
  }

  var yen = plan.estimate(model, day);
  var limit = readNovelCostLimit_();
  var spent = readNovelCost_(work.name).total;
  var summary = plan.remaining + '\n' +
    '費用の見込み 約 ' + Math.ceil(yen) + ' 円（' + (model || NOVEL_DEFAULT_MODEL + '。既定') +
    '、1 ドル ' + NOVEL_YEN_PER_USD + ' 円）\n' + plan.note(model, day) +
    (spent > 0 ? 'この作品のこれまでの実績 ' + spent.toFixed(1) + ' 円\n' : '');

  if (yen > limit) {
    ui.alert('費用の見込みが上限（' + limit + ' 円）を超えるので、始めません',
      summary + '\n続けるときは、費用を確かめてから、拡張機能 → Apps Script → プロジェクトの設定 →\n' +
      'スクリプト プロパティ の ' + NOVEL_COST_LIMIT_KEY + ' に、新しい上限（円）を入れてください。',
      ui.ButtonSet.OK);
    return false;
  }
  return ui.alert(plan.title,
    summary + '上限 ' + limit + ' 円（達したら、' + plan.stopUnit + 'を送らずに止まります）\n\n始めますか？',
    ui.ButtonSet.OK_CANCEL) === ui.Button.OK;
}

/** 3 桁ごとに区切る。 @private */
function withThousands_(value) {
  return String(value).replace(/\B(?=(\d{3})+$)/g, ',');
}

/**
 * 実行中の費用を数える入れ物を作る。
 * @param {{name: string, model: string}} work 作品
 * @param {function(Object, string, string): number} estimateYen 1 回分・モデル・日付から、見込み（円）を出す関数
 * @param {number=} startRatio 前の実行から引き継ぐ「実績 ÷ 見込み」の比（ratio の値）。無ければ 1
 * @param {{since: string, ratio: (string|undefined)}=} keys 費用の記録の中で使う名前。無ければ分析の since。ratio があれば比も記録に残す
 * @return {Object} limit（上限）・ratio（実績 ÷ 見込みの比。1 以上）・exceeds（次を送ると上限を超えるか）・
 *     add（かかった分を足す）・save（Drive に書く）
 * @private
 */
function openCostMeter_(work, estimateYen, startRatio, keys) {
  var limit = readNovelCostLimit_();
  var day = novelCostDay_();
  var record = readNovelCost_(work.name);
  // 上限と比べる額は、分析と文字起こしで別に持つ（片方が終わって 0 に戻すと、もう片方の積み上げも消えるため）
  var key = keys && keys.since || 'since';
  // 比を記録に残す名前（文字起こし）。あれば、前の実行の比から始める
  var ratioKey = keys && keys.ratio;
  if (ratioKey && !startRatio) startRatio = Number(record[ratioKey]) || 1;
  var saved = { total: record.total, since: Number(record[key]) || 0 };
  var model = work.model;
  // この実行の実績と見込み。実績のほうが高ければ、その比で次の 1 回を見積もる
  var actual = 0;
  var estimated = 0;
  var estimate = function (chunk) { return estimateYen(chunk, model, day); };
  var ratio = function () {
    return estimated > 0 ? Math.max(1, actual / estimated) : startRatio || 1;
  };
  return {
    limit: limit,
    ratio: ratio,
    exceeds: function (chunk) {
      // 1e-6 は、小数の計算の誤差の分
      return saved.since + estimate(chunk) * ratio() > limit + 1e-6;
    },
    /** result は応答。応答の無い失敗なら null（API の側では費用がかかったかもしれないので、見込みで足す）。 */
    add: function (chunk, result) {
      var usd = result && result.usage ? Number(result.usage.cost_usd) : 0;
      var expected = estimate(chunk);
      var yen = usd > 0 ? usd * NOVEL_YEN_PER_USD : expected;
      // 一部の呼び出しで使用量が取れなければ、その割合だけ見込みで補う（少なく数えないため）
      var calls = usd > 0 ? Number(result.usage.calls) || 0 : 0;
      var missing = usd > 0 ? Number(result.usage.missing_calls) || 0 : 0;
      if (calls > 0 && missing > 0) yen += expected * Math.min(1, missing / calls);
      // 作品のモデルが空なら、API が実際に使ったモデルで見積もり直す
      if (result && novelModelPrice(result.model, day)) model = result.model;
      actual += yen;
      estimated += expected;
      saved.total += yen;
      saved.since += yen;
    },
    spent: function () { return actual; },
    /** ended は、分析が終わったか上限で止まったとき（次は 0 円から数える）。 */
    save: function (ended) {
      if (actual === 0 && !ended) return;
      // 読み直せなくても、始めの記録と手元の積み上げから書く（使った額を失わない）
      var latest;
      try {
        latest = readNovelCost_(work.name);
      } catch (error) {
        console.warn('費用の記録を読み直せませんでした（始めの記録から書きます）: ' + error.message);
        latest = {};
        Object.keys(record).forEach(function (name) { latest[name] = record[name]; });
      }
      latest.total = saved.total;
      latest[key] = ended ? 0 : saved.since;
      if (ratioKey) latest[ratioKey] = Math.round(ratio() * 1000) / 1000;
      writeNovelCost_(work.name, latest);
    }
  };
}

/**
 * AI の API を呼び、かかった費用を足す。
 * @param {Object} meter openCostMeter_ の結果
 * @param {Object} chunk 送る 1 回分
 * @param {function(): Object} call API を呼んで応答を返す関数
 * @return {Object} 応答
 * @private
 */
function callWithCostMeter_(meter, chunk, call) {
  var result;
  try {
    result = call();
  } catch (error) {
    // 4xx（上限・入力の誤り）は AI を呼ぶ前に断られるので、費用はかからない
    if (!/^API エラー \(4/.test(error.message)) meter.add(chunk, null);
    throw error;
  }
  meter.add(chunk, result);
  return result;
}

/** 上限と比べる額を 0 円に戻す（これまでの実績の合計は残す）。 @private */
function resetCostSince_(workName) {
  var saved = readNovelCost_(workName);
  if (saved.since > 0) writeNovelCost_(workName, { total: saved.total, since: 0 });
}

/** この実行で最後に費用の記録を書いた時刻（writeNovelCost_）。 @private */
var novelCostLastSavedAt_ = 0;

/** Drive に書けなかった費用の記録の控え（文書のプロパティ）の名前。 @private */
function novelCostFallbackKey_(workName) {
  return 'NOVEL_COST_FALLBACK:' + workName;
}

/**
 * 費用の記録を書く。
 *
 * Drive に書けなければ、文書のプロパティに控えを置く（読むときは、大きいほうを使う）。警告だけで進むと、
 * 次の実行が使った額を少なく数え、上限を超えて送る。控えも書けなければ、投げて止める。
 * Drive に書けたら、控えは消す。
 * @private
 */
function writeNovelCost_(workName, record) {
  var props = PropertiesService.getDocumentProperties();
  // 書いた時刻を持たせる。控えを消せずに残っても、読むときに新しいほうを選べる。
  // 同じ実行の中で同じミリ秒に 2 度書いても並ばないよう、前に書いた時刻より必ず大きくする
  novelCostLastSavedAt_ = Math.max(Date.now(), novelCostLastSavedAt_ + 1);
  record = Object.assign({}, record, { savedAt: novelCostLastSavedAt_ });
  try {
    writeNovelJsonFile_(DriveApp.getFolderById(ensureSourceFolder_(workName)), NOVEL_COST_NAME, record);
  } catch (error) {
    console.warn('分析の費用を Drive に記録できませんでした（控えを文書のプロパティに置きます）: ' + error.message);
    props.setProperty(novelCostFallbackKey_(workName), JSON.stringify(record));
    return;
  }
  props.deleteProperty(novelCostFallbackKey_(workName));
}

/** その作品の費用の記録を読む。無ければ 0。 @private */
function readNovelCost_(workName) {
  var files = DriveApp.getFolderById(ensureSourceFolder_(workName)).getFilesByName(NOVEL_COST_NAME);
  var drive = files.hasNext() ? JSON.parse(files.next().getBlob().getDataAsString()) : { total: 0, since: 0 };
  // Drive に書けなかった控えがあれば、書いた時刻（savedAt）の新しいほうを使う（控えを消せずに残ることがある）。
  // 上限と比べる額（0 に戻すことがある）は新しいほうの値、合計だけは大きいほうを使う（少なく数えない）
  var fallback = PropertiesService.getDocumentProperties().getProperty(novelCostFallbackKey_(workName));
  if (!fallback) return novelCostRecord_(drive);
  var other = JSON.parse(fallback);
  var otherAt = Number(other.savedAt) || 0;
  var driveAt = Number(drive.savedAt) || 0;
  var a = novelCostRecord_(drive);
  var b = novelCostRecord_(other);
  var record = otherAt > driveAt ? b : a;
  if (otherAt === driveAt) {
    // どちらが新しいか分からなければ、上限と比べる額も大きいほうを使う（安全側。多く数えて止まるほうにする）
    ['since', 'transcribeSince'].forEach(function (key) {
      if (a[key] === undefined && b[key] === undefined) return;
      record[key] = Math.max(a[key] || 0, b[key] || 0);
    });
  }
  record.total = Math.max(a.total, b.total);
  return record;
}

/** 保存した費用の記録を、数の形にそろえる（書いた時刻は含めない。書くたびに付け直す）。 @private */
function novelCostRecord_(saved) {
  var record = { total: Number(saved.total) || 0, since: Number(saved.since) || 0 };
  // 文字起こしの上限と比べる額（openTranscriptionMeter_）。文字起こしをした作品にだけある
  if (saved.transcribeSince !== undefined) record.transcribeSince = Number(saved.transcribeSince) || 0;
  // 文字起こしの実績 ÷ 見込みの比。見開きの画像は 2 ページ分かかるので、次の実行の最初の 1 枚から使う
  if (saved.transcribeRatio !== undefined) record.transcribeRatio = Number(saved.transcribeRatio) || 1;
  return record;
}
