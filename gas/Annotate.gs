/**
 * AI による物語構造アノテーション（Phase 2 タスク②）。
 *
 * シートのコマ（panel_id とコマ番号）を API へ送り、返ってきた結果を
 * 1コマ = 1行 でシートへ書き戻す。シーン単位の項目（主語・中/小カテゴリ・
 * 目的語）は同一シーンの全行に複製される。
 *
 * 検出と同じく、GAS の6分の実行上限を跨げるよう進捗を保存して
 * トリガーで再開する。
 */

var ANNOTATE_PROGRESS_KEY = 'ANNOTATE_PROGRESS';
var ANNOTATE_RESUME_FUNCTION = 'resumeAnnotation';
var CATEGORIES_SHEET_NAME = '_categories';
// カテゴリの使い分けの目安（A列 = カテゴリ名、B列 = 判断の目安）。AI に渡す
var CATEGORY_NOTES_SHEET_NAME = '_category_notes';
var EMOTIONS_SHEET_NAME = '_emotions';

// 1回の API 呼び出しに載せるページ数（UrlFetchApp の60秒制限に収める）
var ANNOTATE_PAGES_PER_CALL = 4;

/**
 * メニュー「AIで物語構造を分析」。
 * 対象の話を選ばせ、進捗を保存しながらアノテーションを進める。
 */
function runAnnotation() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  if (isNovelWork(findWork_(getActiveWork()))) {
    ui.alert('「' + getActiveWork() + '」は小説の作品です。\n' +
      'メニュー「小説」→「AIで物語構造を分析（小説）」を使ってください。');
    return;
  }
  var progress = getAnnotateProgress();

  if (progress) {
    var resume = ui.alert(
      '前回の続きがあります',
      annotateProgressMessage_(progress) + '\n\n' +
      '「はい」で続きから再開、「いいえ」で破棄して選び直します。',
      ui.ButtonSet.YES_NO_CANCEL
    );
    if (resume === ui.Button.CANCEL) return;
    if (resume === ui.Button.YES) {
      progress.failureCount = 0;
      saveAnnotateProgress_(progress);
      processAnnotationBatch_();
      return;
    }
    clearAnnotateProgress();
  }

  if (readTaxonomy_().categories.length === 0) {
    ui.alert(
      'カテゴリ定義がありません',
      '「_categories」シートに物語構造カテゴリを用意してください。\n' +
      'メニュー「初期セットアップ」で雛形を作れます。',
      ui.ButtonSet.OK
    );
    return;
  }

  var work = getActiveWork();
  if (!work) {
    ui.alert('先にメニュー「分析対象を追加」で作品を登録してください');
    return;
  }

  var titles = listTitles_(work);
  if (titles.length === 0) {
    ui.alert(work + ' のコマがありません。先に「コマ検出を実行」してください');
    return;
  }

  var response = ui.prompt(
    'AIで物語構造を分析（' + work + '）',
    '対象の話（タイトル）を入力してください。\n\n取込済み:\n・' +
    titles.join('\n・'),
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;

  var title = response.getResponseText().trim();
  var target = titles.filter(function (t) { return t === title; })[0];
  if (!target) {
    ui.alert('その話が見つかりません: ' + title);
    return;
  }

  var fileId = annotateFileIdFor_(work);
  if (!fileId) {
    ui.alert(
      'PDF のファイル ID が未設定です',
      'コマ検出を実行すると自動で記録されます。先に検出を実行するか、' +
      'Script Properties の PDF_FILE_ID を設定してください。',
      ui.ButtonSet.OK
    );
    return;
  }

  saveAnnotateProgress_({
    title: target,
    work: work,
    fileId: fileId,
    pageIndex: 0,
    nextScene: 1,
    context: '',
    sceneCount: 0,
    startedAt: Date.now(),
    failureCount: 0,
    lastError: ''
  });
  processAnnotationBatch_();
}

/**
 * その作品で最後に検出に使った PDF のファイル ID を返す。
 *
 * 作品ごとに PDF が違うため、検出時に記録したものから引く。
 * 記録が無ければ従来の単一キー（PDF_FILE_ID）に落とす。
 *
 * @param {string} work 作品名
 * @return {string} ファイル ID。分からなければ空文字
 * @private
 */
function annotateFileIdFor_(work) {
  var files = readVolumeFiles_();
  var prefix = String(work || '') + '\u0000';
  var keys = Object.keys(files).filter(function (key) {
    return key.indexOf(prefix) === 0;
  });
  if (keys.length > 0) return files[keys[0]];
  return PropertiesService.getScriptProperties().getProperty('PDF_FILE_ID') || '';
}

/** トリガーからの再開用エントリポイント。 */
function resumeAnnotation() {
  removeAnnotateTriggers_();
  if (!getAnnotateProgress()) return;
  processAnnotationBatch_();
}

/**
 * 進捗に従って、時間の許す範囲でアノテーションを進める。
 * @private
 */
function processAnnotationBatch_() {
  var startedAt = Date.now();
  var progress = getAnnotateProgress();
  if (!progress) return;

  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var taxonomy = readTaxonomy_();
  var emotions = readEmotions_();
  var characters = readCharacters_(progress.work);
  var pages = listPagesForTitle_(progress.title, progress.work);
  // 作品ごとのモデル（works の「モデル」列）。空なら API の既定（用途 vision）
  var registered = findWork_(progress.work);
  var model = registered ? registered.model : '';

  warmUpApi_();

  while (Date.now() - startedAt < BATCH_DEADLINE_MS) {
    if (progress.pageIndex >= pages.length) {
      finishAnnotation_(progress);
      return;
    }

    var chunk = pages.slice(
      progress.pageIndex, progress.pageIndex + ANNOTATE_PAGES_PER_CALL
    );

    try {
      var result = callAnnotateApi_({
        drive_file_id: progress.fileId,
        volume: chunk[0].volume,
        title: progress.title,
        start_scene: progress.nextScene,
        taxonomy: taxonomy,
        emotions: emotions,
        characters: characters,
        context: progress.context,
        model: model,
        pages: chunk.map(function (page) {
          return {
            page: page.page,
            panels: page.panels.map(function (panel) {
              return {
                panel_id: panel.panelId, koma: panel.koma, bbox: panel.bbox
              };
            })
          };
        })
      });

      writeAnnotations(result.panels, progress.work);
      // 分析者が直す前の AI の値を残す（後で AI と人の値を比べるため。AiLog.gs）
      recordAiOutput_(progress.work, 'panels', progress.startedAt, result.model, result.panels);
      // AI が読み取った人物名を名簿に残す。次のチャンクへ渡すことで
      // 同じ人物の表記が揃い、人手で _characters を埋める必要が無くなる
      characters = characters.concat(
        appendCharacters_(characters, result.characters || [], progress.work)
      );
      progress.characterCount = characters.length;
      progress.pageIndex += chunk.length;
      progress.nextScene = result.next_scene;
      progress.context = result.context;
      progress.sceneCount += result.scene_count;
      progress.failureCount = 0;
      saveAnnotateProgress_(progress);
      showProgressToast_(spreadsheet, annotateProgressMessage_(progress), 'AI分析 実行中');
    } catch (error) {
      progress.failureCount = (progress.failureCount || 0) + 1;
      progress.lastError = error.message;
      saveAnnotateProgress_(progress);

      if (shouldAbortBatch(progress.failureCount)) {
        removeAnnotateTriggers_();
        spreadsheet.toast(
          '連続で失敗したため中断しました。\n' + progress.lastError,
          'AI分析（中断）', 60
        );
        return;
      }
      scheduleAnnotateResume_(retryDelaySeconds(progress.failureCount));
      spreadsheet.toast(
        progress.lastError + '\n再試行を予約しました', 'AI分析（再試行待ち）', 30
      );
      return;
    }
  }

  scheduleAnnotateResume_(RETRY_BASE_SECONDS);
  showProgressToast_(
    spreadsheet,
    annotateProgressMessage_(progress) + '\n約1分後に自動で再開します（PC を閉じても進みます）',
    'AI分析 一時停止中'
  );
}

/**
 * 完了処理。シーン番号を話ごとに振り直してから終える。
 * @param {Object} progress 進捗
 * @private
 */
function finishAnnotation_(progress) {
  clearAnnotateProgress();
  removeAnnotateTriggers_();
  renumberScenes();
  var summary = progress.title + ' のアノテーション完了（' +
    progress.sceneCount + 'シーン）' + elapsedLabel_(progress.startedAt);
  SpreadsheetApp.getActiveSpreadsheet().toast(
    summary + '\n低確信のシーンから確認してください。', 'AI分析 完了', 30
  );
  writeProcessStatus_('AI分析完了 … ' + summary);
}

/**
 * POST /annotate を呼ぶ。
 * @param {Object} payload リクエストボディ
 * @return {Object} レスポンス JSON
 * @private
 */
function callAnnotateApi_(payload) {
  var config = getApiConfig_();
  var response = UrlFetchApp.fetch(config.url + '/annotate', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Api-Key': config.key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200) {
    throw new Error('API エラー (' + code + '): ' +
      response.getContentText().slice(0, 300));
  }
  return JSON.parse(response.getContentText());
}

/**
 * アノテーション結果を panels シートへ書き戻す（1コマ = 1行）。
 *
 * 照合は panel_id で行う（行位置では識別しない。CLAUDE.md）。
 * 人間が既に入力した値は上書きしない。
 *
 * @param {Array<Object>} rows API が返したコマ単位の結果
 * @param {string} work 作品名
 * @return {{updated: number}} 更新した行数
 */
function writeAnnotations(rows, work) {
  var sheet = panelsSheetFor_(work);
  if (!sheet || sheet.getLastRow() < 2) {
    throw new Error('コマのシートに行がありません');
  }

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();
  var rowIndex = {};
  data.forEach(function (row, index) {
    rowIndex[String(row[PANELS_COL.PANEL_ID - 1])] = index;
  });

  var updated = 0;
  rows.forEach(function (entry) {
    var index = rowIndex[entry.panel_id];
    if (index === undefined) return;
    if (entry.scene === null || entry.scene === undefined) return;

    var row = data[index];
    row[PANELS_COL.SCENE - 1] = entry.scene;
    // 人間が入力済みの値は AI で上書きしない
    if (String(row[PANELS_COL.SUBJECT - 1] || '') === '') {
      row[PANELS_COL.SUBJECT - 1] = entry.subject || '';
    }
    if (String(row[PANELS_COL.MID_CAT - 1] || '') === '') {
      row[PANELS_COL.MID_CAT - 1] = entry.mid_category || '';
    }
    if (String(row[PANELS_COL.SUB_CAT - 1] || '') === '') {
      row[PANELS_COL.SUB_CAT - 1] = entry.sub_category || '';
    }
    if (String(row[PANELS_COL.OBJECT - 1] || '') === '') {
      row[PANELS_COL.OBJECT - 1] = entry.object || '';
    }
    // あらすじ・登場人物・感情。人が入力済みの値は上書きしない
    if (String(row[PANELS_COL.SYNOPSIS - 1] || '') === '') {
      row[PANELS_COL.SYNOPSIS - 1] = entry.summary || '';
    }
    if (String(row[PANELS_COL.SCENE_CHARS - 1] || '') === '') {
      row[PANELS_COL.SCENE_CHARS - 1] = entry.scene_characters || '';
    }
    if (String(row[PANELS_COL.PANEL_CHARS - 1] || '') === '') {
      row[PANELS_COL.PANEL_CHARS - 1] = entry.panel_characters || '';
    }
    if (String(row[PANELS_COL.SCENE_EMOTION - 1] || '') === '') {
      row[PANELS_COL.SCENE_EMOTION - 1] = entry.scene_emotions || '';
    }
    if (String(row[PANELS_COL.PANEL_EMOTION - 1] || '') === '') {
      row[PANELS_COL.PANEL_EMOTION - 1] = entry.panel_emotions || '';
    }
    updated += 1;
  });

  [PANELS_COL.SCENE, PANELS_COL.SUBJECT, PANELS_COL.MID_CAT,
   PANELS_COL.SUB_CAT, PANELS_COL.OBJECT, PANELS_COL.SYNOPSIS,
   PANELS_COL.SCENE_CHARS, PANELS_COL.PANEL_CHARS,
   PANELS_COL.SCENE_EMOTION, PANELS_COL.PANEL_EMOTION].forEach(function (column) {
    writeColumn_(sheet, data, column);
  });
  clearViewerCache();
  return { updated: updated };
}

/**
 * メニュー「シーン番号を振り直す」。話ごとに1から採番し直す。
 */
function renumberScenes() {
  var sheet = panelsSheetFor_(null);
  if (!sheet || sheet.getLastRow() < 2) return;

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();
  var numbers = renumberScenesPerChapter(data.map(function (row) {
    return { title: row[PANELS_COL.TITLE - 1], scene: row[PANELS_COL.SCENE - 1] };
  }));
  data.forEach(function (row, index) {
    row[PANELS_COL.SCENE - 1] = numbers[index];
  });
  writeColumn_(sheet, data, PANELS_COL.SCENE);
  clearViewerCache();
}

/**
 * panels シートに取り込まれている話（タイトル）の一覧を返す。
 * @return {string[]} タイトルの一覧（重複なし・出現順）
 * @private
 */
function listTitles_(work) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var values = sheet
    .getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT)
    .getValues();
  var seen = {};
  var titles = [];
  values.forEach(function (row) {
    if (!sameWork(row[PANELS_COL.WORK - 1], work)) return;
    var title = String(row[PANELS_COL.TITLE - 1] || '');
    if (title !== '' && !seen[title]) {
      seen[title] = true;
      titles.push(title);
    }
  });
  return titles;
}

/**
 * 指定した話のページとコマを、ページ順・読み順で返す。
 * @param {string} title 対象の話
 * @return {Array<{page: number, volume: string, panels: Array}>} ページ一覧
 * @private
 */
function listPagesForTitle_(title, work) {
  var sheet = existingWorkSheet_('panels', work);
  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  var byPage = {};
  data.forEach(function (row) {
    if (String(row[PANELS_COL.TITLE - 1]) !== title) return;
    if (!sameWork(row[PANELS_COL.WORK - 1], work)) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;

    var bbox = parseBbox(row[PANELS_COL.BBOX_FINAL - 1]) ||
      parseBbox(row[PANELS_COL.BBOX_AI - 1]);
    if (!bbox) return;

    var page = Number(row[PANELS_COL.PAGE - 1]);
    if (!byPage[page]) {
      byPage[page] = { page: page, volume: row[PANELS_COL.VOLUME - 1], panels: [] };
    }
    byPage[page].panels.push({
      panelId: String(row[PANELS_COL.PANEL_ID - 1]),
      koma: Number(row[PANELS_COL.KOMA - 1]) || 0,
      order: Number(row[PANELS_COL.ORDER - 1]) || 0,
      bbox: bbox
    });
  });

  return Object.keys(byPage)
    .map(function (key) { return byPage[key]; })
    .sort(function (a, b) { return a.page - b.page; })
    .map(function (entry) {
      entry.panels.sort(function (a, b) { return a.order - b.order; });
      return entry;
    });
}

/**
 * _categories シートからカテゴリ体系を読む。
 * @return {{version: string, categories: Array, notes: Object}} カテゴリ体系
 * @private
 */
function readTaxonomy_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(CATEGORIES_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return { version: 'none', categories: [] };

  var values = sheet
    .getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn())
    .getValues();
  var categories = [];
  values.forEach(function (row) {
    var domain = String(row[0] || '').trim();
    var mid = String(row[1] || '').trim();
    if (mid === '') return;
    var subs = row.slice(2)
      .map(function (cell) { return String(cell || '').trim(); })
      .filter(function (cell) { return cell !== ''; });
    if (subs.length === 0) return;
    categories.push({ domain: domain, mid: mid, subs: subs });
  });
  return {
    version: 'sheet-' + sheet.getLastRow(),
    categories: categories,
    notes: readCategoryNotes_()
  };
}

/**
 * _category_notes シートから、カテゴリの判断の目安を読む。
 *
 * 名前だけでは使い分けが分からないカテゴリを、分析者が説明しておく。
 * 体系に無い名前は API 側で捨てる。
 *
 * @return {Object<string, string>} カテゴリ名 → 判断の目安。シートが無ければ空
 * @private
 */
function readCategoryNotes_() {
  var notes = {};
  var sheet = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(CATEGORY_NOTES_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return notes;

  sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues().forEach(function (row) {
    var name = String(row[0] || '').trim();
    var text = String(row[1] || '').trim();
    if (name !== '' && text !== '') notes[name] = text;
  });
  return notes;
}

/**
 * _emotions シートから感情の語彙を読む。
 *
 * A列に代表語彙、B列に類義語彙（「,」区切り）。記述に使うのは代表語彙で、
 * 類義語彙はどの代表語彙を選ぶかの手がかりとして AI に渡す。
 *
 * @return {{version: string, emotions: Array<Object>}} 感情の体系
 * @private
 */
function readEmotions_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(EMOTIONS_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return { version: 'none', emotions: [] };

  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
  var emotions = [];
  values.forEach(function (row) {
    var representative = String(row[0] || '').trim();
    if (representative === '') return;
    var synonyms = String(row[1] || '').split(',')
      .map(function (word) { return word.trim(); })
      .filter(function (word) { return word !== ''; });
    emotions.push({ representative: representative, synonyms: synonyms });
  });
  return { version: 'sheet-' + sheet.getLastRow(), emotions: emotions };
}

/**
 * _characters シートから登場人物の名簿を読む。
 * @return {string[]} 人物名の一覧
 * @private
 */
function readCharacters_(work) {
  var sheet = existingWorkSheet_('_characters', work);
  if (!sheet || sheet.getLastRow() < 2) return [];

  return sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues()
    .map(function (row) { return String(row[0] || '').trim(); })
    .filter(function (name) { return name !== ''; });
}

/**
 * AI が読み取った人物名を `_characters` シートに追記する。
 *
 * 名簿を人手で用意しなくても分析できるようにするための仕組み。
 * 実名が読み取れなかった人物は「男性1」などの識別子で入るので、
 * 後から人間が実名に書き換えられる。
 *
 * @param {string[]} known 既に名簿にある名前
 * @param {string[]} incoming 今回読み取った名前
 * @return {string[]} 実際に追記した名前
 * @private
 */
function appendCharacters_(known, incoming, work) {
  var added = newCharacterNames(known, incoming);
  if (!added.length) return [];

  var sheet = charactersSheetFor_(work);
  if (!sheet) return [];

  // 見出しだけの直後に空行が1行ある（固定行の制約で消せない）ので、
  // そこが空なら埋めてから追記する
  var firstEmpty = sheet.getLastRow() < 2 ||
    String(sheet.getRange(2, 1).getValue() || '').trim() === '';
  if (firstEmpty) {
    sheet.getRange(2, 1).setValue(added[0]);
    if (added.length === 1) return added;
    sheet.getRange(sheet.getLastRow() + 1, 1, added.length - 1, 1)
      .setValues(added.slice(1).map(function (name) { return [name]; }));
    return added;
  }

  sheet.getRange(sheet.getLastRow() + 1, 1, added.length, 1)
    .setValues(added.map(function (name) { return [name]; }));
  return added;
}

/**
 * 進捗の表示文を作る。
 * @param {Object} progress 進捗
 * @return {string} 表示文
 * @private
 */
function annotateProgressMessage_(progress) {
  return '[AI分析] ' + (progress.work ? progress.work + ' ' : '') +
    progress.title + ' / ' +
    progress.pageIndex + 'ページ処理済み / ' + progress.sceneCount + 'シーン / ' +
    (progress.characterCount || 0) + '人  ' +
    elapsedLabel_(progress.startedAt) +
    (progress.failureCount > 0
      ? '\n（連続失敗 ' + progress.failureCount + '回）' : '');
}

/** 保存された進捗を返す。 */
function getAnnotateProgress() {
  var raw = PropertiesService.getScriptProperties()
    .getProperty(ANNOTATE_PROGRESS_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

/** 進捗を保存する。 @private */
function saveAnnotateProgress_(progress) {
  PropertiesService.getScriptProperties()
    .setProperty(ANNOTATE_PROGRESS_KEY, JSON.stringify(progress));
}

/** 進捗を破棄する。 */
function clearAnnotateProgress() {
  PropertiesService.getScriptProperties().deleteProperty(ANNOTATE_PROGRESS_KEY);
  removeAnnotateTriggers_();
}

/** 指定秒後に再開するトリガーを仕込む。 @private */
function scheduleAnnotateResume_(delaySeconds) {
  removeAnnotateTriggers_();
  ScriptApp.newTrigger(ANNOTATE_RESUME_FUNCTION)
    .timeBased().after(Math.max(delaySeconds, 1) * 1000).create();
}

/** 再開トリガーを全て削除する。 @private */
function removeAnnotateTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === ANNOTATE_RESUME_FUNCTION) {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}

