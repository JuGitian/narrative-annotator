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

// 取り込みを続ける時間。PDF・画像は1回 20 秒前後かかる
var NOVEL_INGEST_DEADLINE_MS = 4.5 * 60 * 1000;

// 取り込みの途中の記録（作品・巻・呼び出しの単位・済んだ数）
var NOVEL_INGEST_PROGRESS_KEY = 'NOVEL_INGEST_PROGRESS';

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
    '分析する TXT（青空文庫の形も可）・EPUB・PDF・画像を次のフォルダに入れてください。\n\n' +
    'https://drive.google.com/drive/folders/' + registered.folders.sourceFolderId + '\n\n' +
    (registered.sharedWith
      ? 'このフォルダは解析用アカウント（' + registered.sharedWith + '）と共有しました。\n'
      : '【注意】解析用アカウントとの共有ができませんでした。取り込みで\n' +
        'Drive の読み取りに失敗する場合は、上のフォルダを手動で共有してください。\n') +
    '\n出典（図書カードの URL）と底本は、works の「出典URL」「備考」に書いてください。\n' +
    '入れたらメニュー「小説」→「小説を取り込む（TXT・EPUB・PDF・画像）」を選んでください。',
    ui.ButtonSet.OK
  );
}

/**
 * メニュー「小説を取り込む」。
 *
 * 元データフォルダの TXT・EPUB・PDF・画像を API で章と段落に分け、段落の行を
 * シートに足す。取り込み直しても、同じ段落（同じ paragraph_id）の行は増えない。
 *
 * PDF は 8 ページずつ、画像は 1 枚ずつ文字に起こし（1ページ約 0.3 円）、
 * 1つの本文にまとめる。時間切れで止まったら、次の実行で続きから進む。
 */
function ingestNovel() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var work = activeNovelWork_();
  if (!work) return;

  var folderId = ensureSourceFolder_(work.name);
  var folder = DriveApp.getFolderById(folderId);

  var progress = resumableNovelIngest_(ui, work.name);
  if (progress && progress.cancelled) return;
  if (!progress) {
    var choices = novelIngestChoices(listFolderFiles_(folder));
    if (choices.length === 0) {
      ui.alert('元データフォルダに、取り込める TXT・EPUB・PDF・画像がありません。\n\n' +
        'https://drive.google.com/drive/folders/' + folderId);
      return;
    }
    var choice = choices.length === 1 ? choices[0] : chooseNovelSource_(ui, choices);
    if (!choice) return;
    // PDF・画像の取り込み直しは、費用がかかり、文字起こしが毎回少しずつ違うので本文が変わる
    // （段落の行が重なる）。AI を呼ぶ前に止める
    var already = volumeParagraphIds_(paragraphsSheetFor_(work.name), choice.volume);
    if (already.length > 0 && novelNeedsTranscription(choice.kind)) {
      ui.alert('「' + choice.volume + '」は取り込み済みです（途中までを含む。段落 ' + already.length + '）',
        'PDF・画像をもう一度取り込むと、文字起こしの費用がかかり、本文が少し変わるため、段落の行が重なります。\n\n' +
        '違う版やページを足した版を入れるときは、メニュー「小説」→「分析対象を追加（小説）」で別の作品として追加してください。',
        ui.ButtonSet.OK);
      return;
    }
    progress = startNovelIngest_(work.name, choice);
  }

  // 画像・PDF では、名簿の名前と似た字を取り違えた表記（巳之助 → 己之助）を API が寄せる
  var names = novelNeedsTranscription(progress.kind) ? readCharacters_(work.name) : [];
  // 作品ごとのモデル（works の「モデル」列）も、文字起こし（画像を見る AI）のときだけ送る
  var visionModel = novelNeedsTranscription(progress.kind) ? work.model : '';
  var startedAt = Date.now();
  var done = false;
  for (;;) {
    var unit = progress.units[progress.next];
    var soFar = progress.next === 0 ? null : readNovelJson_(folder, progress.volume);
    var part = callNovelApi_('/novel/ingest',
      novelIngestPayload(unit, novelNamesToSend(names, soFar), visionModel));
    if (novelNeedsTranscription(progress.kind)) {
      // 画像の題はファイル名（p001 など）なので、作品名にする。PDF はファイル名（巻数）のまま
      part = nameNovelPart(part, progress.kind === 'image' ? work.name : progress.volume);
    }
    // PDF は最初の応答で全ページ数が分かるので、残りの範囲を足す
    if (progress.kind === 'pdf' && progress.next === 0 && part.source_pages) {
      progress.units = pdfPageRanges(part.source_pages, PDF_PAGES_PER_CALL).map(function (range) {
        return { drive_file_id: unit.drive_file_id, filename: unit.filename, page_range: range };
      });
    }
    var sheet = paragraphsSheetFor_(work.name);
    // 別の巻と同じ文の段落は、ID に巻を付けて重ならないようにする
    var doc = scopeNovelParagraphIds(mergeNovelDocs(soFar ? [soFar, part] : [part]),
      progress.volume, otherVolumeParagraphIds_(sheet, progress.volume));
    // TXT・EPUB の取り込み直し: 本文が前回と同じなら何も増えない。違えば書かずに止める
    if (progress.next === 0 && !novelNeedsTranscription(progress.kind)) {
      var edited = readEditedNovelJson_(folder, progress.volume);
      // 直した巻は、シートの段落をつないだり分けたりしているので、元の取り込みの本文と比べる
      var before = edited
        ? Object.keys(novelParagraphsById_(readNovelJson_(folder, progress.volume)))
        : volumeParagraphIds_(sheet, progress.volume);
      var changes = before.length > 0 ? novelDocChanges(before, doc) : { added: 0, missing: 0 };
      // 以前の作りでは、別の巻と同じ文の段落の行が作られなかった。その分だけが増えるなら、
      // 本文は前回と同じなので止めずに行を足す
      if (!edited && changes.missing === 0 && changes.added > 0 &&
          novelDocChanges(before.concat(overlappingParagraphIds_(sheet, progress.volume, doc)), doc).added === 0) {
        changes = { added: 0, missing: 0 };
      }
      if (changes.added > 0 || changes.missing > 0) {
        clearNovelIngestProgress_();
        ui.alert('「' + progress.volume + '」の本文が前回と違います',
          '前回だけの段落 ' + changes.missing + '、今回だけの段落 ' + changes.added + '。\n' +
          '書き込むと段落の行が重なるので、シートと保存した本文は前のままにしました。\n\n' +
          '直した本文を使うときは、メニュー「小説」→「分析対象を追加（小説）」で別の作品として追加してください。',
          ui.ButtonSet.OK);
        return;
      }
      if (edited) {
        clearNovelIngestProgress_();
        ui.alert('「' + progress.volume + '」の本文は前回と同じです',
          'ビューワーで直した本文を、そのまま使います（何も書き換えていません）。\n\n' +
          '取り込んだときの本文に戻すときは、段落のビューワーの「この巻を元に戻す」を使ってください。',
          ui.ButtonSet.OK);
        return;
      }
    }
    saveNovelJson_(folder, progress.volume, doc);
    appendParagraphRows_(sheet, buildParagraphRows(doc, {
      work: work.name, volume: progress.volume, existingIds: existingParagraphIds_(sheet)
    }));
    progress.next += 1;
    if (progress.next >= progress.units.length) { done = true; break; }
    saveNovelIngestProgress_(progress);
    if (Date.now() - startedAt >= NOVEL_INGEST_DEADLINE_MS) break;
  }

  if (!done) {
    ui.alert('時間切れで一時停止しました',
      progress.next + ' / ' + progress.units.length + ' 回分を取り込みました。\n' +
      'もう一度「小説を取り込む」を選ぶと、続きから進みます。', ui.ButtonSet.OK);
    return;
  }
  clearNovelIngestProgress_();
  ui.alert(
    '取り込みました: ' + (doc.title || progress.volume),
    '段落 ' + doc.paragraph_count + '\n章 ' + (doc.chapters || []).length + '\n' +
    // 文字の層のある PDF は、API が AI を使わずに読む（method: 'text_layer'）
    (!(part.method ? part.method === 'transcription' : novelNeedsTranscription(progress.kind)) ? '' :
      '\n文字起こしの結果です。ルビの読みは誤りが多いので、分析には本文だけを使います。\n') +
    (doc.colophon ? '\n底本などの記載:\n' + String(doc.colophon).slice(0, 200) + '\n' : '') +
    '\n次にメニュー「小説」→「AIで物語構造を分析（小説）」を選んでください。',
    ui.ButtonSet.OK
  );
}

/**
 * 取り込みの途中の記録があれば、続けるかを尋ねる。
 * @return {?Object} 続ける記録。無い・破棄したなら null。キャンセルなら {cancelled: true}
 * @private
 */
function resumableNovelIngest_(ui, workName) {
  var saved = PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY);
  if (!saved) return null;
  var progress = JSON.parse(saved);
  if (progress.work !== workName) return null;
  var answer = ui.alert('取り込みの続きがあります',
    progress.volume + ': ' + progress.next + ' / ' + progress.units.length + ' 回分まで済んでいます。\n' +
    '「はい」で続きから、「いいえ」で破棄して選び直します（途中まで取り込んだ PDF・画像は、\n' +
    '行が重なるのを防ぐため、同じものをもう一度は取り込めません）。', ui.ButtonSet.YES_NO_CANCEL);
  if (answer === ui.Button.YES) return progress;
  if (answer === ui.Button.NO) {
    clearNovelIngestProgress_();
    return null;
  }
  // キャンセル: 記録は残したまま、何もしない
  return { cancelled: true };
}

/**
 * シートにある、その巻の段落の ID（論理削除した行を除く）。
 * @private
 */
function volumeParagraphIds_(sheet, volume) {
  return readParagraphRows_(sheet)
    .filter(function (row) {
      return String(row[PARAGRAPHS_COL.VOLUME - 1]) === String(volume) &&
        String(row[PARAGRAPHS_COL.DELETED - 1]).toUpperCase() !== 'TRUE';
    })
    .map(function (row) { return String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1]); });
}

/** 別の巻の段落の ID の集合（論理削除した行も含む。ID は使い回さない）。 @private */
function otherVolumeParagraphIds_(sheet, volume) {
  var ids = {};
  readParagraphRows_(sheet).forEach(function (row) {
    if (String(row[PARAGRAPHS_COL.VOLUME - 1]) === String(volume)) return;
    ids[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = true;
  });
  return ids;
}

/**
 * doc の段落のうち、以前の作りで別の巻の行と重なって行が作られなかったもの。
 * 印の付いた ID の元の ID が、別の巻の行にあるものを返す。 @private
 */
function overlappingParagraphIds_(sheet, volume, doc) {
  var others = otherVolumeParagraphIds_(sheet, volume);
  var suffix = NOVEL_VOLUME_ID_MARK + volume;
  var ids = [];
  (doc.chapters || []).forEach(function (chapter) {
    (chapter.paragraphs || []).forEach(function (paragraph) {
      var id = String(paragraph.paragraph_id);
      if (id.slice(-suffix.length) === suffix && others[id.slice(0, -suffix.length)]) ids.push(id);
    });
  });
  return ids;
}

/** 選んだ取り込み元から、呼び出しの単位の一覧を作る。 @private */
function startNovelIngest_(workName, choice) {
  var units = choice.files.map(function (file) {
    var unit = { drive_file_id: file.id, filename: file.name };
    if (choice.kind === 'pdf') unit.page_range = [1, PDF_PAGES_PER_CALL];
    return unit;
  });
  return { work: workName, kind: choice.kind, volume: choice.volume, units: units, next: 0 };
}

/** 取り込みの途中の記録を残す。 @private */
function saveNovelIngestProgress_(progress) {
  PropertiesService.getDocumentProperties()
    .setProperty(NOVEL_INGEST_PROGRESS_KEY, JSON.stringify(progress));
}

/** 取り込みの途中の記録を消す。 @private */
function clearNovelIngestProgress_() {
  PropertiesService.getDocumentProperties().deleteProperty(NOVEL_INGEST_PROGRESS_KEY);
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
    ui.alert('まだ段落がありません。先にメニュー「小説」→「小説を取り込む（TXT・EPUB・PDF・画像）」を選んでください。');
    return;
  }

  var taxonomy = readTaxonomy_();
  // 空のまま送ると API が体系を作れず、分析が1回も進まない（漫画の runAnnotation と同じ確かめ）
  if (taxonomy.categories.length === 0) {
    ui.alert(
      'カテゴリ定義がありません',
      '「_categories」シートに物語構造カテゴリを用意してください。\n' +
      'メニュー「初期セットアップ」で雛形を作れます。',
      ui.ButtonSet.OK
    );
    return;
  }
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
    clearNovelStaleForIds_(sheet, (result.paragraphs || []).map(function (p) { return p.paragraph_id; }));
    // 分析者が直す前の AI の値を残す（後で AI と人の値を比べるため。AiLog.gs）
    recordAiOutput_(work.name, 'paragraphs', startedAt, result.model, result.paragraphs || []);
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

/** フォルダのファイルの一覧。 @private */
function listFolderFiles_(folder) {
  var list = [];
  var files = folder.getFiles();
  while (files.hasNext()) {
    var file = files.next();
    list.push({ id: file.getId(), name: file.getName() });
  }
  return list;
}

/**
 * 取り込み元が複数あるときに、番号で選んでもらう。
 * @private
 */
function chooseNovelSource_(ui, choices) {
  var response = ui.prompt(
    '取り込むものを選ぶ',
    choices.map(function (choice, index) { return (index + 1) + ': ' + choice.label; }).join('\n') +
    '\n\n番号を入力してください（画像と PDF は文字に起こすので、1ページ約 0.3 円かかります）',
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return null;
  var index = Number(response.getResponseText().trim()) - 1;
  if (!(index >= 0 && index < choices.length)) {
    ui.alert('一覧に無い番号です');
    return null;
  }
  return choices[index];
}

/** 保存した本文の JSON を読む。 @private */
function readNovelJson_(folder, volume) {
  var files = folder.getFilesByName(volume + NOVEL_JSON_SUFFIX);
  if (!files.hasNext()) throw new Error('取り込みの途中の本文が見つかりません: ' + volume);
  return JSON.parse(files.next().getBlob().getDataAsString());
}

/**
 * 取り込みの結果（本文を含む）を、元データフォルダに JSON で保存する。
 * 同じ名前があれば上書きする。
 * @private
 */
function saveNovelJson_(folder, volume, doc) {
  writeNovelJsonFile_(folder, volume + NOVEL_JSON_SUFFIX, doc);
}

/** JSON のファイルを書く。同じ名前があれば上書きする。 @private */
function writeNovelJsonFile_(folder, name, doc) {
  var content = JSON.stringify(doc);
  var existing = folder.getFilesByName(name);
  if (existing.hasNext()) {
    existing.next().setContent(content);
    return;
  }
  folder.createFile(name, content, 'application/json');
}

/**
 * 段落のシートの巻の順に、保存した JSON を読む（直した巻は、直した本文）。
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
    if (!folder.getFilesByName(volume + NOVEL_JSON_SUFFIX).hasNext()) return;
    var doc = readNovelDocs_(folder, volume).current;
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
