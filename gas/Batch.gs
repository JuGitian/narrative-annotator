/**
 * コマ検出のパイプライン（作品構造の読み取りを含む）。
 *
 * 1回の実行で次を順に行う。
 *   ①作品構造の読み取り … 全ページの種別と話タイトルを読み、chapters を作る
 *   ②コマ検出           … ①の結果から本編の範囲を決め、話タイトルを付けて取り込む
 *
 * 構造を先に読むことで、ページ範囲の手入力が不要になり、各コマに話
 * タイトルが自動で付く。
 *
 * GAS のメニュー実行には6分の上限があり、1巻は1回では終わらない。
 * 進捗を Script Properties に保存し、時間切れ前に自分を再実行する
 * トリガーを仕込んで続きを処理する。トリガーは Google のサーバー側で
 * 動くため、PC を閉じていても進む。
 */

var PROGRESS_PROPERTY_KEY = 'DETECT_PROGRESS';
var RESUME_TRIGGER_FUNCTION = 'resumeDetection';

// 巻数 → PDF のファイル ID。あとで画像だけ取り直すときに使う
var VOLUME_FILES_KEY = 'VOLUME_FILES';

// 1回の実行で使う時間の上限（ミリ秒）。GAS の上限6分に対して余裕を取る
var BATCH_DEADLINE_MS = 4.5 * 60 * 1000;

// 1回の API 呼び出しで走査するページ数（構造読み取り）。
// 30ページでは実測中央値31秒・レート制限時は数分かかり、UrlFetchApp の
// 待ち時間上限を超えてサーバーは成功しているのに GAS が諦めてしまう。
// API 側が10ページずつ VLM を呼ぶので、ここも10にして1回1往復にする
var STRUCTURE_PAGES_PER_REQUEST = 10;

// 画像補完の1回あたりページ数。検出は伴わないが、1ページの画像を
// base64 で返すため、応答の上限（32MiB）とメモリに収まる範囲にする
// （API 側の PAGE_IMAGES_MAX_PAGES と揃える）
var IMAGE_PAGES_PER_REQUEST = 10;

/**
 * メニュー「コマ検出を実行」。
 *
 * 続きがあれば再開するか尋ね、無ければ入力フォームを開く。
 */
function runDetectionBatch() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var progress = getDetectProgress();

  if (progress) {
    var resume = ui.alert(
      '前回の続きがあります',
      progressMessage_(progress) + '\n\n' +
      '「はい」で続きから再開、「いいえ」で設定を入力し直して新規に開始します。',
      ui.ButtonSet.YES_NO_CANCEL
    );
    // 人が始めないと答えたら、待っている自動の再開も止める（進捗は残すので、後で続けられる）
    // 画面の間に別の実行へ替わっていれば、その予約は消さない
    if (resume === ui.Button.CANCEL) {
      var current = getDetectProgress();
      if (current && isSameRun(current, progress)) removeResumeTriggers_();
      return;
    }
    if (resume === ui.Button.YES) {
      runDetectionExclusively_(function () {
        // 画面を開いている間に自動の再開が進んでいれば、その記録から続ける（同じページを送り直さない）
        var latest = getDetectProgress();
        if (!latest || !isSameRun(latest, progress)) {
          ui.alert('コマ検出は、自動の再開で進んでいます',
            '画面を開いている間に、自動の再開が検出を進めて終えたか、中止されました。\n' +
            '結果は「処理の状況を確認」で見られます。', ui.ButtonSet.OK);
          return;
        }
        removeResumeTriggers_();  // 同じ実行だと確かめた後に消す（人が進めるので、待っている自動の再開は要らない）
        latest.failureCount = 0;
        latest.aborted = false;
        saveDetectProgress_(latest);
        processDetectionBatch_();
      });
      return;
    }
    // 「いいえ」: 前の続きの自動の再開は止める（画面の間に別の実行へ替わっていれば、その予約は残す）
    var previous = getDetectProgress();
    if (previous && isSameRun(previous, progress)) removeResumeTriggers_();
  }

  var html = HtmlService.createHtmlOutputFromFile('detectform')
    .setWidth(480)
    .setHeight(560);
  ui.showModalDialog(html, 'コマ検出の設定');
}

/**
 * メニュー「ページ画像を取り込む」。
 *
 * 検出済みなのにビューワーに漫画が出ない場合（検出時に保存先フォルダが
 * 用意できていなかった等）に、検出をやり直さず画像だけ取り直す。
 */
function importPageImages() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  if (getDetectProgress()) {
    ui.alert('別の処理が進行中です。終わってから実行してください。');
    return;
  }

  var work = getActiveWork();
  var files = readVolumeFiles_();
  var queue = [];
  var unknown = [];
  volumesMissingImages_(work).forEach(function (volume) {
    var key = volumeFileKey_(work, volume);
    if (files[key]) {
      queue.push({ fileId: files[key], volume: volume, work: work });
    } else {
      unknown.push(volume || '(巻の記録なし)');
    }
  });

  if (!queue.length) {
    ui.alert(
      unknown.length
        ? '画像が欠けている巻の PDF が分かりません（' + unknown.join('、') + '）。\n' +
          'メニュー「コマ検出を実行」で同じ PDF を指定し直してください。'
        : '画像が欠けているページはありません。'
    );
    return;
  }

  var total = queue.reduce(function (sum, item) {
    return sum + pagesMissingImages(item.work, item.volume).length;
  }, 0);
  var answer = ui.alert(
    'ページ画像の取り込み',
    queue.map(function (item) { return item.volume; }).join('、') +
    ' の ' + total + 'ページ分の画像を取り込みます。よろしいですか？' +
    (unknown.length ? '\n\n（PDF 不明のため飛ばす巻: ' + unknown.join('、') + '）' : ''),
    ui.ButtonSet.OK_CANCEL
  );
  if (answer !== ui.Button.OK) return;

  // 置き換えの削除と同じロックの中で書く（削除の途中に、別の検出の記録へ替わらない）。
  // 確認の画面の間に検出が始まっていれば、その記録を上書きしない
  var started = withNovelEditLock_(function () {
  if (getDetectProgress()) return false;
  saveDetectProgress_({
    queue: queue,
    queueIndex: 0,
    work: work,
    // 画像だけを取り直すので、構造読み取りとコマ検出には戻らない
    imagesOnly: true,
    phase: 'images',
    fileId: queue[0].fileId,
    volume: queue[0].volume,
    startPage: 1,
    endPage: 0,
    structureNextPage: 1,
    structureEndPage: 0,
    tocTitles: [],
    nextPage: 0,
    panelCount: 0,
    missingPages: pagesMissingImages(queue[0].work, queue[0].volume),
    imageIndex: 0,
    startedAt: Date.now(),
    failureCount: 0,
    lastError: '',
    aborted: false
  });
  return true;
  });
  if (!started) {
    ui.alert('別の処理が進行中です。終わってから実行してください。');
    return;
  }
  scheduleResume_(1);
  SpreadsheetApp.getActiveSpreadsheet().toast(
    '画像の取り込みを開始します。\nPC を閉じても処理が続きます。',
    'ページ画像', 15
  );
}

/**
 * 画像が欠けているページを持つ巻の一覧を返す。
 * @return {string[]} 巻数（pages シートに現れる順）
 * @private
 */
function volumesMissingImages_(work) {
  var sheet = existingWorkSheet_('pages', work);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var volumes = [];
  sheet.getRange(2, 1, sheet.getLastRow() - 1, PAGES_COLUMN_COUNT).getValues()
    .forEach(function (row) {
      if (!(Number(row[PAGES_COL.PAGE - 1]) >= 1)) return;
      if (String(row[PAGES_COL.IMAGE_FILE_ID - 1] || '') !== '') return;
      if (!sameWork(row[PAGES_COL.WORK - 1], work)) return;
      var volume = String(row[PAGES_COL.VOLUME - 1] || '');
      if (volumes.indexOf(volume) < 0) volumes.push(volume);
    });
  return volumes;
}

/**
 * 巻ごとの PDF の記録に使うキー。作品をまたいで巻数が重なるため。
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @return {string} キー
 * @private
 */
function volumeFileKey_(work, volume) {
  return String(work || '') + '\u0000' + String(volume || '');
}

/**
 * 巻ごとの PDF ファイル ID を読む。
 * @return {Object<string, string>} 巻数 → ファイル ID
 * @private
 */
function readVolumeFiles_() {
  var raw = PropertiesService.getScriptProperties().getProperty(VOLUME_FILES_KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (error) {
    return {};
  }
}

/**
 * 巻ごとの PDF ファイル ID を記録する（既存の記録に足す）。
 *
 * 画像だけを取り直すときなど、あとから同じ PDF が必要になるため。
 *
 * @param {Array<{volume: string, fileId: string}>} queue 巻ごとの指定
 * @private
 */
function saveVolumeFiles_(queue) {
  var files = readVolumeFiles_();
  queue.forEach(function (item) {
    files[volumeFileKey_(item.work, item.volume)] = item.fileId;
  });
  PropertiesService.getScriptProperties()
    .setProperty(VOLUME_FILES_KEY, JSON.stringify(files));
}

/**
 * 入力フォームの初期表示用に、進行中の進捗を返す。
 * @return {?Object} 進捗（表示用メッセージ付き）。無ければ null
 */
function getDetectProgressForForm() {
  var progress = getDetectProgress();
  if (!progress) return null;
  var queue = progress.queue || [{ fileId: progress.fileId, volume: progress.volume }];
  return {
    message: progressMessage_(progress),
    work: progress.work || '',
    // 入力し直すときの初期値として、指定した全巻を復元する
    volumes: queue.map(function (item) {
      return item.volume + ', ' + item.fileId;
    }).join('\n'),
    startPage: progress.startPage,
    endPage: progress.endPage
  };
}

/**
 * 入力フォームからの開始。
 *
 * 構造読み取りを行う場合、ページ範囲は構造の結果から自動で決まるため
 * 入力不要。行わない場合のみページ範囲を使う。
 *
 * @param {{fileId: string, volume: string, scanStructure: boolean,
 *     startPage: number, endPage: number}} form フォームの入力値
 */
function startDetectionFromForm(form) {
  var work = String(form.work || '').trim();
  if (!work) throw new Error('分析対象の作品を選んでください');
  if (!findWork_(work)) {
    throw new Error(
      '登録されていない作品です: ' + work +
      '。メニュー「分析対象を追加」で登録してください'
    );
  }

  var entries = parseVolumeList(form.volumes);
  if (!entries.length) {
    throw new Error('PDF の URL / ファイル ID を1行に1巻ずつ入力してください');
  }

  var queue = entries.map(function (entry) {
    var fileId = normalizeDriveFileId_(entry.source);
    if (!fileId) {
      throw new Error(
        'PDF の URL / ファイル ID を読み取れませんでした: ' + entry.source
      );
    }
    return { fileId: fileId, volume: entry.volume, work: work };
  });

  var duplicated = duplicateVolumeNames(queue);
  if (duplicated.length) {
    throw new Error(
      '巻数が重複しています: ' + duplicated.join('、') +
      '。コマ番号が巻ごとに一意である必要があるため、別々の巻数を付けてください'
    );
  }

  stopIfSamePdfInOtherVolume_(work, queue);

  var scanStructure = form.scanStructure !== false;
  var range = null;
  if (!scanStructure) {
    range = parsePageRange(form.startPage + '-' + form.endPage);
    if (!range) {
      throw new Error('ページ範囲が不正です（開始 ' + form.startPage +
        ' / 終了 ' + form.endPage + '）');
    }
    if (queue.length > 1) {
      throw new Error(
        'ページ範囲を手で指定する場合は1巻ずつ実行してください' +
        '（巻ごとにページ構成が異なるため）'
      );
    }
  }

  // 置き換えのときは、分析の途中なら始めない。分析は panel_id でコマを選んでいる。途中で行を消すと、
  // 残りのページを送れず、消えた巻を指し続ける
  if (form.replaceExisting && (getAnnotateProgress() || currentNovelRun_())) {
    throw new Error('AI分析の途中（自動の再開の待ちを含む）なので、その巻の行を消せません。' +
      '分析が終わるか、「実行中の処理を中止」で止めてから、もう一度実行してください');
  }

  // 途中で Drive の 404 で止まらないよう、開始前に共有を確かめる。
  // フォルダと、指定された PDF の両方を見る（URL 指定はフォルダ外にある）
  ensureApiCanReadSources(work);
  shareSourcesWithApi(queue);

  // 置き換えの削除（replacePendingVolume_）と同じロックの中で書く。削除の途中に、別の検出の記録へ替わらない
  withNovelEditLock_(function () {
  // AI 分析でも同じ PDF を使うため記録しておく（複数巻なら先頭。巻ごとの記録が無い古いデータは、この記録を使う）。
  // 置き換えるときは、古い行を消すまで替えない（古いコマに新しい PDF を使わない。replacePendingVolume_ で替える）
  var props = PropertiesService.getScriptProperties();
  var previousFiles = readVolumeFiles_();
  var previousPdf = props.getProperty('PDF_FILE_ID');
  try {
  if (!form.replaceExisting) {
    props.setProperty('PDF_FILE_ID', queue[0].fileId);
    saveVolumeFiles_(queue);
  }
  saveDetectProgress_({
    queue: queue,
    queueIndex: 0,
    work: work,
    phase: scanStructure ? 'structure' : 'detect',
    fileId: queue[0].fileId,
    volume: queue[0].volume,
    // 構造を読む場合、対象範囲は読み取り後に決まる
    startPage: range ? range.startPage : 1,
    endPage: range ? range.endPage : 0,
    structureNextPage: 1,
    structureEndPage: 0,
    tocTitles: [],
    nextPage: range ? range.startPage : 0,
    panelCount: 0,
    startedAt: Date.now(),
    failureCount: 0,
    lastError: '',
    aborted: false,
    // 置き換える巻。今ある行は、その巻の最初の応答が届いてから消す（replacePendingVolume_）。
    // 共有できない・予約できない・途中の巻で止まったときに、消した行が戻らないのを防ぐ
    replaceVolumes: form.replaceExisting ? queue.map(function (item) { return item.volume; }) : []
  });
  } catch (error) {
    // 進み具合を書けなければ、PDF の記録も戻す（古い行に新しい PDF を使わない）
    restorePdfRecords_(props, previousFiles, previousPdf, true);
    throw error;
  }
  });

  // フォームを閉じたあとも処理が続くよう、トリガーで開始する
  scheduleResume_(1);
  SpreadsheetApp.getActiveSpreadsheet().toast(
    work + ' / ' + queue.length + '巻（' +
    queue.map(function (item) { return item.volume; }).join('、') + '）を' +
    '順番に処理します。\nPC を閉じても Google のサーバー側で処理が続きます。',
    'コマ検出', 15
  );
}

/**
 * 同じ PDF が別の巻数で指定されていたら、取り込む前に止める。
 * @param {string} work 作品名
 * @param {Array<{fileId: string, volume: string}>} queue これから取り込む指定
 * @private
 */
function stopIfSamePdfInOtherVolume_(work, queue) {
  var files = readVolumeFiles_();
  var sheet = existingWorkSheet_('panels', work);
  var imported = !sheet ? [] : Object.keys(files)
    .filter(function (key) { return key.indexOf(volumeFileKey_(work, '')) === 0; })
    .map(function (key) {
      return { fileId: files[key], volume: key.slice(volumeFileKey_(work, '').length) };
    })
    // 記録だけが残っていて行が無い巻は、取り込み済みとみなさない
    .filter(function (entry) {
      return Object.keys(importedPagesInVolume_(sheet, work, entry.volume)).length > 0;
    });

  var found = findSamePdfInOtherVolume(queue, imported);
  if (!found) return;
  throw new Error(
    '同じ PDF が「' + found.other + '」と「' + found.volume + '」の2つの巻数で' +
    '指定されています。このまま取り込むと同じコマの行が重なるため、止めました。' +
    '取り込み済みの巻をやり直すときは、前と同じ巻数を指定してください'
  );
}

/**
 * トリガーからの再開用エントリポイント。
 *
 * 例外が漏れるとトリガーが再作成されず処理が永久に止まるため、
 * ここで必ず受け止めて次の再開を予約する。
 */
function resumeDetection() {
  removeResumeTriggers_();
  if (!getDetectProgress()) return;
  // 人の実行（分析・小説の処理を含む）が走っている間は、終わってからもう一度
  if (currentNovelRun_() || !beginNovelRunQuietly_(DETECT_RUN_LABEL)) {
    scheduleResume_(RETRY_BASE_SECONDS);
    return;
  }
  try {
    processDetectionBatch_();
  } finally {
    endNovelRun_();
  }
}

/** コマ検出の、実行中の印の名前（NovelRun.gs の印と共通）。 */
var DETECT_RUN_LABEL = '漫画のコマ検出';

/**
 * 実行中の印を付けてからコマ検出を進める（人のメニューからの実行）。自動の再開と 2 本同時に送らないため。
 * @param {function()} body 印を付けた後にする処理
 * @private
 */
function runDetectionExclusively_(body) {
  if (!beginNovelRun_(DETECT_RUN_LABEL)) return;
  // 待っている自動の再開の予約は、body の中で、同じ実行だと確かめてから消す
  try {
    body();
  } finally {
    endNovelRun_();
  }
}

/**
 * 進捗に従って、時間の許す範囲でパイプラインを進める。
 * @private
 */
function processDetectionBatch_() {
  var startedAt = Date.now();
  var progress = getDetectProgress();
  if (!progress) return;

  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  // 1分の待ちを挟むたび Cloud Run のインスタンスが落ち、次の検出で
  // モデルの読み込み（実測178秒）に入る。/health では読み込まれないため、
  // スライスの頭で毎回モデルまで温める。ここを怠ると UrlFetchApp の
  // 待ち時間上限を超え、サーバーは成功しているのに再試行が走る
  warmUpDetector_();

  while (Date.now() - startedAt < BATCH_DEADLINE_MS) {
    // 中止（記録の消去）や選び直しの後は、次を送らない
    if (!isSameRun(getDetectProgress(), progress)) return;
    var stepped;
    try {
      if (progress.phase === 'structure') {
        stepped = stepStructure_(progress);
      } else if (progress.phase === 'images') {
        stepped = stepImages_(progress);
      } else {
        stepped = stepDetect_(progress);
      }
    } catch (error) {
      // 中止・選び直しのあとに失敗を記録すると、進捗が復活してしまう
      if (!isSameRun(getDetectProgress(), progress)) return;
      if (!handleBatchFailure_(progress, error, spreadsheet)) return;
      continue;
    }

    if (stepped === 'stopped') return;
    if (stepped === 'done') {
      // 次の巻に進める前に確かめる（進めた後は巻が変わり、保存した記録と見分けられない）
      if (!isSameRun(getDetectProgress(), progress)) return;
      if (!advanceToNextVolume(progress)) {
        finishBatch_(progress);
        return;
      }
      if (progress.imagesOnly) {
        progress.missingPages = pagesMissingImages(progress.work, progress.volume);
      }
      saveDetectProgress_(progress);
      showProgressToast_(
        spreadsheet, progressMessage_(progress), 'コマ検出 実行中'
      );
      continue;
    }
    // 書いている間（数秒）に中止されていれば、記録を書き戻さない（書き戻すと中止が取り消される）
    if (!isSameRun(getDetectProgress(), progress)) return;
    saveDetectProgress_(progress);
    showProgressToast_(spreadsheet, progressMessage_(progress), 'コマ検出 実行中');
  }

  if (!isSameRun(getDetectProgress(), progress)) return;  // 中止の後に予約し直さない
  scheduleResume_(RETRY_BASE_SECONDS);
  showProgressToast_(
    spreadsheet,
    progressMessage_(progress) + '\n約1分後に自動で再開します（PC を閉じても進みます）',
    'コマ検出 一時停止中'
  );
}

/**
 * 構造読み取りを1チャンク進める。
 * @param {Object} progress 進捗（更新される）
 * @return {string} 'done'（全フェーズ完了）、'continue'、'stopped'（中止された）
 * @private
 */
function stepStructure_(progress) {
  // 分析者が確認済にした話構成がある巻は、読み直さずにそれを使う。読み直すと
  // 手直しが消え、約20分と AI の費用もかかる
  if (progress.structureNextPage === 1 && hasCheckedChapters_(progress.work, progress.volume)) {
    return completeStructurePhase_(progress, readChapters(progress.work, progress.volume));
  }
  // 最初のチャンクで pages シートに構造情報の見出しを用意する
  if (progress.structureNextPage === 1) prepareStructureColumns_(progress.work);

  // 総ページ数が未取得なら最初のチャンクで確かめる
  var to = progress.structureEndPage > 0
    ? Math.min(progress.structureNextPage + STRUCTURE_PAGES_PER_REQUEST - 1,
               progress.structureEndPage)
    : progress.structureNextPage + STRUCTURE_PAGES_PER_REQUEST - 1;

  var result = callStructureApi_({
    drive_file_id: progress.fileId,
    page_range: [progress.structureNextPage, to]
  });
  if (!isSameRun(getDetectProgress(), progress)) return 'stopped';
  if (!replacePendingVolume_(progress)) return 'stopped';
  writePageStructure_(result.pages, progress.work, progress.volume);
  (result.toc_titles || []).forEach(function (title) {
    if (progress.tocTitles.indexOf(title) === -1) progress.tocTitles.push(title);
  });

  // 返ってきたページ数が要求より少なければ、そこが末尾
  var returned = result.pages.length;
  if (returned < to - progress.structureNextPage + 1) {
    progress.structureEndPage = progress.structureNextPage + returned - 1;
  }
  progress.structureNextPage += returned;
  progress.failureCount = 0;

  var finished = progress.structureEndPage > 0 &&
    progress.structureNextPage > progress.structureEndPage;
  if (!finished && returned > 0) return 'continue';

  return completeStructurePhase_(progress);
}

/**
 * 構造読み取りを終え、話構成を確定して検出フェーズへ移る。
 * @param {Object} progress 進捗（更新される）
 * @param {Array<Object>=} checkedChapters 確認済の話構成（渡せば読み直した結果を使わず、
 *     chapters シートも書き換えない）
 * @return {string} 'done' または 'continue'
 * @private
 */
function completeStructurePhase_(progress, checkedChapters) {
  var chapters = checkedChapters;
  // 読み取り（約 20 分。自動の再開をまたぐ）の途中に分析者が確認済にしていれば、その話構成を使う
  // （読み直した結果で書き直すと、手直しと確認済が消える）
  if (!chapters && hasCheckedChapters_(progress.work, progress.volume)) {
    chapters = readChapters(progress.work, progress.volume);
  }
  if (!chapters) {
    var pageInfos = readPageStructure_(progress.work, progress.volume);
    chapters = crossCheckWithToc(buildChapters(pageInfos), progress.tocTitles);
    // 0 件なら、今ある話構成を消さずに止める（下の確かめより前に書くと、未確認の行が消えてから止まる）
    if (chapters.length > 0) writeChapters(chapters, progress.work, progress.volume);
  }

  if (chapters.length === 0) {
    throw new Error(
      '話の扉ページを1つも検出できませんでした。' +
      'ページ範囲を指定して検出をやり直してください'
    );
  }

  // 既に取り込み済みの行があれば、話タイトルを遡って設定する。置き換える巻の古い行は、
  // 最初の応答の後に消すので書き換えない（応答が失敗したときに、書き換えが残る）
  if (!isPendingReplace_(progress)) applyChapterTitlesToPanels_(chapters, progress.work, progress.volume);

  // 検出対象は本編の範囲（最初の話の開始〜最後の話の終了）
  var startPage = Number(chapters[0].startPage);
  var endPage = Number(chapters[chapters.length - 1].endPage);
  if (!(startPage >= 1) || !(endPage >= startPage)) {
    throw new Error(
      '話構成から有効なページ範囲を決められませんでした' +
      '（開始 ' + chapters[0].startPage + ' / 終了 ' +
      chapters[chapters.length - 1].endPage + '）。' +
      'chapters シートを確認し、データを全消去してやり直してください'
    );
  }
  progress.startPage = startPage;
  progress.endPage = endPage;
  progress.nextPage = startPage;
  // 検出モデルは初回推論時に読み込まれ、最初の1回が数分かかる。
  // 待ちきれずに再試行が走るのを避けるため、ここで先に温めておく
  warmUpDetector_();
  // 構造フェーズで溜まった失敗回数は検出に持ち越さない
  progress.failureCount = 0;
  progress.chapterCount = chapters.length;
  progress.tocCount = progress.tocTitles.length;
  progress.phase = 'detect';
  if (!isSameRun(getDetectProgress(), progress)) return 'stopped';
  saveDetectProgress_(progress);

  SpreadsheetApp.getActiveSpreadsheet().toast(
    chapters.length + '話を検出しました（目次には ' +
    progress.tocTitles.length + '話）。\n' +
    'ページ ' + progress.startPage + '〜' + progress.endPage + ' のコマ検出に進みます。',
    '作品構造 完了', 20
  );
  return 'continue';
}

/**
 * コマ検出を1チャンク進める。
 * @param {Object} progress 進捗（更新される）
 * @return {string} 'done'・'continue'・'stopped'（中止された）
 * @private
 */
function stepDetect_(progress) {
  var chunk = nextDetectChunk(
    progress, effectiveChunkSize(DETECT_PAGES_PER_CALL, progress.failureCount || 0)
  );
  if (!chunk) {
    // コマ番号は巻の中でページ順の通し番号にする。取り込みが前後に
    // 分かれると「既存の最大値＋1」では取り込み順の番号になるため、
    // 巻の検出が終わった時点で揃える
    renumberVolumeKoma(progress.work, progress.volume);

    // 画像が保存できていないページを補う（保存先が未設定だった場合など）
    progress.phase = 'images';
    progress.missingPages = pagesMissingImages(progress.work, progress.volume);
    progress.imageIndex = 0;
    saveDetectProgress_(progress);
    return 'continue';
  }
  if (!(chunk.from >= 1) || !(chunk.to >= chunk.from)) {
    throw new Error(
      'ページ範囲が不正です（' + chunk.from + '〜' + chunk.to + '）。' +
      'データを全消去してやり直してください'
    );
  }

  var result = callDetectApi_({
    drive_file_id: progress.fileId,
    page_range: [chunk.from, chunk.to],
    is_spread: false,
    volume: progress.volume,
    // 話タイトルは writeDetectionResult が chapters から引く
    title: progress.volume,
    include_images: true
  });
  if (!isSameRun(getDetectProgress(), progress)) return 'stopped';
  if (!replacePendingVolume_(progress)) return 'stopped';
  var summary = writeDetectionResult(
    result, progress.work, progress.volume, progress.volume, false
  );
  progress.panelCount += summary.panelCount;
  progress.nextPage = chunk.to + 1;
  progress.failureCount = 0;
  progress.lastError = '';
  return 'continue';
}

/**
 * 置き換える巻なら、今ある行を消して、巻の PDF の記録を新しい PDF に替える（巻ごとに 1 度だけ）。
 *
 * その巻の最初の応答が届いた後、書く前に呼ぶ。消した行は戻せないので、読めることが分かるまで消さない。
 * 始めてから消すまでの間（自動の再開の待ちを含む）に分析が始まっていれば、分析が panel_id で
 * コマを指し続けるので、消さずに止める。
 * 行は、話構成・ページ・コマの順に消す（途中で失敗しても、分析の値を持つコマの行が最後まで残る）。
 * ページの行を消した後、コマの行を消す途中で失敗したときは、戻せない（シートの書き込みの失敗）。
 * @param {Object} progress 進捗（更新して保存する）
 * @return {boolean} 続けてよいか。ロックを待つ間に中止・選び直しがあれば false（何も書かない）
 * @private
 */
function replacePendingVolume_(progress) {
  if (!isPendingReplace_(progress)) return true;
  var pending = progress.replaceVolumes;
  var index = pending.map(String).indexOf(String(progress.volume));
  var same = withNovelEditLock_(function () {
    // 中止は同じロックの中で進み具合を消す。待つ間に中止・選び直しがあれば、消さず、記録も書き戻さない
    if (!isSameRun(getDetectProgress(), progress)) return false;
    if (getAnnotateProgress()) {
      throw new Error('AI分析が始まったので、' + progress.volume + ' の今ある行を消せません。' +
        '分析が終わるか、「実行中の処理を中止」で止めてから、置き換えをやり直してください');
    }
    // PDF の記録を先に替える（失敗すれば、何も消していない）。消すのに失敗したら、古い記録に戻す
    var props = PropertiesService.getScriptProperties();
    var previous = readVolumeFiles_();
    var previousPdf = props.getProperty('PDF_FILE_ID');
    var first = progress.queue && progress.queue[0] && String(progress.queue[0].volume) === String(progress.volume);
    try {
      saveVolumeFiles_([{ work: progress.work, volume: progress.volume, fileId: progress.fileId }]);
      if (first) props.setProperty('PDF_FILE_ID', progress.fileId);
      // 作品構造を読む途中なら、話構成は消さない。読み終えて扉が 1 つ以上あれば、writeChapters が置き換える
      // （ここで消すと、扉が 0 件で止まったときに、今ある未確認の話構成が失われる）
      removeVolumeRows_(progress.work, progress.volume, { keepChapters: progress.phase === 'structure' });
    } catch (error) {
      restorePdfRecords_(props, previous, previousPdf, first);
      throw error;
    }
    pending.splice(index, 1);
    progress.replaceVolumes = pending;
    saveDetectProgress_(progress);
    return true;
  });
  clearViewerCache();
  return same;
}

/**
 * 巻ごとと共通の PDF の記録を、前の値に戻す。片方の戻しが失敗しても、もう片方は試す。
 * 戻しの失敗は投げない（元の失敗を隠さない）。
 * @param {GoogleAppsScript.Properties.Properties} props スクリプトのプロパティ
 * @param {Object<string, string>} files 前の巻ごとの記録
 * @param {?string} pdf 前の共通の記録
 * @param {boolean} withCommon 共通の記録も戻すか
 * @private
 */
function restorePdfRecords_(props, files, pdf, withCommon) {
  try {
    props.setProperty(VOLUME_FILES_KEY, JSON.stringify(files));
  } catch (error) {
    console.error('巻ごとの PDF の記録を戻せませんでした: ' + error);
  }
  if (!withCommon) return;
  try {
    if (pdf) props.setProperty('PDF_FILE_ID', pdf);
    else props.deleteProperty('PDF_FILE_ID');
  } catch (error) {
    console.error('共通の PDF の記録を戻せませんでした: ' + error);
  }
}

/** 今の巻が、古い行をまだ消していない置き換えの巻か。 @private */
function isPendingReplace_(progress) {
  return (progress.replaceVolumes || []).map(String).indexOf(String(progress.volume)) >= 0;
}

/**
 * 画像が欠けているページを補う。
 *
 * 検出時に保存先フォルダが用意できていないと画像だけ欠ける。
 * 検出をやり直さずに画像だけ取り直す。
 *
 * @param {Object} progress 進捗（更新される）
 * @return {string} 'done'・'continue'・'stopped'（中止された）
 * @private
 */
function stepImages_(progress) {
  var missing = progress.missingPages || [];
  if (progress.imageIndex >= missing.length) return 'done';

  var chunk = missing.slice(
    progress.imageIndex, progress.imageIndex + IMAGE_PAGES_PER_REQUEST
  );
  // ページ番号を明示する。範囲で渡すと、欠けているページが離れている
  // ときに間の全ページまで描かれ、応答とメモリの上限を超える
  var result = callPageImagesApi_({
    drive_file_id: progress.fileId,
    pages: chunk
  });
  if (!isSameRun(getDetectProgress(), progress)) return 'stopped';
  storePageImages(result.pages, progress.work, progress.volume);

  progress.imageIndex += chunk.length;
  progress.failureCount = 0;
  return 'continue';
}

/**
 * チャンクの失敗を処理する。
 * @param {Object} progress 進捗
 * @param {Error} error 発生した例外
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象シート
 * @return {boolean} 処理を続けてよければ true、終了すべきなら false
 * @private
 */
function handleBatchFailure_(progress, error, spreadsheet) {
  progress.failureCount = (progress.failureCount || 0) + 1;
  progress.lastError = error.message;
  saveDetectProgress_(progress);

  if (shouldAbortBatch(progress.failureCount)) {
    removeResumeTriggers_();
    progress.aborted = true;
    saveDetectProgress_(progress);
    spreadsheet.toast(
      '連続で失敗したため中断しました。\n' + progress.lastError +
      '\n\nメニュー「コマ検出を実行」で続きから再開できます。',
      'コマ検出（中断）', 60
    );
    writeProcessStatus_('中断 … ' + progress.lastError);
    return false;
  }

  scheduleResume_(retryDelaySeconds(progress.failureCount));
  spreadsheet.toast(
    progress.lastError + '\n' + retryDelaySeconds(progress.failureCount) +
    '秒後に再試行します（連続失敗 ' + progress.failureCount + '回）',
    'コマ検出（再試行待ち）', 30
  );
  return false;
}

/**
 * 全フェーズ完了時の後片付けと通知。
 * @param {Object} progress 進捗
 * @private
 */
function finishBatch_(progress) {
  clearDetectProgress();
  removeResumeTriggers_();

  var warning = '';
  if (progress.chapterCount && progress.tocCount &&
      progress.chapterCount !== progress.tocCount) {
    warning = '\n【注意】検出した話数（' + progress.chapterCount +
      '）が目次の話数（' + progress.tocCount + '）と一致しません。' +
      'chapters シートを確認してください。';
  }

  var queue = progress.queue || [];
  var scope = queue.length > 1
    ? queue.length + '巻（' +
      queue.map(function (item) { return item.volume; }).join('、') + '）'
    : 'ページ ' + progress.startPage + '〜' + progress.endPage;
  var summary = scope + ' / ' +
    progress.panelCount + ' コマを取り込みました ' +
    elapsedLabel_(progress.startedAt) + warning;
  SpreadsheetApp.getActiveSpreadsheet().toast(
    summary + '\n\n次は「AIで物語構造を分析」を実行できます。', '検出完了', 60
  );
  writeProcessStatus_('検出完了 … ' + summary);
}

/**
 * 進捗の表示文を作る。
 * @param {Object} progress 進捗
 * @return {string} 表示文
 * @private
 */
function progressMessage_(progress) {
  var message;
  if (progress.phase === 'structure') {
    message = '[1/3 作品構造] ' + (progress.structureNextPage - 1) + 'ページ走査済み' +
      (progress.tocTitles.length > 0
        ? ' / 目次から' + progress.tocTitles.length + '話を確認' : '');
  } else if (progress.phase === 'images') {
    var missingCount = (progress.missingPages || []).length;
    message = '[3/3 ページ画像] ' + (progress.imageIndex || 0) + '/' +
      missingCount + 'ページ';
  } else {
    var done = Math.min(progress.nextPage - progress.startPage,
      progress.endPage - progress.startPage + 1);
    var total = progress.endPage - progress.startPage + 1;
    message = '[2/3 コマ検出] ' + done + '/' + total + 'ページ（' +
      Math.floor(detectProgressRatio(progress) * 100) + '%） / ' +
      progress.panelCount + 'コマ取込';
  }
  message = (progress.work ? progress.work + ' ' : '') +
    volumeLabel_(progress) + message;
  message += '  ' + elapsedLabel_(progress.startedAt);
  if (progress.aborted) {
    message += '\n【中断中】' + (progress.lastError || '');
  } else if (progress.failureCount > 0) {
    message += '\n（連続失敗 ' + progress.failureCount + '回 / ' +
      (progress.lastError || '') + '）';
  }
  return message;
}

/**
 * 進捗表示の先頭に付ける巻の表示を作る。
 * 複数巻のときだけ「[2/13巻 第2巻]」のように位置が分かるようにする。
 * @param {Object} progress 進捗
 * @return {string} 表示文。1巻だけなら空文字
 * @private
 */
function volumeLabel_(progress) {
  var queue = progress.queue || [];
  if (queue.length < 2) return '';
  return '[' + ((progress.queueIndex || 0) + 1) + '/' + queue.length + '巻 ' +
    progress.volume + '] ';
}

/**
 * 開始からの経過時間を「3分12秒」の形にする。
 * @param {number} startedAt 開始時刻（ミリ秒）
 * @return {string} 経過時間の表示。未記録なら空文字
 * @private
 */
function elapsedLabel_(startedAt) {
  if (!startedAt) return '';
  var seconds = Math.floor((Date.now() - startedAt) / 1000);
  var minutes = Math.floor(seconds / 60);
  return '(' + (minutes > 0 ? minutes + '分' : '') + (seconds % 60) + '秒経過)';
}

/**
 * 進捗トーストを出す。
 *
 * 既定の数秒で消えると「動いているのか分からない」ため、次の更新まで
 * 消えないようにする（GAS はタイムアウトに -1 を指定すると消えない）。
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象
 * @param {string} message 表示文
 * @param {string} title 見出し
 * @private
 */
function showProgressToast_(spreadsheet, message, title) {
  spreadsheet.toast(message, title, -1);
  // トリガー実行中のトーストはブラウザに届かないことがあるため、
  // シートにも書いて常に見えるようにする
  writeProcessStatus_(title + ' … ' + message);
}

/**
 * _meta シートに処理状況を書く。
 *
 * シートの値なので、開いているブラウザに自動で反映される。
 * トーストが届かない状況でも進捗を追える。
 *
 * @param {string} status 表示する状況
 * @private
 */
function writeProcessStatus_(status) {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(META_SHEET_NAME);
    if (!sheet) return;
    setMetaValue_(sheet, '処理状況', status);
    setMetaValue_(sheet, '状況の更新時刻', new Date());
  } catch (ignored) {
    // 状況表示の失敗で処理本体を止めない
  }
}

/**
 * メニュー「処理の状況を確認」。検出・AI分析の状態をまとめて表示する。
 */
function showDetectionStatus() {
  var ui = SpreadsheetApp.getUi();
  var lines = [];

  var detect = getDetectProgress();
  lines.push(detect
    ? '■ コマ検出\n' + progressMessage_(detect)
    : '■ コマ検出\n進行中の処理はありません');

  var annotate = getAnnotateProgress();
  lines.push(annotate
    ? '■ AI分析\n' + annotateProgressMessage_(annotate)
    : '■ AI分析\n進行中の処理はありません');

  lines.push(novelStatusText_());

  var triggerCount = ScriptApp.getProjectTriggers().filter(function (trigger) {
    var name = trigger.getHandlerFunction();
    return name === RESUME_TRIGGER_FUNCTION || name === ANNOTATE_RESUME_FUNCTION ||
      name === NOVEL_RESUME_FUNCTION || name === NOVEL_INGEST_RESUME_FUNCTION;
  }).length;
  lines.push(triggerCount > 0
    ? '自動再開が予約されています（PC を閉じていても進みます）'
    : '自動再開の予約はありません');

  ui.alert('処理の状況', lines.join('\n\n'), ui.ButtonSet.OK);
}

/**
 * メニュー「実行中の処理を中止」。検出・AI分析・小説の処理をまとめて止める。
 */
function cancelAllProcesses() {
  var ui = SpreadsheetApp.getUi();
  var detect = getDetectProgress();
  var annotate = getAnnotateProgress();

  var novel = currentNovelRun_();
  var novelResume = hasNovelResume_();

  if (!detect && !annotate && !novel && !novelResume) {
    ui.alert('進行中の処理はありません');
    return;
  }

  var answer = ui.alert(
    '実行中の処理を中止',
    [detect ? 'コマ検出' : '', annotate ? 'AI分析' : '',
      novel ? novelRunName_(novel) : (novelResume ? '小説の自動の続き' : '')]
      .filter(Boolean).join(' と ') +
    ' を中止します。\n取り込み済みの結果は残ります。\n\n続けますか？',
    ui.ButtonSet.OK_CANCEL
  );
  if (answer !== ui.Button.OK) return;

  // 置き換えの行の削除と同じロックで消す（消している途中に中止を割り込ませない）
  withNovelEditLock_(function () { clearDetectProgress(); });
  clearAnnotateProgress();
  clearAllNovelResumes_();
  // 画面を開いている間に自動の続きが始まっていることがあるので、印を読み直す
  if (novel || currentNovelRun_()) requestNovelCancel_();
  ui.alert('中止しました', '取り込み済みの結果はそのまま残っています。' +
    (novel ? '\n' + novelRunName_(novel) + 'は、送信中の 1 回が終わったところで止まります。' : ''), ui.ButtonSet.OK);
}

/** 保存された進捗を返す。 */
function getDetectProgress() {
  var raw = PropertiesService.getScriptProperties().getProperty(PROGRESS_PROPERTY_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

/** 進捗を保存する。 @private */
function saveDetectProgress_(progress) {
  PropertiesService.getScriptProperties()
    .setProperty(PROGRESS_PROPERTY_KEY, JSON.stringify(progress));
}

/** 進捗を破棄する（再開トリガーも片付ける）。 */
function clearDetectProgress() {
  PropertiesService.getScriptProperties().deleteProperty(PROGRESS_PROPERTY_KEY);
  removeResumeTriggers_();
}

/**
 * 指定秒後に resumeDetection を実行するトリガーを仕込む。
 * @param {number} delaySeconds 何秒後に再開するか
 * @private
 */
function scheduleResume_(delaySeconds) {
  removeResumeTriggers_();
  ScriptApp.newTrigger(RESUME_TRIGGER_FUNCTION)
    .timeBased()
    .after(Math.max(delaySeconds, 1) * 1000)
    .create();
}

/** 再開トリガーを全て削除する。 @private */
function removeResumeTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === RESUME_TRIGGER_FUNCTION) {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}
