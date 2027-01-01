/**
 * 背景史分析（JUL-650）のシートを触る処理。純粋関数は BackgroundLogic.gs と BackgroundImportLogic.gs。
 */

// 従来データ（全体 PMO が正規化した TSV）を置く、マイドライブ直下のフォルダの名前
var BACKGROUND_LEGACY_FOLDER_NAME = '背景史_従来データ';

/**
 * メニュー: 従来の背景史の分析データを取り込む。
 *
 * 何度流しても重ならない（鍵のある行は足さない）。書く前にスプレッドシートの控えを取る。
 * 未登録の作品は、名前を示して登録するかを聞く（登録は Drive のフォルダを作り、API と共有するため）。
 * 終わったら、作品ごとの件数を元のデータと照合して見せる。
 */
function importLegacyBackground() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var title = '背景史の従来データを取り込む';
  var folder = findRootFolder_(BACKGROUND_LEGACY_FOLDER_NAME);
  var fileNames = BACKGROUND_SHEET_KINDS.map(function (kind) { return BACKGROUND_IMPORT_SOURCES[kind].file; });
  if (!folder) {
    ui.alert(title, 'マイドライブの直下に「' + BACKGROUND_LEGACY_FOLDER_NAME + '」フォルダを作り、\n' +
      fileNames.join('・') + ' を入れてから、もう一度選んでください。', ui.ButtonSet.OK);
    return;
  }

  var plans = {};
  var missing = [];
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    var files = folder.getFilesByName(BACKGROUND_IMPORT_SOURCES[kind].file);
    if (!files.hasNext()) {
      missing.push(BACKGROUND_IMPORT_SOURCES[kind].file);
      return;
    }
    var table = parseBackgroundTsv(files.next().getBlob().getDataAsString());
    plans[kind] = backgroundImportRows(kind, table[0] || [], table.slice(1));
  });
  if (missing.length > 0) {
    ui.alert(title, '「' + BACKGROUND_LEGACY_FOLDER_NAME + '」フォルダに、次のファイルがありません: ' +
      missing.join('・'), ui.ButtonSet.OK);
    return;
  }
  // 読めない行が 1 つでもあれば、何も書かない（一部だけ確認済で入り、件数の照合からも漏れるため）
  var problems = [];
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    plans[kind].errors.forEach(function (error) {
      problems.push(BACKGROUND_IMPORT_SOURCES[kind].file + ' の ' + error.row + ' 行目: ' + error.reason);
    });
  });
  if (problems.length > 0) {
    ui.alert(title, '読めない行があるので、取り込みません（シートは変えていません）。元のデータを直してから、もう一度選んでください。\n\n' +
      problems.slice(0, 10).join('\n') + (problems.length > 10 ? '\nほか ' + (problems.length - 10) + ' 件' : ''), ui.ButtonSet.OK);
    return;
  }

  var works = [];
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    Object.keys(plans[kind].byWork).forEach(function (work) { if (works.indexOf(work) < 0) works.push(work); });
  });
  var unregistered = works.filter(function (work) { return !findWork_(work); });
  var summary = BACKGROUND_SHEET_KINDS.map(function (kind) {
    return BACKGROUND_IMPORT_SOURCES[kind].file + ': ' + backgroundTotal_(plans[kind]) + ' 行';
  }).join('\n');
  var message = '作品 ' + works.length + '（' + works.join('、') + '）\n' + summary + '\n\n' +
    '取り込む行は確認済にします。すでにある行は足しません（何度流しても重なりません）。\n' +
    '書く前に、このスプレッドシートの控えを同じフォルダに作ります。';
  var answer;
  if (unregistered.length > 0) {
    answer = ui.alert(title, message + '\n\n未登録の作品が ' + unregistered.length + ' あります: ' +
      unregistered.join('、') + '\n「はい」で登録してから取り込み、「いいえ」でその作品を飛ばします。' +
      '\n（登録すると、作品の Drive のフォルダを作ります）', ui.ButtonSet.YES_NO_CANCEL);
    if (answer !== ui.Button.YES && answer !== ui.Button.NO) return;
  } else {
    answer = ui.alert(title, message, ui.ButtonSet.OK_CANCEL);
    if (answer !== ui.Button.OK) return;
  }

  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var backup = backupSpreadsheet_(spreadsheet, '背景史の取り込み前の控え');
  var register = unregistered.length > 0 && answer === ui.Button.YES;
  var targets = register ? works : works.filter(function (work) { return unregistered.indexOf(work) < 0; });

  var added = 0;
  withNovelEditLock_(function () {
    // 登録済みの作品のシートの見出しと鍵のぶつかりを、登録の前に確かめる（止まったときに登録だけが残らないように）
    BACKGROUND_SHEET_KINDS.forEach(function (kind) {
      targets.forEach(function (work) {
        if (!plans[kind].byWork[work] || !findWork_(work)) return;
        var existing = existingWorkSheet_(kind, work);
        if (existing) backgroundRowsToAppend(kind, plans[kind].byWork[work], readBackgroundSheetRows_(existing, kind));
      });
    });
    if (register) {
      // 登録は作業対象の作品を切り替えるので、失敗しても分析者の作業対象に戻す。
      // ロックの中で登録済みかを見直し、同時に流した人と二重に登録しない
      var active = getActiveWork();
      try {
        unregistered.forEach(function (work) { if (!findWork_(work)) registerWork_(work, ''); });
      } finally {
        if (active) setActiveWork(active);
      }
    }
    // 書く前に、すべてのシートの見出しを確かめる（途中まで書いて止まらないように）
    BACKGROUND_SHEET_KINDS.forEach(function (kind) {
      targets.forEach(function (work) { if (plans[kind].byWork[work]) assertBackgroundHeaders_(kind, work); });
    });
    // 足す行をすべて決めてから書く（鍵のぶつかりなどで止まるときに、途中まで書かないように）
    var writes = [];
    BACKGROUND_SHEET_KINDS.forEach(function (kind) {
      targets.forEach(function (work) {
        var rows = plans[kind].byWork[work];
        if (!rows) return;
        var sheet = backgroundSheetFor_(kind, work);
        writes.push({ kind: kind, work: work, rows: backgroundRowsToAppend(kind, rows, readBackgroundSheetRows_(sheet, kind)) });
      });
    });
    writes.forEach(function (write) {
      appendRowsToBackgroundSheet_(write.kind, write.work, write.rows);
      added += write.rows.length;
    });
  });

  var lines = [];
  var allOk = true;
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    var source = {};
    var sheet = {};
    targets.forEach(function (work) {
      var ids = plans[kind].ids[work];
      if (!ids) return;
      source[work] = ids.length;
      sheet[work] = countBackgroundRows_(kind, work, ids);
    });
    var check = backgroundCountCheck(source, sheet);
    allOk = allOk && check.ok;
    lines.push(BACKGROUND_IMPORT_SOURCES[kind].file + ': ' + check.rows.map(function (row) {
      return row.work + ' ' + row.sheet + '/' + row.source + (row.ok ? '' : ' ✗');
    }).join('、'));
  });
  ui.alert(title,
    '足した行 ' + added + '\n' +
    (allOk ? '件数はすべて一致しました（シート / 元のデータ）。' : '件数の合わない所があります（✗）。') + '\n' +
    lines.join('\n') +
    (targets.length < works.length ? '\n飛ばした作品: ' + unregistered.join('、') : '') +
    '\n\n控え: ' + backup.name, ui.ButtonSet.OK);
}

/**
 * メニュー: 作業対象の作品の背景史を検査し、見つけた所を `_bg_check_<作品>` に書く。
 *
 * 値は直さない（表記の揺れは候補を添え、人が選ぶ）。一覧は実行のたびに作り直す。
 */
function checkBackground() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var work = findWork_(getActiveWork());
  if (!work) {
    ui.alert('分析対象が選ばれていません。メニュー「分析対象」→「切り替える」で選んでください。');
    return;
  }
  var issues = backgroundIssuesFor_(work.name);
  var sheet = workSheetFor_('_bg_check', work.name);
  deleteDataRows_(sheet);
  if (issues.length > 0) {
    var rows = issues.map(function (issue) {
      return [issue.sheet, issue.id, issue.item, issue.value, issue.problem, issue.candidates.join('、'), issue.level];
    });
    ensureDataRows_(sheet, rows.length);
    sheet.getRange(2, 1, rows.length, BACKGROUND_CHECK_HEADERS.length).setValues(rows);
  }
  var counts = {};
  issues.forEach(function (issue) { counts[issue.problem] = (counts[issue.problem] || 0) + 1; });
  ui.alert('背景史の検査（' + work.name + '）', issues.length === 0
    ? '直す所は見つかりませんでした。'
    : issues.length + ' 件あります。「' + sheet.getName() + '」シートに一覧を書きました（値は直していません）。\n\n' +
      Object.keys(counts).map(function (problem) { return '・' + problem + ': ' + counts[problem]; }).join('\n'),
  ui.ButtonSet.OK);
}

/**
 * 1 作品分の背景史の検査の結果（語彙のシートの読めない行を含む）。
 * @param {string} workName 作品名
 * @return {Array<Object>} backgroundCheck の結果の形
 * @private
 */
function backgroundIssuesFor_(workName) {
  var vocab = readBackgroundVocabularySheet_();
  var story = { mids: [], subs: [] };
  readTaxonomy_().categories.forEach(function (category) {
    story.mids.push(category.mid);
    story.subs = story.subs.concat(category.subs);
  });
  var objects = readBackgroundObjects_(workName);
  var vocabIssues = vocab.errors.map(function (error) {
    return { sheet: BACKGROUND_CATEGORIES_SHEET_NAME, id: String(error.row) + ' 行目', item: '', value: '',
      problem: error.reason, candidates: [], level: '要確認' };
  });
  return vocabIssues.concat(backgroundCheck({
    vocab: vocab, story: story, links: objects._bg_links, chains: objects._bg_chains,
    stories: objects._bg_stories, scenes: objects._bg_scenes
  }));
}

/** 語彙のシートを読む（シートが無ければ空の語彙）。 @private */
function readBackgroundVocabularySheet_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(BACKGROUND_CATEGORIES_SHEET_NAME);
  var table = sheet ? readSheetTable_(sheet) : { headers: BACKGROUND_CATEGORY_HEADERS, rows: [] };
  return readBackgroundVocabulary(table.headers, table.rows);
}

/** 1 作品分の 4 種類のシートを、見出しの名前をキーにした行にして読む（シートは作らない）。 @private */
function readBackgroundObjects_(workName) {
  var objects = {};
  BACKGROUND_SHEET_KINDS.forEach(function (kind) {
    var sheet = existingWorkSheet_(kind, workName);
    objects[kind] = sheet ? backgroundRowObjects_(kind, readBackgroundSheetRows_(sheet, kind)) : [];
  });
  return objects;
}

// BHG への書き出し先（マイドライブ直下）。BHG は Mac に同期した Drive のファイルとして読む
var BACKGROUND_EXPORT_FOLDER_NAME = '物語構造分析_BHG連携';

/**
 * メニュー: 作業対象の作品の背景史を、BHG への書き出し先に「<作品名>.json」として書く。
 *
 * 同じ名前のファイルがあれば中身を更新する（増やさない）。BHG が取り込みを見送る形なら書かずに理由を示し、
 * 前のファイルを残す（BHG は前に取り込んだ内容を使い続ける）。
 */
function exportBackgroundToBhg() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var title = 'BHG へ書き出す';
  var work = findWork_(getActiveWork());
  if (!work) {
    ui.alert('分析対象が選ばれていません。メニュー「分析対象」→「切り替える」で選んでください。');
    return;
  }
  var objects = readBackgroundObjects_(work.name);
  var live = function (rows) {
    return rows.filter(function (row) { return String(row.deleted).toUpperCase() !== 'TRUE'; });
  };
  if (live(objects._bg_scenes).length === 0) {
    ui.alert(title, '「' + work.name + '」には本編シーンがありません。書き出しは、本編シーンのある作品だけに対応しています。',
      ui.ButtonSet.OK);
    return;
  }
  var vocab = readBackgroundVocabularySheet_();
  // 大カテゴリの正しさは語彙のシートに頼るので、BHG の 31 語と数が合わなければ書き出さない
  var vocabProblems = backgroundVocabularyProblems(vocab, BACKGROUND_MAJOR_COUNT);
  if (vocabProblems.length > 0) {
    ui.alert(title, vocabProblems.join('\n') + '\n\n書き出しませんでした。', ui.ButtonSet.OK);
    return;
  }
  var result = backgroundExportDocument({
    work: work.name, exportedAt: new Date().toISOString(), vocab: vocab,
    scenes: objects._bg_scenes, chains: objects._bg_chains, links: objects._bg_links, stories: objects._bg_stories
  });
  if (!result.doc) {
    ui.alert(title, 'BHG が取り込めない形なので、書き出しませんでした（前に書き出したファイルは残しています）。\n\n' +
      result.errors.slice(0, 15).join('\n') + (result.errors.length > 15 ? '\nほか ' + (result.errors.length - 15) + ' 件' : '') +
      '\n\n「背景史」→「検査する」で一覧を見られます。', ui.ButtonSet.OK);
    return;
  }

  var folder = findRootFolder_(BACKGROUND_EXPORT_FOLDER_NAME) || DriveApp.createFolder(BACKGROUND_EXPORT_FOLDER_NAME);
  var name = work.name + '.json';
  var content = JSON.stringify(result.doc, null, 2);
  var files = folder.getFilesByName(name);
  if (files.hasNext()) files.next().setContent(content);
  else folder.createFile(name, content, 'application/json');

  var doc = result.doc;
  var confirmedCount = function (list) { return list.filter(function (item) { return item.confirmed; }).length; };
  var chainScenes = doc.chains.reduce(function (list, chain) { return list.concat(chain.scenes); }, []);
  var emptySub = doc.scenes.filter(function (scene) { return scene.subcategory === ''; }).length;
  ui.alert(title, '「' + BACKGROUND_EXPORT_FOLDER_NAME + '/' + name + '」に書き出しました。\n\n' +
    '本編シーン ' + doc.scenes.length + '（確認済 ' + confirmedCount(doc.scenes) + '）\n' +
    '連鎖 ' + doc.chains.length + ' / 連鎖のシーン ' + chainScenes.length + '（確認済 ' + confirmedCount(chainScenes) + '）\n' +
    '背景史の物語 ' + doc.background_stories.length +
    (emptySub > 0 ? '\n\n小カテゴリが空の本編シーン: ' + emptySub + '（BHG の物語のパターンに入りません）' : '') +
    (result.warnings.length > 0 ? '\n\n注意:\n' + result.warnings.slice(0, 10).join('\n') : ''),
    ui.ButtonSet.OK);
}

/**
 * メニュー: 背景史を付ける画面を開く（作業対象の作品）。
 */
function openBackgroundEditor() {
  if (stopIfNotMigrated_()) return;
  var work = findWork_(getActiveWork());
  if (!work) {
    SpreadsheetApp.getUi().alert('分析対象が選ばれていません。メニュー「分析対象」→「切り替える」で選んでください。');
    return;
  }
  var html = HtmlService.createTemplateFromFile('bgviewer').evaluate().setWidth(1200).setHeight(800);
  SpreadsheetApp.getUi().showModelessDialog(html, '背景史を付ける（' + work.name + '）');
}

/**
 * 画面を開いたときに 1 度だけ呼ぶ。語彙・本編シーン・連鎖・背景史を渡す（消した行は渡さない）。
 * @return {{work: string, vocab: Object, scenes: Array<Object>, chains: Array<Object>, links: Array<Object>}}
 */
function getBackgroundEditorData() {
  var work = findWork_(getActiveWork());
  if (!work) throw new Error('分析対象が選ばれていません');
  var objects = readBackgroundObjects_(work.name);
  var live = function (rows) {
    return rows.filter(function (row) { return String(row.deleted).toUpperCase() !== 'TRUE'; });
  };
  var text = function (value) { return String(value === undefined || value === null ? '' : value); };
  return {
    work: work.name,
    vocab: readBackgroundVocabularySheet_(),
    scenes: live(objects._bg_scenes).map(function (row) {
      return { no: Number(row['全編シーン']), volume: text(row['巻数']), title: text(row['タイトル']),
        scene: text(row['シーン']), subject: text(row['主語']), mid: text(row['中カテゴリ']), sub: text(row['小カテゴリ']) };
    }).sort(function (a, b) { return a.no - b.no; }),
    chains: live(objects._bg_chains).map(function (row) {
      return { id: text(row['連鎖ID']), subject: text(row['背景史主体']), name: text(row['連鎖名']) };
    }),
    // 画面は値を文字で扱う（シートの真偽や数は、送り返すときに保存の側で直す）
    links: live(objects._bg_links).map(function (row) {
      var copy = {};
      Object.keys(row).forEach(function (key) { copy[key] = text(row[key]); });
      return copy;
    }),
    // AI の費用と精度の状況（読むだけ。記録が読めなくても画面は開く）
    aiStatus: readBackgroundAiStatus_()
  };
}

/**
 * 精度の報告（BACKGROUND_AI_EVAL）を読む。無ければ null。
 * @return {?Object}
 * @throws {SyntaxError} 記録が壊れているとき
 * @private
 */
function readBackgroundAiEvalReport_() {
  var text = PropertiesService.getDocumentProperties().getProperty(BACKGROUND_AI_EVAL_KEY);
  return text ? JSON.parse(text) : null;
}

/**
 * 画面に出す AI の費用と精度の状況。記録が読めないときは、その旨の 1 行にする（画面は開けるように）。
 * @return {Array<string>} 状況の行
 * @private
 */
function readBackgroundAiStatus_() {
  try {
    return backgroundAiStatusLines(readBackgroundAiLedger_(), readBackgroundAiLimits_(), readBackgroundAiEvalReport_(),
      novelCostDay_());
  } catch (e) {
    return ['AI の費用と精度の記録を読めませんでした: ' + e.message];
  }
}

/**
 * 画面の「保存」で 1 度だけ呼ぶ。全件を確かめ、誤りがあれば何も書かずに理由を投げる。
 * @param {string} workName 画面を開いたときの作品名（違えば保存しない）
 * @param {{edits: Array<Object>, newChains: Array<Object>}} payload 編集の一覧（backgroundEditPlan の形）
 * @return {{updated: number, added: number, chains: number}} 書いた数
 */
function saveBackgroundEdits(workName, payload) {
  var work = findWork_(getActiveWork());
  if (!work || work.name !== workName) {
    throw new Error('作業中の作品が、画面を開いたときと違います。開き直してください');
  }
  return withNovelEditLock_(function () {
    // 書く前に、書くシートの見出しを確かめる（列の位置で書くため）
    assertBackgroundHeaders_('_bg_links', work.name);
    assertBackgroundHeaders_('_bg_chains', work.name);
    var objects = readBackgroundObjects_(work.name);
    var linksSheet = backgroundSheetFor_('_bg_links', work.name);
    var plan = backgroundEditPlan({
      work: work.name, vocab: readBackgroundVocabularySheet_(), scenes: objects._bg_scenes,
      chains: objects._bg_chains, links: readBackgroundSheetRows_(linksSheet, '_bg_links'),
      edits: (payload && payload.edits) || [], newChains: (payload && payload.newChains) || [],
      makeId: function () { return 'manual-' + Utilities.getUuid(); }
    });
    if (plan.errors.length > 0) {
      throw new Error('保存しませんでした（シートは変えていません）。\n' + plan.errors.slice(0, 10).join('\n') +
        (plan.errors.length > 10 ? '\nほか ' + (plan.errors.length - 10) + ' 件' : ''));
    }
    var width = BACKGROUND_SHEET_HEADERS._bg_links.length;
    plan.updates.forEach(function (update) {
      linksSheet.getRange(update.index + 2, 1, 1, width).setValues([update.row]);
    });
    appendRowsToBackgroundSheet_('_bg_chains', work.name, plan.chainAppends);
    appendRowsToBackgroundSheet_('_bg_links', work.name, plan.appends);
    return { updated: plan.updates.length, added: plan.appends.length, chains: plan.chainAppends.length };
  });
}

/** 行を末尾に足す（ロックの中で呼ぶ）。 @private */
function appendRowsToBackgroundSheet_(kind, work, rows) {
  if (rows.length === 0) return;
  var sheet = backgroundSheetFor_(kind, work);
  var start = lastBackgroundDataRow_(sheet, kind) + 1;
  ensureDataRows_(sheet, start - 1 + rows.length);
  sheet.getRange(start, 1, rows.length, BACKGROUND_SHEET_HEADERS[kind].length).setValues(rows);
}

/** 行を、見出しの名前をキーにした形にする（値のある行だけ）。 @private */
function backgroundRowObjects_(kind, rows) {
  var headers = BACKGROUND_SHEET_HEADERS[kind];
  return rows.filter(function (row) {
    return row.some(function (value) { return value !== '' && value !== null && value !== undefined; });
  }).map(function (row) {
    var object = {};
    headers.forEach(function (header, i) { object[header] = row[i]; });
    return object;
  });
}

/** シートの見出しとデータ行を読む。 @private */
function readSheetTable_(sheet) {
  var width = sheet.getLastColumn();
  var last = sheet.getLastRow();
  if (width < 1) return { headers: [], rows: [] };
  var headers = sheet.getRange(1, 1, 1, width).getValues()[0].map(function (h) { return String(h || '').trim(); });
  return { headers: headers, rows: last < 2 ? [] : sheet.getRange(2, 1, last - 1, width).getValues() };
}

/** 取り込む行の数の合計。 @private */
function backgroundTotal_(plan) {
  return Object.keys(plan.byWork).reduce(function (sum, work) { return sum + plan.byWork[work].length; }, 0);
}


/**
 * 背景史のシートの見出しが想定の並びでなければ、何も書かずに止める。
 * @throws {Error} 見出しが違うとき
 * @private
 */
function assertBackgroundHeaders_(kind, work) {
  checkBackgroundSheetHeaders_(backgroundSheetFor_(kind, work), kind);
}

/**
 * 見出しを確かめる（ツールは列の位置で読み書きするので、並べ替えたシートでは読み違える）。
 * まだ何も無いシート（見出しもデータも空）は、これから見出しを書くので通す。
 * @private
 */
function checkBackgroundSheetHeaders_(sheet, kind) {
  var width = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, width).getValues()[0];
  var blank = function (value) { return value === '' || value === null || value === undefined; };
  if (headers.every(blank)) {
    var last = sheet.getLastRow();
    var data = last < 2 ? [] : sheet.getRange(2, 1, last - 1, width).getValues();
    if (!data.some(function (row) { return !row.every(blank); })) return;
  }
  var problem = backgroundHeaderProblem(kind, headers);
  if (problem) {
    throw new Error('シート「' + sheet.getName() + '」の' + problem + '。列の並びを元に戻してから、もう一度選んでください（シートは変えていません）');
  }
}

/** シートのデータ行（見出しの下）を読む。 @private */
function readBackgroundSheetRows_(sheet, kind) {
  checkBackgroundSheetHeaders_(sheet, kind);
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, BACKGROUND_SHEET_HEADERS[kind].length).getValues();
}

/** 値のある最後の行の番号（見出しだけなら 1）。ensureDataRows_ の空の行の後ろに足さない。 @private */
function lastBackgroundDataRow_(sheet, kind) {
  var rows = readBackgroundSheetRows_(sheet, kind);
  for (var i = rows.length - 1; i >= 0; i--) {
    if (rows[i].some(function (value) { return value !== '' && value !== null && value !== undefined; })) return i + 2;
  }
  return 1;
}

/** 取り込んだ鍵のうち、消していない行の数。 @private */
function countBackgroundRows_(kind, work, ids) {
  var wanted = {};
  ids.forEach(function (id) { wanted[id] = true; });
  var deleted = BACKGROUND_SHEET_HEADERS[kind].indexOf('deleted');
  return readBackgroundSheetRows_(backgroundSheetFor_(kind, work), kind).filter(function (row) {
    return wanted[backgroundRowKey_(kind, row)] && String(row[deleted]).toUpperCase() !== 'TRUE';
  }).length;
}

/** マイドライブ直下の、名前の合うフォルダ（無ければ null）。 @private */
function findRootFolder_(name) {
  var folders = DriveApp.getRootFolder().getFoldersByName(name);
  return folders.hasNext() ? folders.next() : null;
}

/**
 * スプレッドシートの控えを同じフォルダに作る。
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet 対象
 * @param {string} label 控えの名前に付ける説明
 * @return {{name: string, url: string}} 作った控え
 * @private
 */
function backupSpreadsheet_(spreadsheet, label) {
  var name = spreadsheet.getName() + '（' + label + ' ' +
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm') + '）';
  var copy = DriveApp.getFileById(spreadsheet.getId()).makeCopy(name);
  return { name: name, url: copy.getUrl() };
}
