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

// 時間切れで止まったら、この秒数の後に続きを自動で進める（漫画の分析と同じ。docs/TRY_ONE_BOOK.md）。
// 費用は始める前に残り全体の見込みで確かめてあり、上限（NOVEL_COST_LIMIT_YEN）で止まる
var NOVEL_RESUME_FUNCTION = 'resumeTextAnnotation';
var NOVEL_RESUME_KEY = 'NOVEL_TEXT_RESUME_WORK';
var NOVEL_RESUME_DELAY_SECONDS = 60;
// 画像・PDF の取り込み（文字起こし）の続き。費用は始める前に残りのページ全体で確かめてある
var NOVEL_INGEST_RESUME_FUNCTION = 'resumeNovelIngest';
var NOVEL_INGEST_RESUME_KEY = 'NOVEL_INGEST_RESUME_WORK';

var NOVEL_JSON_SUFFIX = '.paragraphs.json';

// 取り込みを続ける時間。PDF・画像は1回 20 秒前後かかる
var NOVEL_INGEST_DEADLINE_MS = 4.5 * 60 * 1000;
// 取り込みがこれより短く終わったときだけ、続けて分析するかを聞く。1 回の実行は 6 分までで、
// 分析の時間の上限は取り込みを始めた時から数えるので、長い取り込みの後では分析がほとんど進まない
var NOVEL_CHAIN_MAX_MS = 60 * 1000;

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
 * 1つの本文にまとめる。時間切れ・中止・失敗で止まったら、次の実行で続きから進む。
 * どこまで済んだかは、保存した本文の JSON の ingest に、本文と一緒に書く（別々に書くと、
 * 間で失敗したときに、同じページを 2 度起こして本文が重なる）。
 */
function ingestNovel() {
  if (stopIfNotMigrated_()) return;
  var enteredAt = Date.now();
  var ui = SpreadsheetApp.getUi();
  var work = activeNovelWork_();
  if (!work || stopIfNovelRunning_()) return;

  var folderId = ensureSourceFolder_(work.name);
  var folder = DriveApp.getFolderById(folderId);

  var progress = resumableNovelIngest_(ui, folder, work.name);
  if (progress && progress.cancelled) {
    clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, work.name);
    return;
  }
  // 破棄しようとした間に取り込みが始まった。動いている処理の予約には触れない
  if (progress && progress.busy) return;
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
    progress = unfinishedNovelIngest_(folder, work.name, choice);
    var already = progress ? [] : volumeParagraphIds_(paragraphsSheetFor_(work.name), choice.volume);
    if (already.length > 0 && novelNeedsTranscription(choice.kind)) {
      ui.alert('「' + choice.volume + '」は取り込み済みです（途中までを含む。段落 ' + already.length + '）',
        'PDF・画像をもう一度取り込むと、文字起こしの費用がかかり、本文が少し変わるため、段落の行が重なります。\n\n' +
        '違う版やページを足した版を入れるときは、メニュー「小説」→「分析対象を追加（小説）」で別の作品として追加してください。',
        ui.ButtonSet.OK);
      return;
    }
    progress = progress || startNovelIngest_(work.name, choice);
  }
  // 画像・PDF は AI で文字に起こすので、ページ数・費用の見込み・モデルを示し、押すまで呼ばない
  if (novelNeedsTranscription(progress.kind) &&
      !confirmTranscriptionCost_(ui, work, progress.units.slice(progress.next), pdfPagesUnknown_(progress))) {
    clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, work.name);  // 始めないなら、自動の続きも止める
    return;
  }

  if (!beginNovelRun_('取り込み')) return;
  var message;
  // 印を付けたら、すぐ try に入る（間で失敗すると、印が期限まで残り、ほかの処理を止める）
  try {
    // 人が実行する間は、この作品の前の予約を消す（失敗で終わっても、予約が残って送り続けない）
    clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, work.name);
    // 画面を開いている間に自動の続きが進んでいれば、本文の JSON の済んだ数から続ける（同じページを送り直さない）。
    // 自動の続きが終えていれば、済んだ数は全体と同じになり、何も送らずに終わる
    if (novelNeedsTranscription(progress.kind) && progress.next > 0 &&
        folder.getFilesByName(progress.volume + NOVEL_JSON_SUFFIX).hasNext()) {
      var latest = readNovelJson_(folder, progress.volume).ingest;
      if (latest && latest.done > progress.next) {
        progress.units = latest.units;
        progress.next = latest.done;
      }
    }
    message = ingestNovelUnits_(folder, work, progress);
  } finally {
    endNovelRun_();
  }
  if (message.status === 'timeout') {
    scheduleNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, work.name);
    message.body = message.body.replace(NOVEL_INGEST_AGAIN_TEXT,
      '続きは 1 分ほど後に自動で進みます（PC を閉じていても進み、終わるか費用の上限で止まります。' +
      '分析は自動では始めないので、終わったら「AIで物語構造を分析（小説）」を選んでください）。\n' +
      '止めるときは「実行中の処理を中止」を選んでください。');
  } else {
    clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, work.name);
  }
  recordNovelResult_('取り込み', work.name, message.title, message.body + (message.next || ''));
  if (!message.finished || Date.now() - enteredAt >= NOVEL_CHAIN_MAX_MS) {
    ui.alert(message.title, message.body + (message.next || ''), ui.ButtonSet.OK);
    return;
  }
  // 承認者・分析者が次のメニューを覚えなくてよいように、続けて分析するかを聞く
  var answer = ui.alert(message.title,
    message.body + '\n続けて AI で分析しますか？（始める前に費用の見込みを出します）',
    ui.ButtonSet.YES_NO);
  if (answer === ui.Button.YES) annotateNovelFrom_(enteredAt);
}

/**
 * 取り込みの残りを、終わるか・時間切れか・中止まで進める。
 * @param {GoogleAppsScript.Drive.Folder} folder 元データフォルダ
 * @param {Object} work works の1件
 * @param {Object} progress 取り込みの単位の一覧（units）と、済んだ数（next）
 * @return {{title: string, body: string}} 終わりに出す案内
 * @private
 */
function ingestNovelUnits_(folder, work, progress) {
  var transcribes = novelNeedsTranscription(progress.kind);
  // 画像・PDF では、名簿の名前と似た字を取り違えた表記（巳之助 → 己之助）を API が寄せる
  var names = transcribes ? readCharacters_(work.name) : [];
  // 作品ごとのモデル（works の「モデル」列）も、文字起こし（画像を見る AI）のときだけ送る
  var visionModel = transcribes ? work.model : '';
  var sheet = paragraphsSheetFor_(work.name);
  var startedAt = Date.now();
  var part = {};
  var doc = progress.next === 0 ? null : readNovelJson_(folder, progress.volume);
  // 前の実行が、本文を保存した後・行を足す前に止まっていれば、その行を足す（API は呼ばない）
  if (doc) appendNovelDocRows_(sheet, work.name, progress.volume, doc);

  // 文字起こしの費用を記録に足し（API が返す使用量。無ければ見込み）、上限に達したら次を送らない
  var meter = transcribes ? openTranscriptionMeter_(work) : null;

  while (progress.next < progress.units.length) {
    var unit = progress.units[progress.next];
    if (meter && meter.exceeds(unit)) {
      meter.save(true);
      return {
        status: 'limit',
        title: '費用の上限（' + meter.limit + ' 円）に達するので、止めました',
        body: progress.next + ' / ' + progress.units.length + ' 回分を取り込みました。\n' +
          '続けるときは、費用を確かめてから、拡張機能 → Apps Script → プロジェクトの設定 → スクリプト プロパティ の ' +
          NOVEL_COST_LIMIT_KEY + ' を上げ、もう一度「小説を取り込む」を選んでください（続きから進みます）。'
      };
    }
    var pagesUnknown = pdfPagesUnknown_(progress);
    try {
      part = callNovelApi_('/novel/ingest',
        novelIngestPayload(unit, novelNamesToSend(names, doc), visionModel));
    } catch (error) {
      // 4xx は AI を呼ぶ前に断られるので費用はかからない。それ以外は、かかったかもしれないので見込みで足す
      if (meter && !/^API エラー \(4/.test(error.message)) { meter.add(unit, null); meter.save(false); }
      throw error;
    }
    // 文字の層で読めた PDF は AI を使っていないので、足さない
    if (meter && part.method !== 'text_layer') { meter.add(unit, part); meter.save(false); }
    if (transcribes) {
      // 画像の題はファイル名（p001 など）なので、作品名にする。PDF はファイル名（巻数）のまま
      part = nameNovelPart(part, progress.kind === 'image' ? work.name : progress.volume);
    }
    // PDF は最初の応答で全ページ数が分かるので、残りの範囲を足す
    if (progress.kind === 'pdf' && progress.next === 0 && part.source_pages) {
      progress.units = pdfPageRanges(part.source_pages, PDF_PAGES_PER_CALL).map(function (range) {
        return { drive_file_id: unit.drive_file_id, filename: unit.filename, page_range: range };
      });
    }
    // 別の巻と同じ文の段落は、ID に巻を付けて重ならないようにする
    doc = scopeNovelParagraphIds(mergeNovelDocs(doc ? [doc, part] : [part]),
      progress.volume, otherVolumeParagraphIds_(sheet, progress.volume));
    if (!transcribes) {
      var stop = checkNovelReingest_(folder, sheet, progress.volume, doc);
      if (stop) return stop;
    }
    progress.next += 1;
    if (transcribes) doc.ingest = { units: progress.units, done: progress.next };
    saveNovelJson_(folder, progress.volume, doc);
    if (transcribes) saveNovelIngestProgress_(progress);
    appendNovelDocRows_(sheet, work.name, progress.volume, doc);

    if (progress.next >= progress.units.length) break;
    // PDF の全ページ数が分かったら、残りの費用を示してもう一度確かめる
    if (pagesUnknown && part.method !== 'text_layer' &&
        !confirmTranscriptionCost_(SpreadsheetApp.getUi(), work, progress.units.slice(progress.next), false)) {
      return {
        status: 'stopped',
        title: '止めました',
        body: progress.next + ' / ' + progress.units.length + ' 回分を取り込みました。\n' +
          'もう一度「小説を取り込む」を選ぶと、続きから進みます（済んだページは送り直しません）。'
      };
    }
    var cancelled = isNovelCancelRequested_();
    if (cancelled || Date.now() - startedAt >= NOVEL_INGEST_DEADLINE_MS) {
      return {
        status: cancelled ? 'cancelled' : 'timeout',
        title: cancelled ? '中止しました' : '時間切れで一時停止しました',
        body: progress.next + ' / ' + progress.units.length + ' 回分を取り込みました。\n' + NOVEL_INGEST_AGAIN_TEXT
      };
    }
  }

  clearNovelIngestProgress_();
  if (meter) meter.save(true);
  return {
    title: '取り込みました: ' + (doc.title || progress.volume),
    body: '段落 ' + doc.paragraph_count + '\n章 ' + (doc.chapters || []).length + '\n' +
      // 文字の層のある PDF は、API が AI を使わずに読む（method: 'text_layer'）
      (!(part.method ? part.method === 'transcription' : transcribes) ? '' :
        '\n文字起こしの結果です。ルビの読みは誤りが多いので、分析には本文だけを使います。\n') +
      (doc.colophon ? '\n底本などの記載:\n' + String(doc.colophon).slice(0, 200) + '\n' : ''),
    next: '\n次にメニュー「小説」→「AIで物語構造を分析（小説）」を選んでください。',
    status: 'finished',
    finished: true
  };
}

var NOVEL_INGEST_AGAIN_TEXT = 'もう一度「小説を取り込む」を選ぶと、続きから進みます。';

/** PDF の全ページ数がまだ分からない（最初の 1 回の前）か。 @private */
function pdfPagesUnknown_(progress) {
  return progress.kind === 'pdf' && progress.next === 0 && progress.units.length === 1;
}

/** 本文の段落のうち、まだシートに無いものの行を足す。 @private */
function appendNovelDocRows_(sheet, workName, volume, doc) {
  appendParagraphRows_(sheet, buildParagraphRows(doc, {
    work: workName, volume: volume, existingIds: existingParagraphIds_(sheet)
  }));
}

/**
 * TXT・EPUB の取り込み直しを確かめる。本文が前回と同じなら何も増えない。違えば書かずに止める。
 * @return {?{title: string, body: string}} 止めるときの案内。続けてよければ null
 * @private
 */
function checkNovelReingest_(folder, sheet, volume, doc) {
  var edited = readEditedNovelJson_(folder, volume);
  // 直した巻は、シートの段落をつないだり分けたりしているので、元の取り込みの本文と比べる
  var before = edited
    ? Object.keys(novelParagraphsById_(readNovelJson_(folder, volume)))
    : volumeParagraphIds_(sheet, volume);
  var changes = before.length > 0 ? novelDocChanges(before, doc) : { added: 0, missing: 0 };
  // 以前の作りでは、別の巻と同じ文の段落の行が作られなかった。その分だけが増えるなら、
  // 本文は前回と同じなので止めずに行を足す
  if (!edited && changes.missing === 0 && changes.added > 0 &&
      novelDocChanges(before.concat(overlappingParagraphIds_(sheet, volume, doc)), doc).added === 0) {
    changes = { added: 0, missing: 0 };
  }
  if (changes.added > 0 || changes.missing > 0) {
    return {
      title: '「' + volume + '」の本文が前回と違います',
      body: '前回だけの段落 ' + changes.missing + '、今回だけの段落 ' + changes.added + '。\n' +
        '書き込むと段落の行が重なるので、シートと保存した本文は前のままにしました。\n\n' +
        '直した本文を使うときは、メニュー「小説」→「分析対象を追加（小説）」で別の作品として追加してください。'
    };
  }
  if (!edited) return null;
  return {
    title: '「' + volume + '」の本文は前回と同じです',
    body: 'ビューワーで直した本文を、そのまま使います（何も書き換えていません）。\n\n' +
      '取り込んだときの本文に戻すときは、段落のビューワーの「この巻を元に戻す」を使ってください。'
  };
}

/**
 * 取り込みの途中の記録があれば、続けるかを尋ねる。
 * @return {?Object} 続ける記録。無い・破棄したなら null。キャンセルなら {cancelled: true}。
 *   破棄の間に取り込みが動いていたなら {busy: true}（何も消さない）
 * @private
 */
function resumableNovelIngest_(ui, folder, workName) {
  var saved = PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY);
  if (!saved) return null;
  var progress = JSON.parse(saved);
  if (progress.work !== workName) return null;
  if (!folder.getFilesByName(progress.volume + NOVEL_JSON_SUFFIX).hasNext()) {
    // 保存した本文が消されていれば、続けられない。記録も消して選び直せるようにする
    clearNovelIngestProgress_();
    return null;
  }
  var doc = readNovelJson_(folder, progress.volume);
  if (doc.ingest) {
    progress.units = doc.ingest.units;
    progress.next = doc.ingest.done;
  }
  var answer = ui.alert('取り込みの続きがあります',
    progress.volume + ': ' + progress.next + ' / ' + progress.units.length + ' 回分まで済んでいます。\n' +
    '「はい」で続きから、「いいえ」で破棄して選び直します（途中まで取り込んだ PDF・画像は、\n' +
    '行が重なるのを防ぐため、同じものをもう一度は取り込めません）。', ui.ButtonSet.YES_NO_CANCEL);
  if (answer === ui.Button.YES) return progress;
  if (answer === ui.Button.NO) {
    // 確認の画面の間に自動の再開が進み、本文を保存していることがある。画面を出す前に読んだ本文で
    // 上書きすると、進んだ分の段落が本文から消える（シートの行だけが残る）。ロックの中で読み直してから外す。
    // 自動の取り込みは本文の保存でロックを取らないので、動いている間は破棄しない（書き戻しが競り合う）
    var discarded = withNovelEditLock_(function () {
      if (currentNovelRun_()) return false;
      // 進み具合の記録は 1 件だけ。画面の間に別の作品・巻の記録に替わっていれば、その記録と予約は消さない
      // （予約は作品ごとなので、同じ作品の別の巻の続きの予約も残す）
      var now = PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY);
      var current = now ? JSON.parse(now) : null;
      var same = !current || (current.work === workName && current.volume === progress.volume);
      if (same) clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, workName);
      var latest = readNovelJson_(folder, progress.volume);
      delete latest.ingest;
      saveNovelJson_(folder, progress.volume, latest);
      if (current && same) clearNovelIngestProgress_();
      return true;
    });
    if (discarded) return null;
    ui.alert('取り込みが動いています',
      '確認の画面を開いている間に、取り込みの続きが始まりました。破棄していません。\n' +
      '終わるのを待つか、「実行中の処理を中止」で止めてから、もう一度選んでください。', ui.ButtonSet.OK);
    return { busy: true };
  }
  // キャンセル: 記録は残したまま、何もしない
  return { cancelled: true };
}

/**
 * 選んだ PDF・画像が取り込みの途中なら、続きの記録を返す。
 *
 * 途中の記録は 1 件だけなので、間に別の作品を取り込むと消える。そのときも、保存した本文から
 * 続きが分かる。本文を直した巻は、続きを足すと直しとずれるので続けない。
 * @return {?Object} 続きの記録。途中でなければ null
 * @private
 */
function unfinishedNovelIngest_(folder, workName, choice) {
  if (!novelNeedsTranscription(choice.kind)) return null;
  if (!folder.getFilesByName(choice.volume + NOVEL_JSON_SUFFIX).hasNext()) return null;
  var ingest = readNovelJson_(folder, choice.volume).ingest;
  if (!ingest || ingest.done >= ingest.units.length) return null;
  if (ingest.units[0].drive_file_id !== choice.files[0].id) return null;
  if (readEditedNovelJson_(folder, choice.volume)) return null;
  return {
    work: workName, kind: choice.kind, volume: choice.volume, units: ingest.units, next: ingest.done
  };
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

/**
 * 取り込みの途中の記録を残す。単位の一覧は本文の JSON に置く
 * （画像が多いと、プロパティの 1 件の上限 9KB を超えるため）。
 * @private
 */
function saveNovelIngestProgress_(progress) {
  PropertiesService.getDocumentProperties()
    .setProperty(NOVEL_INGEST_PROGRESS_KEY, JSON.stringify({
      work: progress.work, kind: progress.kind, volume: progress.volume, next: progress.next
    }));
}

/** 取り込みの途中の記録を消す。 @private */
function clearNovelIngestProgress_() {
  PropertiesService.getDocumentProperties().deleteProperty(NOVEL_INGEST_PROGRESS_KEY);
}

/**
 * メニュー「AIで物語構造を分析（小説）」。
 *
 * まだシーンの無い段落を、章ごとに約 6,000 字ずつ API に送り、結果を
 * 段落の行に書く。人が入力済みの値は上書きしない。時間切れ・中止・失敗で止まっても、
 * もう一度実行すれば続きから進む（進み具合はシートのシーン番号から読む）。
 */
function runTextAnnotation() {
  if (stopIfNotMigrated_()) return;
  annotateNovelFrom_(Date.now());
}

/**
 * 小説の分析の本体。
 * @param {number} deadlineFrom 時間の上限を数え始める時。取り込みから続けたときは、取り込みを
 *     始めた時（1 回の実行は 6 分までなので）
 * @private
 */
function annotateNovelFrom_(deadlineFrom) {
  var ui = SpreadsheetApp.getUi();
  var work = activeNovelWork_();
  if (!work || stopIfNovelRunning_()) return;

  var rows = readParagraphRows_(paragraphsSheetFor_(work.name));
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

  var remaining = remainingTextChunks(volumes, paragraphState_(rows), TEXT_CHUNK_CHARS);
  if (remaining.length > 0 && !confirmNovelCost_(ui, work, remaining)) {
    clearNovelResume_(work.name);  // 人が始めないと答えたら、この作品の自動の続きも止める
    return;
  }

  if (!beginNovelRun_('分析')) return;
  var outcome;
  // 印を付けたら、すぐ try に入る（間で失敗すると、印が期限まで残り、ほかの処理を止める）
  try {
    // 人が実行する間は、この作品の前の予約を消す（失敗で終わっても、予約が残って送り続けない）
    clearNovelResume_(work.name);
    outcome = annotateNovelText_(work, volumes, taxonomy, deadlineFrom);
  } finally {
    endNovelRun_();
  }
  if (outcome.status === 'timeout') scheduleNovelResume_(work.name);
  else clearNovelResume_(work.name);
  recordNovelResult_('分析', work.name, NOVEL_ANNOTATE_TITLES[outcome.status], novelAnnotateSummary_(outcome));

  if (outcome.calls === 0 && outcome.restored === 0 && outcome.status === 'finished') {
    ui.alert('分析の済んでいない段落はありません。');
    return;
  }
  var answer = ui.alert(
    NOVEL_ANNOTATE_TITLES[outcome.status],
    'API の呼び出し ' + outcome.calls + ' 回 / シーン ' + outcome.scenes +
    ' / 費用 約 ' + outcome.yen.toFixed(1) + ' 円\n' +
    (outcome.restored > 0 ? '前の実行で書けなかった応答を、API を呼ばずに書きました\n' : '') +
    (outcome.unassigned > 0
      ? 'シーンの付かなかった段落 ' + outcome.unassigned + '（もう一度選ぶと、その段落だけを送り直します）\n'
      : '') + '\n' +
    (outcome.status === 'finished'
      ? 'シーン・カテゴリ・感情・話者を、段落のシートに書きました。\n\n段落のビューワーを開きますか？（結果を読みながら直せます）'
      : outcome.status === 'timeout'
        ? '続きは 1 分ほど後に自動で進みます（PC を閉じていても進み、終わるか費用の上限で止まります）。\n' +
          '進み具合は段落のシートで見られます。止めるときは「実行中の処理を中止」を選んでください。'
        : '続きは、もう一度「AIで物語構造を分析（小説）」を選ぶと進みます。'),
    outcome.status === 'finished' ? ui.ButtonSet.YES_NO : ui.ButtonSet.OK
  );
  if (outcome.status === 'finished' && answer === ui.Button.YES) openNovelViewer();
}

/**
 * トリガーからの再開（時間切れの後の続き）。画面は出さない（トリガーからは出せない）。
 *
 * 時間切れならもう一度予約し、終わる・中止・費用の上限・失敗では予約を残さない。
 * 失敗はトリガーの失敗として持ち主にメールで届く。続きはメニューから選び直せば進む。
 */
function resumeTextAnnotation() {
  removeNovelTriggers_(NOVEL_RESUME_FUNCTION);
  var name = novelResumeQueue_(NOVEL_RESUME_KEY)[0];
  if (!name) return;
  // 人がメニューから実行している間は、待ってからもう一度
  if (currentNovelRun_()) { scheduleNovelResume_(name); return; }

  var outcome = null;
  var started = false;
  try {
    var work = findWork_(name);
    var rows = work && isNovelWork(work) ? readParagraphRows_(paragraphsSheetFor_(work.name)) : [];
    var volumes = rows.length > 0 ? readNovelVolumes_(work.name, rows) : [];
    var taxonomy = readTaxonomy_();
    if (volumes.length === 0 || taxonomy.categories.length === 0) return;
    // 予約の後に works のモデルを単価の分からない物に変えたら、上限を数えられないので送らない
    if (!novelModelPrice(work.model, novelCostDay_())) {
      recordNovelResult_('分析', name, '自動の続きを止めました', 'works の「モデル」の単価が分かりません: ' + work.model);
      return;
    }
    started = beginNovelRunQuietly_('分析');
    if (!started) { outcome = { status: 'timeout' }; return; }  // ほかの実行が終わってから、もう一度
    // 予約を読んでから印を付けるまでの間に中止されていれば、送らない
    if (novelResumeQueue_(NOVEL_RESUME_KEY).indexOf(name) < 0) return;
    outcome = annotateNovelText_(work, volumes, taxonomy, Date.now());
    if (outcome.status === 'timeout' && outcome.scenes === 0 && outcome.restored === 0) {
      outcome.status = 'stalled';
      recordNovelResult_('分析', name, '自動の続きを止めました', novelAnnotateSummary_(outcome) +
        '\nこの実行ではシーンが付かなかった段落ばかりで、進みません。段落のシートを見てから、' +
        'もう一度「AIで物語構造を分析（小説）」を選んでください。');
    } else {
      recordNovelResult_('分析', name, NOVEL_ANNOTATE_TITLES[outcome.status], novelAnnotateSummary_(outcome));
    }
  } catch (error) {
    recordNovelResult_('分析', name, '失敗しました', String(error && error.message || error) +
      '\nもう一度「AIで物語構造を分析（小説）」を選ぶと、続きから進みます。');
    throw error;
  } finally {
    if (started) endNovelRun_();
    finishNovelResume_(NOVEL_RESUME_FUNCTION, NOVEL_RESUME_KEY, name, outcome && outcome.status === 'timeout');
  }
}
var NOVEL_ANNOTATE_TITLES = {
  finished: '分析しました', cancelled: '中止しました', timeout: '時間切れで一時停止しました',
  limit: '費用の上限に達するので、次の章を送らずに止まりました'
};

/** 分析の結果の短い文（処理の状況に出す）。 @private */
function novelAnnotateSummary_(outcome) {
  return 'API の呼び出し ' + outcome.calls + ' 回 / シーン ' + outcome.scenes +
    ' / 費用 約 ' + outcome.yen.toFixed(1) + ' 円' +
    { finished: '\n段落のビューワーで結果を見られます', timeout: '\n続きは自動で進みます',
      limit: '\n費用を確かめてから NOVEL_COST_LIMIT_YEN を上げ、もう一度選ぶと続きから進みます',
      cancelled: '' }[outcome.status];
}

/** 分析の続きを自動で進める予約をする（ほかの作品の予約は残し、この作品を並びの最後に置く）。 @private */
function scheduleNovelResume_(workName) {
  scheduleNovelTrigger_(NOVEL_RESUME_FUNCTION, NOVEL_RESUME_KEY, workName);
}

/**
 * 分析の続きの予約を消す。
 * @param {string=} workName この作品の分だけ消す（ほかの作品の予約は残す）。省くとすべて消す
 * @private
 */
function clearNovelResume_(workName) {
  clearNovelTrigger_(NOVEL_RESUME_FUNCTION, NOVEL_RESUME_KEY, workName);
}

/** 分析か取り込みの続きの予約があるか。 @private */
function hasNovelResume_() {
  var props = PropertiesService.getDocumentProperties();
  return Boolean(props.getProperty(NOVEL_RESUME_KEY) || props.getProperty(NOVEL_INGEST_RESUME_KEY));
}

/** 小説の分析と取り込みの、続きの予約をすべて消す（「実行中の処理を中止」）。 @private */
function clearAllNovelResumes_() {
  clearNovelResume_();
  clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY);
}

/**
 * 続きを待っている作品の並び（先頭から順に進める）。予約は作品ごとに覚える。1 つだけだと、
 * 別の作品を始めたり時間切れにしたりしたときに、待っている作品の続きが黙って消えるため。
 * @param {string} key 並びを残すプロパティ
 * @return {Array<string>} 作品名の並び（前の版が残した、作品名だけの記録も読む）
 * @private
 */
function novelResumeQueue_(key) {
  var saved = PropertiesService.getDocumentProperties().getProperty(key);
  if (!saved) return [];
  if (saved.charAt(0) !== '[') return [saved];
  try {
    var list = JSON.parse(saved);
    return Array.isArray(list) ? list.filter(function (name) { return typeof name === 'string' && name; }) : [];
  } catch (error) {
    return [];
  }
}

/** 並びを残す（空ならプロパティを消す。hasNovelResume_ は有無で見る）。 @private */
function saveNovelResumeQueue_(key, names) {
  var props = PropertiesService.getDocumentProperties();
  if (names.length === 0) props.deleteProperty(key);
  else props.setProperty(key, JSON.stringify(names));
}

/**
 * 続きの予約をする。作品を並びの最後に置き（時間切れで続く作品が、待っている作品を追い越さない）、
 * NOVEL_RESUME_DELAY_SECONDS 後に fn を呼ぶ。
 * @private
 */
function scheduleNovelTrigger_(fn, key, workName) {
  removeNovelTriggers_(fn);
  // トリガーを作れたときだけ記録を残す（作れないのに「続きは自動で進みます」と出さない）
  ScriptApp.newTrigger(fn).timeBased().after(NOVEL_RESUME_DELAY_SECONDS * 1000).create();
  saveNovelResumeQueue_(key, novelResumeQueue_(key).filter(function (name) {
    return name !== workName;
  }).concat([workName]));
}

/**
 * 続きの予約を消す。
 * @param {string=} workName この作品の分だけ消す。ほかの作品が待っていれば、その予約は作り直して残す。
 *     省くとすべて消す（「実行中の処理を中止」など）
 * @private
 */
function clearNovelTrigger_(fn, key, workName) {
  var rest = workName === undefined ? [] : novelResumeQueue_(key).filter(function (name) {
    return name !== workName;
  });
  saveNovelResumeQueue_(key, rest);
  removeNovelTriggers_(fn);
  if (rest.length > 0) ScriptApp.newTrigger(fn).timeBased().after(NOVEL_RESUME_DELAY_SECONDS * 1000).create();
}

/** fn を呼ぶトリガーを消す。 @private */
function removeNovelTriggers_(fn) {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === fn) ScriptApp.deleteTrigger(trigger);
  });
}

/**
 * トリガーからの取り込みの再開（画像・PDF の時間切れの後の続き）。画面は出さない。
 *
 * 費用は始める前に残りのページ全体で確かめてあるので、確認の画面は出さずに続ける。
 * 時間切れならもう一度予約し、終わる・中止・費用の上限・失敗では予約を残さない。
 * 終わっても分析は始めない（分析の費用は、人が見込みを見てから使う）。
 */
function resumeNovelIngest() {
  removeNovelTriggers_(NOVEL_INGEST_RESUME_FUNCTION);
  var props = PropertiesService.getDocumentProperties();
  var name = novelResumeQueue_(NOVEL_INGEST_RESUME_KEY)[0];
  if (!name) return;
  if (currentNovelRun_()) { scheduleNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, name); return; }

  var message = null;
  var started = false;
  var again = false;
  try {
    var work = findWork_(name);
    if (!work) return;
    if (!novelModelPrice(work.model, novelCostDay_())) {
      recordNovelResult_('取り込み', name, '自動の続きを止めました', 'works の「モデル」の単価が分かりません: ' + work.model);
      return;
    }
    started = beginNovelRunQuietly_('取り込み');
    if (!started) { again = true; return; }  // ほかの実行が終わってから
    // 予約を読んでから印を付けるまでの間に中止されていれば、送らない
    if (novelResumeQueue_(NOVEL_INGEST_RESUME_KEY).indexOf(name) < 0) return;
    // 取り込みの記録は、実行の印を付けた後に読む（人の実行と同じ所を送らないため）
    var progress = currentNovelIngestProgress_(name);
    if (!progress) return;
    message = ingestNovelUnits_(progress.folder, work, progress);
    again = message.status === 'timeout';
    recordNovelResult_('取り込み', name, message.title,
      again ? message.body.replace(NOVEL_INGEST_AGAIN_TEXT, '続きは自動で進みます。') : message.body + (message.next || ''));
  } catch (error) {
    again = false;
    recordNovelResult_('取り込み', name, '失敗しました', String(error && error.message || error) +
      '\nもう一度「小説を取り込む」を選ぶと、続きから進みます。');
    throw error;
  } finally {
    if (started) endNovelRun_();
    finishNovelResume_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, name, again);
  }
}

/**
 * 取り込みの途中の記録を、本文の JSON の済んだ数とあわせて読む。無い・別の作品・本文が消えていれば null。
 * @param {string} workName 作品名
 * @return {?Object} 記録（folder も付ける）
 * @private
 */
function currentNovelIngestProgress_(workName) {
  var saved = PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY);
  var progress = saved ? JSON.parse(saved) : null;
  if (!progress || progress.work !== workName) return null;
  var folder = DriveApp.getFolderById(ensureSourceFolder_(workName));
  if (!folder.getFilesByName(progress.volume + NOVEL_JSON_SUFFIX).hasNext()) return null;
  var doc = readNovelJson_(folder, progress.volume);
  if (doc.ingest) {
    progress.units = doc.ingest.units;
    progress.next = doc.ingest.done;
  }
  progress.folder = folder;
  return progress;
}

/**
 * 実行の印を、画面を出さずに付ける（トリガーから）。付けられなければ false。
 * @private
 */
function beginNovelRunQuietly_(label) {
  try {
    return beginNovelRun_(label);
  } catch (error) {
    return false;  // ほかの処理が実行中の案内は、画面が無いので出せない
  }
}

/**
 * 自動の続きの終わりに、予約をし直すか消す。中止で予約の記録が消されていれば、し直さない。
 * ここでの失敗は、元の失敗を隠さないように投げない。
 * @private
 */
function finishNovelResume_(fn, key, workName, again) {
  try {
    if (again && novelResumeQueue_(key).indexOf(workName) >= 0) {
      scheduleNovelTrigger_(fn, key, workName);
    } else {
      clearNovelTrigger_(fn, key, workName);
    }
  } catch (ignored) {
    // 予約の記録が残っても、状況の画面はトリガーの有無で見分ける（novelStatusText_）
  }
}
/**
 * まだシーンの無い段落を、終わるか・時間切れか・中止まで分析する。
 * @param {Object} work works の1件
 * @param {Array<Object>} volumes readNovelVolumes_ の結果
 * @param {Object} taxonomy カテゴリの体系
 * @param {number=} deadlineFrom 時間の上限を数え始める時。無ければ今
 * @return {{status: string, calls: number, scenes: number, restored: number,
 *     unassigned: number, yen: number}} status は finished / cancelled / timeout / limit。
 *     restored は控えから書いた応答の数、unassigned は AI がシーンを付けなかった段落の数
 * @private
 */
function annotateNovelText_(work, volumes, taxonomy, deadlineFrom) {
  var sheet = paragraphsSheetFor_(work.name);
  var run = {
    work: work, sheet: sheet, startedAt: Date.now(),
    // 時間の上限を数え始める時（取り込みから続けたときは、取り込みを始めた時）
    deadlineFrom: deadlineFrom || Date.now(),
    // 実行中の印を付けた後に読む（前に読むと、ほかの実行が済ませた章を送り直す）
    rows: readParagraphRows_(sheet), characters: readCharacters_(work.name)
  };
  var emotions = readEmotions_();
  var outcome = { status: 'timeout', calls: 0, scenes: 0, restored: 0, unassigned: 0, yen: 0 };
  var meter = openCostMeter_(work, estimateTextChunkYen);

  var pending = readPendingResult_(work.name);
  if (pending) {
    storeTextResult_(run, pending.result);
    clearPendingResult_(work.name);
    outcome.restored = 1;
  }

  var sent = {};
  try {
    annotateNovelChunks_(run, volumes, { taxonomy: taxonomy, emotions: emotions }, meter, sent, outcome);
  } finally {
    // 途中で失敗しても、かかった分は残す
    meter.save(outcome.status === 'finished' || outcome.status === 'limit');
  }

  var last = paragraphState_(run.rows);
  outcome.unassigned = Object.keys(sent).filter(function (id) {
    return last[id] && String(last[id].scene) === '';
  }).length;
  outcome.yen = meter.spent();
  return outcome;
}

/**
 * 残りを 1 回分ずつ送って書く。送った段落（sent）と結果（outcome）を書き換える。
 * @private
 */
function annotateNovelChunks_(run, volumes, vocabulary, meter, sent, outcome) {
  for (;;) {
    // この実行で送ったのにシーンの付かなかった段落は飛ばす（飛ばさないと、時間切れまで送り続ける）
    var state = paragraphState_(run.rows);
    Object.keys(sent).forEach(function (id) {
      if (state[id] && String(state[id].scene) === '') state[id].deleted = true;
    });
    var chunk = nextTextChunk(volumes, state, TEXT_CHUNK_CHARS);
    if (!chunk) { outcome.status = 'finished'; break; }
    if (isNovelCancelRequested_()) { outcome.status = 'cancelled'; break; }
    if (meter.exceeds(chunk)) { outcome.status = 'limit'; break; }
    if (Date.now() - run.deadlineFrom >= TEXT_ANNOTATE_DEADLINE_MS) break;

    var payload = {
      taxonomy: vocabulary.taxonomy,
      emotions: vocabulary.emotions,
      characters: run.characters,
      context: chunk.context,
      start_scene: chunk.startScene,
      model: run.work.model,
      paragraphs: chunk.paragraphs.map(function (paragraph) {
        return {
          paragraph_id: paragraph.paragraph_id,
          number: paragraph.number,
          text: paragraph.text,
          kind: paragraph.kind || '',
          break_before: Boolean(paragraph.break_before)
        };
      })
    };
    var result = callWithCostMeter_(meter, chunk, function () {
      return callNovelApi_('/annotate-text', payload);
    });
    chunk.paragraphs.forEach(function (paragraph) { sent[paragraph.paragraph_id] = true; });
    try {
      storeTextResult_(run, result);
    } catch (error) {
      savePendingResult_(run.work.name, { result: result });
      throw error;
    }
    outcome.calls += 1;
    outcome.scenes += result.scene_count || 0;
    showProgressToast_(SpreadsheetApp.getActiveSpreadsheet(),
      chunk.title + ' を分析しました（' + outcome.calls + ' 回目・' + (result.model || '') + '）',
      'AI分析（小説） 実行中');
  }
}

/**
 * 分析の応答を、段落のシート・名簿・AI の記録に書く。
 *
 * もうシーンのある段落には書かない（控えから書くときに、人が付けたシーンを変えないため）。
 * @param {Object} run annotateNovelText_ の実行の状態（rows と characters を更新する）
 * @param {Object} result /annotate-text の応答
 * @private
 */
function storeTextResult_(run, result) {
  // 分析者が _characters の「別名」に書いた呼び名は、本名にそろえてから書く
  // 別名は 1 回の実行で 1 度だけ読む（応答のたびに読み直さない）
  if (!run.aliases) run.aliases = readCharacterAliases_(run.work.name);
  result = canonicalizeAnnotateResult_(result, 'paragraphs', run.aliases);
  var state = paragraphState_(run.rows);
  var results = (result.paragraphs || []).filter(function (entry) {
    var current = state[entry.paragraph_id];
    return current && !current.deleted && String(current.scene) === '';
  });
  if (results.length > 0) {
    var before = snapshotTextColumns_(run.rows);
    applyTextResults(run.rows, results);
    separateTextScenes(run.rows, results);
    // 「要再分析」の段落が無ければ、シートを読み直さない（印は本文を直したときだけ付く）
    var staleIds = results.map(function (p) { return p.paragraph_id; }).filter(function (id) {
      return run.rows.some(function (row) {
        return String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1]) === id && isNovelStale(row[PARAGRAPHS_COL.TEXT_EDIT - 1]);
      });
    });
    // 読んでから書くまでの間に、ビューワーの保存（行の差し込み・印の付け直し）が割り込まないよう、
    // 保存と同じロックの中で書く
    withNovelEditLock_(function () {
      writeTextAnnotationColumns_(run.sheet, run.rows, before);
      if (staleIds.length > 0) clearNovelStaleForIds_(run.sheet, staleIds);
    });
  }
  run.characters = run.characters.concat(
    appendCharacters_(run.characters, result.characters || [], run.work.name)
  );
  // 分析者が直す前の AI の値を残す（後で AI と人の値を比べるため。AiLog.gs）
  recordAiOutput_(run.work.name, 'paragraphs', run.startedAt, result.model, result.paragraphs || []);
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
  insertCheckboxesKeepingValues_(sheet.getRange(start, PARAGRAPHS_COL.FLASHBACK, rows.length, 1));
  insertCheckboxesKeepingValues_(sheet.getRange(start, PARAGRAPHS_COL.CHECKED, rows.length, 1));
}

/**
 * 分析が書く列だけをシートへ書き戻す（行全体は書かない）。
 *
 * 行はシートの上から読んだ順のまま。ほかの列（備考・確認済など）には触れない。
 * シーンは最後に書く。途中で止まったときに、ほかの列が空のまま分析済みと見なさないため。
 * @private
 */
function writeTextAnnotationColumns_(sheet, rows, before) {
  var columns = TEXT_WRITE_KEYS_.map(function (key) { return PARAGRAPHS_COL[key]; });
  // AI の値は空の欄にだけ入れる（applyTextResults と同じ）。分析の間に人が書いた値も上書きしない
  var fillOnly = {};
  TEXT_RESULT_FIELDS_.forEach(function (pair) { fillOnly[PARAGRAPHS_COL[pair[1]]] = true; });
  var all = sheet.getRange(2, 1, sheet.getLastRow() - 1, PARAGRAPHS_HEADERS.length).getValues();
  var byId = {};
  rows.forEach(function (row) { byId[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = row; });
  // 今のシートの行に、この応答で変わった値だけを重ねる。実行の初めに読んだ値で全行を書き戻すと、
  // 実行の途中で人が直した値が古い値に戻る
  var merged = all.map(function (fresh) {
    var id = String(fresh[PARAGRAPHS_COL.PARAGRAPH_ID - 1]);
    var mine = byId[id];
    // 論理削除した段落（分析の間に、つないで消えた側など）には書かない
    if (!mine || String(fresh[PARAGRAPHS_COL.DELETED - 1]).toUpperCase() === 'TRUE') return fresh;
    var old = before ? before[id] : null;
    var out = fresh.slice();
    columns.forEach(function (column, index) {
      var value = mine[column - 1];
      if (old && String(old[index]) === String(value)) return;  // この応答では変えていない
      if (fillOnly[column] && String(fresh[column - 1] || '') !== '') return;
      out[column - 1] = value;
    });
    return out;
  });
  // writeColumns_ は列の順に並べ直して書くので、シーンの列は分けて、ほかを書き終えてから単独で書く。
  // 途中で失敗したときに、シーンだけが入って主語・カテゴリが空のまま分析済みと見なされないように
  var scene = PARAGRAPHS_COL.SCENE;
  writeColumns_(sheet, merged, columns.filter(function (column) { return column !== scene; }));
  writeColumns_(sheet, merged, [scene]);
}

/** 分析が書く列（シーンは最後。途中で止まったときに、ほかの列が空のまま分析済みと見なさないため）。 */
var TEXT_WRITE_KEYS_ = ['SUBJECT', 'MID_CAT', 'SUB_CAT', 'OBJECT', 'SYNOPSIS', 'SCENE_CHARS',
  'PARAGRAPH_CHARS', 'SCENE_EMOTION', 'PARAGRAPH_EMOTION', 'VIEWPOINT', 'FLASHBACK', 'SPEAKER', 'SCENE'];

/** 分析が書く列の、今の値の控え（writeTextAnnotationColumns_ が、この応答で変わった値を見分ける）。 @private */
function snapshotTextColumns_(rows) {
  var columns = TEXT_WRITE_KEYS_.map(function (key) { return PARAGRAPHS_COL[key]; });
  var snapshot = {};
  rows.forEach(function (row) {
    snapshot[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = columns.map(function (column) { return row[column - 1]; });
  });
  return snapshot;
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
    throw new Error(apiErrorText(code, response.getContentText()));
  }
  return JSON.parse(response.getContentText());
}
