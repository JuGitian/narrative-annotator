/**
 * 小説の作品の追加・取り込み・分析（メニュー「小説」）。
 *
 * 流れ: 分析対象を追加（小説）→ 元データフォルダに TXT を置く →
 * 小説を取り込む（/novel/ingest）→ AIで物語構造を分析（小説）（/annotate-text）。
 *
 * 本文の全文はシートに置かず、元データフォルダの `<巻>.paragraphs.json` に
 * 置く（docs/NOVEL_DESIGN.md §2）。URL からの取り込みは作らない（§1）。
 */

// 1回の実行で分析を続ける時間（GAS の実行は6分で打ち切られる）。
// 打ち切られても、もう一度実行すれば続きから進む
var TEXT_ANNOTATE_DEADLINE_MS = 4.5 * 60 * 1000;

var NOVEL_JSON_SUFFIX = '.paragraphs.json';

/**
 * メニュー「分析対象を追加（小説）」。
 *
 * 作品を種別「小説」で登録し、段落と登場人物のシートを作る。
 * 漫画のコマ・ページのシートは作らない。
 */
function addNovelWork() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var response = ui.prompt(
    '分析対象を追加（小説）',
    '作品名を入力してください（例: 走れメロス）',
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;

  var name = response.getResponseText().trim();
  if (!name) throw new Error('作品名を入力してください');
  if (!sanitizeFolderName(name)) {
    throw new Error('この作品名ではフォルダを作れません: ' + name);
  }
  if (findWork_(name)) {
    ui.alert('すでに登録されています: ' + name);
    return;
  }

  var registered = registerWork_(name, NOVEL_KIND);
  paragraphsSheetFor_(name);
  charactersSheetFor_(name);

  ui.alert(
    '追加しました: ' + name + '（小説）',
    '分析する TXT（青空文庫の形も可）を次のフォルダに入れてください。\n\n' +
    'https://drive.google.com/drive/folders/' + registered.folders.sourceFolderId + '\n\n' +
    (registered.sharedWith
      ? 'このフォルダは解析用アカウント（' + registered.sharedWith + '）と共有しました。\n'
      : '【注意】解析用アカウントとの共有ができませんでした。取り込みで\n' +
        'Drive の読み取りに失敗する場合は、上のフォルダを手動で共有してください。\n') +
    '\n出典（図書カードの URL）と底本は、works の「出典URL」「備考」に書いてください。\n' +
    '入れたらメニュー「小説」→「小説を取り込む（TXT）」を選んでください。',
    ui.ButtonSet.OK
  );
}

/**
 * メニュー「小説を取り込む（TXT）」。
 *
 * 元データフォルダの TXT を API で章と段落に分け、段落の行をシートに足す。
 * 取り込み直しても、同じ段落（同じ paragraph_id）の行は増えない。
 */
function ingestNovel() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var work = activeNovelWork_();
  if (!work) return;

  var folderId = ensureSourceFolder_(work.name);
  var folder = DriveApp.getFolderById(folderId);
  var files = listNovelSourceFiles_(folder);
  if (files.length === 0) {
    ui.alert('元データフォルダに TXT がありません。\n\n' +
      'https://drive.google.com/drive/folders/' + folderId);
    return;
  }
  var file = files.length === 1 ? files[0] : chooseNovelFile_(ui, files);
  if (!file) return;

  var doc = callNovelApi_('/novel/ingest', { drive_file_id: file.id, filename: file.name });
  var volume = novelVolumeName_(file.name);
  saveNovelJson_(folder, volume, doc);

  var sheet = paragraphsSheetFor_(work.name);
  var rows = buildParagraphRows(doc, {
    work: work.name, volume: volume, existingIds: existingParagraphIds_(sheet)
  });
  appendParagraphRows_(sheet, rows);

  ui.alert(
    '取り込みました: ' + (doc.title || file.name),
    '段落 ' + doc.paragraph_count + '（新しく足した行 ' + rows.length + '）\n' +
    '章 ' + (doc.chapters || []).length + '\n' +
    (doc.colophon ? '\n底本などの記載:\n' + String(doc.colophon).slice(0, 200) + '\n' : '') +
    '\n次にメニュー「小説」→「AIで物語構造を分析（小説）」を選んでください。',
    ui.ButtonSet.OK
  );
}

/**
 * メニュー「AIで物語構造を分析（小説）」。
 *
 * まだシーンの無い段落を、章ごとに約 6,000 字ずつ API に送り、結果を
 * 段落の行に書く。人が入力済みの値は上書きしない。時間切れで止まっても、
 * もう一度実行すれば続きから進む（進み具合はシートのシーン番号から読む）。
 */
function runTextAnnotation() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var work = activeNovelWork_();
  if (!work) return;

  var startedAt = Date.now();
  var sheet = paragraphsSheetFor_(work.name);
  var rows = readParagraphRows_(sheet);
  var volumes = readNovelVolumes_(work.name, rows);
  if (rows.length === 0 || volumes.length === 0) {
    ui.alert('まだ段落がありません。先にメニュー「小説」→「小説を取り込む（TXT）」を選んでください。');
    return;
  }

  var taxonomy = readTaxonomy_();
  var emotions = readEmotions_();
  var characters = readCharacters_(work.name);
  var calls = 0;
  var scenes = 0;
  var finished = false;

  while (Date.now() - startedAt < TEXT_ANNOTATE_DEADLINE_MS) {
    var chunk = nextTextChunk(volumes, paragraphState_(rows), TEXT_CHUNK_CHARS);
    if (!chunk) { finished = true; break; }

    var result = callNovelApi_('/annotate-text', {
      taxonomy: taxonomy,
      emotions: emotions,
      characters: characters,
      context: chunk.context,
      start_scene: chunk.startScene,
      model: work.model,
      paragraphs: chunk.paragraphs.map(function (paragraph) {
        return {
          paragraph_id: paragraph.paragraph_id,
          number: paragraph.number,
          text: paragraph.text,
          kind: paragraph.kind || '',
          break_before: Boolean(paragraph.break_before)
        };
      })
    });

    applyTextResults(rows, result.paragraphs || []);
    writeTextAnnotationColumns_(sheet, rows);
    characters = characters.concat(
      appendCharacters_(characters, result.characters || [], work.name)
    );
    calls += 1;
    scenes += result.scene_count || 0;
    showProgressToast_(SpreadsheetApp.getActiveSpreadsheet(),
      chunk.title + ' を分析しました（' + calls + ' 回目・' + (result.model || '') + '）',
      'AI分析（小説） 実行中');
  }

  if (calls === 0 && finished) {
    ui.alert('分析の済んでいない段落はありません。');
    return;
  }
  ui.alert(
    finished ? '分析しました' : '時間切れで一時停止しました',
    'API の呼び出し ' + calls + ' 回 / シーン ' + scenes + '\n\n' +
    (finished
      ? 'シーン・カテゴリ・感情・話者を、段落のシートに書きました。'
      : '続きは、もう一度「AIで物語構造を分析（小説）」を選ぶと進みます。'),
    ui.ButtonSet.OK
  );
}

// ---- 内部の処理 ----

/**
 * 作業対象の作品が小説ならその登録情報を返す。違えば案内して null。
 * @return {?Object} works の1件
 * @private
 */
function activeNovelWork_() {
  var work = findWork_(getActiveWork());
  if (isNovelWork(work)) return work;
  SpreadsheetApp.getUi().alert(
    '「' + (work ? work.name : '（未登録）') + '」は小説の作品ではありません。\n' +
    'メニュー「小説」→「分析対象を追加（小説）」で登録するか、\n' +
    '「分析対象」→「切り替える」で小説の作品を選んでください。'
  );
  return null;
}

/**
 * 元データフォルダの TXT を名前の順に返す。
 * @private
 */
function listNovelSourceFiles_(folder) {
  var list = [];
  var files = folder.getFiles();
  while (files.hasNext()) {
    var file = files.next();
    if (/\.txt$/i.test(file.getName())) list.push({ id: file.getId(), name: file.getName() });
  }
  list.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  return list;
}

/**
 * TXT が複数あるときに、番号で選んでもらう。
 * @private
 */
function chooseNovelFile_(ui, files) {
  var response = ui.prompt(
    '取り込む TXT を選ぶ',
    files.map(function (file, index) { return (index + 1) + ': ' + file.name; }).join('\n') +
    '\n\n番号を入力してください',
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return null;
  var index = Number(response.getResponseText().trim()) - 1;
  if (!(index >= 0 && index < files.length)) {
    ui.alert('一覧に無い番号です');
    return null;
  }
  return files[index];
}

/** ファイル名から巻の名前を作る（拡張子を外す）。 @private */
function novelVolumeName_(filename) {
  return String(filename).replace(/\.[^.]+$/, '');
}

/**
 * 取り込みの結果（本文を含む）を、元データフォルダに JSON で保存する。
 * 同じ名前があれば上書きする。
 * @private
 */
function saveNovelJson_(folder, volume, doc) {
  var name = volume + NOVEL_JSON_SUFFIX;
  var content = JSON.stringify(doc);
  var existing = folder.getFilesByName(name);
  if (existing.hasNext()) {
    existing.next().setContent(content);
    return;
  }
  folder.createFile(name, content, 'application/json');
}

/**
 * 段落のシートの巻の順に、保存した JSON を読む。
 * @return {Array<{volume: string, chapters: Array<Object>}>} 巻の一覧
 * @private
 */
function readNovelVolumes_(workName, rows) {
  var order = [];
  rows.forEach(function (row) {
    var volume = String(row[PARAGRAPHS_COL.VOLUME - 1] || '');
    if (volume && order.indexOf(volume) < 0) order.push(volume);
  });
  if (order.length === 0) return [];

  var folder = DriveApp.getFolderById(ensureSourceFolder_(workName));
  var volumes = [];
  order.forEach(function (volume) {
    var files = folder.getFilesByName(volume + NOVEL_JSON_SUFFIX);
    if (!files.hasNext()) return;
    var doc = JSON.parse(files.next().getBlob().getDataAsString());
    volumes.push({
      volume: volume,
      chapters: (doc.chapters || []).map(function (chapter) {
        return { title: chapter.title || doc.title || '', paragraphs: chapter.paragraphs || [] };
      })
    });
  });
  return volumes;
}

/** 段落のシートのデータ行（paragraph_id のある行）を読む。 @private */
function readParagraphRows_(sheet) {
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, PARAGRAPHS_HEADERS.length)
    .getValues()
    .filter(function (row) { return String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1] || '') !== ''; });
}

/** シートにある paragraph_id の集合。 @private */
function existingParagraphIds_(sheet) {
  var ids = {};
  readParagraphRows_(sheet).forEach(function (row) {
    ids[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = true;
  });
  return ids;
}

/** 行から、分析の進み具合（nextTextChunk の state）を作る。 @private */
function paragraphState_(rows) {
  var state = {};
  rows.forEach(function (row) {
    state[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = {
      scene: row[PARAGRAPHS_COL.SCENE - 1],
      summary: String(row[PARAGRAPHS_COL.SYNOPSIS - 1] || ''),
      mid: String(row[PARAGRAPHS_COL.MID_CAT - 1] || ''),
      sub: String(row[PARAGRAPHS_COL.SUB_CAT - 1] || ''),
      deleted: row[PARAGRAPHS_COL.DELETED - 1] === true ||
        String(row[PARAGRAPHS_COL.DELETED - 1]).toUpperCase() === 'TRUE'
    };
  });
  return state;
}

/**
 * 段落の行をシートの末尾に足す。
 *
 * 見出しの直後の空行（固定行の制約で消せない）が空なら、そこから書く。
 * @private
 */
function appendParagraphRows_(sheet, rows) {
  if (rows.length === 0) return;
  var start = sheet.getLastRow() + 1;
  if (sheet.getLastRow() >= 2 &&
      String(sheet.getRange(2, PARAGRAPHS_COL.PARAGRAPH_ID).getValue() || '') === '' &&
      readParagraphRows_(sheet).length === 0) {
    start = 2;
  }
  if (start < 2) start = 2;
  sheet.getRange(start, 1, rows.length, PARAGRAPHS_HEADERS.length).setValues(rows);
  sheet.getRange(start, PARAGRAPHS_COL.FLASHBACK, rows.length, 1).insertCheckboxes();
  sheet.getRange(start, PARAGRAPHS_COL.CHECKED, rows.length, 1).insertCheckboxes();
}

/**
 * 分析が書く列だけをシートへ書き戻す（行全体は書かない）。
 *
 * 行はシートの上から読んだ順のまま。ほかの列（備考・確認済など）には触れない。
 * @private
 */
function writeTextAnnotationColumns_(sheet, rows) {
  var all = sheet.getRange(2, 1, sheet.getLastRow() - 1, PARAGRAPHS_HEADERS.length).getValues();
  var byId = {};
  rows.forEach(function (row) { byId[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = row; });
  var merged = all.map(function (row) {
    return byId[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] || row;
  });
  ['SCENE', 'SUBJECT', 'MID_CAT', 'SUB_CAT', 'OBJECT', 'SYNOPSIS', 'SCENE_CHARS',
   'PARAGRAPH_CHARS', 'SCENE_EMOTION', 'PARAGRAPH_EMOTION', 'VIEWPOINT', 'FLASHBACK',
   'SPEAKER'].forEach(function (key) {
    writeColumn_(sheet, merged, PARAGRAPHS_COL[key]);
  });
}

/**
 * 小説の API を呼ぶ。200 以外は理由つきで止める。
 * @param {string} path '/novel/ingest' など
 * @param {Object} payload 送る JSON
 * @return {Object} 応答
 * @private
 */
function callNovelApi_(path, payload) {
  var config = getApiConfig_();
  var response = UrlFetchApp.fetch(config.url + path, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Api-Key': config.key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200) {
    throw new Error('API エラー (' + code + '): ' + response.getContentText().slice(0, 300));
  }
  return JSON.parse(response.getContentText());
}
