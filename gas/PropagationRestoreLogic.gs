/**
 * #74 の不具合で上書きされた値を、スプレッドシートの版のコピーから戻すための
 * 純粋関数（docs/PROPAGATION_74.md の案 A）。
 *
 * 怪しいシーン（findPropagationDamage）の怪しい列だけを、コマ（panel_id）ごとに
 * 「今の値・版の値」で並べて判定する。書き戻すのは「版の値に戻す」の行だけ。
 * 列の対応は DAMAGE_FIELDS_（PropagationDamageLogic.gs）。
 */

// 判定の表示の名前
var RESTORE_STATUS_LABELS_ = {
  restore: '版の値に戻す',
  same: '版も同じ値（戻さない。版が伝播の後かもしれない）',
  'old-empty': '版では空（戻さない。まだ分析していなかった）',
  missing: '版にこのコマが無い（戻さない）'
};

/**
 * コピーの URL か ID から、スプレッドシートの ID を取り出す。
 * @param {string} text 分析者が貼った文
 * @return {string} ID。読めなければ空
 */
function spreadsheetIdFromText(text) {
  var value = String(text == null ? '' : text).trim();
  var match = value.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/);
  if (match) return match[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(value) ? value : '';
}

/**
 * 版のコピーのコマのシートを、見出しの名前で読み、panel_id で引ける形にする。
 * 古い版は列の並びが今と違うことがあるので、位置では読まない。
 *
 * @param {Array<string>} headers 1行目
 * @param {Array<Array<*>>} values 2行目以降
 * @param {string} workName 作品名。「作品」列があれば、その作品の行だけを使う
 * @return {Object<string, Object>} panel_id → {subject, midCat, ...}
 */
function oldRowsByPanel(headers, values, workName) {
  var text = function (value) { return String(value == null ? '' : value).trim(); };
  var at = {};
  headers.forEach(function (name, i) { at[text(name)] = i; });
  if (at.panel_id === undefined) return {};
  var out = {};
  values.forEach(function (row) {
    var id = text(row[at.panel_id]);
    if (id === '') return;
    if (at['作品'] !== undefined && text(row[at['作品']]) !== '' && text(row[at['作品']]) !== workName) return;
    var entry = {};
    DAMAGE_FIELDS_.forEach(function (pair) {
      entry[pair[0]] = at[pair[1]] === undefined ? '' : text(row[at[pair[1]]]);
    });
    out[id] = entry;
  });
  return out;
}

/**
 * 怪しいシーンの怪しい列を、コマごとに今の値と版の値で並べて判定する。
 *
 * @param {Array<Object>} items findPropagationDamage の結果
 * @param {Array<Object>} currentRows 今のコマの行（panelId を持つ）
 * @param {Object<string, Object>} oldByPanel oldRowsByPanel の結果
 * @return {{entries: Array<Object>, counts: Object<string, number>}} 並べた行と、判定ごとの数
 */
function planPropagationRestore(items, currentRows, oldByPanel) {
  var text = function (value) { return String(value == null ? '' : value).trim(); };
  var keyOf = function (volume, title, scene) { return [text(volume), text(title), text(scene)].join('\t'); };
  var labelToKey = {};
  DAMAGE_FIELDS_.forEach(function (pair) { labelToKey[pair[1]] = pair[0]; });

  var rowsByScene = {};
  currentRows.forEach(function (row) {
    var key = keyOf(row.volume, row.title, row.scene);
    (rowsByScene[key] = rowsByScene[key] || []).push(row);
  });

  var entries = [];
  var counts = { restore: 0, same: 0, 'old-empty': 0, missing: 0 };
  items.forEach(function (item) {
    (rowsByScene[keyOf(item.volume, item.title, item.scene)] || []).forEach(function (row) {
      var old = oldByPanel[text(row.panelId)];
      item.fields.forEach(function (label) {
        var field = labelToKey[label];
        var current = text(row[field]);
        var before = old ? text(old[field]) : '';
        var status = !old ? 'missing' : (before === current ? 'same' : (before === '' ? 'old-empty' : 'restore'));
        counts[status] += 1;
        entries.push({
          volume: item.volume, title: item.title, scene: item.scene, panelId: text(row.panelId),
          field: field, label: label, current: current, old: before, status: status
        });
      });
    });
  });
  return { entries: entries, counts: counts };
}

/**
 * 並べた行を、表計算に貼れるタブ区切りの文にする（見出しつき）。
 * @param {string} workName 作品名
 * @param {Array<Object>} entries planPropagationRestore の entries
 * @return {string} TSV
 */
function propagationRestoreTsv(workName, entries) {
  var cell = function (value) { return String(value == null ? '' : value).replace(/[\t\r\n]+/g, ' '); };
  var lines = ['作品\t巻\t話\tシーン\tpanel_id\t列\t今の値\t版の値\t判定'];
  entries.forEach(function (e) {
    lines.push([workName, e.volume, e.title, e.scene, e.panelId, e.label, e.current, e.old,
      RESTORE_STATUS_LABELS_[e.status]].map(cell).join('\t'));
  });
  return lines.join('\n');
}

/**
 * 書き戻す値を、panel_id ごとにまとめる。「版の値に戻す」の行だけを使う。
 * @param {Array<Object>} entries planPropagationRestore の entries
 * @return {Object<string, Object<string, string>>} panel_id → {項目: 版の値}
 */
function propagationRestoreWrites(entries) {
  var out = {};
  entries.forEach(function (e) {
    if (e.status !== 'restore') return;
    (out[e.panelId] = out[e.panelId] || {})[e.field] = e.old;
  });
  return out;
}
