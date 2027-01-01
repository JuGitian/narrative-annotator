/**
 * panels / pages / _meta シートの読み書き。
 *
 * 規約（CLAUDE.md）:
 * - bbox_ai は検出時に一度だけ書く。以後上書きしない
 * - 座標は正規化 0〜1 の "x,y,w,h" 文字列
 * - 表示・分析には bbox_final || bbox_ai を使う
 * - 削除は deleted = TRUE の論理削除
 */

/**
 * /detect のレスポンスをシートへ書き込む。
 *
 * panels には 1 コマ = 1 行を読み順で追加し、コマ列（話内通し番号）は
 * 同一の巻数+タイトルの既存最大値から続きを振る。
 *
 * @param {Object} result /detect のレスポンス JSON
 * @param {string} volume 巻数
 * @param {string} title タイトル
 * @param {boolean} isSpread 見開きか
 * @return {{pageCount: number, panelCount: number}} 取り込んだ件数
 */
function writeDetectionResult(result, work, volume, title, isSpread) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var panelsSheet = panelsSheetFor_(work);
  var pagesSheet = pagesSheetFor_(work);
  if (!panelsSheet || !pagesSheet) {
    throw new Error('シートがありません。先に「初期セットアップ」を実行してください');
  }

  // 既に取り込んだページは飛ばす。GAS が待ちきれず再試行しても
  // サーバー側は成功していることがあり、そのまま書くと二重になる
  var imported = importedPagesInVolume_(panelsSheet, work, volume);
  var pages = pagesNotYetImported(imported, result.pages);
  var skipped = result.pages.length - pages.length;

  var koma = maxKomaInVolume_(panelsSheet, work, volume);
  // 話構成が読み取り済みなら、ページから話タイトルを自動で割り当てる
  var chapters = readChapters(work, volume);
  var panelRows = [];
  var pageRows = [];

  pages.forEach(function (page) {
    var pageTitle = chapterTitleForPage(chapters, page.page) || title;
    page.panels.forEach(function (panel) {
      koma += 1;
      var row = new Array(PANELS_COLUMN_COUNT).fill('');
      row[PANELS_COL.WORK - 1] = work;
      row[PANELS_COL.VOLUME - 1] = volume;
      row[PANELS_COL.TITLE - 1] = pageTitle;
      row[PANELS_COL.PAGE - 1] = page.page;
      row[PANELS_COL.KOMA - 1] = koma;
      row[PANELS_COL.CONF - 1] = panel.conf;
      row[PANELS_COL.CHECKED - 1] = false;
      row[PANELS_COL.PANEL_ID - 1] = newPanelId(page.page);
      row[PANELS_COL.ORDER - 1] = panel.order;
      row[PANELS_COL.BBOX_AI - 1] = bboxToString_(panel.bbox);
      row[PANELS_COL.DELETED - 1] = false;
      panelRows.push(row);
    });

    var imageFileId = page.image_file_id || '';
    if (!imageFileId && page.image_base64) {
      imageFileId = savePageImage_(
        work, volume, page.page,
        page.image_base64, page.image_mime || 'image/jpeg'
      );
    }

    pageRows.push({
      page: page.page,
      imageFileId: imageFileId,
      width: page.width,
      height: page.height,
      coverage: page.coverage,
      panelCount: page.panels.length,
      isSpread: Boolean(isSpread)
    });
  });

  if (panelRows.length > 0) {
    var firstRow = panelsSheet.getLastRow() + 1;
    panelsSheet
      .getRange(firstRow, 1, panelRows.length, PANELS_COLUMN_COUNT)
      .setValues(panelRows);
    // 追記した行にだけチェックボックスを付ける（全行に入れると
    // getLastRow が膨らみ、次の追記が空行の下から始まる）
    insertCheckboxesKeepingValues_(panelsSheet.getRange(firstRow, PANELS_COL.CHECKED, panelRows.length, 1));
  }
  upsertPageRows_(pagesSheet, work, volume, pageRows);

  updateMeta_(result);
  clearViewerCache();
  return {
    pageCount: pageRows.length,
    panelCount: panelRows.length,
    skippedPages: skipped
  };
}

/**
 * pages シートのページ行を作る、または更新する。
 *
 * 作品構造の読み取りが先に同じページの行を作っているので、追記だけ
 * すると同じページが二重に並ぶ。巻とページ番号で既存行を探して
 * 上書きし、無いときだけ追記する。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet pages シート
 * @param {string} volume 巻数
 * @param {Array<Object>} entries ページ情報
 * @private
 */
function upsertPageRows_(sheet, work, volume, entries) {
  if (!entries.length) return;

  var rowByKey = pageRowIndex_(sheet);
  var appended = [];

  entries.forEach(function (entry) {
    // 作品・巻を持たない古い行（列を足す前のデータ）は、この作品・巻の
    // ものとみなして引き取る。取り込み直さなくても移行できるようにする
    var row = rowByKey[pageKey(work, volume, entry.page)] ||
      rowByKey[pageKey(work, '', entry.page)] ||
      rowByKey[pageKey('', volume, entry.page)] ||
      rowByKey[pageKey('', '', entry.page)];

    var values = [[
      entry.page, entry.imageFileId, entry.width, entry.height,
      entry.coverage, entry.panelCount, entry.isSpread
    ]];
    if (row) {
      sheet.getRange(row, PAGES_COL.PAGE, 1, PAGES_COL.IS_SPREAD).setValues(values);
      sheet.getRange(row, PAGES_COL.VOLUME, 1, 2).setValues([[volume, work]]);
      return;
    }
    var line = new Array(PAGES_COLUMN_COUNT).fill('');
    line[PAGES_COL.PAGE - 1] = entry.page;
    line[PAGES_COL.IMAGE_FILE_ID - 1] = entry.imageFileId;
    line[PAGES_COL.WIDTH - 1] = entry.width;
    line[PAGES_COL.HEIGHT - 1] = entry.height;
    line[PAGES_COL.COVERAGE - 1] = entry.coverage;
    line[PAGES_COL.PANEL_COUNT - 1] = entry.panelCount;
    line[PAGES_COL.IS_SPREAD - 1] = entry.isSpread;
    line[PAGES_COL.VOLUME - 1] = volume;
    line[PAGES_COL.WORK - 1] = work;
    appended.push(line);
  });

  if (!appended.length) return;
  var startRow = sheet.getLastRow() + 1;
  ensureDataRows_(sheet, startRow - 1 + appended.length);
  sheet.getRange(startRow, 1, appended.length, PAGES_COLUMN_COUNT)
    .setValues(appended);
}

/**
 * panels の行が対象の作品・巻に属するか判定する。
 *
 * 作品・巻の列を足す前のデータは空なので、空は「不明」として受け入れる
 * （取り込み直さなくても扱えるようにするため。[[sameVolume]]）。
 *
 * @param {Array<*>} row panels の1行
 * @param {string} work 対象の作品
 * @param {string} volume 対象の巻
 * @return {boolean} 対象に含めてよいか
 * @private
 */
function samePanelScope_(row, work, volume) {
  return sameVolume(row[PANELS_COL.VOLUME - 1], volume) &&
    sameWork(row[PANELS_COL.WORK - 1], work);
}

/**
 * pages シートの「作品/巻/ページ」→ 行番号の対応を作る。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet pages シート
 * @return {Object<string, number>} キー → 行番号
 * @private
 */
function pageRowIndex_(sheet) {
  var lastRow = sheet.getLastRow();
  var index = {};
  if (lastRow < 2) return index;

  sheet.getRange(2, 1, lastRow - 1, PAGES_COLUMN_COUNT).getValues()
    .forEach(function (row, offset) {
      var page = Number(row[PAGES_COL.PAGE - 1]);
      if (!(page >= 1)) return;
      var key = pageKey(
        row[PAGES_COL.WORK - 1], row[PAGES_COL.VOLUME - 1], page
      );
      // 重複があれば先に現れた行を正とする
      if (!index[key]) index[key] = offset + 2;
    });
  return index;
}

/**
 * base64 のページ画像を Drive の PAGES_FOLDER_ID フォルダへ保存する。
 *
 * ユーザー権限で保存する（サービスアカウントは My Drive に容量を
 * 持たないため、API 側ではなくここで保存する）。
 *
 * @param {string} volume 巻数
 * @param {number} pageNumber ページ番号
 * @param {string} base64Image base64 エンコードされた画像
 * @param {string} mimeType 画像の MIME タイプ（例 image/jpeg）
 * @return {string} 作成したファイルの ID。フォルダ未設定・失敗時は空文字
 * @private
 */
function savePageImage_(work, volume, pageNumber, base64Image, mimeType) {
  var folderId = ensurePagesFolder_(work);
  if (!folderId) return '';
  try {
    var name = pageImageName(work, volume, pageNumber, mimeType);
    var folder = DriveApp.getFolderById(folderId);
    var blob = Utilities.newBlob(
      Utilities.base64Decode(base64Image), mimeType, name
    );
    var created = folder.createFile(blob);

    // 同じページを取り込み直すたびに同名ファイルが増えないよう、
    // 古いものを捨てる。Drive は同名を許すので放っておくと溜まり続ける
    // （先に作ってから捨てるので、作成に失敗しても古い方は残る）
    trashOtherFilesNamed_(folder, name, created.getId());
    return created.getId();
  } catch (error) {
    // 画像保存の失敗で取込全体を止めない（ビューワーはプレースホルダ表示）
    return '';
  }
}

/**
 * フォルダ内の同名ファイルのうち、指定した1つ以外をゴミ箱へ移す。
 *
 * @param {GoogleAppsScript.Drive.Folder} folder 対象フォルダ
 * @param {string} name ファイル名
 * @param {string} keepId 残すファイルの ID
 * @private
 */
function trashOtherFilesNamed_(folder, name, keepId) {
  try {
    var files = folder.getFilesByName(name);
    while (files.hasNext()) {
      var file = files.next();
      if (file.getId() !== keepId) file.setTrashed(true);
    }
  } catch (error) {
    // 掃除の失敗で取込を止めない（メニューからまとめて掃除できる）
  }
}

/**
 * その巻で既に取り込まれているページ番号の集合を返す。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} panelsSheet panels シート
 * @param {string} volume 巻数
 * @return {Object<string, boolean>} ページ番号 → true
 * @private
 */
function importedPagesInVolume_(panelsSheet, work, volume) {
  var lastRow = panelsSheet.getLastRow();
  var imported = {};
  if (lastRow < 2) return imported;

  var values = panelsSheet
    .getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT)
    .getValues();
  values.forEach(function (row) {
    // 巻数「1」はシートが数値にして返すので、文字にそろえて比べる
    if (String(row[PANELS_COL.VOLUME - 1]) === String(volume) &&
        sameWork(row[PANELS_COL.WORK - 1], work)) {
      imported[Number(row[PANELS_COL.PAGE - 1])] = true;
    }
  });
  return imported;
}

/**
 * 同一の巻における既存のコマ番号の最大値を返す。
 *
 * コマ番号は巻全体で一意にするため、話（タイトル）では区切らない。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} panelsSheet panels シート
 * @param {string} volume 巻数
 * @return {number} 最大コマ番号。該当行が無ければ 0
 * @private
 */
function maxKomaInVolume_(panelsSheet, work, volume) {
  var lastRow = panelsSheet.getLastRow();
  if (lastRow < 2) return 0;

  var values = panelsSheet
    .getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT)
    .getValues();
  var max = 0;
  values.forEach(function (row) {
    // 巻数「1」はシートが数値にして返すので、文字にそろえて比べる
    if (String(row[PANELS_COL.VOLUME - 1]) === String(volume) &&
        sameWork(row[PANELS_COL.WORK - 1], work)) {
      max = Math.max(max, Number(row[PANELS_COL.KOMA - 1]) || 0);
    }
  });
  return max;
}

/**
 * _meta シートへ検出のメタ情報を記録する。
 * @param {Object} result /detect のレスポンス JSON
 * @private
 */
function updateMeta_(result) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(META_SHEET_NAME);
  if (!sheet) return;

  var endpoint = '';
  try {
    endpoint = getApiConfig_().url;
  } catch (ignored) {
    // Script Properties 未設定（デモデータ投入時など）は空欄のままにする
  }

  setMetaValue_(sheet, 'モデル名', result.model || '');
  setMetaValue_(sheet, '学習元データセット', result.dataset || '');
  setMetaValue_(sheet, '検出実行日時', new Date());
  setMetaValue_(sheet, 'APIエンドポイント', endpoint);
}

/**
 * _meta のキーに対応する値セルを更新する。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet _meta シート
 * @param {string} key 項目名
 * @param {*} value 設定する値
 * @private
 */
function setMetaValue_(sheet, key, value) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  var keys = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    if (keys[i][0] === key) {
      sheet.getRange(i + 2, 2).setValue(value);
      return;
    }
  }
}

/**
 * bbox 配列を "x,y,w,h" 文字列にする。
 * @param {number[]} bbox [x, y, w, h]（正規化 0〜1）
 * @return {string} カンマ区切り文字列
 * @private
 */
function bboxToString_(bbox) {
  return bbox.join(',');
}

/**
 * "x,y,w,h" 文字列を配列に戻す。
 * @param {string} text カンマ区切り文字列
 * @return {number[]|null} [x, y, w, h]。形式不正なら null
 */
function parseBbox(text) {
  if (!text) return null;
  var parts = String(text).split(',').map(Number);
  if (parts.length !== 4 || parts.some(isNaN)) return null;
  return parts;
}

/**
 * 画像が保存されていないページ番号を返す。
 * @param {string=} volume 対象の巻。省略時は全ての巻
 * @return {number[]} 画像未保存のページ番号（昇順）
 */
function pagesMissingImages(work, volume) {
  var sheet = existingWorkSheet_('pages', work);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var values = sheet
    .getRange(2, 1, sheet.getLastRow() - 1, PAGES_COLUMN_COUNT)
    .getValues();
  return values
    .filter(function (row) {
      if (!(Number(row[PAGES_COL.PAGE - 1]) >= 1)) return false;
      if (String(row[PAGES_COL.IMAGE_FILE_ID - 1] || '') !== '') return false;
      if (!sameWork(row[PAGES_COL.WORK - 1], work)) return false;
      if (volume === undefined) return true;
      return sameVolume(row[PAGES_COL.VOLUME - 1], volume);
    })
    .map(function (row) { return Number(row[PAGES_COL.PAGE - 1]); })
    .sort(function (a, b) { return a - b; });
}

/**
 * ページ画像を保存し、pages シートにファイル ID を書く。
 *
 * @param {Array<Object>} entries `{page, image_base64, image_mime}` の列
 * @param {string} volume 対象の巻
 * @return {number} 保存できた件数
 */
function storePageImages(entries, work, volume) {
  var sheet = pagesSheetFor_(work);
  if (!sheet || sheet.getLastRow() < 2) return 0;

  var rowByKey = pageRowIndex_(sheet);
  var stored = 0;
  entries.forEach(function (entry) {
    var row = rowByKey[pageKey(work, volume, entry.page)] ||
      rowByKey[pageKey(work, '', entry.page)] ||
      rowByKey[pageKey('', volume, entry.page)] ||
      rowByKey[pageKey('', '', entry.page)];
    if (!row) return;
    var fileId = savePageImage_(
      work, volume, entry.page,
      entry.image_base64, entry.image_mime || 'image/jpeg'
    );
    if (!fileId) return;
    sheet.getRange(row, PAGES_COL.IMAGE_FILE_ID).setValue(fileId);
    sheet.getRange(row, PAGES_COL.VOLUME, 1, 2).setValues([[volume, work]]);
    stored += 1;
  });
  clearViewerCache();
  return stored;
}

/**
 * ビューワー初期化用: 存在するページの一覧を返す。
 *
 * 複数巻を取り込めるので、ページは（巻, ページ番号）の組で返す。
 * 並びは取り込んだ巻の順 → ページ番号の順。
 *
 * @param {?string} work 対象の作品。省略時は作業対象の作品
 * @return {{work: string, pages: Array<{work: string, volume: string,
 *     page: number}>}} 作品名とページ一覧
 */
function getViewerBootstrap(work) {
  var name = resolveWork_(work);
  var sheet = existingWorkSheet_('pages', work);
  var credit = workCreditText(findWork_(name));
  if (!sheet || sheet.getLastRow() < 2) return { work: name, credit: credit, pages: [] };

  var values = sheet
    .getRange(2, 1, sheet.getLastRow() - 1, PAGES_COLUMN_COUNT)
    .getValues();

  // 巻の列を足す前の pages 行は巻が空。panels 側は巻を持っているので、
  // そこから補う（補わないとページと巻の対応が付かず、どの巻のコマを
  // 表示すべきか決められない）
  var index = panelPageIndex_(name);
  var volumeByPage = index.volumeByPage;

  // 万一シートに重複行が残っていても同じページを2回表示しない
  var seen = {};
  var volumeOrder = [];
  var pages = [];
  values.forEach(function (row) {
    var page = Number(row[PAGES_COL.PAGE - 1]);
    if (!(page > 0)) return;
    if (!sameWork(row[PAGES_COL.WORK - 1], name)) return;
    var volume = String(row[PAGES_COL.VOLUME - 1] || '') ||
      (volumeByPage[page] || '');
    var key = pageKey(name, volume, page);
    if (seen[key]) return;
    seen[key] = true;
    if (volumeOrder.indexOf(volume) < 0) volumeOrder.push(volume);
    pages.push({ work: name, volume: volume, page: page });
  });

  pages.sort(function (a, b) {
    var byVolume = volumeOrder.indexOf(a.volume) - volumeOrder.indexOf(b.volume);
    return byVolume !== 0 ? byVolume : a.page - b.page;
  });
  // 構造読み取りは全ページ分の行を作るので、表紙・目次や、まだコマ検出が
  // 届いていないページが混ざる。選んでも画像もコマも出ないため外す
  return { work: name, credit: credit, pages: pagesWithPanels(pages, index.hasPanels) };
}

/**
 * panels シートから、ページに関する2つの索引を1回の読み取りで作る。
 *
 * - volumeByPage: pages 側に巻が入っていない古いデータを補うための対応。
 *   同じページ番号が複数の巻にある場合は最初に現れた巻を使う
 * - hasPanels: コマを持つページの集合。ビューワーの一覧は、構造読み取りが
 *   作った「まだコマの無いページ」を出さないためにこれで絞る
 *
 * @param {string} work 対象の作品
 * @return {{volumeByPage: Object<number, string>,
 *     hasPanels: Object<number, string[]>}} 2つの索引
 * @private
 */
function panelPageIndex_(work) {
  var sheet = existingWorkSheet_('panels', work);
  var empty = { volumeByPage: {}, hasPanels: {} };
  if (!sheet || sheet.getLastRow() < 2) return empty;

  // 作品の列は PAGE より右にあるので、行全体を読む
  var values = sheet
    .getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT)
    .getValues();
  var volumeByPage = {};
  var hasPanels = {};
  values.forEach(function (row) {
    var page = Number(row[PANELS_COL.PAGE - 1]);
    if (!(page > 0)) return;
    if (!sameWork(row[PANELS_COL.WORK - 1], work)) return;

    var volume = String(row[PANELS_COL.VOLUME - 1] || '');
    if (volume && !volumeByPage[page]) volumeByPage[page] = volume;
    // 論理削除された行も数える（編集モードで描き直せるようにするため）。
    // 巻は集合で持つ。完全一致で突き合わせると、列を足す前後で巻が
    // 食い違ったときに全ページが消える
    if (!hasPanels[page]) hasPanels[page] = [];
    if (hasPanels[page].indexOf(volume) < 0) hasPanels[page].push(volume);
  });
  return { volumeByPage: volumeByPage, hasPanels: hasPanels };
}

/**
 * ビューワー用: 1ページ分のメタ情報とコマ一覧を返す（画像は含まない）。
 *
 * bbox は bbox_final || bbox_ai（表示・分析の規約）。論理削除行は除く。
 *
 * @param {number} page ページ番号
 * @return {Object} ページ情報とコマ配列
 */
function getViewerData(work, volume, page) {
  var cached = cacheGetJson_(pageCacheKey_(work, volume, page));
  if (cached) return cached;

  var data = readViewerData_(work, volume, page);
  cachePutJson_(pageCacheKey_(work, volume, page), data);
  return data;
}

/**
 * ビューワー用データをシートから読む（キャッシュを経由しない）。
 * @param {number} page ページ番号
 * @return {Object} ページ情報とコマ配列
 * @private
 */
function readViewerData_(work, volume, page) {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var pagesSheet = existingWorkSheet_('pages', work);
  var panelsSheet = existingWorkSheet_('panels', work);

  var pageInfo = {
    work: work, volume: volume, page: page,
    width: 0, height: 0, coverage: null, imageFileId: ''
  };
  if (pagesSheet && pagesSheet.getLastRow() >= 2) {
    var pageValues = pagesSheet
      .getRange(2, 1, pagesSheet.getLastRow() - 1, PAGES_COLUMN_COUNT)
      .getValues();
    for (var i = 0; i < pageValues.length; i++) {
      if (Number(pageValues[i][PAGES_COL.PAGE - 1]) === page &&
          sameVolume(pageValues[i][PAGES_COL.VOLUME - 1], volume) &&
          sameWork(pageValues[i][PAGES_COL.WORK - 1], work)) {
        pageInfo.width = Number(pageValues[i][PAGES_COL.WIDTH - 1]) || 0;
        pageInfo.height = Number(pageValues[i][PAGES_COL.HEIGHT - 1]) || 0;
        pageInfo.coverage = pageValues[i][PAGES_COL.COVERAGE - 1];
        pageInfo.imageFileId = String(pageValues[i][PAGES_COL.IMAGE_FILE_ID - 1] || '');
        break;
      }
    }
  }

  var panels = [];
  var sceneRows = [];
  if (panelsSheet && panelsSheet.getLastRow() >= 2) {
    var values = panelsSheet
      .getRange(2, 1, panelsSheet.getLastRow() - 1, PANELS_COLUMN_COUNT)
      .getValues();
    values.forEach(function (row) {
      if (!samePanelScope_(row, work, volume)) return;
      if (row[PANELS_COL.DELETED - 1] === true) return;
      // シーンの始まりの番号は、前のページのコマも見て決める
      sceneRows.push({
        page: Number(row[PANELS_COL.PAGE - 1]),
        title: String(row[PANELS_COL.TITLE - 1] || ''),
        scene: row[PANELS_COL.SCENE - 1],
        order: Number(row[PANELS_COL.ORDER - 1]) || 0
      });
      if (Number(row[PANELS_COL.PAGE - 1]) !== page) return;

      var bbox = parseBbox(row[PANELS_COL.BBOX_FINAL - 1]) ||
        parseBbox(row[PANELS_COL.BBOX_AI - 1]);
      if (!bbox) return;

      panels.push({
        panelId: String(row[PANELS_COL.PANEL_ID - 1]),
        koma: Number(row[PANELS_COL.KOMA - 1]) || 0,
        order: Number(row[PANELS_COL.ORDER - 1]) || 0,
        conf: Number(row[PANELS_COL.CONF - 1]) || 0,
        scene: String(row[PANELS_COL.SCENE - 1] == null ? '' : row[PANELS_COL.SCENE - 1]),
        bbox: bbox
      });
    });
    panels.sort(function (a, b) { return a.order - b.order; });
  }

  pageInfo.panels = panels;
  pageInfo.startScene = viewerStartScene(sceneRows, page);
  return pageInfo;
}

/**
 * 順序モードの確定: 指定ページの読み順を更新し、話内通し番号を再採番する。
 *
 * order（ページ内読み順）と コマ（話内通し番号）の両方を更新する。
 * コマの識別は panel_id（行番号では識別しない。CLAUDE.md）。
 *
 * @param {number} page ページ番号
 * @param {Object<string, number>} orderByPanelId panel_id → 新しい読み順
 * @return {{updated: number}} 更新したコマ数
 */
function saveOrder(work, volume, page, orderByPanelId) {
  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・保存）が割り込まないよう、同じロックの中で読んで書く
  return withNovelEditLock_(function () { return saveOrderUnlocked_(work, volume, page, orderByPanelId); });
}

/** saveOrder の本体（ロックの中で呼ぶ）。 @private */
function saveOrderUnlocked_(work, volume, page, orderByPanelId) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) throw new Error('panels シートに行がありません');

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  // 対象ページの行に新しい order を反映
  var title = null;
  var updated = 0;
  data.forEach(function (row) {
    if (Number(row[PANELS_COL.PAGE - 1]) !== page) return;
    if (!samePanelScope_(row, work, volume)) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;

    var panelId = String(row[PANELS_COL.PANEL_ID - 1]);
    var newOrder = orderByPanelId[panelId];
    if (newOrder === undefined) {
      throw new Error('読み順が未指定のコマがあります: ' + panelId);
    }
    row[PANELS_COL.ORDER - 1] = newOrder;
    volume = row[PANELS_COL.VOLUME - 1];
    title = row[PANELS_COL.TITLE - 1];
    updated += 1;
  });
  if (updated === 0) throw new Error('ページ ' + page + ' に対象コマがありません');

  // 同一話（巻数+タイトル）の全非削除行で話内通し番号を再採番する
  var storyIndices = [];
  var storyRows = [];
  // コマ番号は巻全体で一意にするため、話では区切らない
  data.forEach(function (row, index) {
    if (!samePanelScope_(row, work, volume)) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;
    storyIndices.push(index);
    storyRows.push({
      page: Number(row[PANELS_COL.PAGE - 1]) || 0,
      order: Number(row[PANELS_COL.ORDER - 1]) || 0
    });
  });
  var komaNumbers = computeKomaNumbers(storyRows);
  storyIndices.forEach(function (dataIndex, position) {
    data[dataIndex][PANELS_COL.KOMA - 1] = komaNumbers[position];
  });

  writeColumn_(sheet, data, PANELS_COL.ORDER);
  writeColumn_(sheet, data, PANELS_COL.KOMA);
  clearViewerCache();
  return { updated: updated };
}

/**
 * シーン割り当てモードの確定: 指定ページのシーン列を一括更新する。
 *
 * @param {number} page ページ番号
 * @param {Object<string, (string|number)>} sceneByPanelId panel_id → シーン番号
 * @return {{updated: number}} 更新したコマ数
 */
function saveScenes(work, volume, page, sceneByPanelId) {
  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・シーンの保存・小説の保存）が割り込まないよう、
  // 同じロックの中で読んで書く（NovelEdit.gs の withNovelEditLock_）
  return withNovelEditLock_(function () { return saveScenesUnlocked_(work, volume, page, sceneByPanelId); });
}

/** saveScenes の本体（ロックの中で呼ぶ）。 @private */
function saveScenesUnlocked_(work, volume, page, sceneByPanelId) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) throw new Error('panels シートに行がありません');

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  var updated = 0;
  data.forEach(function (row) {
    if (Number(row[PANELS_COL.PAGE - 1]) !== page) return;
    if (!samePanelScope_(row, work, volume)) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;

    var panelId = String(row[PANELS_COL.PANEL_ID - 1]);
    var scene = sceneByPanelId[panelId];
    if (scene === undefined || scene === null || scene === '') return; // 未割当は変更しない
    row[PANELS_COL.SCENE - 1] = scene;
    updated += 1;
  });

  writeColumn_(sheet, data, PANELS_COL.SCENE);
  clearViewerCache();
  return { updated: updated };
}

/**
 * 編集モードの保存: ページ単位の全置換（panel_id で照合）。
 *
 * - bbox_ai は決して変更しない。動いた bbox は bbox_final に書く
 * - 削除は deleted = TRUE の論理削除（行は残す）
 * - シーン〜備考（C〜J列）は保持し、bbox・order・コマ列のみ更新する
 * - 新規コマは行を追加し、話内通し番号（コマ列）を再採番する
 *
 * @param {number} page ページ番号
 * @param {Array<{panelId: string, bbox: number[], deleted: boolean}>} edits
 *     クライアントの現在状態（配列順 = ページ内の読み順）
 * @return {{updated: number, added: number, removed: number}} 変更件数
 */
function saveEdits(work, volume, page, edits) {
  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・保存）が割り込まないよう、同じロックの中で読んで書く
  return withNovelEditLock_(function () { return saveEditsUnlocked_(work, volume, page, edits); });
}

/** saveEdits の本体（ロックの中で呼ぶ）。 @private */
function saveEditsUnlocked_(work, volume, page, edits) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) throw new Error('panels シートに行がありません');

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  // 対象ページの既存行（非削除）を集める
  var existing = [];
  var rowIndexById = {};
  var title = '';
  data.forEach(function (row, index) {
    if (Number(row[PANELS_COL.PAGE - 1]) !== page) return;
    if (!samePanelScope_(row, work, volume)) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;

    var panelId = String(row[PANELS_COL.PANEL_ID - 1]);
    rowIndexById[panelId] = index;
    volume = row[PANELS_COL.VOLUME - 1];
    title = row[PANELS_COL.TITLE - 1];
    existing.push({
      panelId: panelId,
      bbox: parseBbox(row[PANELS_COL.BBOX_FINAL - 1]) ||
        parseBbox(row[PANELS_COL.BBOX_AI - 1]),
      deleted: false
    });
  });

  var plan = computeEditPlan(existing, edits);

  var removed = 0;
  plan.updates.forEach(function (update) {
    var row = data[rowIndexById[update.panelId]];
    if (update.deleted && row[PANELS_COL.DELETED - 1] !== true) removed += 1;
    row[PANELS_COL.DELETED - 1] = update.deleted;
    if (update.order !== null) row[PANELS_COL.ORDER - 1] = update.order;
    if (update.bboxFinal !== null) {
      row[PANELS_COL.BBOX_FINAL - 1] = bboxToString_(update.bboxFinal);
    }
  });

  var appendRows = plan.appends.map(function (append) {
    var row = new Array(PANELS_COLUMN_COUNT).fill('');
    row[PANELS_COL.WORK - 1] = resolveWork_(work);
    row[PANELS_COL.VOLUME - 1] = volume;
    row[PANELS_COL.TITLE - 1] = title;
    row[PANELS_COL.PAGE - 1] = page;
    row[PANELS_COL.CHECKED - 1] = false;
    row[PANELS_COL.PANEL_ID - 1] = append.panelId;
    row[PANELS_COL.ORDER - 1] = append.order;
    // 人手作成のコマ: bbox_ai は空のまま、bbox_final にのみ書く
    row[PANELS_COL.BBOX_FINAL - 1] = bboxToString_(append.bbox);
    row[PANELS_COL.DELETED - 1] = false;
    return row;
  });

  // 話内通し番号（コマ列）を再採番（既存 + 新規行、非削除のみ）
  var storyRefs = [];
  var storyRows = [];
  // コマ番号は巻全体で一意にするため、話では区切らない
  data.forEach(function (row) {
    if (!samePanelScope_(row, work, volume)) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;
    storyRefs.push(row);
    storyRows.push({
      page: Number(row[PANELS_COL.PAGE - 1]) || 0,
      order: Number(row[PANELS_COL.ORDER - 1]) || 0
    });
  });
  appendRows.forEach(function (row) {
    storyRefs.push(row);
    storyRows.push({
      page: page,
      order: Number(row[PANELS_COL.ORDER - 1]) || 0
    });
  });
  var komaNumbers = computeKomaNumbers(storyRows);
  storyRefs.forEach(function (row, position) {
    row[PANELS_COL.KOMA - 1] = komaNumbers[position];
  });

  writeColumn_(sheet, data, PANELS_COL.KOMA);
  writeColumn_(sheet, data, PANELS_COL.ORDER);
  writeColumn_(sheet, data, PANELS_COL.BBOX_FINAL);
  writeColumn_(sheet, data, PANELS_COL.DELETED);
  if (appendRows.length > 0) {
    sheet
      .getRange(sheet.getLastRow() + 1, 1, appendRows.length, PANELS_COLUMN_COUNT)
      .setValues(appendRows);
  }

  clearViewerCache();
  return {
    updated: plan.updates.length,
    added: appendRows.length,
    removed: removed
  };
}

/**
 * data の指定列だけをシートへ書き戻す。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet panels シート
 * @param {Array<Array<*>>} data getValues で読んだ全行（2行目以降）
 * @param {number} column 書き戻す列番号（1始まり）
 * @private
 */
function writeColumn_(sheet, data, column) {
  var values = data.map(function (row) { return [row[column - 1]]; });
  sheet.getRange(2, column, values.length, 1).setValues(values);
}

/**
 * 複数の列を、隣り合う所をまとめて書く（columnRuns）。書かない列の値には触れない。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet シート
 * @param {Array<Array<*>>} data 2 行目からの全行
 * @param {Array<number>} columns 書く列の番号（1 始まり）
 * @private
 */
function writeColumns_(sheet, data, columns) {
  if (data.length === 0) return;
  columnRuns(columns).forEach(function (run) {
    var values = data.map(function (row) { return row.slice(run.start - 1, run.start - 1 + run.count); });
    sheet.getRange(2, run.start, values.length, run.count).setValues(values);
  });
}

/**
 * ビューワー用: ページ画像を data URI で返す。
 *
 * 画像未設定（デモデータ等）や取得失敗時は null（ビューワーは
 * プレースホルダを描く）。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @param {number} page ページ番号
 * @return {string|null} "data:image/png;base64,..." 形式。無ければ null
 */
function getPageImage(work, volume, page) {
  var data = getViewerData(work, volume, page);
  if (!data.imageFileId) return null;
  try {
    var blob = DriveApp.getFileById(data.imageFileId).getBlob();
    return 'data:' + blob.getContentType() + ';base64,' +
      Utilities.base64Encode(blob.getBytes());
  } catch (error) {
    return null;
  }
}

/**
 * 範囲にチェックボックスを付ける。今の値（true・false）は変えない。
 *
 * insertCheckboxes は、付けたセルの値を false にする（Google の仕様）。値を書いた後に付けると、
 * 確認済・回想の true が消える。付けてから書き戻す 2 段階にすると、間で失敗したときに false が残るので、
 * 値には触れず、チェックボックスの入力規則だけを付ける（空のセルは、チェックの無い状態に見える）。
 * @param {GoogleAppsScript.Spreadsheet.Range} range 範囲
 * @private
 */
function insertCheckboxesKeepingValues_(range) {
  range.setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());
}
