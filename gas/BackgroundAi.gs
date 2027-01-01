/**
 * 背景史の AI 下書き（JUL-650）。メニュー「背景史」→「AI で下書きする」。
 *
 * 作業対象の作品の本編シーンのうち、まだ背景史の行も AI の記録も無いシーンを当て、
 * API（/annotate-background）の答えを「AI の下書き」（link_id の頭が ai: で、確認済でない行）として書く。
 * 人が確かめて確認済にするまで、書き出しには出さない（BackgroundExportLogic.gs）。
 *
 * 費用の歯止め（BackgroundCostLogic.gs）:
 * - 始める前に見込み額を示し、「はい」を押すまで AI を呼ばない
 * - 1 回・月の合計・1 日の回数の上限を超えるなら、聞かずに止める。上限はスクリプト プロパティで変えられる
 * - 使った額は、答えを書く前に記録する（書けなくても、使った額は残る）
 */

// 費用の記録（文書のプロパティ。backgroundCostLedger の形の JSON）
var BACKGROUND_AI_COST_KEY = 'BACKGROUND_AI_COST';
// 上限の設定（スクリプト プロパティ）。空なら BACKGROUND_AI_LIMIT_DEFAULTS
var BACKGROUND_AI_LIMIT_KEYS = {
  perRun: 'BACKGROUND_AI_LIMIT_PER_RUN',
  monthly: 'BACKGROUND_AI_LIMIT_MONTHLY',
  dailyCalls: 'BACKGROUND_AI_LIMIT_DAILY_CALLS',
  evalTotal: 'BACKGROUND_AI_LIMIT_EVAL_TOTAL'
};
// 1 回の呼び出しで当てるシーンの数と、前後に付けるシーンの数
var BACKGROUND_AI_BATCH_SIZE = 20;
var BACKGROUND_AI_CONTEXT_SCENES = 2;
// 見本（同じ作品の人の行）。当たらないシーンの見本は、人が「無し」と決めた記録が無いので使わない
var BACKGROUND_AI_EXAMPLES = { linked: 3, none: 0 };
// 1 回の実行で使う時間の目安（GAS の 6 分の上限に余裕を残す）
var BACKGROUND_AI_MAX_MS = 240 * 1000;

var BACKGROUND_AI_TITLE = '背景史を AI で下書きする';

/** メニュー: 作業対象の作品の背景史を、AI で下書きする。 */
function draftBackgroundWithAi() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var work = findWork_(getActiveWork());
  if (!work) {
    ui.alert('分析対象が選ばれていません。メニュー「分析対象」→「切り替える」で選んでください。');
    return;
  }
  var prepared = prepareBackgroundAi_(work);
  if (prepared.batches.length === 0) {
    ui.alert(BACKGROUND_AI_TITLE, '当てるシーンがありません（どのシーンにも、背景史の行か AI の記録があります）。',
      ui.ButtonSet.OK);
    return;
  }
  var day = novelCostDay_();
  var limits = readBackgroundAiLimits_();
  var ledger = backgroundCostLedger(readBackgroundAiLedger_(), day);
  var estimate = prepared.batches.reduce(function (sum, batch) { return sum + batch.estimate; }, 0);
  var allows = backgroundCostAllows(ledger, limits, { yen: estimate, calls: prepared.batches.length, evaluation: false });
  if (!allows.ok) {
    ui.alert(BACKGROUND_AI_TITLE, '始めませんでした（AI は呼んでいません）。\n' + allows.reasons.join('\n') +
      '\n\n上限はスクリプト プロパティで変えられます。', ui.ButtonSet.OK);
    return;
  }
  var answer = ui.alert(BACKGROUND_AI_TITLE,
    work.name + ' の ' + prepared.targetCount + ' シーンを当てます（AI の呼び出し ' + prepared.batches.length + ' 回）。\n' +
    '見込み: 約 ' + bgCostYen_(estimate) + ' 円（この月の合計 ' + bgCostYen_(ledger.monthYen) + ' 円 / 上限 ' +
    limits.monthly + ' 円）\n' +
    (prepared.hasSummary ? '' : 'あらすじの無い作品なので、精度は下がります。\n') +
    (backgroundAiMeetsTargetSafe_() ? '' : BACKGROUND_AI_LOW_ACCURACY_NOTE + '\n') +
    '答えは「AI の下書き」として書き、人が確認済にするまで書き出しには出しません。始めますか？',
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  var result = runBackgroundAiBatches_(work, prepared, limits);
  ui.alert(BACKGROUND_AI_TITLE, backgroundAiResultText_(result), ui.ButtonSet.OK);
}

/**
 * 送る内容を作る（シートは変えない）。
 * @param {{name: string, model: string}} work 作品
 * @return {{batches: Array<{payload: Object, estimate: number, targets: Array<number>}>, targetCount: number,
 *     hasSummary: boolean}} 1 回分ずつの送る内容
 * @private
 */
function prepareBackgroundAi_(work) {
  var objects = readBackgroundObjects_(work.name);
  var vocab = readBackgroundVocabularySheet_();
  var scenes = backgroundAiScenes(objects._bg_scenes);
  var logged = {};
  readBackgroundAiLog_(work.name).forEach(function (row) { logged[String(row['シーン'])] = true; });
  var humanRows = objects._bg_links.filter(function (row) {
    return String(row.link_id || '').indexOf(BACKGROUND_AI_ID_PREFIX) !== 0 || bgAiConfirmed_(row);
  });
  var truth = backgroundAiTruth(humanRows);
  var targets = scenes.filter(function (scene) {
    return !bgHas_(truth, String(scene.no)) && !bgHas_(logged, String(scene.no));
  }).map(function (scene) { return scene.no; });
  var targetSet = {};
  targets.forEach(function (no) { targetSet[no] = true; });
  var examples = backgroundAiExamples(scenes.filter(function (scene) { return !targetSet[scene.no]; }),
    truth, BACKGROUND_AI_EXAMPLES);
  var stories = backgroundAiStories(objects._bg_stories);
  var day = novelCostDay_();
  var batches = backgroundAiBatches(scenes, targets,
    { size: BACKGROUND_AI_BATCH_SIZE, context: BACKGROUND_AI_CONTEXT_SCENES }).map(function (batch) {
    var payload = {
      work: work.name, vocab: { elements: vocab.elements }, scenes: batch.scenes, stories: stories,
      chains: backgroundAiChains(objects._bg_chains, objects._bg_links, batch.targets),
      // 見込みに使ったモデルを必ず送る（空だと API の既定のモデルになり、単価が違いうる）
      examples: examples, model: backgroundAiModel_(work),
      max_output_tokens: backgroundAiMaxOutputTokens(batch.targets.length, backgroundAiModel_(work))
    };
    // 入力の上限は確実な上限（バイト数）から出し、見込みにも使う。API は、これを超える入力なら呼ばない
    payload.max_input_tokens = backgroundAiMaxInputTokens(JSON.stringify(payload), JSON.stringify(payload.vocab));
    var estimateFor = function (when) {
      return backgroundAiEstimateYen(payload.max_input_tokens, batch.targets.length, payload.model, when);
    };
    return { payload: payload, targets: batch.targets, estimate: estimateFor(day), estimateFor: estimateFor };
  });
  return {
    batches: batches, targetCount: targets.length,
    hasSummary: scenes.some(function (scene) { return scene.summary !== ''; })
  };
}

/** 見込みと呼び出しに使うモデル（作品のモデルが空なら既定のモデル）。 @private */
function backgroundAiModel_(work) {
  return String(work.model || '').trim() || NOVEL_DEFAULT_MODEL;
}

/**
 * 1 回分ずつ AI を呼び、費用を記録してから下書きを書く。上限か時間の目安に届いたら、そこで止める。
 * @return {{drafts: number, none: number, scenes: number, spent: number, stopped: string, ledger: Object}} 結果
 * @private
 */
function runBackgroundAiBatches_(work, prepared, limits) {
  var started = Date.now();
  var result = { drafts: 0, none: 0, scenes: 0, spent: 0, stopped: '', ledger: null };
  for (var i = 0; i < prepared.batches.length; i++) {
    var batch = prepared.batches[i];
    if (Date.now() - started > BACKGROUND_AI_MAX_MS) {
      result.stopped = '時間の目安に届いたので、ここで止めました。';
      break;
    }
    var day = novelCostDay_();
    var reserved = reserveBackgroundAiCost_(batch.estimate, limits, false, day, result.spent, batch.estimateFor);
    if (!reserved.ok) {
      result.stopped = reserved.reasons.join('\n');
      break;
    }
    // 呼び出しが失敗しても（時間切れなど、AI の側で費用がかかっていることがある）、押さえた見込みの額は残す
    var response = callNovelApi_('/annotate-background', batch.payload);
    var yen = backgroundAiActualYen(response && response.usage, response && response.model, reserved.day, batch.estimate);
    // 答えを読む・書く前に、押さえた額を実績に合わせる
    result.ledger = settleBackgroundAiCost_(yen - batch.estimate, false, reserved.day);
    result.spent += yen;
    var counts = writeBackgroundAiAnswer_(work, batch, response);
    result.drafts += counts.drafts;
    result.none += counts.none;
    result.scenes += counts.scenes;
  }
  if (!result.ledger) result.ledger = backgroundCostLedger(readBackgroundAiLedger_(), novelCostDay_());
  return result;
}

/**
 * API の答えを確かめ、下書きの行と記録の行を書く（ロックの中で、シートを読み直してから）。
 * @return {{drafts: number, none: number, scenes: number}} 書いた数
 * @throws {Error} 答えの形が読めないとき
 * @private
 */
function writeBackgroundAiAnswer_(work, batch, response) {
  if (!response || !Array.isArray(response.scenes)) {
    throw new Error('背景史の AI の答えが読めませんでした（使った額は記録しました。シートは変えていません）');
  }
  var wanted = {};
  batch.targets.forEach(function (no) { wanted[no] = true; });
  var results = response.scenes.filter(function (scene) {
    return scene && wanted[Number(scene.no)] && scene.none !== null && scene.none !== undefined;
  });
  return withNovelEditLock_(function () {
    assertBackgroundHeaders_('_bg_links', work.name);
    var objects = readBackgroundObjects_(work.name);
    var scenes = {};
    objects._bg_scenes.forEach(function (row) {
      scenes[String(row['全編シーン'])] = { mid: row['中カテゴリ'], sub: row['小カテゴリ'] };
    });
    var chains = {};
    objects._bg_chains.forEach(function (row) {
      if (!bgAiDeleted_(row)) chains[String(row['連鎖ID'])] = { subject: row['背景史主体'], name: row['連鎖名'] };
    });
    var linksSheet = backgroundSheetFor_('_bg_links', work.name);
    var rows = readBackgroundSheetRows_(linksSheet, '_bg_links');
    var existing = backgroundRowObjects_('_bg_links', rows);
    var plan = backgroundAiDraftPlan(existing, results, {
      work: work.name, model: String(response.model || work.model || ''),
      runAt: Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm'),
      scenes: scenes, chains: chains
    });
    writeBackgroundAiLinks_(linksSheet, rows, plan);
    appendRowsToBackgroundSheet_('_bg_links', work.name, plan.append.map(backgroundAiRowValues_));
    writeBackgroundAiLog_(work.name, plan.log);
    return {
      drafts: plan.append.length + plan.update.length,
      none: plan.log.filter(function (row) { return row['判定'] === '無し'; }).length,
      scenes: plan.log.length
    };
  });
}

/** 計画の行（見出しの名前をキーにした形）を、列の並びの値にする。 @private */
function backgroundAiRowValues_(row) {
  return BACKGROUND_SHEET_HEADERS._bg_links.map(function (header) { return row[header] === undefined ? '' : row[header]; });
}

/** 書き換える下書きと、論理削除する下書きを、その行に書く（備考は残す）。 @private */
function writeBackgroundAiLinks_(sheet, rows, plan) {
  var headers = BACKGROUND_SHEET_HEADERS._bg_links;
  var idColumn = headers.indexOf('link_id');
  var index = {};
  rows.forEach(function (row, i) {
    // 同じ ID の行があれば、消していない行を選ぶ
    var id = String(row[idColumn] || '');
    if (id === '' || (bgHas_(index, id) && String(row[headers.indexOf('deleted')]).toUpperCase() === 'TRUE')) return;
    index[id] = i;
  });
  plan.update.forEach(function (update) {
    var i = index[update.link_id];
    var values = headers.map(function (header, c) {
      return header === '備考' ? rows[i][c] : (update[header] === undefined ? '' : update[header]);
    });
    sheet.getRange(i + 2, 1, 1, headers.length).setValues([values]);
  });
  plan.deleteIds.forEach(function (id) {
    sheet.getRange(index[id] + 2, headers.indexOf('deleted') + 1).setValue(true);
  });
}

/** AI の記録のシートの行（見出しの名前をキーにした形）。シートが無ければ空。 @private */
function readBackgroundAiLog_(workName) {
  var sheet = existingWorkSheet_('_bg_ai', workName);
  if (!sheet) return [];
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, BACKGROUND_AI_LOG_HEADERS.length).getValues().filter(function (row) {
    return row.some(function (value) { return value !== '' && value !== null && value !== undefined; });
  }).map(function (row) {
    var object = {};
    BACKGROUND_AI_LOG_HEADERS.forEach(function (header, i) { object[header] = row[i]; });
    return object;
  });
}

/** 記録の行を書く。同じシーンの行があれば書き換え、無ければ足す（シーンごとに最新の 1 行）。 @private */
function writeBackgroundAiLog_(workName, log) {
  if (log.length === 0) return;
  var sheet = workSheetFor_('_bg_ai', workName);
  var width = BACKGROUND_AI_LOG_HEADERS.length;
  var last = sheet.getLastRow();
  var rows = last < 2 ? [] : sheet.getRange(2, 1, last - 1, width).getValues();
  var index = {};
  var filled = 0;
  rows.forEach(function (row, i) {
    if (row.some(function (value) { return value !== '' && value !== null && value !== undefined; })) {
      index[String(row[0])] = i;
      filled = i + 1;
    }
  });
  var appends = [];
  log.forEach(function (entry) {
    var values = BACKGROUND_AI_LOG_HEADERS.map(function (header) { return entry[header]; });
    var i = index[String(entry['シーン'])];
    if (i === undefined) appends.push(values);
    else sheet.getRange(i + 2, 1, 1, width).setValues([values]);
  });
  if (appends.length === 0) return;
  ensureDataRows_(sheet, filled + appends.length);
  sheet.getRange(filled + 2, 1, appends.length, width).setValues(appends);
}

// 記録のロックが取れなかったときの、実績との差の控え（鍵ごとに 1 件。同時に書いても上書きし合わない）
var BACKGROUND_AI_COST_PENDING_PREFIX = 'BACKGROUND_AI_COST_PENDING:';

/**
 * 費用の記録を読む（無ければ null）。控えに残した差も合わせて数える（記録に「数えた」と残した控えは除く）。
 * @return {?Object} 記録。_pendingKeys に、合わせて数えた控えの鍵を付ける（保存はしない）
 * @private
 */
function readBackgroundAiLedger_() {
  var props = PropertiesService.getDocumentProperties();
  var text = props.getProperty(BACKGROUND_AI_COST_KEY);
  var ledger = null;
  if (text) {
    try {
      ledger = JSON.parse(text);
    } catch (e) {
      // 読めない記録で 0 から数え直すと上限を超えうるので、止める
      throw new Error('背景史の AI の費用の記録が読めません（' + BACKGROUND_AI_COST_KEY + '）。直してから、もう一度選んでください');
    }
  }
  var applied = {};
  ((ledger && ledger.appliedPending) || []).forEach(function (key) { applied[key] = true; });
  var keys = backgroundAiPendingKeys_(props).filter(function (key) { return !applied[key]; });
  var counted = [];
  keys.forEach(function (key) {
    var text = props.getProperty(key);
    if (!text) return;
    var entry = JSON.parse(text);
    ledger = backgroundCostAfter(ledger, { yen: entry.yen, calls: 0, evaluation: entry.evaluation }, entry.day);
    counted.push(key);
  });
  if (ledger) {
    // まだ消えていない、前に数えた控えの鍵は残す（消えたものは、もう数えることがないので外す）
    var stillThere = Object.keys(applied).filter(function (key) { return props.getProperty(key) !== null; });
    ledger.appliedPending = stillThere;
    ledger._pendingKeys = counted;
    // 前に数えたのに消えずに残った控え（保存の後・消す前に止まったもの）。足さずに、次に書くときに消す
    ledger._staleKeys = stillThere;
  }
  return ledger;
}

/** 控えの鍵。 @private */
function backgroundAiPendingKeys_(props) {
  return props.getKeys().filter(function (key) { return key.indexOf(BACKGROUND_AI_COST_PENDING_PREFIX) === 0; }).sort();
}

/**
 * ロックの中で記録を読み（控えを合わせて）、change を当てて書き、合わせて数えた控えだけを消す。
 * 保存の後・消す前に止まっても二度数えないよう、数えた控えの鍵を記録に残してから消す。
 * @return {?Object} 新しい記録。ロックが取れなければ null
 * @private
 */
function updateBackgroundAiLedger_(change) {
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(30 * 1000)) return null;
  try {
    var props = PropertiesService.getDocumentProperties();
    var record = readBackgroundAiLedger_();
    var counted = record ? record._pendingKeys : [];
    var kept = record ? record.appliedPending : [];
    var stale = record ? record._staleKeys : [];
    var next = change(record);
    if (next) {
      next.appliedPending = kept.concat(counted);
      delete next._pendingKeys;
      delete next._staleKeys;
      props.setProperty(BACKGROUND_AI_COST_KEY, JSON.stringify(next));
      counted.concat(stale).forEach(function (key) { props.deleteProperty(key); });
    }
    return next;
  } finally {
    lock.releaseLock();
  }
}

/**
 * 呼ぶ前に、上限を確かめて見込みの額と 1 回を押さえる（ロックの中で。同時に動く実行も、押さえた分を数える）。
 * @param {number} estimate 見込み（円）
 * @param {Object} limits 上限
 * @param {boolean} evaluation 開発・精度の確認か
 * @param {string} day 日付
 * @param {number} spentInRun この実行で既に使った額（1 回の上限のため）
 * @return {{ok: boolean, reasons: Array<string>}} 押さえたか
 * @throws {Error} ロックが取れないとき（呼ばずに止める）
 * @private
 */
function reserveBackgroundAiCost_(estimate, approvedLimits, evaluation, day, spentInRun, estimateFor) {
  var verdict = null;
  var saved = updateBackgroundAiLedger_(function (record) {
    // 上限はロックの中で読み直し、承認したときの値と比べて小さいほうで確かめる（実行中に下げた上限も効かせる）
    var limits = backgroundCostTighter(approvedLimits, readBackgroundAiLimits_());
    // 日付はロックを取った後で読み直す（待つ間に日が替わることがある）。記録のほうが新しければ、そちらの期間で数える
    var today = novelCostDay_();
    var current = backgroundCostCurrentDay(record, today > day ? today : day);
    var ledger = backgroundCostLedger(record, current);
    verdict = backgroundCostAllows(ledger, limits, { yen: estimate, calls: 1, evaluation: evaluation });
    verdict.day = current;
    // 押さえる日の単価で見込みを出し直す（確かめた後に単価が改定されていれば、承認した額で呼ばない）
    if (estimateFor && estimateFor(current) > estimate + 1e-9) {
      verdict.ok = false;
      verdict.reasons.unshift('確かめた後に単価が変わり、見込みが承認した額を超えます。もう一度選んで、見込みを確かめ直してください');
    }
    if (spentInRun + estimate > limits.perRun + 1e-6) {
      verdict.ok = false;
      verdict.reasons.unshift('1 回の上限（' + limits.perRun + ' 円）に届きます（この実行で ' + bgCostYen_(spentInRun) + ' 円）');
    }
    return verdict.ok ? backgroundCostAfter(ledger, { yen: estimate, calls: 1, evaluation: evaluation }, current) : null;
  });
  if (verdict === null) {
    throw new Error('背景史の AI の費用の記録を確かめられませんでした（ほかの処理が使っています。AI は呼んでいません）。少し待ってから、もう一度選んでください');
  }
  if (verdict.ok && !saved) throw new Error('背景史の AI の費用の枠を押さえられませんでした（AI は呼んでいません）');
  return verdict;
}

/**
 * 押さえた見込みの額を、実績に合わせる（差を足す。回数は押さえたときに数えた）。
 * ロックが取れなければ、差を控えに残す（次に記録を読むときに合わせて数える）。
 * @return {Object} 新しい記録（控えに残したときは、控えを合わせた記録）
 * @private
 */
function settleBackgroundAiCost_(delta, evaluation, day) {
  var saved = updateBackgroundAiLedger_(function (record) {
    return backgroundCostAfter(record, { yen: delta, calls: 0, evaluation: evaluation }, day);
  });
  if (saved) return saved;
  var key = BACKGROUND_AI_COST_PENDING_PREFIX + Date.now() + ':' + Math.random().toString(36).slice(2);
  PropertiesService.getDocumentProperties().setProperty(key, JSON.stringify({ yen: delta, evaluation: evaluation, day: day }));
  return backgroundCostLedger(readBackgroundAiLedger_(), day);
}

/** 上限を設定から読む。 @private */
function readBackgroundAiLimits_() {
  var props = PropertiesService.getScriptProperties();
  var values = {};
  Object.keys(BACKGROUND_AI_LIMIT_KEYS).forEach(function (key) {
    values[key] = props.getProperty(BACKGROUND_AI_LIMIT_KEYS[key]);
  });
  return backgroundCostLimits(values);
}

/** 終わりの知らせの文。 @private */
function backgroundAiResultText_(result) {
  return result.scenes + ' シーンを当てました（下書き ' + result.drafts + ' 件・無し ' + result.none + ' シーン）。\n' +
    '使った額: 約 ' + bgCostYen_(result.spent) + ' 円（この月の合計 ' + bgCostYen_(result.ledger.monthYen) + ' 円）\n' +
    (result.stopped ? result.stopped + '\n続きは、もう一度選ぶと、記録の無いシーンから当てます。\n' : '') +
    '下書きは、背景史を付ける画面で確かめて、確認済にしてください。';
}

// ---- 精度を測る（開発と精度の確認の枠を使う） ----

// 結果の記録（文書のプロパティ。backgroundEvalReportText に渡す形の JSON）
var BACKGROUND_AI_EVAL_KEY = 'BACKGROUND_AI_EVAL';
// 答え合わせで当てるシーンの数（答え合わせの作品すべての合計。作品に分け、作品の中では等間隔に抜き出す）
var BACKGROUND_AI_EVAL_SCENES = 60;
// 見本に使う作品の数と、見本の数
var BACKGROUND_AI_EVAL_EXAMPLE_WORKS = 1;
var BACKGROUND_AI_EVAL_EXAMPLES = { linked: 3, none: 3 };

var BACKGROUND_AI_EVAL_TITLE = '背景史の AI の精度を測る';

/**
 * メニュー: 背景史のある作品を、見本の作品と答え合わせの作品に分け、答え合わせの作品のシーンを AI に当てさせて、
 * 人の行と比べる。シートは変えない（下書きも記録も書かない）。使った額は、開発と精度の確認の額として数える。
 */
function measureBackgroundAiAccuracy() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var works = readWorks().filter(function (work) { return backgroundAiHasHumanRows_(work.name); });
  if (works.length < 2) {
    ui.alert(BACKGROUND_AI_EVAL_TITLE, '背景史の行のある作品が 2 つ以上要ります（見本と答え合わせを、作品の単位で分けるため）。',
      ui.ButtonSet.OK);
    return;
  }
  var split = backgroundEvalSplit(works.map(function (work) { return work.name; }), BACKGROUND_AI_EVAL_EXAMPLE_WORKS);
  var byName = {};
  works.forEach(function (work) { byName[work.name] = work; });
  var prepared = prepareBackgroundEval_(split, byName);
  var day = novelCostDay_();
  var limits = readBackgroundAiLimits_();
  var ledger = backgroundCostLedger(readBackgroundAiLedger_(), day);
  var estimate = prepared.batches.reduce(function (sum, batch) { return sum + batch.estimate; }, 0);
  var allows = backgroundCostAllows(ledger, limits, { yen: estimate, calls: prepared.batches.length, evaluation: true });
  if (!allows.ok) {
    ui.alert(BACKGROUND_AI_EVAL_TITLE, '始めませんでした（AI は呼んでいません）。\n' + allows.reasons.join('\n'), ui.ButtonSet.OK);
    return;
  }
  var answer = ui.alert(BACKGROUND_AI_EVAL_TITLE,
    '見本: ' + split.examples.join('、') + ' ／ 答え合わせ: ' + split.tests.join('、') + '\n' +
    prepared.targetCount + ' シーンを当てます（AI の呼び出し ' + prepared.batches.length + ' 回）。シートは変えません。\n' +
    '見込み: 約 ' + bgCostYen_(estimate) + ' 円（開発と精度の確認の合計 ' + bgCostYen_(ledger.evalYen) + ' 円 / 上限 ' +
    limits.evalTotal + ' 円）。始めますか？', ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;

  var predicted = {};
  var spent = 0;
  var stopped = '';
  for (var i = 0; i < prepared.batches.length; i++) {
    var batch = prepared.batches[i];
    var now = novelCostDay_();
    // 回ごとに上限を確かめ直して枠を押さえる（実績が見込みを超えていれば、ここで止まる）
    var reserved = reserveBackgroundAiCost_(batch.estimate, limits, true, now, spent, batch.estimateFor);
    if (!reserved.ok) {
      stopped = reserved.reasons.join('\n');
      break;
    }
    var response = callNovelApi_('/annotate-background', batch.payload);
    var yen = backgroundAiActualYen(response && response.usage, response && response.model, reserved.day, batch.estimate);
    settleBackgroundAiCost_(yen - batch.estimate, true, reserved.day);
    spent += yen;
    if (!response || !Array.isArray(response.scenes)) {
      throw new Error('背景史の AI の答えが読めませんでした（使った額は記録しました）');
    }
    var wanted = {};
    batch.targets.forEach(function (no) { wanted[no] = true; });
    response.scenes.forEach(function (scene) {
      if (!scene || !wanted[Number(scene.no)]) return;
      predicted[bgEvalKey_(batch.work, scene.no)] = { none: scene.none, links: scene.links || [] };
    });
  }

  var report = {
    examples: split.examples, tests: split.tests, hasSummary: prepared.hasSummary, spent: spent,
    a: backgroundEvalScore(prepared.truth, predicted, prepared.keys, 'A'),
    story: backgroundEvalScore(prepared.truth, predicted, prepared.storyKeys, 'A'),
    b: backgroundEvalScore(prepared.truth, predicted, prepared.keys, 'B')
  };
  var baselines = backgroundEvalBaselines(prepared.exampleTruth, prepared.keys);
  report.allNone = backgroundEvalScore(prepared.truth, baselines.allNone, prepared.keys, 'A');
  report.mostFrequent = backgroundEvalScore(prepared.truth, baselines.mostFrequent, prepared.keys, 'A');
  report.measuredAt = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  PropertiesService.getDocumentProperties().setProperty(BACKGROUND_AI_EVAL_KEY, JSON.stringify(report));
  ui.alert(BACKGROUND_AI_EVAL_TITLE, backgroundEvalReportText(report) +
    (stopped ? '\n\n途中で止めました（そこまでの答えで数えています）。\n' + stopped : ''), ui.ButtonSet.OK);
}

/** 作品とシーンの番号をつないだ鍵（作品をまたいで数えるため）。 @private */
function bgEvalKey_(work, no) {
  return work + '\u0000' + no;
}

/** 人の行（AI の確認していない下書きを除く）。 @private */
function backgroundAiHumanRows_(links) {
  return links.filter(function (row) {
    return !bgAiDeleted_(row) &&
      (String(row.link_id || '').indexOf(BACKGROUND_AI_ID_PREFIX) !== 0 || bgAiConfirmed_(row));
  });
}

/** 本編シーンと人の行のある作品か（シートは作らない）。 @private */
function backgroundAiHasHumanRows_(workName) {
  if (!existingWorkSheet_('_bg_scenes', workName)) return false;
  var objects = readBackgroundObjects_(workName);
  return backgroundAiScenes(objects._bg_scenes).length > 0 && backgroundAiHumanRows_(objects._bg_links).length > 0;
}

/**
 * 精度を測る送る内容と、答え（人の行）を作る。鍵は bgEvalKey_ の形。
 * @private
 */
function prepareBackgroundEval_(split, byName) {
  var vocab = readBackgroundVocabularySheet_();
  var exampleTruth = {};
  var examples = [];
  split.examples.forEach(function (name) {
    var objects = readBackgroundObjects_(name);
    var truth = backgroundAiTruth(backgroundAiHumanRows_(objects._bg_links));
    examples = examples.concat(backgroundAiExamples(backgroundAiScenes(objects._bg_scenes), truth, BACKGROUND_AI_EVAL_EXAMPLES));
    Object.keys(truth).forEach(function (no) { exampleTruth[bgEvalKey_(name, no)] = truth[no]; });
  });
  var day = novelCostDay_();
  var prepared = { batches: [], truth: {}, keys: [], storyKeys: [], exampleTruth: exampleTruth, targetCount: 0, hasSummary: false };
  // 当てるシーンの数は、答え合わせの作品すべてで合計する（作品ごとに数えると、作品が多いほど費用が増える）
  var shares = backgroundEvalShares(BACKGROUND_AI_EVAL_SCENES, split.tests.length);
  split.tests.forEach(function (name, index) {
    var work = byName[name];
    var objects = readBackgroundObjects_(name);
    var scenes = backgroundAiScenes(objects._bg_scenes);
    var truth = backgroundAiTruth(backgroundAiHumanRows_(objects._bg_links));
    var stories = backgroundAiStories(objects._bg_stories);
    var targets = backgroundEvalSample(scenes.map(function (scene) { return scene.no; }), shares[index]);
    var inStory = {};
    backgroundEvalStoryScenes(scenes, stories).forEach(function (no) { inStory[no] = true; });
    targets.forEach(function (no) {
      var key = bgEvalKey_(name, no);
      prepared.keys.push(key);
      if (inStory[no]) prepared.storyKeys.push(key);
      if (bgHas_(truth, String(no))) prepared.truth[key] = truth[String(no)];
    });
    prepared.targetCount += targets.length;
    if (targets.length === 0) return;
    if (scenes.some(function (scene) { return scene.summary !== ''; })) prepared.hasSummary = true;
    backgroundAiBatches(scenes, targets, { size: BACKGROUND_AI_BATCH_SIZE, context: BACKGROUND_AI_CONTEXT_SCENES })
      .forEach(function (batch) {
        var payload = {
          work: name, vocab: { elements: vocab.elements }, scenes: batch.scenes, stories: stories,
          // 答え合わせでは人の行のあるシーンも当てるので、当てるシーンの行からしか分からない連鎖は渡さない
          chains: backgroundAiChains(objects._bg_chains, objects._bg_links, batch.targets),
          examples: examples, model: backgroundAiModel_(work),
          max_output_tokens: backgroundAiMaxOutputTokens(batch.targets.length, backgroundAiModel_(work))
        };
        payload.max_input_tokens = backgroundAiMaxInputTokens(JSON.stringify(payload), JSON.stringify(payload.vocab));
        var estimateFor = function (when) {
          return backgroundAiEstimateYen(payload.max_input_tokens, batch.targets.length, payload.model, when);
        };
        prepared.batches.push({
          work: name, payload: payload, targets: batch.targets, estimate: estimateFor(day), estimateFor: estimateFor
        });
      });
  });
  return prepared;
}

/**
 * 精度の報告が目安に届いているか（記録が読めなければ届いていないとして、注意を出す側に倒す）。
 * @return {boolean}
 * @private
 */
function backgroundAiMeetsTargetSafe_() {
  try {
    return backgroundAiMeetsTarget(readBackgroundAiEvalReport_());
  } catch (e) {
    return false;
  }
}
