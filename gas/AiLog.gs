/**
 * AI の記録を Drive に書く（中身の組み立ては AiLogLogic.gs）。
 *
 * 置き場所は作品の「01_元データ」の中の「AIの記録」フォルダ。ファイルの一覧
 * （取り込みの選択肢）にフォルダは出ないので、元データの選択の邪魔にならない。
 * 作品の本文は入れない（AI が返した値だけ）。
 */

var AI_LOG_FOLDER_NAME = 'AIの記録';

/**
 * 1回の API の呼び出しで AI が返した値を、その実行の記録のファイルに書き足す。
 *
 * 記録は分析の本筋ではないので、失敗しても例外を投げずに false を返す
 * （記録のために分析を止めない）。
 *
 * @param {string} work 作品名
 * @param {string} kind 'panels' か 'paragraphs'
 * @param {number} startedAtMs その分析を始めた時刻（ミリ秒）。同じ実行は同じファイルになる
 * @param {string} model API が使ったモデル
 * @param {Array<Object>} rows API の応答の panels / paragraphs
 * @return {boolean} 書けたら true
 * @private
 */
function recordAiOutput_(work, kind, startedAtMs, model, rows) {
  try {
    var records = aiLogRecords(kind, rows, { model: model || '', at: new Date().toISOString() });
    if (records.length === 0) return true;
    var sourceId = ensureSourceFolder_(work);
    if (!sourceId) return false;
    var folder = childFolder_(DriveApp.getFolderById(sourceId), AI_LOG_FOLDER_NAME);
    var name = aiLogFileName(kind, startedAtMs);
    var header = { kind: kind, work: work, started_at: new Date(startedAtMs).toISOString() };
    var found = folder.getFilesByName(name);
    if (found.hasNext()) {
      var file = found.next();
      file.setContent(appendAiLog(file.getBlob().getDataAsString(), header, records));
    } else {
      folder.createFile(name, appendAiLog('', header, records));
    }
    return true;
  } catch (error) {
    console.warn('AI の記録を書けませんでした: ' + error.message);
    return false;
  }
}
