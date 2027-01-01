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
    // 人が始めないと答えたら、待っている自動の再開も止める（進捗は残すので、後で続けられる）
    // 画面の間に別の実行へ替わっていれば、その予約は消さない
    if (resume === ui.Button.CANCEL) { removeAnnotateTriggersIfSameRun_(progress); return; }
    if (resume === ui.Button.YES) {
      if (!confirmAnnotateCost_(ui, progress, listAnnotateChapters_(progress.work))) {
        removeAnnotateTriggersIfSameRun_(progress);
        return;
      }
      runAnnotationExclusively_(function () {
        // 画面を開いている間に自動の再開が進んでいれば、その記録から続ける（済んだページを送り直さない）
        var latest = getAnnotateProgress();
        if (!latest || !isSameRun(latest, progress)) {
          ui.alert('分析は、自動の再開で進んでいます',
            '画面を開いている間に、自動の再開が「' + progress.title + '」を進めて終えたか、中止されました。\n' +
            '結果は「処理の状況を確認」とコマのシートで見られます。', ui.ButtonSet.OK);
          return;
        }
        removeAnnotateTriggers_();  // 同じ実行だと確かめた後に消す（人が進めるので、待っている自動の再開は要らない）
        resetCostSince_(latest.work);  // 確かめ直したので、上限は 0 円から数える（印を付けた後で戻す）
        latest.failureCount = 0;
        latest.lastError = '';
        saveAnnotateProgress_(latest);
        processAnnotationBatch_();
      });
      return;
    }
    removeAnnotateTriggersIfSameRun_(progress);  // 「いいえ」: 前の続きの自動の再開は止める（破棄は新しい分析を始めるとき）
    // 前の続きは、新しい分析を始めるときに破棄する。選び直しを途中で
    // やめたときに、続きから再開できるようにするため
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

  var chapters = listAnnotateChapters_(work);
  if (chapters.length === 0) {
    ui.alert(work + ' のコマがありません。先に「コマ検出を実行」してください');
    return;
  }

  var response = ui.prompt(
    'AIで物語構造を分析（' + work + '）',
    '対象の話（タイトル）を入力してください。\n\n取込済み:\n・' +
    chapters.map(function (chapter) { return chapter.label; }).join('\n・'),
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;

  var label = response.getResponseText().trim();
  var target = chapters.filter(function (chapter) { return chapter.label === label; })[0];
  if (!target) {
    ui.alert('その話が見つかりません: ' + label);
    return;
  }

  var fileId = annotateFileIdFor_(work, target.volume);
  if (!fileId) {
    ui.alert(
      'PDF のファイル ID が未設定です',
      (target.volume ? '「' + target.volume + '」の PDF が記録されていません。' : '') +
      'メニュー「コマ検出を実行」で、その巻の PDF を同じ巻数で指定し直すと' +
      '記録されます（取り込み済みのコマと注釈は残ります）。',
      ui.ButtonSet.OK
    );
    return;
  }

  if (!confirmAnnotateOverExisting_(ui, target)) return;
  if (!confirmAnnotateCost_(ui, {
    work: work, title: target.title, volume: target.volume, pageIndex: 0
  }, chapters)) return;

  runAnnotationExclusively_(function () {
    removeAnnotateTriggers_();  // 新しく始めるので、前の自動の再開は要らない
    resetCostSince_(work);  // 確かめたので、上限は 0 円から数える（印を付けた後で戻す）
    clearAnnotateProgress();
    saveAnnotateProgress_({
      title: target.title,
      volume: target.volume,
      work: work,
      fileId: fileId,
      pageIndex: 0,
      lastPage: 0,
      nextScene: 1,
      context: '',
      sceneCount: 0,
      startedAt: Date.now(),
      failureCount: 0,
      lastError: ''
    });
    processAnnotationBatch_();
  });
}

/**
 * 実行中の印を付けてから分析を進める（人のメニューからの実行）。自動の再開と 2 本同時に送らないため。
 * 印は小説と共通（beginNovelRun_）。付けられなければ、案内して何もしない。
 * @param {function()} body 印を付けた後にする処理
 * @private
 */
function runAnnotationExclusively_(body) {
  if (!beginNovelRun_(ANNOTATE_RUN_LABEL)) return;
  // 待っている自動の再開の予約は、body の中で、同じ実行だと確かめてから消す（確認の画面の間に
  // 別の実行へ替わっていれば、その予約を残す）
  try {
    body();
  } finally {
    endNovelRun_();
  }
}

/** 漫画の分析の、実行中の印の名前（NovelRun.gs の印と共通）。 */
var ANNOTATE_RUN_LABEL = '漫画の分析';

/**
 * シーン番号か値が既に入っている話なら、最初から分析してよいか確かめる。
 *
 * 分析はシーン番号を付け直すが、値は空欄にしか書かない。前と区切りが
 * 変わると、古い値と新しい番号が食い違ったまま残る。
 *
 * @param {GoogleAppsScript.Base.Ui} ui 画面
 * @param {{label: string, filled: number}} chapter 対象の話
 * @return {boolean} 始めてよければ true
 * @private
 */
function confirmAnnotateOverExisting_(ui, chapter) {
  if (chapter.filled === 0) return true;
  var answer = ui.alert(
    'この話には既に入力があります',
    '「' + chapter.label + '」の ' + chapter.filled + ' コマに、シーン番号か値が' +
    '入っています。\n\n' +
    '・シーン番号は、最初から付け直します（ビューワーで付けた区切りも変わります）\n' +
    '・主語・カテゴリ・あらすじなどは、空欄にだけ書きます。区切りが変わると、' +
    '残っている値と新しいシーン番号が食い違うことがあります\n\n' +
    '途中で止まった分析は、続きから再開してください。全部やり直すときは、' +
    '先に消してよい値の列を空にしてください。\n\nこのまま始めますか？',
    ui.ButtonSet.OK_CANCEL
  );
  return answer === ui.Button.OK;
}

/**
 * その巻の検出に使った PDF のファイル ID を返す。
 *
 * 巻ごとに PDF が違うため、検出時に記録したものから引く。別の巻の記録
 * しか無いときは空文字を返す（違う PDF を送ると、別のページの絵を見て
 * 分析してしまう）。作品の記録が1つも無い古いデータだけは、従来の
 * 単一キー（PDF_FILE_ID）に落とす。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻数。空（巻の列を足す前のデータ）なら最初の記録
 * @return {string} ファイル ID。分からなければ空文字
 * @private
 */
function annotateFileIdFor_(work, volume) {
  var files = readVolumeFiles_();
  var exact = files[volumeFileKey_(work, volume)];
  if (exact) return exact;

  var prefix = String(work || '') + '\u0000';
  var keys = Object.keys(files).filter(function (key) {
    return key.indexOf(prefix) === 0;
  });
  if (keys.length > 0) return volume ? '' : files[keys[0]];
  return PropertiesService.getScriptProperties().getProperty('PDF_FILE_ID') || '';
}

/** トリガーからの再開用エントリポイント。 */
function resumeAnnotation() {
  removeAnnotateTriggers_();
  if (!getAnnotateProgress()) return;
  // 人の実行（小説の処理を含む）が走っている間は、終わってからもう一度
  if (currentNovelRun_() || !beginNovelRunQuietly_(ANNOTATE_RUN_LABEL)) {
    scheduleAnnotateResume_(RETRY_BASE_SECONDS);
    return;
  }
  try {
    processAnnotationBatch_();
  } finally {
    endNovelRun_();
  }
}

/**
 * 進捗に従って、時間の許す範囲でアノテーションを進める。
 * @private
 */
function processAnnotationBatch_() {
  var progress = getAnnotateProgress();
  if (!progress) return;

  // meter は、最初に送る前に開く（annotateRemainingPages_）
  var cost = { meter: null, ended: false };
  try {
    annotateRemainingPages_(progress, cost);
  } finally {
    // 途中で失敗・中止しても、かかった分は残す
    if (cost.meter) cost.meter.save(cost.ended);
  }
}

/**
 * 残りのページを、時間と費用の上限の許す範囲で送って書く。
 * @param {Object} progress 進捗
 * @param {{meter: ?Object, ended: boolean}} cost 費用を数える入れ物と、終わったか上限で止まったか。書き換える
 * @private
 */
function annotateRemainingPages_(progress, cost) {
  var startedAt = Date.now();
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var taxonomy = readTaxonomy_();
  var emotions = readEmotions_();
  var characters = readCharacters_(progress.work);
  var pages = remainingAnnotatePages(
    listPagesForTitle_(progress.title, progress.work, progress.volume), progress);
  // 作品ごとのモデル（works の「モデル」列）。空なら API の既定（用途 vision）
  var registered = findWork_(progress.work);
  var model = registered ? registered.model : '';

  warmUpApi_();

  var pendingChecked = false;
  while (Date.now() - startedAt < BATCH_DEADLINE_MS) {
    if (pages.length === 0) {
      cost.ended = true;
      finishAnnotation_(progress);
      return;
    }

    var chunk = pages.slice(0, ANNOTATE_PAGES_PER_CALL);
    // 中止（記録の消去）や選び直しの後は、次を送らない
    if (!isSameRun(getAnnotateProgress(), progress)) return;

    try {
      if (!pendingChecked) {
        // 前の実行で書けなかった応答があれば、API を呼ばずに書く
        var pending = readPendingAnnotation_(progress);
        if (!isSameRun(getAnnotateProgress(), progress)) return;
        if (pending) {
          characters = storeAnnotateResult_(progress, characters, pending.result);
          advanceAnnotateProgress_(progress, pending);
          if (!isSameRun(getAnnotateProgress(), progress)) return;  // 書いている間に中止された
          saveAnnotateProgress_(progress);
          clearPendingResult_(progress.work);
          pages = remainingAnnotatePages(pages, progress);
        }
        pendingChecked = true;
        continue;
      }
      // 記録を読めないときは送らず、ほかの失敗と同じく再試行に回す
      if (!cost.meter) {
        cost.meter = openCostMeter_(
          annotateCostWork_(progress.work), estimateAnnotatePagesYen, progress.costRatio);
      }
      if (cost.meter.exceeds(chunk)) {
        if (!isSameRun(getAnnotateProgress(), progress)) return;
        cost.ended = true;
        stopAnnotationAtCostLimit_(progress, cost.meter.limit);
        return;
      }

      var payload = {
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
      };
      var result = callWithCostMeter_(cost.meter, chunk, function () {
        return callAnnotateApi_(payload);
      });

      if (!isSameRun(getAnnotateProgress(), progress)) return;
      var received = {
        result: result, startedAt: progress.startedAt,
        work: progress.work, volume: progress.volume, title: progress.title,
        pageCount: chunk.length, lastPage: chunk[chunk.length - 1].page
      };
      try {
        characters = storeAnnotateResult_(progress, characters, result);
      } catch (error) {
        savePendingResult_(progress.work, received);
        // 再試行は次の実行なので、そこで控えから書く
        throw error;
      }
      pages = pages.slice(chunk.length);
      advanceAnnotateProgress_(progress, received);
      // 自動の再開の直後の1回も、実績に合わせて見積もる
      progress.costRatio = cost.meter.ratio();
      // 書いている間（数秒）に中止されていれば、記録を書き戻さない（書き戻すと中止が取り消される）
      if (!isSameRun(getAnnotateProgress(), progress)) return;
      saveAnnotateProgress_(progress);
      showProgressToast_(spreadsheet, annotateProgressMessage_(progress), 'AI分析 実行中');
    } catch (error) {
      // 中止・選び直しのあとに失敗を記録すると、進捗が復活してしまう
      if (!isSameRun(getAnnotateProgress(), progress)) return;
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

  if (!isSameRun(getAnnotateProgress(), progress)) return;  // 中止の後に予約し直さない
  scheduleAnnotateResume_(RETRY_BASE_SECONDS);
  showProgressToast_(
    spreadsheet,
    annotateProgressMessage_(progress) + '\n約1分後に自動で再開します（PC を閉じても進みます）',
    'AI分析 一時停止中'
  );
}

/**
 * 分析の応答を、コマのシート・名簿・AI の記録に書く。途中で失敗しても、もう一度呼べば書き終わる。
 * @param {Object} progress 進捗
 * @param {string[]} characters 今の名簿
 * @param {Object} result /annotate の応答
 * @return {string[]} 読み取った人物を足した名簿
 * @private
 */
function storeAnnotateResult_(progress, characters, result) {
  // 分析者が _characters の「別名」に書いた呼び名は、本名にそろえてから書く
  result = canonicalizeAnnotateResult_(result, 'panels', readCharacterAliases_(progress.work));
  writeAnnotations(result.panels, progress.work);
  // AI が読み取った人物名を名簿に残す。次のチャンクへ渡すことで
  // 同じ人物の表記が揃い、人手で _characters を埋める必要が無くなる
  var known = characters.concat(
    appendCharacters_(characters, result.characters || [], progress.work)
  );
  // 分析者が直す前の AI の値を残す（後で AI と人の値を比べるため。AiLog.gs）。
  // 失敗しても例外にならないので最後に書く（控えから書き直しても、記録が重ならない）
  recordAiOutput_(progress.work, 'panels', progress.startedAt, result.model, result.panels);
  progress.characterCount = known.length;
  return known;
}

/**
 * 書き終えた応答の分だけ、進捗を進める。
 * @param {Object} progress 進捗（書き換える）
 * @param {{result: Object, pageCount: number, lastPage: number}} received 応答と、送ったページ
 * @private
 */
function advanceAnnotateProgress_(progress, received) {
  progress.pageIndex += received.pageCount;
  progress.lastPage = received.lastPage;
  progress.nextScene = received.result.next_scene;
  progress.context = received.result.context;
  progress.sceneCount += received.result.scene_count;
  progress.failureCount = 0;
  progress.lastError = '';
}

/**
 * 前の実行で書けなかった応答の控えを返す。
 *
 * 選び直して始めた別の分析の控えと、もう書き終えた控えは、シーン番号や位置が合わないので
 * 使わずに消す。
 * @param {Object} progress 進捗
 * @return {?Object} 控え（savePendingResult_ の record）。無ければ null
 * @private
 */
function readPendingAnnotation_(progress) {
  var pending = readPendingResult_(progress.work);
  if (!pending) return null;
  if (isSameRun(pending, progress) && !(pending.lastPage <= progress.lastPage)) return pending;
  clearPendingResult_(progress.work);
  return null;
}

/**
 * 費用の上限で止める。進捗は残し、自動では再開しない（人が見込みを確かめ直してから続ける）。
 * @param {Object} progress 進捗
 * @param {number} limit 上限（円）
 * @private
 */
function stopAnnotationAtCostLimit_(progress, limit) {
  progress.lastError = '費用の上限（' + limit + ' 円）に達するので、続きを送らずに止まりました。\n' +
    'メニュー「AIで物語構造を分析」で、残りの見込みを確かめてから続けられます';
  saveAnnotateProgress_(progress);
  removeAnnotateTriggers_();
  SpreadsheetApp.getActiveSpreadsheet().toast(progress.lastError, 'AI分析（費用の上限）', 60);
  writeProcessStatus_('AI分析 費用の上限で停止 … ' + progress.title);
}

/**
 * 完了処理。シーン番号を話ごとに振り直してから終える。
 * @param {Object} progress 進捗
 * @private
 */
function finishAnnotation_(progress) {
  // 振り直しを先にする。ロックを取れずに失敗しても、記録を残して再試行する（記録を消した後だと、振り直しが抜けたまま残る）
  try {
    renumberScenes(progress.work);
  } catch (error) {
    if (!isSameRun(getAnnotateProgress(), progress)) return;
    progress.lastError = 'シーン番号の振り直し: ' + error.message;
    // 送る処理の失敗と同じく回数を数え、上限で中断する（上限なしに予約し直し続けない）。記録は残すので、
    // 「AI分析を実行」で続きから振り直せる
    progress.failureCount = (progress.failureCount || 0) + 1;
    saveAnnotateProgress_(progress);
    if (shouldAbortBatch(progress.failureCount)) {
      removeAnnotateTriggers_();
      SpreadsheetApp.getActiveSpreadsheet().toast(
        '連続で失敗したため中断しました。\n' + progress.lastError, 'AI分析（中断）', 60);
      return;
    }
    scheduleAnnotateResume_(RETRY_BASE_SECONDS);
    SpreadsheetApp.getActiveSpreadsheet().toast(
      progress.lastError + '\n約1分後にもう一度試します', 'AI分析（仕上げの再試行待ち）', 30);
    return;
  }
  clearAnnotateProgress();
  removeAnnotateTriggers_();
  var summary = progress.title + ' のアノテーション完了（' +
    progress.sceneCount + 'シーン）' + elapsedLabel_(progress.startedAt);
  SpreadsheetApp.getActiveSpreadsheet().toast(
    // AI の確信度はシートに書かない（conf はコマ検出のもの）ので、案内に使わない
    summary + '\nコマのシートで値を確かめて直してください。' +
    '直した所は「AI と人の値を比べる」で一覧にできます。', 'AI分析 完了', 30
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
    throw new Error(apiErrorText(code, response.getContentText()));
  }
  return JSON.parse(response.getContentText());
}

/**
 * アノテーション結果を panels シートへ書き戻す（1コマ = 1行）。
 *
 * 照合は panel_id で行う（行位置では識別しない。CLAUDE.md）。
 * 人間が既に入力した値は上書きしない。応答を待つ間に消されたコマにも書かない。
 *
 * @param {Array<Object>} rows API が返したコマ単位の結果
 * @param {string} work 作品名
 * @return {{updated: number}} 更新した行数
 */
function writeAnnotations(rows, work) {
  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・シーンの保存・小説の保存）が割り込まないよう、
  // 同じロックの中で読んで書く（NovelEdit.gs の withNovelEditLock_）
  return withNovelEditLock_(function () { return writeAnnotationsUnlocked_(rows, work); });
}

/** writeAnnotations の本体（ロックの中で呼ぶ）。 @private */
function writeAnnotationsUnlocked_(rows, work) {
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
    if (row[PANELS_COL.DELETED - 1] === true) return;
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

  writeColumns_(sheet, data, [PANELS_COL.SCENE, PANELS_COL.SUBJECT, PANELS_COL.MID_CAT,
    PANELS_COL.SUB_CAT, PANELS_COL.OBJECT, PANELS_COL.SYNOPSIS,
    PANELS_COL.SCENE_CHARS, PANELS_COL.PANEL_CHARS,
    PANELS_COL.SCENE_EMOTION, PANELS_COL.PANEL_EMOTION]);
  clearViewerCache();
  return { updated: updated };
}

/**
 * シーン番号を、巻と話ごとに1から採番し直す。
 *
 * @param {string} work 作品名
 * @param {Array<string>=} previousTitles 話の題を付け替えた直後なら、付け替える前の
 *     題（行順）。別の話から移ったシーンを、同じ番号のシーンと混ぜないために使う
 */
function renumberScenes(work, previousTitles) {
  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・シーンの保存・小説の保存）が割り込まないよう、
  // 同じロックの中で読んで書く（NovelEdit.gs の withNovelEditLock_）
  return withNovelEditLock_(function () { return renumberScenesUnlocked_(work, previousTitles); });
}

/** renumberScenes の本体（ロックの中で呼ぶ）。 @private */
function renumberScenesUnlocked_(work, previousTitles) {
  var sheet = panelsSheetFor_(work);
  if (!sheet || sheet.getLastRow() < 2) return;

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();
  var numbers = renumberScenesPerChapter(data.map(function (row, index) {
    return {
      volume: row[PANELS_COL.VOLUME - 1],
      title: row[PANELS_COL.TITLE - 1],
      previousTitle: previousTitles ? previousTitles[index] : undefined,
      scene: row[PANELS_COL.SCENE - 1],
      page: row[PANELS_COL.PAGE - 1],
      order: row[PANELS_COL.ORDER - 1],
      deleted: row[PANELS_COL.DELETED - 1] === true
    };
  }));
  data.forEach(function (row, index) {
    row[PANELS_COL.SCENE - 1] = numbers[index];
  });
  writeColumn_(sheet, data, PANELS_COL.SCENE);
  clearViewerCache();
}

// AI 分析が書く列。1つでも入っていれば、分析済みか人が入力した行とみなす
var ANNOTATED_FIELDS = [
  'SCENE', 'SUBJECT', 'MID_CAT', 'SUB_CAT', 'OBJECT', 'SYNOPSIS',
  'SCENE_CHARS', 'PANEL_CHARS', 'SCENE_EMOTION', 'PANEL_EMOTION'
];

/**
 * 取り込まれている話を、巻と題の組で返す。
 *
 * 選ぶときの名前（label）は題だけにし、同じ題が複数の巻にあるときだけ
 * 「2巻 第1話」のように巻を付けて見分ける。
 *
 * @param {string} work 作品名
 * @return {Array<{volume: string, title: string, label: string, filled: number, pageCount: number}>}
 *     話の一覧（出現順）。filled はシーン番号か値が入っているコマの数、pageCount はコマのあるページの数
 * @private
 */
function listAnnotateChapters_(work) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var values = sheet
    .getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT)
    .getValues();
  var byKey = {};
  var volumeCount = {};
  var seenPages = {};
  var chapters = [];
  values.forEach(function (row) {
    if (!sameWork(row[PANELS_COL.WORK - 1], work)) return;
    var title = String(row[PANELS_COL.TITLE - 1] || '');
    if (title === '') return;
    var volume = String(row[PANELS_COL.VOLUME - 1] || '');
    var key = volume + '\u0000' + title;
    if (!byKey[key]) {
      byKey[key] = { volume: volume, title: title, label: title, filled: 0, pageCount: 0 };
      volumeCount[title] = (volumeCount[title] || 0) + 1;
      chapters.push(byKey[key]);
    }
    if (row[PANELS_COL.DELETED - 1] === true) return;
    var pageKey = key + '\u0000' + row[PANELS_COL.PAGE - 1];
    if (!seenPages[pageKey]) {
      seenPages[pageKey] = true;
      byKey[key].pageCount += 1;
    }
    var filled = ANNOTATED_FIELDS.some(function (field) {
      return String(row[PANELS_COL[field] - 1] || '') !== '';
    });
    if (filled) byKey[key].filled += 1;
  });

  chapters.forEach(function (chapter) {
    if (volumeCount[chapter.title] > 1) {
      chapter.label = (chapter.volume || '(巻なし)') + ' ' + chapter.title;
    }
  });
  return chapters;
}

/**
 * 指定した話のページとコマを、ページ順・読み順で返す。
 * @param {string} title 対象の話
 * @param {string} work 作品名
 * @param {string=} volume 巻数。省略時（巻を記録する前に始めた進捗）は絞らない
 * @return {Array<{page: number, volume: string, panels: Array}>} ページ一覧
 * @private
 */
function listPagesForTitle_(title, work, volume) {
  var sheet = existingWorkSheet_('panels', work);
  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  var byPage = {};
  data.forEach(function (row) {
    if (String(row[PANELS_COL.TITLE - 1]) !== title) return;
    if (!sameWork(row[PANELS_COL.WORK - 1], work)) return;
    if (volume !== undefined &&
        String(row[PANELS_COL.VOLUME - 1] || '') !== volume) return;
    if (row[PANELS_COL.DELETED - 1] === true) return;

    var bbox = parseBbox(row[PANELS_COL.BBOX_FINAL - 1]) ||
      parseBbox(row[PANELS_COL.BBOX_AI - 1]);
    if (!bbox) return;

    var page = Number(row[PANELS_COL.PAGE - 1]);
    if (!byPage[page]) {
      byPage[page] = { page: page, volume: String(row[PANELS_COL.VOLUME - 1] || ''), panels: [] };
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
 * _characters シートの「別名」列から、別名 → 名前の表を作る（CharacterLogic.gs）。
 * @param {string} work 作品名
 * @return {Object<string, string>} 別名 → 名前。シートが無ければ空
 * @private
 */
function readCharacterAliases_(work) {
  var sheet = existingWorkSheet_('_characters', work);
  if (!sheet || sheet.getLastRow() < 2) return {};
  return characterAliasMap(sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues());
}

/**
 * 分析の応答の人物名を、別名の表で本名にそろえる。応答そのものは変えない。
 * @param {Object} result /annotate・/annotate-text の応答
 * @param {string} key 結果の一覧の項目（'panels' か 'paragraphs'）
 * @param {Object<string, string>} aliases 別名 → 名前
 * @return {Object} そろえた応答
 * @private
 */
function canonicalizeAnnotateResult_(result, key, aliases) {
  if (!result || Object.keys(aliases).length === 0) return result;
  var copy = {};
  Object.keys(result).forEach(function (name) { copy[name] = result[name]; });
  copy[key] = (result[key] || []).map(function (entry) {
    return canonicalizeAnnotationEntry(entry, aliases);
  });
  copy.characters = canonicalCharacterNames(result.characters || [], aliases);
  return copy;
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
    (progress.volume ? progress.volume + ' ' : '') + progress.title + ' / ' +
    progress.pageIndex + 'ページ処理済み / ' + progress.sceneCount + 'シーン / ' +
    (progress.characterCount || 0) + '人  ' +
    elapsedLabel_(progress.startedAt) +
    (progress.failureCount > 0
      ? '\n（連続失敗 ' + progress.failureCount + '回）' : '') +
    (progress.lastError ? '\n' + progress.lastError : '');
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

/** 記録がまだ同じ実行なら、分析の自動の再開の予約を消す（画面の間に別の実行へ替わっていれば消さない）。 @private */
function removeAnnotateTriggersIfSameRun_(progress) {
  var latest = getAnnotateProgress();
  if (latest && isSameRun(latest, progress)) removeAnnotateTriggers_();
}

/** 再開トリガーを全て削除する。 @private */
function removeAnnotateTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === ANNOTATE_RESUME_FUNCTION) {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}

