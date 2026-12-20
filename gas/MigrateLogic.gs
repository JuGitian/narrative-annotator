/**
 * 列の並べ替えに伴うデータ移行（純粋関数）。
 *
 * 列の順番を変えると、既存の行は中身が別の列として読まれる。bbox や
 * panel_id が1つずれるだけで表示も書き戻しも壊れるため、位置ではなく
 * **見出しの名前**で対応づけて並べ替える。
 *
 * シートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

/**
 * 見出しの名前を突き合わせ用に整える。
 * @param {*} name 見出し
 * @return {string} 前後の空白を除いた文字列
 * @private
 */
function normalizeHeader_(name) {
  return String(name === null || name === undefined ? '' : name).trim();
}

/**
 * 見出しの名前を頼りに、行を新しい列順へ並べ替える。
 *
 * 新しく増えた列は空文字で埋め、無くなった列は捨てる。値は型を変えずに
 * 移す（確認済のチェックボックスは false のまま保つ必要がある）。
 *
 * @param {Array<*>} oldHeaders 現在の見出し行
 * @param {Array<string>} newHeaders 新しい見出し行
 * @param {Array<Array<*>>} rows 現在のデータ行
 * @return {Array<Array<*>>} 新しい列順の行
 */
function remapRowsByHeader(oldHeaders, newHeaders, rows) {
  var indexByName = {};
  (oldHeaders || []).forEach(function (name, index) {
    var key = normalizeHeader_(name);
    // 同名の見出しがあれば先に現れた方を使う
    if (key !== '' && indexByName[key] === undefined) indexByName[key] = index;
  });

  return (rows || []).map(function (row) {
    return (newHeaders || []).map(function (name) {
      var index = indexByName[normalizeHeader_(name)];
      if (index === undefined) return '';
      var value = row[index];
      return value === undefined ? '' : value;
    });
  });
}

/**
 * 並べ替えが必要かを判定する。
 *
 * 見出しが1つも無いシート（まだ作られていない）は対象外。
 *
 * @param {Array<*>} oldHeaders 現在の見出し行
 * @param {Array<string>} newHeaders 新しい見出し行
 * @return {boolean} 並べ替えが要るか
 */
function needsColumnMigration(oldHeaders, newHeaders) {
  var current = (oldHeaders || [])
    .map(normalizeHeader_)
    .filter(function (name) { return name !== ''; });
  if (current.length === 0) return false;

  var expected = (newHeaders || []).map(normalizeHeader_);
  if (current.length !== expected.length) return true;
  return current.some(function (name, index) { return name !== expected[index]; });
}

/**
 * `_meta` の行を、新しい項目一覧へ名前で対応づけ直す。
 *
 * 項目を増減させたときに、位置で書き直すと値が別の項目の欄へずれる。
 * panels の列と同じく、名前で突き合わせて移す。
 *
 * @param {Array<Array<*>>} rows 現在の行（[項目, 値] の並び）
 * @param {Array<string>} keys 新しい項目一覧
 * @return {Array<Array<*>>} 新しい並びの行
 */
function remapMetaRows(rows, keys) {
  var valueByKey = {};
  (rows || []).forEach(function (row) {
    var key = normalizeHeader_(row && row[0]);
    if (key !== '' && valueByKey[key] === undefined) {
      valueByKey[key] = row[1] === undefined || row[1] === null ? '' : row[1];
    }
  });

  return (keys || []).map(function (key) {
    var value = valueByKey[normalizeHeader_(key)];
    return [key, value === undefined ? '' : value];
  });
}
