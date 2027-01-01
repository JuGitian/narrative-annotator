/**
 * 背景史の従来データの取り込みの純粋関数（JUL-650 の③）。SpreadsheetApp に触れない。
 *
 * 元は全体 PMO が正規化した TSV（作品の列を持ち、7 作品が 1 つのファイルに入る）。
 * 何度流しても重ならないよう、行ごとに鍵を付け、シートにある鍵の行は足さない。
 */

// 種類ごとの元のファイルと、行を見分ける列。counted は、同じ列の値の行が複数あるので、
// 出てくる順の番号を鍵に足すもの（全列が同じ行もあり、件数を合わせるために残す）。numeric は、BHG が数として扱う
// 通し番号の列（「01」と「1」を同じ鍵にする。作品名・連鎖ID などの文字の列は、そのまま比べる）
var BACKGROUND_IMPORT_SOURCES = {
  _bg_links: { file: '背景史連鎖.tsv', key: ['作品', '連鎖ID', 'シーン'], id: 'link_id', counted: true, numeric: ['シーン'] },
  _bg_chains: { file: '連鎖一覧.tsv', key: ['作品', '連鎖ID'], id: null, counted: false, numeric: [] },
  _bg_stories: { file: '背景史物語.tsv', key: ['作品', '登場人物', '背景史シーン'], id: 'story_id', counted: true, numeric: [] },
  _bg_scenes: { file: '本編シーン.tsv', key: ['作品', '全編シーン'], id: 'scene_id', counted: false, numeric: ['全編シーン'] }
};

/**
 * タブ区切りの文字を行に分ける。引用符で囲んだ欄の中の改行・タブ・二重の引用符を読む。空の行は飛ばす。
 * @param {string} text TSV
 * @return {Array<Array<string>>} 行（1 行目は見出し）
 */
function parseBackgroundTsv(text) {
  var rows = [];
  var row = [];
  var field = '';
  var quoted = false;
  var source = String(text || '');
  var pushRow = function () {
    row.push(field);
    field = '';
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };
  for (var i = 0; i < source.length; i++) {
    var ch = source.charAt(i);
    if (quoted) {
      if (ch === '"' && source.charAt(i + 1) === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === '\t') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      // CRLF の CR は飛ばす（LF で行を終える）
    } else if (ch === '\n') {
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) pushRow();
  return rows;
}

/**
 * 元の行を、作品ごとに、シートの列の並びの行にする。取り込む行は確認済にする（従来の分析は人が確かめた値）。
 *
 * @param {string} kind BACKGROUND_SHEET_KINDS のどれか
 * @param {Array<string>} sourceHeaders 元の見出し
 * @param {Array<Array<*>>} sourceRows 元のデータ行
 * @return {{byWork: Object<string, Array<Array<*>>>, ids: Object<string, Array<string>>,
 *     errors: Array<{row: number, reason: string}>}} 作品ごとの行と鍵、読めなかった行（row は元の行番号）
 * @throws {Error} 見分けに使う列が元に無いとき
 */
function backgroundImportRows(kind, sourceHeaders, sourceRows) {
  var spec = BACKGROUND_IMPORT_SOURCES[kind];
  var headers = BACKGROUND_SHEET_HEADERS[kind];
  spec.key.forEach(function (name) {
    if (sourceHeaders.indexOf(name) < 0) throw new Error(spec.file + ' に「' + name + '」の列がありません');
  });
  var at = function (row, name) {
    var index = sourceHeaders.indexOf(name);
    return index < 0 || row[index] === undefined || row[index] === null ? '' : row[index];
  };
  var result = { byWork: {}, ids: {}, errors: [] };
  var seen = {};
  var firstRow = {};
  sourceRows.forEach(function (source, i) {
    var work = String(at(source, '作品')).trim();
    if (work === '') {
      result.errors.push({ row: i + 2, reason: '作品が空です' });
      return;
    }
    var base = spec.key.map(function (name) { return backgroundKeyPart_(spec, name, at(source, name)); }).join('|');
    if (!spec.counted && bgHas_(firstRow, base)) {
      // 鍵を 1 つにする種類で同じ鍵が 2 つあると、片方しか取り込めず、BHG も重なりで見送る
      result.errors.push({ row: i + 2, reason: '同じ鍵の行が前にあります（' + firstRow[base] + ' 行目）: ' + base });
      return;
    }
    firstRow[base] = bgHas_(firstRow, base) ? firstRow[base] : i + 2;
    seen[base] = (bgHas_(seen, base) ? seen[base] : 0) + 1;
    var id = spec.counted ? base + '#' + seen[base] : base;
    var row = headers.map(function (name) {
      if (name === '作品') return work;
      if (name === '確認済') return true;
      if (name === 'deleted') return false;
      if (name === spec.id) return id;
      return at(source, name);
    });
    if (!result.byWork[work]) {
      result.byWork[work] = [];
      result.ids[work] = [];
    }
    result.byWork[work].push(row);
    result.ids[work].push(id);
  });
  return result;
}

/**
 * 行の鍵を返す（鍵の列が無い種類は、見分けに使う列をつなぐ）。
 * @private
 */
function backgroundRowKey_(kind, row) {
  var spec = BACKGROUND_IMPORT_SOURCES[kind];
  var headers = BACKGROUND_SHEET_HEADERS[kind];
  if (!spec.counted) {
    // 鍵を 1 つにする種類は、列の値から作り直す（前の版で「01」のまま付けた ID とも同じ鍵になる）
    return spec.key.map(function (name) { return backgroundKeyPart_(spec, name, row[headers.indexOf(name)]); }).join('|');
  }
  // 出てくる順の番号の付く種類は、付けた ID の末尾の通し番号（鍵の最後の列）だけを同じ決まりで直して比べる
  // （前の列に区切りの文字「|」が入っていても、末尾だけなら見分けられる）
  var id = String(row[headers.indexOf(spec.id)] || '');
  var lastName = spec.key[spec.key.length - 1];
  var hash = id.lastIndexOf('#');
  var bar = id.lastIndexOf('|', hash);
  if (hash < 0 || bar < 0 || spec.numeric.indexOf(lastName) < 0) return id;
  return id.slice(0, bar + 1) + backgroundKeyPart_(spec, lastName, id.slice(bar + 1, hash)) + id.slice(hash);
}

/**
 * シートに無い鍵の行だけを返す（消した行の鍵もあるものとして扱い、足し直さない）。
 * @param {string} kind 種類
 * @param {Array<Array<*>>} rows 取り込む行（backgroundImportRows の 1 作品分）
 * @param {Array<Array<*>>} existing シートのデータ行
 * @return {Array<Array<*>>} 足す行
 */
function backgroundRowsToAppend(kind, rows, existing) {
  var spec = BACKGROUND_IMPORT_SOURCES[kind];
  var headers = BACKGROUND_SHEET_HEADERS[kind];
  var have = {};
  existing.forEach(function (row) {
    var key = backgroundRowKey_(kind, row);
    var raw = spec.id ? String(row[headers.indexOf(spec.id)] || '')
      : spec.key.map(function (name) { return String(row[headers.indexOf(name)]); }).join('|');
    // 前の版で「03」と「3」を別に取り込んだ行は、直すと同じ鍵になる。どちらを残すか決められないので止める
    if (bgHas_(have, key) && have[key] !== raw) {
      throw new Error('シートの 2 つの行の鍵がぶつかります。通し番号の表記を揃えると同じになります（' + have[key] + ' と ' + raw + '）。' +
        '取り込みは止めました（背景史の行は書いていません）。' +
        (spec.counted
          // 出てくる順の番号は、元のデータの行の順と対応している。好きな値に変えると、次の取り込みで重なる
          ? spec.id + ' の列でこの 2 つの行を探し、元のデータの同じ連鎖・通し番号の行の出てくる順と照らして、' +
            'それぞれ正しい ID（末尾の「#番号」が出てくる順）に直してから'
          // 鍵は列の値から作るので、ID を変えても解消しない
          : 'この 2 つの行を元のデータと照らし、誤っているほうの ' + spec.key[spec.key.length - 1] + ' を正しい値に直してから') +
        '、もう一度選んでください（消した行も比べます）');
    }
    have[key] = raw;
  });
  return rows.filter(function (row) {
    var key = backgroundRowKey_(kind, row);
    if (bgHas_(have, key)) return false;
    have[key] = true;  // 1 度に足す行の中でも、同じ鍵は 1 つだけ
    return true;
  });
}

/**
 * 作品ごとの件数を、元のデータとシートで照合する。
 * @param {Object<string, number>} source 元のデータの作品ごとの件数
 * @param {Object<string, number>} sheet シートの作品ごとの件数（消した行を除く）
 * @return {{ok: boolean, rows: Array<{work: string, source: number, sheet: number, ok: boolean}>}}
 */
function backgroundCountCheck(source, sheet) {
  var works = Object.keys(source);
  Object.keys(sheet).forEach(function (work) { if (works.indexOf(work) < 0) works.push(work); });
  var rows = works.map(function (work) {
    var a = source[work] || 0;
    var b = sheet[work] || 0;
    return { work: work, source: a, sheet: b, ok: a === b };
  });
  return { ok: rows.every(function (row) { return row.ok; }), rows: rows };
}

/**
 * 鍵の 1 つの値。通し番号の列（spec.numeric）で数字だけの値は、数として書き直す
 * （「01」と「1」を同じ鍵にする。書き出しではどちらも 1 になるため）。ほかの列はそのまま。
 * @private
 */
function backgroundKeyPart_(spec, name, value) {
  var text = String(value === undefined || value === null ? '' : value).trim();
  if (spec.numeric.indexOf(name) < 0) return text;
  return /^[0-9]+$/.test(text) ? String(Number(text)) : text;
}
