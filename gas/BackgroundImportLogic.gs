/**
 * 背景史の従来データの取り込みの純粋関数（JUL-650 の③）。SpreadsheetApp に触れない。
 *
 * 元は全体 PMO が正規化した TSV（作品の列を持ち、7 作品が 1 つのファイルに入る）。
 * 何度流しても重ならないよう、行ごとに鍵を付け、シートにある鍵の行は足さない。
 */

// 種類ごとの元のファイルと、行を見分ける列。counted は、同じ列の値の行が複数あるので、
// 出てくる順の番号を鍵に足すもの（全列が同じ行もあり、件数を合わせるために残す）
var BACKGROUND_IMPORT_SOURCES = {
  _bg_links: { file: '背景史連鎖.tsv', key: ['作品', '連鎖ID', 'シーン'], id: 'link_id', counted: true },
  _bg_chains: { file: '連鎖一覧.tsv', key: ['作品', '連鎖ID'], id: null, counted: false },
  _bg_stories: { file: '背景史物語.tsv', key: ['作品', '登場人物', '背景史シーン'], id: 'story_id', counted: true },
  _bg_scenes: { file: '本編シーン.tsv', key: ['作品', '全編シーン'], id: 'scene_id', counted: false }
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
  sourceRows.forEach(function (source, i) {
    var work = String(at(source, '作品')).trim();
    if (work === '') {
      result.errors.push({ row: i + 2, reason: '作品が空です' });
      return;
    }
    var base = spec.key.map(function (name) { return String(at(source, name)).trim(); }).join('|');
    seen[base] = (seen[base] || 0) + 1;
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
  if (spec.id) return String(row[headers.indexOf(spec.id)] || '');
  return spec.key.map(function (name) { return String(row[headers.indexOf(name)] || '').trim(); }).join('|');
}

/**
 * シートに無い鍵の行だけを返す（消した行の鍵もあるものとして扱い、足し直さない）。
 * @param {string} kind 種類
 * @param {Array<Array<*>>} rows 取り込む行（backgroundImportRows の 1 作品分）
 * @param {Array<Array<*>>} existing シートのデータ行
 * @return {Array<Array<*>>} 足す行
 */
function backgroundRowsToAppend(kind, rows, existing) {
  var have = {};
  existing.forEach(function (row) { have[backgroundRowKey_(kind, row)] = true; });
  return rows.filter(function (row) { return !have[backgroundRowKey_(kind, row)]; });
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
