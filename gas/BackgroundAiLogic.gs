/**
 * 背景史の AI 下書きの入力を組み立てる（JUL-650。純粋関数）。
 *
 * 行は見出しの名前をキーにした形（backgroundRowObjects_）で受け取る。送るのは文字の情報だけ
 * （本編シーンの構造の値・前後のシーン・人物の背景史の物語・今ある連鎖）。
 * 答えが漏れないよう、当てるシーンに付いた行からしか分からないもの（その連鎖の存在）は渡さない。
 */

/** 論理削除した行か（シートでは TRUE の文字のこともある）。 @private */
function bgAiDeleted_(row) {
  return row.deleted === true || String(row.deleted).toUpperCase() === 'TRUE';
}

/** セルの値を文字にする。 @private */
function bgAiText_(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/**
 * 本編シーンを、API に送る形にする（全編シーンの順。論理削除した行は除く）。
 * @param {Array<Object>} rows _bg_scenes の行
 * @return {Array<{no: number, volume: string, title: string, subject: string, mid: string, sub: string,
 *     object: string, summary: string}>} シーン（summary は、あらすじのある作品で呼び出し側が入れる）
 */
function backgroundAiScenes(rows) {
  return rows.filter(function (row) { return !bgAiDeleted_(row) && bgAiText_(row['全編シーン']) !== ''; })
    .map(function (row) {
      return {
        no: Number(row['全編シーン']), volume: bgAiText_(row['巻数']), title: bgAiText_(row['タイトル']),
        subject: bgAiText_(row['主語']), mid: bgAiText_(row['中カテゴリ']), sub: bgAiText_(row['小カテゴリ']),
        object: bgAiText_(row['目的語']), summary: ''
      };
    })
    .sort(function (a, b) { return a.no - b.no; });
}

/**
 * 当てるシーンを size 個ずつに区切り、前後 context 個のシーンを手がかりとして付ける。
 * @param {Array<{no: number}>} scenes 全編シーンの順のシーン
 * @param {Array<number>} targetNos 当てるシーンの番号
 * @param {{size: number, context: number}} options 1 回に当てる数と、前後に付ける数
 * @return {Array<{targets: Array<number>, scenes: Array<Object>}>} 1 回分ずつ（scenes の target が当てる印）
 */
function backgroundAiBatches(scenes, targetNos, options) {
  var wanted = {};
  targetNos.forEach(function (no) { wanted[Number(no)] = true; });
  var positions = [];
  scenes.forEach(function (scene, i) { if (wanted[scene.no]) positions.push(i); });
  var batches = [];
  for (var start = 0; start < positions.length; start += options.size) {
    var group = positions.slice(start, start + options.size);
    var from = Math.max(0, group[0] - options.context);
    var to = Math.min(scenes.length - 1, group[group.length - 1] + options.context);
    var inGroup = {};
    group.forEach(function (i) { inGroup[i] = true; });
    var list = [];
    for (var i = from; i <= to; i++) {
      list.push(Object.assign({}, scenes[i], { target: Boolean(inGroup[i]) }));
    }
    batches.push({ targets: group.map(function (i) { return scenes[i].no; }), scenes: list });
  }
  return batches;
}

/**
 * 渡してよい連鎖。当てるシーンの外に（消していない）行がある連鎖だけ。
 *
 * 当てるシーンにしか行の無い連鎖を渡すと、その連鎖があること自体が答えになる。
 * @param {Array<Object>} chains _bg_chains の行
 * @param {Array<Object>} links _bg_links の行
 * @param {Array<number>} targetNos 当てるシーンの番号
 * @return {Array<{id: string, subject: string, name: string}>} 連鎖
 */
function backgroundAiChains(chains, links, targetNos) {
  var targets = {};
  targetNos.forEach(function (no) { targets[String(no)] = true; });
  var seen = {};
  links.forEach(function (link) {
    if (bgAiDeleted_(link) || bgHas_(targets, bgAiText_(link['シーン']))) return;
    seen[bgAiText_(link['連鎖ID'])] = true;
  });
  return chains.filter(function (chain) { return !bgAiDeleted_(chain) && bgHas_(seen, bgAiText_(chain['連鎖ID'])); })
    .map(function (chain) {
      return { id: bgAiText_(chain['連鎖ID']), subject: bgAiText_(chain['背景史主体']), name: bgAiText_(chain['連鎖名']) };
    });
}

/**
 * 人物の背景史の物語（文章のある・消していない行）。
 * @param {Array<Object>} rows _bg_stories の行
 * @return {Array<{character: string, scene: string, text: string}>} 物語
 */
function backgroundAiStories(rows) {
  return rows.filter(function (row) { return !bgAiDeleted_(row) && bgAiText_(row['文章']) !== ''; })
    .map(function (row) {
      return { character: bgAiText_(row['登場人物']), scene: bgAiText_(row['背景史シーン']), text: bgAiText_(row['文章']) };
    });
}

/**
 * 人の行（答え）を、本編シーンの番号ごとにまとめる（消した行は除く）。
 * @param {Array<Object>} links _bg_links の行
 * @return {Object<string, Array<{chain: string, subject: string, content: Object, method: Object,
 *     function: Object, acceptance: Object}>>} シーンの番号 → その連鎖の行（要素は {majors, minors}）
 */
function backgroundAiTruth(links) {
  var truth = {};
  links.forEach(function (link) {
    if (bgAiDeleted_(link)) return;
    var no = bgAiText_(link['シーン']);
    if (no === '') return;
    var item = { chain: bgAiText_(link['連鎖ID']), subject: bgAiText_(link['背景史主体']) };
    // 列の名前は検査と同じ表（BACKGROUND_ELEMENT_COLUMNS）から引く
    Object.keys(BACKGROUND_ELEMENT_COLUMNS).forEach(function (key) {
      var columns = BACKGROUND_ELEMENT_COLUMNS[key];
      item[key] = { majors: splitBackgroundList(link[columns.major]), minors: splitBackgroundList(link[columns.minor]) };
    });
    (truth[no] = truth[no] || []).push(item);
  });
  return truth;
}

/**
 * 見本（人が付けた答え）を、当たるシーン linked 個・当たらないシーン none 個、番号の順に選ぶ。
 * @param {Array<{no: number}>} scenes 見本に使う作品のシーン
 * @param {Object} truth backgroundAiTruth の結果
 * @param {{linked: number, none: number}} counts 選ぶ数
 * @return {Array<{scene: Object, none: boolean, links: Array<Object>}>} 見本（番号の順）
 */
function backgroundAiExamples(scenes, truth, counts) {
  var linked = 0;
  var none = 0;
  return scenes.filter(function (scene) {
    var has = bgHas_(truth, String(scene.no));
    if (has && linked < counts.linked) { linked += 1; return true; }
    if (!has && none < counts.none) { none += 1; return true; }
    return false;
  }).map(function (scene) {
    var links = bgHas_(truth, String(scene.no)) ? truth[String(scene.no)] : [];
    return { scene: scene, none: links.length === 0, links: links };
  });
}

/**
 * 見本に使う作品と、答え合わせに使う作品に分ける（名前の順の先頭 exampleCount 作品が見本）。
 *
 * 作品の単位で分けるので、同じ連鎖（連鎖は作品の中にある）が両方に入らない。
 * @param {Array<string>} works 作品名
 * @param {number} exampleCount 見本に使う作品の数
 * @return {{examples: Array<string>, tests: Array<string>}} 分けた作品
 * @throws {Error} 答え合わせに使う作品が残らないとき
 */
function backgroundEvalSplit(works, exampleCount) {
  var sorted = works.slice().sort();
  var split = { examples: sorted.slice(0, exampleCount), tests: sorted.slice(exampleCount) };
  if (split.tests.length === 0) throw new Error('答え合わせに使う作品が残りません。見本の作品を減らしてください');
  return split;
}

// AI の下書きの行の link_id の頭。確認済が FALSE のあいだは下書き（人が確認済にすれば人の行として扱う）
var BACKGROUND_AI_ID_PREFIX = 'ai:';

// AI の結果の記録（_bg_ai_<作品>）の見出し。シーンごとに最新の 1 行（「無し」も残す）
var BACKGROUND_AI_LOG_HEADERS = ['シーン', '判定', '候補', '理由', '確信度', '語彙外', 'モデル', '実行', '作品'];

/** 確認済の行か（シートでは TRUE の文字のこともある）。 @private */
function bgAiConfirmed_(row) {
  return row['確認済'] === true || String(row['確認済']).toUpperCase() === 'TRUE';
}

/** AI の下書きの link_id。新しい連鎖は主体と名前で見分ける。 @private */
function bgAiLinkId_(no, link) {
  var chain = bgAiText_(link.chain_id);
  return BACKGROUND_AI_ID_PREFIX + no + ':' +
    (chain !== '' ? chain : 'new:' + bgAiText_(link.new_chain_subject) + '/' + bgAiText_(link.new_chain_name));
}

/** 同じシーン・同じ連鎖かを見分ける鍵（新しい連鎖は主体と名前）。 @private */
function bgAiPairKey_(no, chain, subject, name) {
  return String(no) + '\u0000' + (chain !== '' ? chain : 'new:' + subject + '/' + name);
}

// AI の印の種類ごとの、記録での見出し（知らない種類は語だけを出す）
var BACKGROUND_AI_MARK_LABELS = {
  unknown_major: '語彙に無い大',
  unknown_minor: '語彙に無い小',
  other_element: '別の要素の語',
  missing_parent: '親の大が無い小',
  wrong_parent: '親の大が違う'
};

/**
 * AI の印を、種類の分かる文にする（語彙に無い語と、親の大が違う語と、小カテゴリ未決を見分けるため）。
 * @param {{element: string, word: string, kind: string, expected: (string|undefined)}} mark 印
 * @return {string} 文
 */
function backgroundAiMarkText(mark) {
  if (mark.kind === 'minor_undecided') {
    var column = BACKGROUND_ELEMENT_COLUMNS[mark.element];
    return '小カテゴリ未決: ' + (column ? column.label : mark.element) + '「' + mark.word + '」';
  }
  var label = BACKGROUND_AI_MARK_LABELS[mark.kind];
  if (!label) return String(mark.word);
  return label + ': ' + mark.word + (mark.expected ? '（正しい大: ' + mark.expected + '）' : '');
}

/**
 * AI の答えを、シートに書く計画にする（シートは読まない・書かない）。
 *
 * - 候補は、確認済でない AI の下書きの行（link_id の頭が ai:）にする
 * - 人の行・取り込んだ行・確認済の下書きと同じシーン・同じ連鎖の候補は書かない（上書きしない）
 * - やり直したとき、当てたシーンの確認済でない下書きは、また出たならその行を書き換え、
 *   出なかったなら論理削除する（同じ link_id の行を 2 つにしない）
 * - 「無し」も含め、シーンごとの結果を記録の行にする
 * @param {Array<Object>} existing 今の _bg_links の行（見出しの名前をキーにした形）
 * @param {Array<{no: number, none: boolean, links: Array<Object>}>} results API の答え（scenes）
 * @param {{work: string, model: string, runAt: string, scenes: Object<string, {mid: string, sub: string}>,
 *     chains: Object<string, {subject: string, name: string}>}} options 作品・モデル・時刻・シーンと連鎖の情報
 * @return {{append: Array<Object>, update: Array<Object>, deleteIds: Array<string>, log: Array<Object>}} 計画
 */
function backgroundAiDraftPlan(existing, results, options) {
  var answered = {};
  results.forEach(function (result) { answered[String(result.no)] = true; });
  var kept = {};
  var drafts = {};
  existing.forEach(function (row) {
    if (bgAiDeleted_(row)) return;
    var id = bgAiText_(row.link_id);
    var scene = bgAiText_(row['シーン']);
    var isDraft = id.indexOf(BACKGROUND_AI_ID_PREFIX) === 0 && !bgAiConfirmed_(row);
    if (isDraft) {
      if (bgHas_(answered, scene)) drafts[id] = row;
      return;
    }
    kept[bgAiPairKey_(scene, bgAiText_(row['連鎖ID']), bgAiText_(row['背景史主体']), bgAiText_(row['連鎖名']))] = true;
  });

  var plan = { append: [], update: [], deleteIds: [], log: [] };
  var proposed = {};
  results.forEach(function (result) {
    var links = result.none === false ? (result.links || []) : [];
    var written = [];
    links.forEach(function (link) {
      var chain = bgAiText_(link.chain_id);
      var known = chain !== '' && bgHas_(options.chains, chain) ? options.chains[chain] : null;
      var subject = known ? known.subject : bgAiText_(link.new_chain_subject);
      var name = known ? known.name : bgAiText_(link.new_chain_name);
      if (bgHas_(kept, bgAiPairKey_(result.no, chain, subject, name))) return;
      var id = bgAiLinkId_(result.no, link);
      if (bgHas_(proposed, id)) return;
      proposed[id] = true;
      written.push(link);
      var scene = bgHas_(options.scenes, String(result.no)) ? options.scenes[String(result.no)] : {};
      var row = {};
      BACKGROUND_SHEET_HEADERS._bg_links.forEach(function (header) { row[header] = ''; });
      row['連鎖ID'] = chain;
      row['背景史主体'] = subject;
      row['連鎖名'] = name;
      row['シーン'] = result.no;
      row['中カテゴリ'] = bgAiText_(scene.mid);
      row['小カテゴリ'] = bgAiText_(scene.sub);
      Object.keys(BACKGROUND_ELEMENT_COLUMNS).forEach(function (key) {
        var columns = BACKGROUND_ELEMENT_COLUMNS[key];
        row[columns.major] = ((link[key] || {}).majors || []).join(',');
        row[columns.minor] = ((link[key] || {}).minors || []).join(',');
      });
      row['確認済'] = false;
      row.link_id = id;
      row.deleted = false;
      row['作品'] = options.work;
      (bgHas_(drafts, id) ? plan.update : plan.append).push(row);
    });
    var unknown = [];
    written.forEach(function (link) {
      (link.review || []).forEach(function (mark) {
        var text = backgroundAiMarkText(mark);
        if (unknown.indexOf(text) < 0) unknown.push(text);
      });
    });
    plan.log.push({
      'シーン': result.no,
      '判定': written.length > 0 ? '当たる' : '無し',
      '候補': written.map(function (link) {
        return bgAiText_(link.chain_id) || bgAiText_(link.new_chain_subject) + '/' + bgAiText_(link.new_chain_name);
      }).join(','),
      '理由': written.map(function (link) { return bgAiText_(link.reason); }).filter(String).join(' / '),
      '確信度': written.length > 0 ? Math.min.apply(null, written.map(function (link) { return Number(link.confidence) || 0; })) : '',
      '語彙外': unknown.join(','),
      'モデル': options.model,
      '実行': options.runAt,
      '作品': options.work
    });
  });
  Object.keys(drafts).forEach(function (id) {
    if (!bgHas_(proposed, id)) plan.deleteIds.push(id);
  });
  return plan;
}
