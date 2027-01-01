/**
 * AI の記録と、分析者が直したシートの値を比べる純粋関数（シートと Drive に触らない）。
 *
 * 比べ方は api/eval/ai_human.py と同じ。片方を変えるときは、もう片方も変える。
 *   ・同じ ID が複数の記録にあれば、`at` が最も新しい行を AI の値とする
 *   ・削除した行は除く
 *   ・人の値が空の項目は「見ていない」かもしれないので、件数だけ数える
 *   ・登場人物・感情は「,」区切りの集合として比べる
 *   ・シーンの区切りは、番号ではなく位置で比べる（漫画の分析は番号を最後に振り直す）
 *
 * テスト: node gas/tests/run_tests.js
 */

// 種類ごとの ID の列・呼び方・比べる項目（記録の項目名 field、シートの見出し header、集合か isSet）
var AI_COMPARE_KINDS = {
  panels: { id: 'panel_id', unit: 'コマ', fields: aiCompareFields_('コマ') },
  paragraphs: { id: 'paragraph_id', unit: '段落', fields: aiCompareFields_('段落') }
};

// 直された所の一覧（_ai_compare_<作品>）の見出し。ID はシートで隠れているので、
// 人が探せるよう、巻・話・シーン・位置を先に置く
var AI_COMPARE_HEADERS = ['巻数', 'タイトル', 'シーン', '位置', '項目', 'AI の値', '人の値', 'ID'];

/** 比べる項目の並びを作る。 @private */
function aiCompareFields_(unit) {
  return [
    { field: 'subject', header: '主語' },
    { field: 'mid_category', header: '中カテゴリ' },
    { field: 'sub_category', header: '小カテゴリ' },
    { field: 'object', header: '目的語' },
    { field: 'scene_characters', header: 'シーンの登場人物', isSet: true },
    { field: 'scene_emotions', header: 'シーンの感情', isSet: true },
    { field: 'unit_characters', header: unit + 'の登場人物', isSet: true },
    { field: 'unit_emotions', header: unit + 'の感情', isSet: true }
  ];
}

/**
 * AI の記録をまとめ、ID ごとに `at` が最も新しい行を返す（直す前の最後の AI の値）。
 *
 * @param {Array<Object>} logs AI の記録の JSON を読んだもの
 * @return {Object<string, Object>} ID → 記録の行
 * @throws {Error} 形式の違う記録、または種類の違う記録が混ざっているとき
 */
function latestAiRecords(logs, since) {
  var latest = Object.create(null);
  logs.forEach(function (log) {
    if (log.format !== AI_LOG_FORMAT) throw new Error('AI の記録の形式ではありません');
    if (log.kind !== logs[0].kind) throw new Error('コマと段落の記録が混ざっています');
    (log.records || []).forEach(function (record) {
      var id = aiCompareText_(record.id);
      if (id === '') return;
      // 作品の登録より前の記録は、同じ名前で消して足し直す前の作品のもの（同じフォルダに残る）
      if (since && record.at && String(record.at) < since) return;
      if (!latest[id] || String(record.at || '') >= String(latest[id].at || '')) latest[id] = record;
    });
  });
  return latest;
}

/**
 * works の「登録日」から、それより前の AI の記録を除くための時刻（ISO、UTC）を出す。
 * 登録日は日付だけで、時間帯はスプレッドシートのもの。どの時間帯でもその日の記録を落とさないよう、
 * 世界で最も早い時間帯（UTC+14）の、その日の始まりにする。
 *
 * @param {string|Date} added 登録日（'yyyy-MM-dd' か、シートが日付にした値）
 * @return {string} 時刻。分からなければ空（除かない）
 */
function aiCompareSince(added) {
  var day = '';
  if (Object.prototype.toString.call(added) === '[object Date]' && !isNaN(added.getTime())) {
    return new Date(added.getTime()).toISOString();
  }
  day = String(added || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  return new Date(Date.parse(day + 'T00:00:00Z') - 14 * 3600 * 1000).toISOString();
}

/**
 * シートの行を、比べる形にする（シートの並びのまま。削除した行と ID の無い行は除く）。
 *
 * @param {string} kind 'panels' か 'paragraphs'
 * @param {Array<string>} headers シートの見出し
 * @param {Array<Array<*>>} rows シートのデータ行
 * @return {Array<Object>} 行 `{id, volume, title, scene, position, <比べる項目>...}`
 * @throws {Error} ID の列が無いとき
 */
function aiCompareUnits(kind, headers, rows) {
  var spec = AI_COMPARE_KINDS[kind];
  if (headers.indexOf(spec.id) < 0) throw new Error(spec.id + ' の列がありません');
  var units = [];
  rows.forEach(function (row) {
    var cell = function (header) {
      var index = headers.indexOf(header);
      return index < 0 ? '' : row[index];
    };
    var id = aiCompareText_(cell(spec.id));
    if (id === '' || aiCompareText_(cell('deleted')).toUpperCase() === 'TRUE') return;
    var unit = {
      id: id, volume: cell('巻数'), title: cell('タイトル'), scene: cell('シーン'),
      position: kind === 'panels'
        ? 'p.' + cell('ページ') + ' コマ' + cell('コマ')
        : '段落 ' + cell('段落'),
      // 読む順（シーンの区切りを数える順）。描き足したコマはシートの末尾にあるので、シートの並びは使えない
      readingOrder: kind === 'panels'
        ? [cell('巻数'), cell('ページ'), cell('order') === '' ? cell('コマ') : cell('order')]
        : [cell('巻数'), cell('タイトル'), cell('段落')]
    };
    spec.fields.forEach(function (item) { unit[item.field] = cell(item.header); });
    units.push(unit);
  });
  return units;
}

/**
 * AI の値と人の値を突き合わせる。
 *
 * @param {Object<string, Object>} records latestAiRecords の結果
 * @param {Array<Object>} units aiCompareUnits の結果（シートの並び）
 * @return {Object} matched / aiOnly / sheetOnly（行の数）、fields（項目ごとの一致）、
 *     midSub（中+小がどちらも一致）、boundary（区切りの一致）、
 *     corrections（直された所。項目の順、その中はシートの順）
 */
function compareAiHuman(records, units) {
  var sheetIds = Object.create(null);
  units.forEach(function (unit) { sheetIds[unit.id] = true; });
  var pairs = units
    .filter(function (unit) { return records[unit.id]; })
    .map(function (unit) { return { ai: records[unit.id], human: unit }; });

  var fields = [];
  var corrections = [];
  // 見出しは種類で違うが、項目名と集合かどうかはどちらの種類も同じ
  AI_COMPARE_KINDS.panels.fields.forEach(function (item) {
    var stats = { field: item.field, compared: 0, agree: 0, rate: 0, blank: 0 };
    pairs.forEach(function (pair) {
      var ai = aiCompareKey_(item, pair.ai);
      var human = aiCompareKey_(item, pair.human);
      if (human === '') {
        if (ai !== '') stats.blank += 1;
        return;
      }
      stats.compared += 1;
      if (ai === human) {
        stats.agree += 1;
        return;
      }
      corrections.push({
        field: item.field, unit: pair.human,
        ai: aiCompareText_(pair.ai[item.field]), human: aiCompareText_(pair.human[item.field])
      });
    });
    stats.rate = aiCompareRate_(stats.agree, stats.compared);
    if (stats.compared || stats.blank) fields.push(stats);
  });

  var midSub = { compared: 0, agree: 0, rate: 0 };
  pairs.forEach(function (pair) {
    var mid = aiCompareText_(pair.human.mid_category);
    var sub = aiCompareText_(pair.human.sub_category);
    if (mid === '' || sub === '') return;
    midSub.compared += 1;
    if (mid === aiCompareText_(pair.ai.mid_category) && sub === aiCompareText_(pair.ai.sub_category)) {
      midSub.agree += 1;
    }
  });
  midSub.rate = aiCompareRate_(midSub.agree, midSub.compared);

  return {
    matched: pairs.length,
    aiOnly: Object.keys(records).filter(function (id) { return !sheetIds[id]; }).length,
    sheetOnly: Object.keys(sheetIds).filter(function (id) { return !records[id]; }).length,
    fields: fields,
    midSub: midSub,
    boundary: aiCompareBoundary_(pairs),
    corrections: corrections
  };
}

/**
 * 直された所を、`_ai_compare_<作品>` シートの行にする（AI_COMPARE_HEADERS の並び）。
 *
 * @param {string} kind 'panels' か 'paragraphs'
 * @param {Object} result compareAiHuman の結果
 * @return {Array<Array<*>>} 行
 */
function aiCompareRows(kind, result) {
  return result.corrections.map(function (item) {
    var unit = item.unit;
    return [unit.volume, unit.title, unit.scene, unit.position,
      aiCompareHeader(kind, item.field), item.ai, item.human, unit.id];
  });
}

/**
 * 項目名を、シートの見出しの言葉にする。
 * @param {string} kind 'panels' か 'paragraphs'
 * @param {string} field 記録の項目名
 * @return {string} 見出し
 */
function aiCompareHeader(kind, field) {
  return AI_COMPARE_KINDS[kind].fields.filter(function (item) {
    return item.field === field;
  })[0].header;
}

/**
 * シーンの区切りの一致。人の区切りを正とした適合率・再現率・F1。
 * @private
 */
function aiCompareBoundary_(pairs) {
  if (pairs.length === 0) return { precision: 0, recall: 0, f1: 0 };
  pairs = aiCompareInReadingOrder_(pairs);
  // 直前の行と同じ巻・同じ話（章）で、シーンが変わった行を区切りとする。話の先頭と巻の先頭は数えない
  // （巻が変わっても題が同じことがあり、シーン番号は巻ごとに振り直す）
  var starts = function (side) {
    return pairs.map(function (pair, i) {
      if (i === 0) return false;
      var previous = pairs[i - 1];
      return aiCompareText_(pair.human.volume) === aiCompareText_(previous.human.volume) &&
        aiCompareText_(pair.human.title) === aiCompareText_(previous.human.title) &&
        aiCompareText_(pair[side].scene) !== aiCompareText_(previous[side].scene);
    });
  };
  var ai = starts('ai');
  var human = starts('human');
  var count = function (flags) { return flags.filter(Boolean).length; };
  var aiCount = count(ai);
  var humanCount = count(human);
  if (aiCount === 0 && humanCount === 0) return { precision: 1, recall: 1, f1: 1 };
  var hit = count(ai.map(function (flag, i) { return flag && human[i]; }));
  return {
    precision: aiCompareRate_(hit, aiCount),
    recall: aiCompareRate_(hit, humanCount),
    // 2PR/(P+R) を件数だけで書いた形（丸めた値から計算しない）
    f1: aiCompareRate_(2 * hit, aiCount + humanCount)
  };
}

/**
 * 組を読む順に並べる（同じ順なら元の並びのまま）。数の値は数として、ほかは文字として比べる。
 * @private
 */
function aiCompareInReadingOrder_(pairs) {
  var compare = function (a, b) {
    var x = a.human.readingOrder || [];
    var y = b.human.readingOrder || [];
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var p = x[i] === undefined ? '' : x[i];
      var q = y[i] === undefined ? '' : y[i];
      var bothNumbers = p !== '' && q !== '' && !isNaN(Number(p)) && !isNaN(Number(q));
      var order = bothNumbers ? Number(p) - Number(q) : String(p).localeCompare(String(q));
      if (order !== 0) return order;
    }
    return a.index - b.index;
  };
  return pairs.map(function (pair, index) { return { ai: pair.ai, human: pair.human, index: index }; })
    .sort(compare);
}

/** 値を比べる形の文字にする。集合は重なりを除いて並べ替える。 @private */
function aiCompareKey_(item, row) {
  var text = aiCompareText_(row[item.field]);
  if (!item.isSet) return text;
  var parts = text.split(',')
    .map(function (part) { return part.trim(); })
    .filter(function (part) { return part !== ''; });
  return parts
    .filter(function (part, i) { return parts.indexOf(part) === i; })
    .sort()
    .join(',');
}

/** 空の値を空文字にし、前後の空白を除いた文字にする。 @private */
function aiCompareText_(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** 割合を小数第3位まで返す（比べた数が 0 なら 0）。 @private */
function aiCompareRate_(agree, compared) {
  return compared ? Math.round(agree / compared * 1000) / 1000 : 0;
}
