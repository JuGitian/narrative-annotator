/**
 * AI の記録の純粋関数（シートと Drive に触らない）。
 *
 * 分析者がシートやビューワーで値を直すと、その列の AI の値は消える（AI と人の値を
 * 分けて持つのは bbox_ai / bbox_final だけ）。後で「AI の値」と「人が直した値」を
 * 比べて AI の質を測れるよう、分析のたびに AI が返した値を JSON に残す。
 * 人が入力済みでシートに書かなかった値も、AI の提案として残す。
 *
 * 置き場所と書き込みは AiLog.gs。テスト: node gas/tests/run_tests.js
 */

var AI_LOG_FORMAT = 'narrative-annotator-ai-log';
var AI_LOG_VERSION = 1;

// 種類ごとの ID の列と、単位（コマ・段落）ごとの項目の名前
var AI_LOG_KINDS = {
  panels: { id: 'panel_id', characters: 'panel_characters', emotions: 'panel_emotions', extra: [] },
  paragraphs: {
    id: 'paragraph_id', characters: 'paragraph_characters', emotions: 'paragraph_emotions',
    extra: ['speaker', 'viewpoint', 'flashback']
  }
};

// どちらの種類でも残す項目（API の応答の名前のまま）
var AI_LOG_COMMON_FIELDS = [
  'scene', 'subject', 'mid_category', 'sub_category', 'object', 'summary',
  'scene_characters', 'scene_emotions', 'confidence', 'category_status', 'reason'
];

/**
 * 記録のファイル名。1回の分析（開始時刻）ごとに1ファイル。
 * @param {string} kind 'panels' か 'paragraphs'
 * @param {number} startedAtMs 分析を始めた時刻（ミリ秒）
 * @return {string} 例: ai_panels_20261225-124005Z.json
 */
function aiLogFileName(kind, startedAtMs) {
  var iso = new Date(startedAtMs).toISOString(); // 2026-12-25T12:40:05.000Z
  var stamp = iso.slice(0, 10).replace(/-/g, '') + '-' + iso.slice(11, 19).replace(/:/g, '') + 'Z';
  return 'ai_' + kind + '_' + stamp + '.json';
}

/**
 * API の応答の行から、残す項目だけを取り出す。
 *
 * ID かシーンの無い行（API がシーンを決めなかった行）は残さない。
 *
 * @param {string} kind 'panels' か 'paragraphs'
 * @param {Array<Object>} rows API の応答の panels / paragraphs
 * @param {{model: string, at: string}} meta 使ったモデルと記録の時刻
 * @return {Array<Object>} 記録の行
 */
function aiLogRecords(kind, rows, meta) {
  var spec = AI_LOG_KINDS[kind];
  if (!spec) throw new Error('AI の記録の種類が不明です: ' + kind);
  var records = [];
  (rows || []).forEach(function (row) {
    var id = row[spec.id];
    if (id === undefined || id === null || id === '') return;
    if (row.scene === undefined || row.scene === null) return;
    var record = { id: String(id) };
    AI_LOG_COMMON_FIELDS.forEach(function (field) {
      if (field === 'scene_characters') {
        record.scene_characters = row.scene_characters;
        record.unit_characters = row[spec.characters];
        return;
      }
      if (field === 'scene_emotions') {
        record.scene_emotions = row.scene_emotions;
        record.unit_emotions = row[spec.emotions];
        return;
      }
      record[field] = row[field];
    });
    spec.extra.forEach(function (field) { record[field] = row[field]; });
    record.model = meta.model;
    record.at = meta.at;
    records.push(record);
  });
  return records;
}

/**
 * 記録のファイルの中身に、行を書き足した新しい中身を返す。
 *
 * 中身が空なら新しく作る。読めない中身は捨てずに unreadable_previous に残す
 * （記録を消すと、比べる元が無くなるため）。
 *
 * @param {string} existing 今のファイルの中身（無ければ空文字）
 * @param {{kind: string, work: string, started_at: string}} header 記録の見出し
 * @param {Array<Object>} records 書き足す行
 * @return {string} 新しい中身（JSON）
 */
function appendAiLog(existing, header, records) {
  var log = null;
  var unreadable = '';
  if (existing) {
    try {
      log = JSON.parse(existing);
    } catch (error) {
      unreadable = existing;
    }
  }
  if (!log || !Array.isArray(log.records)) {
    log = {
      format: AI_LOG_FORMAT, version: AI_LOG_VERSION,
      kind: header.kind, work: header.work, started_at: header.started_at, records: []
    };
    if (unreadable) log.unreadable_previous = unreadable;
  }
  log.records = log.records.concat(records);
  return JSON.stringify(log);
}
