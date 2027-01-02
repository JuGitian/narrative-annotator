/**
 * 背景史の AI の下書きを確かめる画面の純粋関数（JUL-667）。
 *
 * 承認者が 1 件ずつ「正しい・違う・直す」を押し、人の判定・人の備考・確認済の 3 列だけを書く。
 * 承認者がシートに直接書いた値は上書きせず、この画面で書いた値だけを変更・取り消しできる。
 * gas/tests/run_tests.js（Node）でテストする。
 */

/** 確かめる対象のタブの名前の頭と、その種類。 */
var BG_REVIEW_TAB_KINDS = [
  { prefix: '_bg_poc_', kind: 'poc' },  // PoC の結果（ページの画像から AI が付けたもの）
  { prefix: '_bg_ai_', kind: 'ai' }     // 本番の流れの AI の下書き
];

/** 「直す」で書く備考の 1 行の形。後で機械が読めるよう、決まった形にする。 */
var BG_FIX_NOTE_LINE = /^直す: [^=]+ = .*$/;

/**
 * タブの名前から、確かめる対象の種類を返す。
 * @param {string} name タブの名前
 * @return {?string} 'poc' か 'ai'。対象でなければ null
 */
function bgReviewTabKind(name) {
  var text = String(name || '');
  for (var i = 0; i < BG_REVIEW_TAB_KINDS.length; i++) {
    if (text.indexOf(BG_REVIEW_TAB_KINDS[i].prefix) === 0) return BG_REVIEW_TAB_KINDS[i].kind;
  }
  return null;
}

/**
 * 書いてよいスプレッドシートか。元のシートに書かないよう、名前が「【控え」で始まるものだけにする。
 * @param {string} name スプレッドシートの名前
 * @return {boolean}
 */
function isReviewCopyName(name) {
  return String(name || '').indexOf('【控え') === 0;
}

/**
 * 行を見分けるキー（話・シーン・主体・連鎖名）。行の位置では見分けない。
 * @param {Object} row 見出しの名前をキーにした行
 * @return {string}
 */
function bgReviewRowKey(row) {
  return [row['話'], row['シーン'], row['主体'], row['連鎖名']].map(function (v) {
    return String(v === undefined || v === null ? '' : v);
  }).join('\u0000');
}

/**
 * 確かめる順。有りの行を確信度の低い順に先に（答えの揺れは確信度の低い行に集まるため）、無しの行を元の順で後に。
 * 確信度の無い有りの行は、有りの最後に置く。
 * @param {Array<Object>} rows 見出しの名前をキーにした行
 * @return {number[]} 行の位置の並び
 */
function orderBgReviewRows(rows) {
  var confidence = function (row) {
    var text = String(row['確信度'] === undefined || row['確信度'] === null ? '' : row['確信度']).trim();
    return text === '' || isNaN(Number(text)) ? Infinity : Number(text);
  };
  var has = [];
  var none = [];
  rows.forEach(function (row, index) {
    (String(row['背景史']).trim() === '有り' ? has : none).push(index);
  });
  has.sort(function (a, b) {
    var ca = confidence(rows[a]);
    var cb = confidence(rows[b]);
    if (ca === cb) return a - b;
    return ca < cb ? -1 : 1;
  });
  return has.concat(none);
}

/**
 * 根拠の文（例「12-3（p012-abcd）, 13-1」）を、ページ・コマの読み順・panel_id に分ける。
 * @param {string} text 根拠の列の値
 * @return {Array<{page: number, panel: number, panelId: string}>}
 */
function parseBgEvidence(text) {
  var found = [];
  var pattern = /(\d+)-(\d+)(?:（([^）]*)）)?/g;
  var match;
  while ((match = pattern.exec(String(text || ''))) !== null) {
    found.push({ page: Number(match[1]), panel: Number(match[2]), panelId: match[3] || '' });
  }
  return found;
}

/**
 * 「直す」で直した値を、備考に書く決まった形にする（1 項目 1 行「直す: 項目名 = 直した値」）。
 * @param {Array<{field: string, value: string}>} changes 直した項目
 * @return {string}
 */
function formatBgFixNote(changes) {
  return changes.map(function (change) {
    return '直す: ' + change.field + ' = ' + String(change.value || '');
  }).join('\n');
}

/**
 * 備考が、この画面の書いた形（または空）か。承認者の文があれば false。
 * @param {string} note 人の備考の値
 * @return {boolean}
 */
function isBgFixNote(note) {
  return String(note || '').split('\n').every(function (line) {
    return line.trim() === '' || BG_FIX_NOTE_LINE.test(line);
  });
}

/**
 * 押したボタンから、人の判定の値を決める。
 * @param {string} button 「正しい」「違う」「直す」「取り消し」
 * @param {boolean} hasBackground AI が背景史を有りとした行か
 * @return {string} 人の判定の値（取り消しは空）
 */
function bgJudgeForButton(button, hasBackground) {
  if (button === '正しい' || button === '直す') return '正しい';  // 直すは、有無は合っていて要素だけが違う
  if (button === '違う') return hasBackground ? '違う' : '見落とし';
  return '';
}

/** 3 列が同じ値か。 @private */
function sameBgReviewValues_(a, b) {
  return String(a.judge || '') === String(b.judge || '') && String(a.note || '') === String(b.note || '') &&
    (a.checked === true) === (b.checked === true);
}

/**
 * 1 行を書いてよいかを決める。
 *
 * 書いてよいのは、3 列が空の行か、この画面が書いた値のまま（記録と同じ）の行だけ。
 * 承認者がシートに直接書いた値や、備考にある承認者の文は上書きしない。
 *
 * @param {{judge: string, note: string, checked: boolean}} current 保存の時点のシートの値
 * @param {?{judge: string, note: string, checked: boolean}} record この画面が前に書いた値（無ければ null）
 * @param {{judge: string, note: string, checked: boolean}} edit 書きたい値
 * @return {{action: string, values: (Object|undefined), reason: (string|undefined)}}
 */
function planBgReviewWrite(current, record, edit) {
  var blank = sameBgReviewValues_(current, { judge: '', note: '', checked: false });
  var mine = record !== null && record !== undefined && sameBgReviewValues_(current, record);
  if (blank || mine) return { action: 'write', values: edit };
  if (!isBgFixNote(current.note)) return { action: 'skip', reason: '備考に承認者の文がある' };
  return { action: 'skip', reason: 'シートに直接書いた値がある' };
}
