/**
 * ページ画像の後片付け。
 *
 * 画像の保存が常に新規作成だったため、同じページを取り込み直すたびに
 * 同名のファイルが Drive に溜まっていた。保存側は直したが、既に溜まった
 * 分は消えないので、メニュー「データを整える」から一緒に片付ける。
 */

/**
 * 作業対象の作品の画像フォルダを見て、捨ててよい重複を調べる。
 *
 * 作品が未登録だったりフォルダを開けなかったりしても、整理全体は
 * 止めない（画像は無かったものとして扱う）。
 *
 * @param {string=} workName 作品名（省略すると作業対象の作品）
 * @return {{files: Array<Object>, trashIds: string[]}} 全ファイルと捨てる分
 * @private
 */
function surveyDuplicateImages_(workName) {
  var empty = { files: [], trashIds: [] };
  var work = workName || getActiveWork();
  if (!work) return empty;

  try {
    var folderId = ensurePagesFolder_(work);
    if (!folderId) return empty;

    var folder = DriveApp.getFolderById(folderId);
    var files = [];
    var iterator = folder.getFiles();
    while (iterator.hasNext()) {
      var file = iterator.next();
      files.push({ id: file.getId(), name: file.getName(), file: file });
    }

    return {
      files: files,
      // シートが参照しているファイルは残すので、表示は変わらない
      trashIds: duplicateImageFileIds(files, referencedImageIds_(work))
    };
  } catch (error) {
    return empty;
  }
}

/**
 * 重複したページ画像をゴミ箱へ移す。
 *
 * @param {Array<Object>} files フォルダ内の全ファイル
 * @param {string[]} trashIds 捨てるファイルの ID
 * @return {number} 実際に捨てた数
 * @private
 */
function trashImageFiles_(files, trashIds) {
  if (!trashIds || trashIds.length === 0) return 0;

  var shouldTrash = {};
  trashIds.forEach(function (id) { shouldTrash[id] = true; });

  var trashed = 0;
  (files || []).forEach(function (entry) {
    if (!shouldTrash[entry.id]) return;
    try {
      entry.file.setTrashed(true);
      trashed += 1;
    } catch (error) {
      // 権限が無いなどで消せないものは飛ばす
    }
  });
  return trashed;
}

/**
 * シートが参照しているページ画像のファイル ID を集める。
 *
 * @param {string} work 作品名
 * @return {Object<string, boolean>} ファイル ID → true
 * @private
 */
function referencedImageIds_(work) {
  var sheet = existingWorkSheet_('pages', work);
  var referenced = {};
  if (!sheet || sheet.getLastRow() < 2) return referenced;

  sheet.getRange(2, 1, sheet.getLastRow() - 1, PAGES_COLUMN_COUNT).getValues()
    .forEach(function (row) {
      if (!sameWork(row[PAGES_COL.WORK - 1], work)) return;
      var id = String(row[PAGES_COL.IMAGE_FILE_ID - 1] || '');
      if (id) referenced[id] = true;
    });
  return referenced;
}
