/**
 * 小説の分析の費用: 始める前の確認と、実績の積み上げ（計算は NovelCostLogic.gs）。
 */

// 上限（円）を決めるスクリプト プロパティ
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
 * 分析を始める前に、残りの量と費用の見込みを示して確かめる。上限を超えるなら始めない。
 * @param {GoogleAppsScript.Base.Ui} ui 画面
 * @param {Object} work works の1件
 * @param {Array<Object>} chunks 残りの送る分（remainingTextChunks の結果。1 つ以上）
 * @return {boolean} 始めてよければ true
 * @private
 */
function confirmNovelCost_(ui, work, chunks) {
  var day = novelCostDay_();
  var model = String(work.model || '').trim();
  if (!novelModelPrice(model, day)) {
    ui.alert('モデルの単価が分かりません',
      'works の「モデル」列の「' + model + '」は、費用を見積もれないので始めません。\n' +
      '使えるモデル: ' + Object.keys(NOVEL_MODEL_PRICES).join('、'), ui.ButtonSet.OK);
    return false;
  }

  var chapters = {};
  var paragraphs = 0;
  var chars = 0;
  var yen = 0;
  chunks.forEach(function (chunk) {
    chapters[JSON.stringify([chunk.volume, chunk.title])] = true;
    paragraphs += chunk.paragraphs.length;
    chars += textChunkChars(chunk);
    yen += estimateTextChunkYen(chunk, model, day);
  });
  var limit = readNovelCostLimit_();
  var spent = readNovelCost_(work.name).total;
  var summary = '残り ' + Object.keys(chapters).length + ' 章・' + paragraphs + ' 段落・約 ' +
    withThousands_(chars) + ' 字（API の呼び出し ' + chunks.length + ' 回）\n' +
    '費用の見込み 約 ' + Math.ceil(yen) + ' 円（' + (model || NOVEL_DEFAULT_MODEL + '。既定') +
    '、1 ドル ' + NOVEL_YEN_PER_USD + ' 円）\n' +
    (spent > 0 ? 'この作品のこれまでの実績 ' + spent.toFixed(1) + ' 円\n' : '');

  if (yen > limit) {
    ui.alert('費用の見込みが上限（' + limit + ' 円）を超えるので、始めません',
      summary + '\n続けるときは、費用を確かめてから、拡張機能 → Apps Script → プロジェクトの設定 →\n' +
      'スクリプト プロパティ の ' + NOVEL_COST_LIMIT_KEY + ' に、新しい上限（円）を入れてください。',
      ui.ButtonSet.OK);
    return false;
  }
  return ui.alert('AIで物語構造を分析（小説）',
    summary + '上限 ' + limit + ' 円（達したら、次の章を送らずに止まります）\n\n始めますか？',
    ui.ButtonSet.OK_CANCEL) === ui.Button.OK;
}

/** 3 桁ごとに区切る。 @private */
function withThousands_(value) {
  return String(value).replace(/\B(?=(\d{3})+$)/g, ',');
}

/**
 * 実行中の費用を数える入れ物を作る。
 * @param {Object} work works の1件
 * @return {Object} next（次の 1 回の見込み）・exceeds（次を送ると上限を超えるか）・
 *     add（かかった分を足す）・save（Drive に書く）
 * @private
 */
function openNovelCostMeter_(work) {
  var limit = readNovelCostLimit_();
  var day = novelCostDay_();
  var saved = readNovelCost_(work.name);
  var model = work.model;
  // この実行の実績と見込み。実績のほうが高ければ、その比で次の 1 回を見積もる
  var actual = 0;
  var estimated = 0;
  var estimate = function (chunk) { return estimateTextChunkYen(chunk, model, day); };
  return {
    exceeds: function (chunk) {
      var ratio = estimated > 0 ? Math.max(1, actual / estimated) : 1;
      // 1e-6 は、小数の計算の誤差の分
      return saved.since + estimate(chunk) * ratio > limit + 1e-6;
    },
    /** result は応答。応答の無い失敗なら null（API の側では費用がかかったかもしれないので、見込みで足す）。 */
    add: function (chunk, result) {
      var usd = result && result.usage ? Number(result.usage.cost_usd) : 0;
      var expected = estimate(chunk);
      var yen = usd > 0 ? usd * NOVEL_YEN_PER_USD : expected;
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
      try {
        writeNovelJsonFile_(DriveApp.getFolderById(ensureSourceFolder_(work.name)), NOVEL_COST_NAME,
          { total: saved.total, since: ended ? 0 : saved.since });
      } catch (error) {
        console.warn('分析の費用を記録できませんでした: ' + error.message);
      }
    }
  };
}

/** その作品の費用の記録を読む。無ければ 0。 @private */
function readNovelCost_(workName) {
  var files = DriveApp.getFolderById(ensureSourceFolder_(workName)).getFilesByName(NOVEL_COST_NAME);
  if (!files.hasNext()) return { total: 0, since: 0 };
  var saved = JSON.parse(files.next().getBlob().getDataAsString());
  return { total: Number(saved.total) || 0, since: Number(saved.since) || 0 };
}
