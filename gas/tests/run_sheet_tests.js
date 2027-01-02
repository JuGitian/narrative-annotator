/**
 * シートを触る関数の結合テスト。
 *
 * 純粋関数のテスト（run_tests.js）では、引数の受け渡しの取り落ちを捕まえ
 * られない。実際に起きた不具合は、いずれも「関数の署名に work を足した
 * のに、内側の呼び出しで渡し忘れた」もので、構文チェックもテストも通り、
 * 画面では「コマ0件・画像なし」としか見えなかった。
 *
 *   getViewerData(work, volume, page) {
 *     readViewerData_(volume, page)   // ← work が落ちて全ての引数がずれる
 *
 * SpreadsheetApp などを最小限のスタブに置き換え、シートに相当するデータを
 * 与えて「取り込んだものが読み出せるか」を通しで確かめる。
 *
 * 実行: node gas/tests/run_sheet_tests.js
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const GAS_DIR = path.join(__dirname, '..');

// 読み込む順は依存関係に合わせる（GAS は全ファイルが同一スコープ）
const GS_FILES = [
  'Columns.gs', 'VolumeListLogic.gs', 'ViewerLogic.gs', 'CompactLogic.gs',
  'MigrateLogic.gs', 'TidyLogic.gs', 'ImageLogic.gs', 'WorkSheetLogic.gs',
  'CharacterLogic.gs',
  'PanelId.gs', 'Scene.gs', 'DedupeLogic.gs', 'Cache.gs', 'Setup.gs',
  'Structure.gs', 'StructureLogic.gs', 'Works.gs', 'SheetIO.gs',
  'Annotate.gs', 'Compact.gs', 'Reset.gs', 'Images.gs', 'Tidy.gs',
  'Quality.gs', 'WorkSheets.gs', 'MigrateWorkSheets.gs', 'Diagnose.gs', 'About.gs',
  'GoldSheetLogic.gs', 'GoldSheet.gs', 'BatchLogic.gs', 'EditLogic.gs', 'Batch.gs', 'Distribute.gs',
  'ApiErrorLogic.gs', 'ApiClient.gs', 'NovelLogic.gs', 'Novel.gs', 'NovelRun.gs', 'NovelCostLogic.gs', 'NovelCost.gs', 'AnnotateCostLogic.gs', 'AnnotateCost.gs', 'AiLogLogic.gs', 'AiLog.gs', 'AiCompareLogic.gs', 'AiCompare.gs', 'BackgroundLogic.gs', 'BackgroundImportLogic.gs', 'BackgroundCheckLogic.gs', 'BackgroundExportLogic.gs', 'BackgroundEditLogic.gs', 'BackgroundAiLogic.gs', 'BackgroundEvalLogic.gs', 'BackgroundCostLogic.gs', 'Background.gs', 'BackgroundAi.gs', 'BgReviewLogic.gs', 'BgReview.gs',
  'PropagationDamageLogic.gs', 'PropagationDamage.gs', 'PropagationRestoreLogic.gs',
  'PropagationRestore.gs', 'ApproverCheckLogic.gs', 'ApproverCheck.gs', 'NovelViewer.gs', 'NovelEditLogic.gs', 'NovelEdit.gs',
  'Code.gs'
];

const WORK = 'ブラックジャックによろしく';
const VOLUME = '1巻';

// ---- シートのスタブ -------------------------------------------------

/**
 * 最小限のシートを作る。getRange().getValues() と行数だけを本物に合わせる。
 */
function makeSheet(name, width, rows) {
  return {
    rows,
    width,
    getName: () => name,
    getLastRow: () => rows.length + 1,
    // 見出し行は rows[-1] に入る。右端に列を足す処理（本文の直し）を確かめられるようにする
    getLastColumn: () => Math.max(width, (rows[-1] || []).length),
    getMaxRows: () => Math.max(rows.length + 1, 1000),
    getMaxColumns: () => width,
    getRange(row, col, numRows, numCols) {
      const sheet = this;
      return {
        getValues() {
          const out = [];
          for (let r = 0; r < (numRows || 1); r++) {
            const sheetRow = sheet.rows[row - 2 + r] || [];
            const line = [];
            for (let c = 0; c < (numCols || 1); c++) {
              line.push(sheetRow[col - 1 + c]);
            }
            out.push(line);
          }
          return out;
        },
        getValue() { return this.getValues()[0][0]; },
        // 書き込みも実際に反映する。何もしないスタブでは書き込み経路を
        // 検証できず、列の取り落ちを見逃す
        setValues(values) {
          values.forEach((line, r) => {
            const index = row - 2 + r;
            if (!sheet.rows[index]) {
              sheet.rows[index] = new Array(sheet.width).fill('');
            }
            line.forEach((value, c) => { sheet.rows[index][col - 1 + c] = value; });
          });
          return this;
        },
        setValue(value) { return this.setValues([[value]]); },
        setBackground() { return this; },
        setFontWeight() { return this; },
        // 題を文字として書く指定（「1-2」が日付に変わるのを防ぐ）。指定した範囲を記録する
        setNumberFormat(format) { (sheet.formats = sheet.formats || []).push({ row, col, numRows, format }); return this; },
        // Google の仕様どおり、チェックボックスを付けたセルの値は false になる
        // （https://developers.google.com/apps-script/reference/spreadsheet/range#insertCheckboxes()）
        insertCheckboxes() {
          if (row < 2) return this;
          this.setValues(Array.from({ length: numRows || 1 }, () => new Array(numCols || 1).fill(false)));
          return this;
        },
        // 入力規則（選択肢）を記録する。正解の入力シートの選択肢を確かめる
        setDataValidation(rule) { (sheet.validations = sheet.validations || []).push({ col, rule }); return this; },
        getA1Notation() {
          let n = col, letters = '';
          while (n > 0) {
            const r = (n - 1) % 26;
            letters = String.fromCharCode(65 + r) + letters;
            n = Math.floor((n - 1) / 26);
          }
          return letters + row;
        },
        clearContent() {
          for (let r = 0; r < (numRows || 1); r++) {
            const line = sheet.rows[row - 2 + r];
            if (!line) continue;
            for (let c = 0; c < (numCols || 1); c++) line[col - 1 + c] = '';
          }
          return this;
        }
      };
    },
    clear() { rows.length = 0; },
    setFrozenRows() {}, setFrozenColumns() {}, hideColumns() {},
    // データの途中への挿入だけを本物に合わせる（末尾の下に空行を足しても、中身は変わらない）
    insertRowsAfter(afterRow, count) {
      if (afterRow - 1 >= rows.length) return;
      rows.splice(afterRow - 1, 0, ...Array.from({ length: count }, () => new Array(width).fill('')));
    },
    insertColumnsAfter() {},
    getConditionalFormatRules: () => [], setConditionalFormatRules() {},
    // 行番号は1始まり。見出し行を除いた配列の位置に直す
    deleteRow(rowNumber) { rows.splice(rowNumber - 2, 1); },
    deleteRows(start, count) { rows.splice(start - 2, count); }
  };
}


/**
 * 見出し行を持つシートを作る。
 *
 * makeSheet は2行目以降だけを配列で持つので、見出しの名前で移行する処理
 * （remapRowsByHeader）を試すには1行目を別枠で返す必要がある。
 */
function makeSheetWithHeaders(name, headers, rows) {
  const sheet = makeSheet(name, headers.length, rows);
  const original = sheet.getRange;
  sheet.getRange = function (r, c, nr, nc) {
    if (r === 1) {
      return {
        getValues: () => [headers.slice(c - 1, c - 1 + (nc || 1))],
        getValue() { return this.getValues()[0][0]; },
        setValues: () => sheet,
        setValue: () => sheet,
        setFontWeight: () => sheet,
        setBackground: () => sheet,
        clearContent: () => sheet,
        insertCheckboxes: () => sheet
      };
    }
    return original.call(sheet, r, c, nr, nc);
  };
  sheet.getLastColumn = () => headers.length;
  return sheet;
}

/** panels の行を作る（1ページ 5コマ）。 */
function panelRows(pages, columnCount, col) {
  const rows = [];
  let koma = 1;
  pages.forEach((page) => {
    for (let i = 1; i <= 5; i++) {
      const row = new Array(columnCount).fill('');
      row[col.VOLUME - 1] = VOLUME;
      row[col.TITLE - 1] = '第1話 研修医の夜';
      row[col.PAGE - 1] = page;
      row[col.KOMA - 1] = koma++;
      row[col.CONF - 1] = 0.95;
      row[col.CHECKED - 1] = false;
      row[col.PANEL_ID - 1] = 'p' + String(page).padStart(3, '0') + '-aaa' + i;
      row[col.ORDER - 1] = i;
      row[col.BBOX_AI - 1] = '0.1,0.1,0.3,0.3';
      row[col.DELETED - 1] = false;
      row[col.WORK - 1] = WORK;
      rows.push(row);
    }
  });
  return rows;
}

/** pages の行を作る（構造読み取りが全ページ分作る状態を模す）。 */
function pageRows(pages, columnCount, col) {
  return pages.map((page) => {
    const row = new Array(columnCount).fill('');
    row[col.PAGE - 1] = page;
    row[col.IMAGE_FILE_ID - 1] = 'img_' + page;
    row[col.WIDTH - 1] = 1697;
    row[col.HEIGHT - 1] = 2400;
    row[col.COVERAGE - 1] = 0.8;
    row[col.PANEL_COUNT - 1] = 5;
    row[col.IS_SPREAD - 1] = false;
    row[col.VOLUME - 1] = VOLUME;
    row[col.WORK - 1] = WORK;
    return row;
  });
}

/**
 * スタブを組んだ実行環境を作る。
 * @param {{panelPages: number[], allPages: number[]}} shape データの形
 * @return {Object} vm のコンテキスト
 */
function makeContext(shape) {
  const props = {};
  const propertyStore = {
    getProperty: (key) => (key in props ? props[key] : null),
    setProperty: (key, value) => { props[key] = String(value); },
    deleteProperty: (key) => { delete props[key]; },
    getKeys: () => Object.keys(props)
  };
  const cacheStore = {};
  const sheets = {};
  // 表示した警告を記録する（止めたかどうか・何を案内したかを確かめる）
  const alerts = [];
  // 右下に出した通知（本文と題）
  const toasts = [];
  const menus = [];
  // 表示したダイアログ（題と中身）
  const dialogs = [];
  // サブメニューも含め、作ったメニューをすべて記録する
  const allMenus = [];
  // ui.prompt に返す答え（テストが積む）。尋ねた文も記録する
  const promptAnswers = [];
  // ui.alert のボタンの答え（テストが積む。無ければ OK）
  const alertAnswers = [];
  const prompts = [];

  const driveFiles = {};

  // シートの列数は種類ごとに違う。定数を読んだあとで本物に差し替える
  let widthForName = () => 12;

  const sandbox = {
    console,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: (name) => sheets[name] || null,
        getName: () => 'NarrativeAnnotator',
        getId: () => 'spreadsheet-1',
        getSheets: () => Object.keys(sheets).map((name) => sheets[name]),
        // 種類ごとに列数が違うので、名前から決める
        insertSheet: (name) => (sheets[name] = makeSheet(name, widthForName(name), [])),
        deleteSheet: (sheet) => { delete sheets[sheet.getName()]; },
        toast: (...args) => { toasts.push(args.join('\n')); }
      }),
      newDataValidation: () => {
        const rule = { values: null };
        const builder = {
          requireValueInList: (values) => { rule.values = Array.from(values); return builder; },
          requireCheckbox: () => { rule.checkbox = true; return builder; },
          setAllowInvalid: () => builder,
          build: () => rule
        };
        return builder;
      },
      newConditionalFormatRule: () => {
        const builder = {
          whenFormulaSatisfied: () => builder,
          setBackground: () => builder,
          setRanges: () => builder,
          build: () => ({ getBooleanCondition: () => null })
        };
        return builder;
      },
      getUi: () => ({
        alert: (...args) => {
          alerts.push(args.join('\n'));
          // 答えに関数を置くと、画面を開いている間に起きることを試せる（関数の返り値が答え）
          const answer = alertAnswers.length > 0 ? alertAnswers.shift() : 'OK';
          return typeof answer === 'function' ? answer() : answer;
        },
        prompt: (...args) => {
          prompts.push(args.join('\n'));
          const answer = promptAnswers.length > 0 ? promptAnswers.shift() : null;
          return {
            getSelectedButton: () => (answer === null ? 'CANCEL' : 'OK'),
            getResponseText: () => (answer === null ? '' : answer)
          };
        },
        // メニューの項目を記録する（onOpen が何を出すかを確かめる）
        createMenu: (title) => {
          const menu = { title, items: [] };
          allMenus.push(menu);
          const builder = {
            addItem: (label, handler) => { menu.items.push({ label, handler }); return builder; },
            addSeparator: () => { menu.items.push({ separator: true }); return builder; },
            addSubMenu: (sub) => { menu.items.push({ submenu: sub.__menu.title }); return builder; },
            addToUi: () => { menus.push(menu); },
            __menu: menu
          };
          return builder;
        },
        showModalDialog: (output, title) => { dialogs.push({ title, html: output.getContent() }); },
        showModelessDialog: (output, title) => { dialogs.push({ title, html: output.getContent(), modeless: true }); },
        ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO', YES_NO_CANCEL: 'YES_NO_CANCEL' },
        Button: { OK: 'OK', CANCEL: 'CANCEL', YES: 'YES', NO: 'NO' }
      })
    },
    HtmlService: {
      createHtmlOutput: (html) => {
        const output = { getContent: () => html, setWidth: () => output, setHeight: () => output };
        return output;
      },
      // テンプレートは中身を読まず、ファイルの名前を中身として返す（どの画面を開いたかを見る）
      createTemplateFromFile: (name) => ({
        evaluate: () => {
          const output = { getContent: () => 'template:' + name, setWidth: () => output, setHeight: () => output };
          return output;
        }
      })
    },
    PropertiesService: {
      getScriptProperties: () => propertyStore,
      getUserProperties: () => propertyStore,
      getDocumentProperties: () => propertyStore
    },
    CacheService: {
      getDocumentCache: () => ({
        get: (key) => (key in cacheStore ? cacheStore[key] : null),
        put: (key, value) => { cacheStore[key] = value; },
        remove: (key) => { delete cacheStore[key]; },
        removeAll: (keys) => keys.forEach((k) => delete cacheStore[k])
      }),
      getScriptCache: () => null
    },
    DriveApp: {
      // フォルダは1つだけ。名前で引けるファイル（費用の記録）を driveFiles に持つ
      getFolderById: () => ({
        getId: () => 'x',
        getFilesByName: (name) => {
          let rest = name in driveFiles;
          return {
            hasNext: () => rest,
            next: () => {
              rest = false;
              return {
                getBlob: () => ({ getDataAsString: () => driveFiles[name] }),
                setContent: (content) => { driveFiles[name] = content; }
              };
            }
          };
        },
        createFile: (name, content) => { driveFiles[name] = content; }
      }),
      getFileById: () => ({
        getBlob: () => ({ getContentType: () => 'image/jpeg', getBytes: () => [] })
      }),
      createFolder: () => ({ getId: () => 'root' })
    },
    Utilities: {
      base64Encode: () => '', base64Decode: () => [], formatDate: () => '',
      newBlob: (bytes, type, name) => ({ name, type, content: '' })
    },
    LockService: { getDocumentLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo' },
    MimeType: { PDF: 'application/pdf' },
    // 再開の予約。初めは無い。予約すると __triggers に入る（中身を見るテストは、それぞれで差し替えてもよい）
    ScriptApp: {
      getProjectTriggers: () => sandbox.__triggers.slice(),
      deleteTrigger: (trigger) => { sandbox.__triggers.splice(sandbox.__triggers.indexOf(trigger), 1); },
      newTrigger: (name) => {
        const builder = {
          timeBased: () => builder,
          after: (ms) => { builder.ms = ms; return builder; },
          create: () => { sandbox.__triggers.push({ getHandlerFunction: () => name, ms: builder.ms }); }
        };
        return builder;
      }
    },
    __triggers: []
  };

  const context = vm.createContext(sandbox);
  GS_FILES.forEach((file) => {
    vm.runInContext(
      fs.readFileSync(path.join(GAS_DIR, file), 'utf8'), context, { filename: file }
    );
  });

  const panelsCol = vm.runInContext('PANELS_COL', context);
  const panelsCount = vm.runInContext('PANELS_COLUMN_COUNT', context);
  const pagesCol = vm.runInContext('PAGES_COL', context);
  const pagesCount = vm.runInContext('PAGES_COLUMN_COUNT', context);

  const chaptersCount = vm.runInContext('CHAPTERS_HEADERS.length', context);
  const charactersCount = vm.runInContext('CHARACTERS_HEADERS.length', context);
  const worksCount = vm.runInContext('WORKS_HEADERS.length', context);
  const worksCol = vm.runInContext('WORKS_COL', context);

  widthForName = (name) => {
    if (name.indexOf('panels_') === 0) return panelsCount;
    if (name.indexOf('pages_') === 0) return pagesCount;
    if (name.indexOf('chapters_') === 0) return chaptersCount;
    if (name.indexOf('_characters_') === 0) return charactersCount;
    if (name.indexOf('paragraphs_') === 0) return vm.runInContext('PARAGRAPHS_HEADERS.length', context);
    return 12;
  };

  // works は共通。シート接尾辞まで含めて、実際の運用と同じ形にする
  const worksRow = new Array(worksCount).fill('');
  worksRow[worksCol.NAME - 1] = WORK;
  worksRow[worksCol.ADDED_AT - 1] = '2026-09-20';
  worksRow[worksCol.SUFFIX - 1] = WORK;
  worksRow[worksCol.SOURCE_FOLDER - 1] = 'src';
  worksRow[worksCol.PAGES_FOLDER - 1] = 'pages';
  sheets.works = makeSheet('works', worksCount, [worksRow]);

  // 作品固有のシートは作品ごとの名前で持つ（WorkSheets.gs）
  const named = (kind) => kind + '_' + WORK;
  sheets[named('panels')] = makeSheet(
    named('panels'), panelsCount, panelRows(shape.panelPages, panelsCount, panelsCol)
  );
  sheets[named('pages')] = makeSheet(
    named('pages'), pagesCount, pageRows(shape.allPages, pagesCount, pagesCol)
  );
  sheets[named('chapters')] = makeSheet(named('chapters'), chaptersCount, []);
  sheets[named('_characters')] =
    makeSheet(named('_characters'), charactersCount, []);

  context.__sheets = sheets;
  context.__alerts = alerts;
  context.__toasts = toasts;
  context.__menus = menus;
  context.__dialogs = dialogs;
  context.__allMenus = allMenus;
  context.__promptAnswers = promptAnswers;
  context.__alertAnswers = alertAnswers;
  context.__driveFiles = driveFiles;
  context.__prompts = prompts;
  context.__sheet = (kind) => sheets[named(kind)];
  context.__makeSheet = makeSheet;
  return context;
}

// ---- テストの実行部 -------------------------------------------------

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function range(from, to) {
  const out = [];
  for (let n = from; n <= to; n++) out.push(n);
  return out;
}

/** 実データの形: pages は全209ページ、panels は p.4〜p.208。 */
function defaultContext() {
  return makeContext({ panelPages: range(4, 208), allPages: range(1, 209) });
}

test('ビューワー: コマのあるページだけが一覧に出る', () => {
  const context = defaultContext();
  const bootstrap = vm.runInContext('getViewerBootstrap(null)', context);
  assert.strictEqual(bootstrap.work, WORK);
  assert.strictEqual(bootstrap.pages.length, 205);
  assert.strictEqual(bootstrap.pages[0].page, 4);
});

test('ビューワー: 一覧の先頭ページからコマと画像が読める', () => {
  // 署名に work を足したのに内側へ渡し忘れると、ここが 0件・画像なしになる
  const context = defaultContext();
  const bootstrap = vm.runInContext('getViewerBootstrap(null)', context);
  const first = bootstrap.pages[0];
  const data = vm.runInContext(
    'getViewerData(' + JSON.stringify(first.work) + ', ' +
    JSON.stringify(first.volume) + ', ' + first.page + ')', context
  );
  assert.strictEqual(data.panels.length, 5);
  assert.strictEqual(data.imageFileId, 'img_4');
});

test('ビューワー: 一覧の全ページでコマが読める', () => {
  const context = defaultContext();
  const bootstrap = vm.runInContext('getViewerBootstrap(null)', context);
  const empty = bootstrap.pages.filter((entry) => {
    const data = vm.runInContext(
      'getViewerData(' + JSON.stringify(entry.work) + ', ' +
      JSON.stringify(entry.volume) + ', ' + entry.page + ')', context
    );
    return data.panels.length === 0;
  });
  // vm をまたぐと配列の prototype が違うので、件数で比べる
  assert.strictEqual(
    empty.length, 0,
    'コマが読めないページがある: ' + empty.map(function (e) { return e.page; }).join(',')
  );
});

test('ビューワー: キャッシュを通しても同じ結果になる', () => {
  const context = defaultContext();
  const call = 'getViewerData(' + JSON.stringify(WORK) + ', ' +
    JSON.stringify(VOLUME) + ', 4)';
  const first = vm.runInContext(call, context);
  const second = vm.runInContext(call, context);   // 2回目はキャッシュから
  assert.strictEqual(second.panels.length, first.panels.length);
  assert.strictEqual(second.imageFileId, first.imageFileId);
});

test('ビューワー: 画像の data URI が取れる', () => {
  const context = defaultContext();
  const uri = vm.runInContext(
    'getPageImage(' + JSON.stringify(WORK) + ', ' + JSON.stringify(VOLUME) + ', 4)',
    context
  );
  assert.ok(uri !== null, 'getPageImage が null を返した（引数の取り落ち）');
});

test('ビューワー: コマの無いページは一覧に出ない', () => {
  const context = defaultContext();
  const bootstrap = vm.runInContext('getViewerBootstrap(null)', context);
  const pages = bootstrap.pages.map((entry) => entry.page);
  assert.ok(pages.indexOf(1) < 0, '表紙（p.1）が一覧に出ている');
  assert.ok(pages.indexOf(209) < 0, '奥付（p.209）が一覧に出ている');
});

test('ビューワー: 巻の列が空の古いデータでも読める', () => {
  const context = makeContext({ panelPages: range(4, 6), allPages: range(1, 10) });
  const pagesCol = vm.runInContext('PAGES_COL', context);
  // pages 側の巻と作品を空にする（列を足す前のデータ）
  context.__sheet('pages').rows.forEach((row) => {
    row[pagesCol.VOLUME - 1] = '';
    row[pagesCol.WORK - 1] = '';
  });
  const bootstrap = vm.runInContext('getViewerBootstrap(null)', context);
  assert.strictEqual(bootstrap.pages.length, 3);
  const first = bootstrap.pages[0];
  const data = vm.runInContext(
    'getViewerData(' + JSON.stringify(first.work) + ', ' +
    JSON.stringify(first.volume) + ', ' + first.page + ')', context
  );
  assert.strictEqual(data.panels.length, 5);
});


test('注釈の書き込み: 登場人物と感情の4列が入る', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const rows = [{
    panel_id: 'p004-aaa1', scene: 1,
    subject: '斉藤', mid_category: '到来', sub_category: '初出', object: '',
    reason: '初登場', confidence: 0.9, category_status: 'OK',
    scene_characters: '斉藤,患者1',
    panel_characters: '斉藤',
    scene_emotions: '斉藤:気配り:患者1',
    panel_emotions: '斉藤:喜ぶ'
  }];
  vm.runInContext(
    'writeAnnotations(' + JSON.stringify(rows) + ')', context
  );
  const written = context.__sheet('panels').rows.filter(
    (r) => r[col.PANEL_ID - 1] === 'p004-aaa1'
  )[0];
  assert.strictEqual(written[col.SCENE_CHARS - 1], '斉藤,患者1');
  assert.strictEqual(written[col.PANEL_CHARS - 1], '斉藤');
  assert.strictEqual(written[col.SCENE_EMOTION - 1], '斉藤:気配り:患者1');
  assert.strictEqual(written[col.PANEL_EMOTION - 1], '斉藤:喜ぶ');
});

test('注釈の書き込み: 人が入力済みの登場人物・感情は上書きしない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const target = context.__sheet('panels').rows.filter(
    (r) => r[col.PANEL_ID - 1] === 'p004-aaa1'
  )[0];
  target[col.SCENE_CHARS - 1] = '人が入れた値';
  target[col.PANEL_EMOTION - 1] = '斉藤:怒る:院長';

  vm.runInContext('writeAnnotations(' + JSON.stringify([{
    panel_id: 'p004-aaa1', scene: 1, subject: '', mid_category: '',
    sub_category: '', object: '', reason: '', confidence: 0.5,
    category_status: 'OK',
    scene_characters: 'AIの値', panel_characters: 'AIの値',
    scene_emotions: 'AIの値', panel_emotions: 'AIの値'
  }]) + ')', context);

  assert.strictEqual(target[col.SCENE_CHARS - 1], '人が入れた値');
  assert.strictEqual(target[col.PANEL_EMOTION - 1], '斉藤:怒る:院長');
  // 空欄だった列には AI の値が入る
  assert.strictEqual(target[col.PANEL_CHARS - 1], 'AIの値');
});

test('感情の語彙: _emotions シートから代表語彙と類義語彙を読む', () => {
  const context = defaultContext();
  context.__sheets._emotions = makeSheet('_emotions', 2, [
    ['気配り', '気配り,気遣い,心配り'],
    ['喜ぶ', '喜ぶ,うれしい'],
    ['', '']
  ]);
  const result = vm.runInContext('readEmotions_()', context);
  assert.strictEqual(result.emotions.length, 2);
  assert.strictEqual(result.emotions[0].representative, '気配り');
  assert.deepStrictEqual(
    Array.from(result.emotions[0].synonyms), ['気配り', '気遣い', '心配り']
  );
});

test('感情の語彙: シートが無ければ空で返す（感情を書かない）', () => {
  const context = defaultContext();
  const result = vm.runInContext('readEmotions_()', context);
  assert.strictEqual(result.emotions.length, 0);
});


// ---- 列の並べ替え（Setup.gs / 既存データの移行） ----

/** 並べ替え前（22列）の見出しと行を持つコマのシートを作る。 */
function legacyContext() {
  const context = defaultContext();
  const oldHeaders = [
    '巻数', 'タイトル', 'シーン', 'ページ', 'コマ', '主語', '中カテゴリ',
    '小カテゴリ', '目的語', '備考', 'conf', '確認済', 'panel_id', 'order',
    'bbox_ai', 'bbox_final', 'deleted', '作品',
    'シーンの登場人物', 'コマの登場人物', 'シーンの感情', 'コマの感情'
  ];
  const row = [
    '1巻', '第1話', 3, 4, 12, '斉藤', '到来', '初出', '', '人が書いたメモ',
    0.95, true, 'p004-aaa1', 2, '0.1,0.1,0.3,0.3', '', false, 'ブラよろ',
    '斉藤,患者1', '斉藤', '斉藤:気配り:患者1', '斉藤:喜ぶ'
  ];
  const name = 'panels_' + WORK;
  context.__sheets[name] = makeSheetWithHeaders(name, oldHeaders, [row]);
  return context;
}

test('列移行: 既存の行が新しい列順へ正しく移る', () => {
  const context = legacyContext();
  vm.runInContext("setupPanelsSheet_(panelsSheetFor_(null))", context);
  const col = vm.runInContext('PANELS_COL', context);
  const row = context.__sheet('panels').rows[0];

  assert.strictEqual(row[col.VOLUME - 1], '1巻');
  assert.strictEqual(row[col.NOTE - 1], '人が書いたメモ');
  assert.strictEqual(row[col.PANEL_ID - 1], 'p004-aaa1');
  assert.strictEqual(row[col.BBOX_AI - 1], '0.1,0.1,0.3,0.3');
  assert.strictEqual(row[col.WORK - 1], 'ブラよろ');
  assert.strictEqual(row[col.SCENE_EMOTION - 1], '斉藤:気配り:患者1');
});

test('列移行: 新しい「あらすじ」列は空で入る', () => {
  const context = legacyContext();
  vm.runInContext("setupPanelsSheet_(panelsSheetFor_(null))", context);
  const col = vm.runInContext('PANELS_COL', context);
  assert.strictEqual(context.__sheet('panels').rows[0][col.SYNOPSIS - 1], '');
});

test('列移行: 確認済の true が保たれる', () => {
  const context = legacyContext();
  vm.runInContext("setupPanelsSheet_(panelsSheetFor_(null))", context);
  const col = vm.runInContext('PANELS_COL', context);
  assert.strictEqual(context.__sheet('panels').rows[0][col.CHECKED - 1], true);
});

test('列移行: 既に新しい並びなら何も変えない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const before = context.__sheet('panels').rows[0].slice();
  vm.runInContext("setupPanelsSheet_(panelsSheetFor_(null))", context);
  assert.strictEqual(
    context.__sheet('panels').rows[0][col.PANEL_ID - 1], before[col.PANEL_ID - 1]
  );
});


test('注釈の書き込み: あらすじ（シーンの要約）が入る', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  vm.runInContext('writeAnnotations(' + JSON.stringify([{
    panel_id: 'p004-aaa1', scene: 1, subject: '斉藤',
    mid_category: '到来', sub_category: '初出', object: '',
    summary: '斉藤が救急外来に呼ばれる',
    reason: '', confidence: 0.9, category_status: 'OK',
    scene_characters: '', panel_characters: '',
    scene_emotions: '', panel_emotions: ''
  }]) + ')', context);
  const row = context.__sheet('panels').rows.filter(
    (r) => r[col.PANEL_ID - 1] === 'p004-aaa1'
  )[0];
  assert.strictEqual(row[col.SYNOPSIS - 1], '斉藤が救急外来に呼ばれる');
});

test('注釈の書き込み: 備考には何も書かない（所見の記録は廃止）', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  vm.runInContext('writeAnnotations(' + JSON.stringify([{
    panel_id: 'p004-aaa1', scene: 1, subject: '斉藤',
    mid_category: '到来', sub_category: '初出', object: '',
    summary: '要約', reason: '理由', confidence: 0.3,
    category_status: '要確認',
    scene_characters: '', panel_characters: '',
    scene_emotions: '', panel_emotions: ''
  }]) + ')', context);
  const row = context.__sheet('panels').rows.filter(
    (r) => r[col.PANEL_ID - 1] === 'p004-aaa1'
  )[0];
  assert.strictEqual(row[col.NOTE - 1], '');
});

// ---- 「データを整える」 --------------------------------------------

/** シートの行を、閉包が握っている配列のまま入れ替える。 */
function replaceRows(sheet, rows) {
  sheet.rows.splice(0, sheet.rows.length);
  rows.forEach((row) => sheet.rows.push(row));
}

/** panels の1行を作る。 */
function makePanelRow(context, page, koma, panelId) {
  const col = vm.runInContext('PANELS_COL', context);
  const width = vm.runInContext('PANELS_COLUMN_COUNT', context);
  const row = new Array(width).fill('');
  row[col.VOLUME - 1] = VOLUME;
  row[col.PAGE - 1] = page;
  row[col.KOMA - 1] = koma;
  row[col.PANEL_ID - 1] = panelId;
  row[col.ORDER - 1] = koma;
  row[col.BBOX_AI - 1] = '0.1,0.1,0.3,0.3';
  row[col.CHECKED - 1] = false;
  row[col.DELETED - 1] = false;
  row[col.WORK - 1] = WORK;
  return row;
}

// ---- 背景史の AI の下書きを確かめる画面（BgReview.gs） ----

const BG_REVIEW_HEADERS = ['話', 'シーン', '開始ページ', '終了ページ', '要約', '背景史', '主体', '連鎖名',
  '根拠', '確信度', '理由', '人の判定', '人の備考', '確認済', '作品', '作中の出来事'];

/** 確認の画面の対象のタブを足した文脈。name はスプレッドシートの名前。 */
function bgReviewContext(name) {
  const context = defaultContext();
  const rows = [
    ['第1話', 1, 4, 4, '要約一', '有り', '甲', '甲の過去', '4-1（p004-aaa1）', 0.9, '理由一', '', '', false, WORK, ''],
    ['第1話', 2, 5, 5, '要約二', '有り', '乙', '乙の過去', '5-2', 0.3, '理由二', '', '', false, WORK, ''],
    ['第1話', 3, 6, 6, '要約三', '無し', '', '', '', '', '', '違う', '', true, WORK, ''],
    ['第1話', 4, 7, 7, '要約四', '有り', '丙', '丙の過去', '', 0.5, '理由四', '', '人のメモ', false, WORK, '']
  ];
  rows[-1] = BG_REVIEW_HEADERS.slice();
  const tab = context.__makeSheet('_bg_poc_claude_' + WORK, BG_REVIEW_HEADERS.length, rows);
  context.__sheets[tab.getName()] = tab;
  const original = context.SpreadsheetApp.getActiveSpreadsheet;
  context.SpreadsheetApp.getActiveSpreadsheet = () => Object.assign(original(), { getName: () => name });
  return { context, tab };
}

const bgCol = (name) => BG_REVIEW_HEADERS.indexOf(name);
const bgKey = (context, row) => vm.runInContext(`bgReviewRowKey(${JSON.stringify(
  { 話: row[0], シーン: row[1], 主体: row[6], 連鎖名: row[7] })})`, context);

test('確認の画面: 行を確信度の低い順に返し、根拠のコマの枠と画面が書いた印を添える', () => {
  const { context } = bgReviewContext('【控え】分析');
  const data = vm.runInContext(`getBgReviewData('_bg_poc_claude_${WORK}')`, context);
  assert.strictEqual(data.writable, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(data.order)), [1, 3, 0, 2]);
  assert.strictEqual(data.rows[0].fields['要約'], '要約一');
  assert.strictEqual(data.rows[0].evidence[0].panelId, 'p004-aaa1');
  assert.strictEqual(data.rows[0].evidence[0].bbox, '0.1,0.1,0.3,0.3', 'コマのシートの枠（bbox_final が空なら bbox_ai）');
  assert.strictEqual(data.rows[0].volume, VOLUME, '画像を読むための巻を、根拠のコマから決める');
  assert.strictEqual(data.rows[2].owned, false, 'シートに直接書いた判定は画面のものではない');
});

test('確認の画面: 空の行には書き、直接書いた値と承認者の備考のある行は止めて知らせる', () => {
  const { context, tab } = bgReviewContext('【控え】分析');
  const edits = tab.rows.map((row) => ({ key: bgKey(context, row), judge: '正しい', note: '', checked: true }));
  const result = vm.runInContext(`saveBgReview('_bg_poc_claude_${WORK}', ${JSON.stringify(edits)})`, context);
  assert.strictEqual(result.written, 2);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result.skipped.map((s) => s.reason))),
    ['シートに直接書いた値がある', '備考に承認者の文がある']);
  assert.strictEqual(tab.rows[0][bgCol('人の判定')], '正しい');
  assert.strictEqual(tab.rows[0][bgCol('確認済')], true);
  assert.strictEqual(tab.rows[2][bgCol('人の判定')], '違う', '直接書いた値は上書きしない');
  assert.strictEqual(tab.rows[3][bgCol('人の備考')], '人のメモ');
  assert.strictEqual(tab.rows[0][bgCol('理由')], '理由一', 'AI の答えの列は変えない');
});

test('確認の画面: 画面で書いた値は、後で変更も取り消しもできる', () => {
  const { context, tab } = bgReviewContext('【控え】分析');
  const key = bgKey(context, tab.rows[1]);
  const save = (edit) => vm.runInContext(`saveBgReview('_bg_poc_claude_${WORK}', ${JSON.stringify([edit])})`, context);
  save({ key, judge: '正しい', note: '直す: 物語内容大 = 甲', checked: true });
  assert.strictEqual(tab.rows[1][bgCol('人の備考')], '直す: 物語内容大 = 甲');
  assert.strictEqual(save({ key, judge: '違う', note: '', checked: true }).written, 1, '押し間違いを直せる');
  assert.strictEqual(tab.rows[1][bgCol('人の判定')], '違う');
  assert.strictEqual(save({ key, judge: '', note: '', checked: false }).written, 1, '取り消せる');
  assert.deepStrictEqual([tab.rows[1][bgCol('人の判定')], tab.rows[1][bgCol('確認済')]], ['', false]);
  tab.rows[1][bgCol('人の判定')] = '見落とし';   // 承認者がシートに直接書いた
  assert.strictEqual(save({ key, judge: '正しい', note: '', checked: true }).written, 0);
  assert.strictEqual(tab.rows[1][bgCol('人の判定')], '見落とし');
});

test('確認の画面: 控えでないスプレッドシートには書かない', () => {
  const { context, tab } = bgReviewContext('NarrativeAnnotator');
  const edits = [{ key: bgKey(context, tab.rows[0]), judge: '正しい', note: '', checked: true }];
  assert.strictEqual(vm.runInContext(`getBgReviewData('_bg_poc_claude_${WORK}')`, context).writable, false);
  assert.throws(() => vm.runInContext(`saveBgReview('_bg_poc_claude_${WORK}', ${JSON.stringify(edits)})`, context),
    /控え/);
  assert.strictEqual(tab.rows[0][bgCol('人の判定')], '');
});

test('確認の画面: 対象でないタブは読まない', () => {
  const { context } = bgReviewContext('【控え】分析');
  assert.throws(() => vm.runInContext(`getBgReviewData('panels_${WORK}')`, context), /確かめるタブ/);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(vm.runInContext('listBgReviewTabs()', context))),
    ['_bg_poc_claude_' + WORK]);
});

test('確認の画面: メニューの「背景史」にあり、開くと画面を出す', () => {
  const { context } = bgReviewContext('【控え】分析');
  topMenuItems(context);
  assert.ok(context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'openBgReview'));
  vm.runInContext('openBgReview()', context);
  assert.ok(context.__dialogs.some((d) => /AI の下書きを確かめる/.test(d.title)));
});

test('確認の画面: 控えでないスプレッドシート（頒布用など）では、メニューに出さない', () => {
  const { context } = bgReviewContext('NarrativeAnnotator');
  topMenuItems(context);
  assert.ok(!context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'openBgReview'));
});

test('確認の画面: 画面に埋め込む関数は、それだけで動く', () => {
  const { context } = bgReviewContext('【控え】分析');
  const screen = vm.createContext({});
  vm.runInContext(vm.runInContext('bgReviewClientSource_()', context), screen);
  assert.strictEqual(vm.runInContext("bgJudgeForButton('違う', false)", screen), '見落とし');
  assert.strictEqual(vm.runInContext("bgReviewTabKind('_bg_poc_作品A')", screen), 'poc');
  assert.strictEqual(vm.runInContext("isBgFixNote(formatBgFixNote([{ field: '機能大', value: '丙' }]))", screen), true);
});

// ---- JUL-659 の B3: 確認の間の作品の切り替え・処理の開始・ロック ----

const tidyDuplicateContext = () => {
  const context = defaultContext();
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'), makePanelRow(context, 5, 2, 'p005-a'), makePanelRow(context, 4, 3, 'p004-dup')]);
  return context;
};
const tidyIds = (context) => context.__sheet('panels').rows.map((r) => r[vm.runInContext('PANELS_COL', context).PANEL_ID - 1]);

test('整える: 確認の間に作業対象の作品が切り替わったら、整えずに止める', () => {
  const context = tidyDuplicateContext();
  context.__alertAnswers.push(() => {
    vm.runInContext("getActiveWork = function () { return '別の作品'; };", context);
    return 'OK';
  });
  vm.runInContext('tidyData()', context);
  assert.deepStrictEqual(tidyIds(context), ['p004-a', 'p005-a', 'p004-dup']);
  assert.match(lastAlert(context), /作品/);
});

test('整える: 確認の間に AI分析などが始まったら、整えずに止める', () => {
  const context = tidyDuplicateContext();
  context.__alertAnswers.push(() => {
    vm.runInContext('currentNovelRun_ = function () { return { work: "x" }; };', context);
    return 'OK';
  });
  vm.runInContext('tidyData()', context);
  assert.deepStrictEqual(tidyIds(context), ['p004-a', 'p005-a', 'p004-dup']);
  assert.match(lastAlert(context), /途中/);
});

test('整える: 読み直しから書き戻しまでを、保存と同じロックの中で行う', () => {
  const context = tidyDuplicateContext();
  context.__alertAnswers.push('OK');
  vm.runInContext(`__inLock = false; __surveyOutside = 0; __origLock = withNovelEditLock_;
    withNovelEditLock_ = function (fn) { __inLock = true; try { return fn(); } finally { __inLock = false; } };
    __origApply = applyTidy_;
    applyTidy_ = function (plan) { if (!__inLock) __surveyOutside += 1; return __origApply(plan); };`, context);
  vm.runInContext('tidyData()', context);
  assert.strictEqual(vm.runInContext('__surveyOutside', context), 0);
  assert.deepStrictEqual(tidyIds(context), ['p004-a', 'p005-a']);
});

test('整える: 確認済のコマは、整えた後も確認済のまま（チェックボックスを付け直しても値を消さない）', () => {
  const context = tidyDuplicateContext();
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheet('panels').rows[0][col.CHECKED - 1] = true;
  context.__alertAnswers.push('OK');
  vm.runInContext('tidyData()', context);
  const kept = context.__sheet('panels').rows.find((r) => r[col.PANEL_ID - 1] === 'p004-a');
  assert.strictEqual(kept[col.CHECKED - 1], true);
});

test('チェックボックスを付ける: 値を変えずに入力規則だけを付ける（途中で失敗しても値を消さない）', () => {
  const context = defaultContext();
  const cells = [[true], [false], ['']];
  const range = {
    getValues: () => cells.map((r) => r.slice()),
    insertCheckboxes: () => { cells.forEach((r) => { r[0] = false; }); return range; },
    setValues: () => { throw new Error('書けません'); },
    setDataValidation: (rule) => { range.rule = rule; return range; }
  };
  context.__range = range;
  try { vm.runInContext('insertCheckboxesKeepingValues_(__range)', context); } catch (e) { /* 失敗しても値は残る */ }
  assert.deepStrictEqual(cells, [[true], [false], ['']], '値を変えない');
  assert.ok(range.rule && range.rule.checkbox, 'チェックボックスの入力規則を付ける');
});

test('整える: 二重に取り込まれたまとまりを消し、最初の分を残す', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    makePanelRow(context, 5, 2, 'p005-a'),
    // 再試行で page 4 がもう一度書かれた分
    makePanelRow(context, 4, 3, 'p004-dup')
  ]);

  vm.runInContext('tidyData()', context);

  const ids = context.__sheet('panels').rows.map((r) => r[col.PANEL_ID - 1]);
  assert.deepStrictEqual(ids, ['p004-a', 'p005-a']);
});

test('整える: 隣り合う二重取込の 2 行目を論理削除し、行は残してコマ番号を振らない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const twin = makePanelRow(context, 4, 2, 'p004-a2');
  const noted = makePanelRow(context, 5, 4, 'p005-a2');
  noted[col.NOTE - 1] = '人のメモ';
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    Object.assign(twin, { [col.ORDER - 1]: 1 }),   // 同じコマがもう一度
    makePanelRow(context, 5, 3, 'p005-a'),
    Object.assign(noted, { [col.ORDER - 1]: 3 })   // 人が書いた行は外さない
  ]);

  vm.runInContext('tidyData()', context);

  const rows = context.__sheet('panels').rows;
  assert.deepStrictEqual(rows.map((r) => r[col.PANEL_ID - 1]), ['p004-a', 'p004-a2', 'p005-a', 'p005-a2']);
  assert.deepStrictEqual(rows.map((r) => r[col.DELETED - 1]), [false, true, false, false]);
  assert.deepStrictEqual(rows.map((r) => r[col.KOMA - 1]), [1, '', 2, 3], '論理削除した行には番号を振らない');
});

test('整える: 空行を詰める', () => {
  const context = defaultContext();
  const width = vm.runInContext('PANELS_COLUMN_COUNT', context);
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    new Array(width).fill(''),
    makePanelRow(context, 5, 2, 'p005-a')
  ]);

  vm.runInContext('tidyData()', context);

  assert.strictEqual(context.__sheet('panels').rows.length, 2);
});

test('整える: コマ番号を巻の中でページ順に振り直す', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  // 後から検出した巻頭ページが、取り込み順の大きな番号を持っている状態
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 70, 637, 'p070-a'),
    makePanelRow(context, 4, 638, 'p004-a')
  ]);

  vm.runInContext('tidyData()', context);

  const rows = context.__sheet('panels').rows;
  assert.deepStrictEqual(
    rows.map((r) => [r[col.PAGE - 1], r[col.KOMA - 1]]),
    [[4, 1], [70, 2]]
  );
});

test('整える: 乱れが無ければ行を動かさない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    makePanelRow(context, 5, 2, 'p005-a')
  ]);

  vm.runInContext('tidyData()', context);

  const ids = context.__sheet('panels').rows.map((r) => r[col.PANEL_ID - 1]);
  assert.deepStrictEqual(ids, ['p004-a', 'p005-a']);
});

test('整える: アノテーションは行と一緒に動く', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const late = makePanelRow(context, 70, 1, 'p070-a');
  late[col.SUBJECT - 1] = '斉藤';
  late[col.SYNOPSIS - 1] = '斉藤が患者を診る';
  replaceRows(context.__sheet('panels'), [late, makePanelRow(context, 4, 2, 'p004-a')]);

  vm.runInContext('tidyData()', context);

  const moved = context.__sheet('panels').rows.filter(
    (r) => r[col.PANEL_ID - 1] === 'p070-a'
  )[0];
  assert.strictEqual(moved[col.SUBJECT - 1], '斉藤');
  assert.strictEqual(moved[col.SYNOPSIS - 1], '斉藤が患者を診る');
});

test('隣り合う二重取込: 2 行目の deleted だけを TRUE にし、行も他の列も動かさない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const withNote = makePanelRow(context, 5, 1, 'p005-dup');
  withNote[col.NOTE - 1] = '人のメモ';
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    makePanelRow(context, 4, 1, 'p004-a2'),   // 同じコマがもう一度（隣り合う）
    makePanelRow(context, 4, 2, 'p004-b'),
    makePanelRow(context, 5, 1, 'p005-a'),
    withNote                                  // 人が書いた行は外さない
  ]);
  const before = context.__sheet('panels').rows.map((r) => r.slice());

  const marked = vm.runInContext(`markAdjacentDuplicatePanels_(${JSON.stringify(WORK)})`, context);

  const after = context.__sheet('panels').rows;
  assert.strictEqual(marked, 1);
  assert.strictEqual(after.length, before.length, '行は消さない');
  after.forEach((row, i) => {
    row.forEach((value, j) => {
      if (i === 1 && j === col.DELETED - 1) return;
      assert.deepStrictEqual(value, before[i][j], `行 ${i} 列 ${j} は変えない`);
    });
  });
  assert.strictEqual(after[1][col.DELETED - 1], true);
  assert.strictEqual(vm.runInContext(`markAdjacentDuplicatePanels_(${JSON.stringify(WORK)})`, context), 0,
    '2 回目は何も変えない');
});

test('整える: pages の二重取込も同じ操作で消える', () => {
  const context = defaultContext();
  const col = vm.runInContext('PAGES_COL', context);
  const width = vm.runInContext('PAGES_COLUMN_COUNT', context);
  const makePageRow = (page, imageId) => {
    const row = new Array(width).fill('');
    row[col.PAGE - 1] = page;
    row[col.IMAGE_FILE_ID - 1] = imageId;
    row[col.VOLUME - 1] = VOLUME;
    row[col.WORK - 1] = WORK;
    return row;
  };
  replaceRows(context.__sheet('pages'), [
    makePageRow(4, 'img_4'), makePageRow(5, 'img_5'), makePageRow(4, 'img_4_again')
  ]);

  vm.runInContext('tidyData()', context);

  assert.deepStrictEqual(
    context.__sheet('pages').rows.map((r) => r[col.IMAGE_FILE_ID - 1]),
    ['img_4', 'img_5']
  );
});

// ---- _meta の項目整理 ----------------------------------------------

test('meta: 初期セットアップが項目を名前で並べ直す', () => {
  const context = defaultContext();
  const keys = vm.runInContext('META_KEYS', context);
  context.__sheets._meta = context.__makeSheet('_meta', 2, [
    ['作品名', 'ブラックジャックによろしく'],
    ['モデル名', 'yolov8'],
    ['学習元データセット', 'Manga109-s']
  ]);

  vm.runInContext('setupMetaSheet_(SpreadsheetApp.getActiveSpreadsheet())', context);

  const rows = context.__sheets._meta.rows;
  // 無くなった「作品名」は落ち、残る項目の値は名前で追いつく
  assert.deepStrictEqual(rows.map((r) => r[0]), Array.from(keys));
  const value = (key) => rows.filter((r) => r[0] === key)[0][1];
  assert.strictEqual(value('モデル名'), 'yolov8');
  assert.strictEqual(value('学習元データセット'), 'Manga109-s');
});

test('meta: 著作者名と出典URLを works シートへ移す', () => {
  // 作品ごとの情報なので、1組しか持てない _meta には置けない
  const context = defaultContext();
  const worksCol = vm.runInContext('WORKS_COL', context);
  context.__sheets._meta = context.__makeSheet('_meta', 2, [
    ['著作者名', '佐藤秀峰'],
    ['出典URL', 'https://example.com/works/1']
  ]);

  vm.runInContext('migrateMetaProvenance_(' + JSON.stringify(WORK) + ')', context);

  const worksRow = context.__sheets.works.rows[0];
  assert.strictEqual(worksRow[worksCol.AUTHOR - 1], '佐藤秀峰');
  assert.strictEqual(worksRow[worksCol.SOURCE_URL - 1], 'https://example.com/works/1');
});

test('meta: works に既に入っている出典は上書きしない', () => {
  const context = defaultContext();
  const worksCol = vm.runInContext('WORKS_COL', context);
  context.__sheets.works.rows[0][worksCol.AUTHOR - 1] = '人が入れた名前';
  context.__sheets._meta = context.__makeSheet('_meta', 2, [['著作者名', '佐藤秀峰']]);

  vm.runInContext('migrateMetaProvenance_(' + JSON.stringify(WORK) + ')', context);

  assert.strictEqual(
    context.__sheets.works.rows[0][worksCol.AUTHOR - 1], '人が入れた名前'
  );
});

// ---- 作品ごとのシート ------------------------------------------------

const WORK2 = 'ブラック・ジャック';

/** works シートに作品を足し、その作品のシートを作らせる。 */
function registerWork(context, name) {
  const worksCol = vm.runInContext('WORKS_COL', context);
  const worksCount = vm.runInContext('WORKS_HEADERS.length', context);
  const row = new Array(worksCount).fill('');
  row[worksCol.NAME - 1] = name;
  row[worksCol.SUFFIX - 1] = name;
  context.__sheets.works.rows.push(row);
  vm.runInContext('resetWorkSuffixCache_()', context);
}

test('作品ごと: 検出結果はその作品のシートに書かれる', () => {
  const context = defaultContext();
  registerWork(context, WORK2);
  const col = vm.runInContext('PANELS_COL', context);

  vm.runInContext(
    'writeDetectionResult(' + JSON.stringify({
      pages: [{
        page: 1, width: 1000, height: 1400, coverage: 0.8,
        panels: [{ bbox: [0.1, 0.1, 0.3, 0.3], order: 1, conf: 0.9 }]
      }]
    }) + ', ' + JSON.stringify(WORK2) + ", '1巻', '第1話', false)", context
  );

  // 相手の作品のシートは増えていない
  const own = context.__sheets['panels_' + WORK2].rows
    .filter((r) => String(r[col.PANEL_ID - 1] || '') !== '');
  assert.strictEqual(own.length, 1);
  assert.strictEqual(own[0][col.WORK - 1], WORK2);

  const other = context.__sheet('panels').rows.length;
  assert.strictEqual(other, 205 * 5);
});

test('作品ごと: ビューワーは他作品のページを出さない', () => {
  const context = defaultContext();
  registerWork(context, WORK2);

  const bootstrap = vm.runInContext(
    'getViewerBootstrap(' + JSON.stringify(WORK2) + ')', context
  );
  assert.strictEqual(bootstrap.pages.length, 0);

  const mine = vm.runInContext(
    'getViewerBootstrap(' + JSON.stringify(WORK) + ')', context
  );
  assert.strictEqual(mine.pages.length, 205);
});

test('作品ごと: 同じページ番号でも自分の作品のコマだけを読む', () => {
  // 巻をまたぐとページ番号は重なる。作品をまたげばなおさら重なるので、
  // work を渡し忘れると相手の作品のコマが出てしまう
  const context = defaultContext();
  registerWork(context, WORK2);
  const panelsCol = vm.runInContext('PANELS_COL', context);
  const panelsCount = vm.runInContext('PANELS_COLUMN_COUNT', context);
  const pagesCol = vm.runInContext('PAGES_COL', context);
  const pagesCount = vm.runInContext('PAGES_COLUMN_COUNT', context);

  // WORK2 にも p.4 を用意する（WORK と同じページ番号）
  const pagesSheet = vm.runInContext(
    'pagesSheetFor_(' + JSON.stringify(WORK2) + ')', context
  );
  const makePage = (page, imageId) => {
    const row = new Array(pagesCount).fill('');
    row[pagesCol.PAGE - 1] = page;
    row[pagesCol.IMAGE_FILE_ID - 1] = imageId;
    row[pagesCol.VOLUME - 1] = '1巻';
    row[pagesCol.WORK - 1] = WORK2;
    return row;
  };
  // p.2 は WORK 側にコマが無いページ。索引で work を落とすとここが消える
  context.__sheets['pages_' + WORK2].rows.push(makePage(2, 'img_bj_2'));
  context.__sheets['pages_' + WORK2].rows.push(makePage(4, 'img_bj_4'));

  vm.runInContext('panelsSheetFor_(' + JSON.stringify(WORK2) + ')', context);
  const makePanel = (page, panelId) => {
    const row = new Array(panelsCount).fill('');
    row[panelsCol.VOLUME - 1] = '1巻';
    row[panelsCol.PAGE - 1] = page;
    row[panelsCol.KOMA - 1] = 1;
    row[panelsCol.PANEL_ID - 1] = panelId;
    row[panelsCol.ORDER - 1] = 1;
    row[panelsCol.BBOX_AI - 1] = '0.2,0.2,0.4,0.4';
    row[panelsCol.DELETED - 1] = false;
    row[panelsCol.WORK - 1] = WORK2;
    return row;
  };
  context.__sheets['panels_' + WORK2].rows.push(makePanel(2, 'bj002-a'));
  context.__sheets['panels_' + WORK2].rows.push(makePanel(4, 'bj004-a'));
  vm.runInContext('clearViewerCache()', context);

  // コマがあるページの一覧も、その作品のコマだけから作る
  const bootstrap = vm.runInContext(
    'getViewerBootstrap(' + JSON.stringify(WORK2) + ')', context
  );
  // vm をまたぐと配列の prototype が違うので、並べた文字列で比べる
  assert.strictEqual(
    bootstrap.pages.map((entry) => entry.page).join(','), '2,4'
  );

  const other = vm.runInContext(
    'getViewerData(' + JSON.stringify(WORK2) + ", '1巻', 4)", context
  );
  assert.strictEqual(other.panels.length, 1);
  assert.strictEqual(other.panels[0].panelId, 'bj004-a');
  assert.strictEqual(other.imageFileId, 'img_bj_4');

  const mine = vm.runInContext(
    'getViewerData(' + JSON.stringify(WORK) + ", '1巻', 4)", context
  );
  assert.strictEqual(mine.panels.length, 5);
  assert.strictEqual(mine.imageFileId, 'img_4');
});

test('作品ごと: 登場人物の名簿も作品ごとに分かれる', () => {
  const context = defaultContext();
  registerWork(context, WORK2);

  vm.runInContext(
    'appendCharacters_([], ' + JSON.stringify(['斉藤']) + ', ' +
    JSON.stringify(WORK) + ')', context
  );
  vm.runInContext(
    'appendCharacters_([], ' + JSON.stringify(['ピノコ']) + ', ' +
    JSON.stringify(WORK2) + ')', context
  );

  assert.deepStrictEqual(
    vm.runInContext('readCharacters_(' + JSON.stringify(WORK) + ')', context)
      .map(String),
    ['斉藤']
  );
  assert.deepStrictEqual(
    vm.runInContext('readCharacters_(' + JSON.stringify(WORK2) + ')', context)
      .map(String),
    ['ピノコ']
  );
});

test('作品ごと: 作品を消してもその作品のシートだけが消える', () => {
  const context = defaultContext();
  registerWork(context, WORK2);
  vm.runInContext('panelsSheetFor_(' + JSON.stringify(WORK2) + ')', context);
  assert.strictEqual(Boolean(context.__sheets['panels_' + WORK2]), true);

  vm.runInContext('removeWorkRows_(' + JSON.stringify(WORK2) + ')', context);

  assert.strictEqual(context.__sheets['panels_' + WORK2], undefined);
  assert.strictEqual(Boolean(context.__sheets['panels_' + WORK]), true);
});

// ---- 1枚のシートから作品ごとへの移行 --------------------------------

/** 移行前の姿（panels / pages が1枚ずつ）を作る。 */
function preSplitContext(workNames) {
  const context = defaultContext();
  (workNames || []).forEach((name) => {
    if (name !== WORK) registerWork(context, name);
  });
  // 作品ごとのシートはまだ無い状態にする
  delete context.__sheets['panels_' + WORK];
  delete context.__sheets['pages_' + WORK];
  delete context.__sheets['chapters_' + WORK];
  delete context.__sheets['_characters_' + WORK];
  return context;
}

/** 移行前の panels 1行を作る。 */
function legacyPanelRow(context, headers, work, page, panelId) {
  const col = vm.runInContext('PANELS_COL', context);
  const row = new Array(headers.length).fill('');
  row[col.VOLUME - 1] = '1巻';
  row[col.PAGE - 1] = page;
  row[col.PANEL_ID - 1] = panelId;
  row[col.BBOX_AI - 1] = '0.1,0.1,0.3,0.3';
  row[col.WORK - 1] = work;
  return row;
}

test('移行: 1枚の panels が作品名で振り分けられる', () => {
  const context = preSplitContext([WORK, WORK2]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-a'),
    legacyPanelRow(context, headers, WORK2, 7, 'p007-b')
  ]);

  vm.runInContext('migrateToPerWorkSheets_()', context);

  const ids = (name) => context.__sheets['panels_' + name].rows
    .filter((r) => String(r[col.PANEL_ID - 1] || '') !== '')
    .map((r) => r[col.PANEL_ID - 1]);
  assert.deepStrictEqual(ids(WORK), ['p004-a']);
  assert.deepStrictEqual(ids(WORK2), ['p007-b']);
  // 振り分けきれたので元のシートは残さない
  assert.strictEqual(context.__sheets.panels, undefined);
});

test('移行: 作品名が空の行は登録済みの作品に引き取られる', () => {
  const context = preSplitContext([WORK]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, '', 4, 'p004-a')
  ]);

  vm.runInContext('migrateToPerWorkSheets_()', context);

  const rows = context.__sheets['panels_' + WORK].rows
    .filter((r) => String(r[col.PANEL_ID - 1] || '') !== '');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][col.WORK - 1], WORK);
});

test('移行: 古い列順のままでも見出しの名前で移せる', () => {
  const context = preSplitContext([WORK]);
  const col = vm.runInContext('PANELS_COL', context);
  // あらすじ・登場人物・感情が無い18列時代の並び
  const oldHeaders = [
    '巻数', 'タイトル', 'シーン', 'ページ', 'コマ', '主語', '中カテゴリ',
    '小カテゴリ', '目的語', '備考', 'conf', '確認済', 'panel_id', 'order',
    'bbox_ai', 'bbox_final', 'deleted', '作品'
  ];
  const row = ['1巻', '第1話', 3, 4, 12, '', '', '', '', '', 0.95, false,
    'p004-a', 1, '0.1,0.1,0.3,0.3', '', false, WORK];
  context.__sheets.panels = makeSheetWithHeaders('panels', oldHeaders, [row]);

  vm.runInContext('migrateToPerWorkSheets_()', context);

  const moved = context.__sheets['panels_' + WORK].rows
    .filter((r) => String(r[col.PANEL_ID - 1] || '') !== '')[0];
  assert.strictEqual(moved[col.PANEL_ID - 1], 'p004-a');
  assert.strictEqual(moved[col.BBOX_AI - 1], '0.1,0.1,0.3,0.3');
  assert.strictEqual(moved[col.SYNOPSIS - 1], '');
  assert.strictEqual(moved[col.WORK - 1], WORK);
});

test('移行: 空行は運ばない', () => {
  const context = preSplitContext([WORK]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-a'),
    new Array(headers.length).fill('')
  ]);

  vm.runInContext('migrateToPerWorkSheets_()', context);

  assert.strictEqual(
    context.__sheets['panels_' + WORK].rows
      .filter((r) => String(r[col.PANEL_ID - 1] || '') !== '').length,
    1
  );
});

test('移行: 何度実行しても増えない', () => {
  const context = preSplitContext([WORK]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-a')
  ]);

  vm.runInContext('migrateToPerWorkSheets_()', context);
  vm.runInContext('migrateToPerWorkSheets_()', context);

  assert.strictEqual(
    context.__sheets['panels_' + WORK].rows
      .filter((r) => String(r[col.PANEL_ID - 1] || '') !== '').length,
    1
  );
});

// ---- 移行前の誤操作の防止（課題 #9） --------------------------------
//
// 移行前に「コマ検出 → 初期セットアップ → データを整える」の順で操作すると、
// AI 分析の結果が消えることを確かめている（docs/CATCHUP.md §5-2）。
// 旧い形式のシートが残っている間は、初期セットアップなど一部を除いて
// メニューの操作を止め、先に初期セットアップを実行するよう案内する。

/** 移行前の panels（AI 分析の結果を含む）を、作品ごとのシートと並べて置く。 */
function contextWithLegacyPanels() {
  const context = defaultContext();
  const headers = vm.runInContext('PANELS_HEADERS', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-legacy')
  ]);
  return context;
}

test('移行前の防止: 旧い形式のシートが無ければ止めない', () => {
  const context = defaultContext();

  const stopped = vm.runInContext('stopIfNotMigrated_()', context);

  assert.strictEqual(stopped, false);
  assert.strictEqual(context.__alerts.length, 0);
});

test('移行前の防止: 旧い panels が残っていれば止めて初期セットアップを案内する', () => {
  const context = contextWithLegacyPanels();

  const stopped = vm.runInContext('stopIfNotMigrated_()', context);

  assert.strictEqual(stopped, true);
  assert.strictEqual(context.__alerts.length, 1);
  assert.match(context.__alerts[0], /初期セットアップ/);
  assert.match(context.__alerts[0], /panels/);
});

test('移行前の防止: pages・chapters・_characters だけが残っていても止める', () => {
  ['pages', 'chapters', '_characters'].forEach((kind) => {
    const context = defaultContext();
    context.__sheets[kind] = makeSheetWithHeaders(kind, ['作品'], []);

    assert.strictEqual(vm.runInContext('stopIfNotMigrated_()', context), true, kind);
  });
});

test('移行前の防止: 移行前に「データを整える」を実行しても、データに触れない', () => {
  const context = contextWithLegacyPanels();
  const legacyBefore = JSON.stringify(context.__sheets.panels.rows);
  const workBefore = JSON.stringify(context.__sheet('panels').rows);

  vm.runInContext('tidyData()', context);

  assert.strictEqual(context.__alerts.length, 1, '案内の1回だけで止まる');
  assert.match(context.__alerts[0], /初期セットアップ/);
  assert.strictEqual(JSON.stringify(context.__sheets.panels.rows), legacyBefore);
  assert.strictEqual(JSON.stringify(context.__sheet('panels').rows), workBefore);
});

test('移行前の防止: メニューの操作は、許したもの以外すべて入口で止める', () => {
  // 移行そのもの（初期セットアップ・分析対象の追加）と、データを変えない
  // 操作（中止・状況の確認）だけは、移行前でも使えるようにする
  const allowed = new Set([
    'setupSheets', 'addWork', 'cancelAllProcesses',
    'showDetectionStatus', 'showDataDiagnosis', 'showAbout',
    // 承認者の確認は読むだけで、移行の前なら移行を促す（ApproverCheck.gs）
    'checkForApprover'
  ]);
  const sources = fs.readdirSync(GAS_DIR)
    .filter((file) => file.endsWith('.gs'))
    .map((file) => fs.readFileSync(path.join(GAS_DIR, file), 'utf8'))
    .join('\n');
  const code = fs.readFileSync(path.join(GAS_DIR, 'Code.gs'), 'utf8');
  const handlers = [...code.matchAll(/\.addItem\('[^']*', '([A-Za-z_]+)'\)/g)]
    .map((match) => match[1]);
  assert.ok(handlers.length >= 15, 'メニューの項目を読み取れている');

  const unguarded = handlers.filter((name) => {
    if (allowed.has(name)) return false;
    const body = new RegExp('function ' + name + '\\(\\) \\{\\n([^\\n]*)').exec(sources);
    assert.ok(body, name + ' の定義が見つかる');
    // 冒頭の1文で止める。途中で止めると、それまでの処理が走ってしまう
    return body[1].trim() !== 'if (stopIfNotMigrated_()) return;';
  });
  assert.deepStrictEqual(unguarded, []);
});

// ---- 初期セットアップの操作を減らす ----------------------------------
//
// 移行前は、メニューの一番上に移行の項目を出す（「管理」の奥まで探さずに済む）。
// 完了の画面には移行の結果の自己確認を出し、タブを目で確かめる手順を省く。

function topMenuItems(context) {
  vm.runInContext('onOpen()', context);
  const top = context.__menus.find((menu) => menu.title === 'コマ注釈');
  assert.ok(top, 'コマ注釈のメニューがある');
  return top.items;
}

test('初期セットアップの簡略化: 移行前はメニューの先頭に移行の項目を出す', () => {
  const items = topMenuItems(contextWithLegacyPanels());

  assert.strictEqual(items[0].handler, 'setupSheets');
  assert.match(items[0].label, /最初/);
  assert.match(items[0].label, /移行/);
});

test('初期セットアップの簡略化: 移行のあとは先頭に移行の項目を出さない', () => {
  const items = topMenuItems(defaultContext());

  assert.strictEqual(items[0].handler, 'openViewer');
  assert.strictEqual(items.filter((item) => item.handler === 'setupSheets').length, 0,
    '初期セットアップは管理の下にだけある');
});

test('初期セットアップの簡略化: 移行が済めば、完了と作品ごとの件数を示す', () => {
  const context = preSplitContext([WORK]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-a'),
    legacyPanelRow(context, headers, WORK, 5, 'p005-a')
  ]);
  vm.runInContext('migrateToPerWorkSheets_()', context);

  const text = vm.runInContext('describeMigrationCheck_()', context);

  assert.match(text, /✓/);
  assert.match(text, /移行は完了/);
  assert.match(text, new RegExp(WORK + '[^\\n]*コマ 2 行'));
  assert.doesNotMatch(text, /✗/);
});

test('初期セットアップの簡略化: 旧い形式のシートが残れば、残ったものと次の操作を示す', () => {
  // 作品名が空の行は、分析対象が未登録だと引き取り先が無く、旧い panels に残る
  const context = preSplitContext([WORK]);
  context.__sheets.works.rows.length = 0;
  const headers = vm.runInContext('PANELS_HEADERS', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, '', 4, 'p004-a')
  ]);
  vm.runInContext('migrateToPerWorkSheets_()', context);

  const text = vm.runInContext('describeMigrationCheck_()', context);

  assert.match(text, /✗/);
  assert.match(text, /panels/);
  assert.match(text, /分析対象 → 追加/);
  assert.doesNotMatch(text, /移行は完了/);
});

// ---- 評価セット: 正解の入力シート（GoldSheet.gs） ----------------------
//
// 分析者が AI の結果を見ずに正解を付けるための、シーンごとに1行の空欄の
// シート。書き出した CSV を scripts/check_gold.py がそのまま読む。

/** p.4〜6 の15コマに、5コマずつシーン 1〜3 を付けた作品。シーン2には AI の値がある。 */
function goldContext() {
  const context = makeContext({ panelPages: range(4, 6), allPages: range(1, 10) });
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheet('panels').rows.forEach((row, index) => {
    row[col.SCENE - 1] = Math.floor(index / 5) + 1;
    if (row[col.SCENE - 1] === 2) {
      row[col.SUBJECT - 1] = 'AIの主語';
      row[col.MID_CAT - 1] = '到来';
      row[col.SUB_CAT - 1] = '初出';
    }
  });
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ', ''], [['甲', '到来', '初出', '再来'], ['乙', '衝突', '口論', '']]);
  return context;
}

function goldSheet(context) {
  return context.__sheets['_gold_' + WORK];
}

test('正解の入力シート: 話を選ぶと、シーンごとに1行の空欄のシートができる', () => {
  const context = goldContext();
  context.__promptAnswers.push('1');

  vm.runInContext('createGoldEntrySheet()', context);

  const headers = Array.from(vm.runInContext('GOLD_HEADERS', context));
  const sheet = goldSheet(context);
  assert.ok(sheet, '_gold_<作品> シートができる');
  const rows = sheet.rows.filter((row) => String(row[headers.indexOf('panel_ids')] || '') !== '');
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows[0][headers.indexOf('ページ')], '4');
  assert.strictEqual(rows[0][headers.indexOf('panel_ids')].split(',').length, 5);
  // AI の値は写さない
  assert.strictEqual(rows[1][headers.indexOf('主語')], '');
  assert.strictEqual(rows[1][headers.indexOf('中カテゴリ')], '');
  // 尋ねる画面に話の一覧が出て、完了の画面に書き出し方と注意が出る
  assert.match(context.__prompts[0], /1\. 1巻 第1話 研修医の夜（3 シーン）/);
  assert.match(context.__alerts[0], /ダウンロード/);
  assert.match(context.__alerts[0], /AI か人の入力が既にあります/);
});

test('正解の入力シート: 中・小カテゴリに _categories の語の選択肢が付く', () => {
  const context = goldContext();
  context.__promptAnswers.push('1');

  vm.runInContext('createGoldEntrySheet()', context);

  const headers = Array.from(vm.runInContext('GOLD_HEADERS', context));
  const byColumn = {};
  goldSheet(context).validations.forEach((v) => { byColumn[v.col] = v.rule.values; });
  assert.deepStrictEqual(byColumn[headers.indexOf('中カテゴリ') + 1], ['到来', '衝突']);
  assert.deepStrictEqual(byColumn[headers.indexOf('小カテゴリ') + 1], ['初出', '再来', '口論']);
});

test('正解の入力シート: 同じ話をもう一度選んでも、行を二重にしない', () => {
  const context = goldContext();
  context.__promptAnswers.push('1', '1');

  vm.runInContext('createGoldEntrySheet()', context);
  vm.runInContext('createGoldEntrySheet()', context);

  const headers = Array.from(vm.runInContext('GOLD_HEADERS', context));
  const rows = goldSheet(context).rows
    .filter((row) => String(row[headers.indexOf('panel_ids')] || '') !== '');
  assert.strictEqual(rows.length, 3);
  assert.match(context.__alerts[1], /既にあります/);
});

test('正解の入力シート: シーン番号が無ければ作らず、ビューワーで区切るよう案内する', () => {
  const context = makeContext({ panelPages: range(4, 6), allPages: range(1, 10) });

  vm.runInContext('createGoldEntrySheet()', context);

  assert.strictEqual(goldSheet(context), undefined);
  assert.match(context.__alerts[0], /シーンの区切りがありません/);
  assert.strictEqual(context.__prompts.length, 0);
});

test('正解の入力シート: 一覧に無い番号・キャンセルではシートを作らない', () => {
  const context = goldContext();
  context.__promptAnswers.push('9');

  vm.runInContext('createGoldEntrySheet()', context);
  vm.runInContext('createGoldEntrySheet()', context); // 答えが無い = キャンセル

  assert.strictEqual(goldSheet(context), undefined);
  assert.match(context.__alerts[0], /番号が違います/);
  assert.strictEqual(context.__alerts.length, 1);
});

test('正解の入力シート: メニューにあり、移行前は入口で止まる', () => {
  const items = topMenuItems(contextWithLegacyPanels());
  assert.ok(items.some((item) => item.handler === 'createGoldEntrySheet'));
});

test('正解の入力シート: 作品を消すと一緒に消える（作品ごとのシートの種類に入っている）', () => {
  const kinds = Array.from(vm.runInContext('WORK_SHEET_KINDS', defaultContext()));
  assert.ok(kinds.includes('_gold'));
});

/** 正解の入力シートを作ったあとの状態で、頒布用に初期化する。 */
function distributeWithGold(button) {
  const context = goldContext();
  context.__promptAnswers.push('1');
  vm.runInContext('createGoldEntrySheet()', context);
  assert.ok(goldSheet(context), '前提: 正解の入力シートがある');
  // トリガーの削除は ScriptApp を使うので、ここでは何もしないものに替える
  vm.runInContext('removeResumeTriggers_ = function () {};', context);
  context.__alertAnswers.push(button);
  vm.runInContext('prepareForDistribution()', context);
  return context;
}

test('頒布用に初期化: データを渡すときも、正解の入力シートは配らない', () => {
  const context = distributeWithGold('YES');

  assert.strictEqual(goldSheet(context), undefined, '研究室の正解は消える');
  assert.ok(context.__sheet('panels'), 'コマは残る');
});

test('頒布用に初期化: 空にして渡すときも、正解の入力シートは消える', () => {
  const context = distributeWithGold('NO');

  assert.strictEqual(goldSheet(context), undefined);
});

test('頒布用に初期化: キャンセルなら正解の入力シートは残る', () => {
  const context = distributeWithGold('CANCEL');

  assert.ok(goldSheet(context));
});

// ---- 手順書の通し（偽のシート）で見つかったつまずき --------------------

test('移行の案内: 止めたときの案内は、メニュー先頭の「★ 最初にこれを押す」を指す', () => {
  const context = contextWithLegacyPanels();

  vm.runInContext('stopIfNotMigrated_()', context);

  assert.match(context.__alerts[0], /★ 最初にこれを押す/);
});

test('移行の案内: 作品名が登録と違って残った行は、その作品名を示す', () => {
  // works には WORK だけ。旧い panels に別の名前の行がある
  const context = preSplitContext([WORK]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-a'),
    legacyPanelRow(context, headers, '未登録の作品', 5, 'p005-x')
  ]);
  vm.runInContext('migrateToPerWorkSheets_()', context);

  const text = vm.runInContext('describeMigrationCheck_()', context);

  // 行は作品名どおりのシートへ移るが、分析対象に無いのでメニューから選べない
  assert.match(text, /⚠/);
  assert.match(text, /「未登録の作品」[^\n]*コマ 1 行/);
  assert.match(text, /同じ名前/);
});

test('移行の案内: 作品名の無い行だけが残ったときは、作品名を挙げない', () => {
  const context = preSplitContext([WORK]);
  context.__sheets.works.rows.length = 0;
  const headers = vm.runInContext('PANELS_HEADERS', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, '', 4, 'p004-a')
  ]);
  vm.runInContext('migrateToPerWorkSheets_()', context);

  const text = vm.runInContext('describeMigrationCheck_()', context);

  assert.match(text, /分析対象 → 追加/);
  assert.doesNotMatch(text, /同じ名前/);
});

test('作品の追加: panels 以外だけが残っていても、引き取る行として数える', () => {
  // panels は移せたが、chapters だけ残った場合も「引き取りますか」を出す
  const context = defaultContext();
  const headers = vm.runInContext('CHAPTERS_HEADERS', context);
  const row = new Array(headers.length).fill('');
  row[0] = '1巻';
  context.__sheets.chapters = makeSheetWithHeaders('chapters', Array.from(headers), [row]);

  const count = vm.runInContext('legacyRowsToClaim_()', context);

  assert.strictEqual(count, 1);
});

test('作品の追加: 旧い形式のシートが無ければ、引き取る行は 0', () => {
  assert.strictEqual(vm.runInContext('legacyRowsToClaim_()', defaultContext()), 0);
});

test('頒布用に初期化: 確認の画面に、Markdown の ** がそのまま出ない', () => {
  const source = fs.readFileSync(path.join(GAS_DIR, 'Distribute.gs'), 'utf8');
  const body = source.slice(source.indexOf('function prepareForDistribution'));
  const alertText = body.slice(body.indexOf('ui.alert('), body.indexOf('ui.ButtonSet.YES_NO_CANCEL'));

  assert.doesNotMatch(alertText, /\*\*/);
});

// ---- カテゴリの判断の目安（_category_notes） ----------------------------
//
// 分析者がカテゴリの使い分けの目安を書き、AI に渡す。A列 = カテゴリ名
// （中・小どちらでも）、B列 = 判断の目安。

test('判断の目安: _category_notes の行を notes として体系に載せる', () => {
  const context = defaultContext();
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ'], [['甲', '到来', '初出']]);
  context.__sheets._category_notes = makeSheetWithHeaders('_category_notes',
    ['カテゴリ', '判断の目安'], [['初出', '物語に初めて出る'], ['', '空の行は無視'], ['到来', '']]);

  const taxonomy = vm.runInContext('readTaxonomy_()', context);

  assert.deepStrictEqual(JSON.parse(JSON.stringify(taxonomy.notes)), { 初出: '物語に初めて出る' });
});

test('判断の目安: シートが無ければ notes は空', () => {
  const context = defaultContext();
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ'], [['甲', '到来', '初出']]);

  const taxonomy = vm.runInContext('readTaxonomy_()', context);

  assert.deepStrictEqual(JSON.parse(JSON.stringify(taxonomy.notes)), {});
});

test('判断の目安: 初期セットアップが雛形のシートを作る', () => {
  const context = defaultContext();

  vm.runInContext('setupCategoriesSheets_(SpreadsheetApp.getActiveSpreadsheet())', context);

  const sheet = context.__sheets._category_notes;
  // スタブのシートは見出し行を持たないので、できたことだけを確かめる
  assert.ok(sheet, '_category_notes ができる');
});

// ---- このツールについて（ライセンス・ソース） ----
//
// API を AGPL-3.0 の Ultralytics YOLO に依存させているため、ネットワーク越しに
// 使う利用者がソースを入手できるよう、ツールの画面から場所を示す（第13条）。

test('このツールについて: メニューにある', () => {
  const code = fs.readFileSync(path.join(GAS_DIR, 'Code.gs'), 'utf8');

  assert.match(code, /\.addItem\('[^']*ライセンス[^']*', 'showAbout'\)/);
});

test('このツールについて: AGPL-3.0 とソースの場所を表示する', () => {
  const context = defaultContext();

  vm.runInContext('showAbout()', context);

  assert.strictEqual(context.__alerts.length, 1);
  assert.match(context.__alerts[0], /AGPL-3\.0/);
  assert.match(context.__alerts[0], /https:\/\/github\.com\/JuGitian\/narrative-annotator/);
});

test('このツールについて: 移行前でも表示する（データに触れない操作のため）', () => {
  const context = contextWithLegacyPanels();

  vm.runInContext('showAbout()', context);

  assert.strictEqual(context.__alerts.length, 1);
  assert.match(context.__alerts[0], /narrative-annotator/);
  assert.doesNotMatch(context.__alerts[0], /初期セットアップ/);
});

// ---- 小説: 作品の追加・取り込み・分析（Novel.gs） ----------------------
//
// API と Drive は偽物にする。有料の呼び出しはしない。

const NOVEL = '試しの話';

function ingestResponse() {
  return {
    title: '試しの話', author: '作者', colophon: '底本: 試し',
    paragraph_count: 4,
    chapters: [
      { title: '', paragraphs: [
        { paragraph_id: 'ta', number: 1, text: 'メロスは激怒した。', kind: '地の文', rubies: [], break_before: false },
        { paragraph_id: 'tb', number: 2, text: '「待て」', kind: '会話', rubies: [], break_before: false },
        { paragraph_id: 'tc', number: 3, text: '空は青い。', kind: '地の文', rubies: [], break_before: true }
      ] },
      { title: '二', paragraphs: [
        { paragraph_id: 'td', number: 1, text: '次の朝。', kind: '地の文', rubies: [], break_before: false }
      ] }
    ]
  };
}

/** 段落を受け取り、2段落ずつ1シーンにした偽の結果を返す。 */
function fakeAnnotateText(payload) {
  const rows = payload.paragraphs.map((p, i) => ({
    paragraph_id: p.paragraph_id, number: p.number,
    scene: payload.start_scene + Math.floor(i / 2),
    subject: 'メロス', mid_category: '衝突', sub_category: '口論', object: '王',
    summary: 'S' + (payload.start_scene + Math.floor(i / 2)) + 'のあらすじ', reason: '', confidence: 0.8,
    category_status: 'ok', scene_characters: 'メロス,王', paragraph_characters: 'メロス',
    scene_emotions: 'メロス:怒り:王', paragraph_emotions: '', viewpoint: '語り手',
    flashback: false, speaker: p.kind === '会話' ? 'メロス' : ''
  }));
  const scenes = [...new Set(rows.map((r) => r.scene))];
  return {
    model: payload.model || 'gemini-3.5-flash-lite', scene_count: scenes.length,
    next_scene: Math.max(...scenes) + 1, context: '', characters: ['メロス', '王'], paragraphs: rows
  };
}

/**
 * 偽の Drive を入れる。フォルダは1つ（元データと画像を兼ねる）で、サブフォルダは名前ごとに持つ。
 * ファイルは context.__files、サブフォルダの中身は context.__subfolders で見られる。
 */
function installFakeDrive(context, files) {
  let created = 0;
  const fileObject = (f) => ({
    getId: () => f.id, getName: () => f.name,
    getBlob: () => ({
      getDataAsString: () => f.content, getContentType: () => f.type || '', getBytes: () => []
    }),
    setContent: (content) => { f.content = content; },
    setTrashed: () => { delete files[f.id]; }
  });
  const iterator = (list) => {
    let i = 0;
    return { hasNext: () => i < list.length, next: () => fileObject(list[i++]) };
  };
  // 元データフォルダの中のサブフォルダ（AI の記録）。名前ごとにファイルを持つ
  const subfolders = {};
  const subfolderObject = (name) => {
    const own = subfolders[name];
    return {
      getId: () => 'sub-' + name, getName: () => name,
      getFiles: () => iterator(Object.values(own)),
      getFilesByName: (fileName) => iterator(Object.values(own).filter((f) => f.name === fileName)),
      createFile: (fileName, content) => {
        const f = { id: 'sub-' + name + '-' + Object.keys(own).length, name: fileName, content };
        own[f.id] = f;
        return fileObject(f);
      }
    };
  };
  context.DriveApp = {
    getFolderById: () => ({
      getId: () => 'novel-src',
      getFoldersByName: (name) => {
        const list = subfolders[name] ? [name] : [];
        let i = 0;
        return { hasNext: () => i < list.length, next: () => subfolderObject(list[i++]) };
      },
      createFolder: (name) => {
        if (context.__failCreateFolder) throw new Error('Drive に書けません');
        subfolders[name] = subfolders[name] || {};
        return subfolderObject(name);
      },
      getFiles: () => iterator(Object.values(files)),
      getFilesByName: (name) => iterator(Object.values(files).filter((f) => f.name === name)),
      // 本物と同じく、名前と中身でも、Blob（ページ画像）でも作れる
      createFile: (nameOrBlob, content) => {
        const blob = typeof nameOrBlob === 'object' ? nameOrBlob : { name: nameOrBlob, content };
        const f = { id: 'json-' + (created += 1), ...blob };
        files[f.id] = f;
        return fileObject(f);
      }
    }),
    getFileById: (id) => fileObject(files[id])
  };
  context.__files = files;
  context.__subfolders = subfolders;
}

/**
 * 小説の作品を登録した状態を作る。Drive の元データフォルダに TXT が1つある。
 */
function novelContext(options) {
  const opts = options || {};
  const context = defaultContext();
  // 分析は _categories が空だと始める前に止まるので、体系を用意しておく
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ', ''], [['甲', '衝突', '口論', '']]);
  const worksCol = vm.runInContext('WORKS_COL', context);
  const worksCount = vm.runInContext('WORKS_HEADERS.length', context);
  const row = new Array(worksCount).fill('');
  row[worksCol.NAME - 1] = NOVEL;
  row[worksCol.SUFFIX - 1] = NOVEL;
  row[worksCol.SOURCE_FOLDER - 1] = 'novel-src';
  row[worksCol.KIND - 1] = '小説';
  row[worksCol.MODEL - 1] = opts.model || '';
  context.__sheets.works.rows.push(row);
  vm.runInContext('resetWorkSuffixCache_()', context);
  vm.runInContext('setActiveWork(' + JSON.stringify(NOVEL) + ')', context);

  // Drive: 元データフォルダのファイルと、保存した JSON
  const files = opts.files
    ? Object.fromEntries(opts.files.map((f) => [f.id, f]))
    : { 'txt-1': { id: 'txt-1', name: 'hashire_merosu.txt', content: '本文' } };
  (opts.extraFiles || []).forEach((f) => { files[f.id] = f; });
  installFakeDrive(context, files);

  // API: 送ったものを記録し、偽の応答を返す
  const calls = [];
  context.UrlFetchApp = {
    fetch: (url, params) => {
      const payload = params && params.payload ? JSON.parse(params.payload) : null;
      calls.push({ url, payload });
      let body;
      if (url.endsWith('/novel/ingest')) body = context.__ingestFor ? context.__ingestFor(payload) : ingestResponse();
      else if (url.endsWith('/annotate-text')) body = fakeAnnotateText(payload);
      else body = {};
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) };
    }
  };
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('API_URL', 'https://api.example');" +
    "PropertiesService.getScriptProperties().setProperty('API_KEY', 'k');", context);
  context.__calls = calls;
  context.__novelSheet = () => context.__sheets['paragraphs_' + NOVEL];
  return context;
}

function paragraphIds(context) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  return context.__novelSheet().rows
    .filter((row) => String(row[col.PARAGRAPH_ID - 1] || '') !== '')
    .map((row) => row[col.PARAGRAPH_ID - 1]);
}

test('小説の追加: 種別を「小説」で登録し、段落と登場人物のシートを作る（コマのシートは作らない）', () => {
  const context = defaultContext();
  vm.runInContext("ensureWorkFolders_ = function () { return { sourceFolderId: 's', pagesFolderId: 'p' }; };" +
    "shareFolderWithApi_ = function () { return 'api@example'; };", context);
  context.__promptAnswers.push('走れメロス');

  vm.runInContext('addNovelWork()', context);

  const work = vm.runInContext("findWork_('走れメロス')", context);
  assert.strictEqual(work.kind, '小説');
  assert.ok(context.__sheets['paragraphs_走れメロス'], 'paragraphs_ シートがある');
  assert.ok(context.__sheets['_characters_走れメロス'], '_characters_ シートがある');
  assert.ok(!context.__sheets['panels_走れメロス'], 'panels_ シートは作らない');
  assert.strictEqual(vm.runInContext('getActiveWork()', context), '走れメロス');
});

test('小説の追加: 漫画の「追加」は今までどおり種別を空にする（漫画とみなす）', () => {
  const context = defaultContext();
  const work = vm.runInContext('readWorks()[0]', context);
  assert.strictEqual(work.kind, '');
  assert.strictEqual(vm.runInContext('isNovelWork(readWorks()[0])', context), false);
});

test('小説の取り込み: TXT を API に送り、段落の行と JSON ができる', () => {
  const context = novelContext();

  vm.runInContext('ingestNovel()', context);

  const ingest = context.__calls.find((c) => c.url.endsWith('/novel/ingest'));
  assert.deepStrictEqual(ingest.payload, { drive_file_id: 'txt-1', filename: 'hashire_merosu.txt' });
  assert.deepStrictEqual(paragraphIds(context), ['ta', 'tb', 'tc', 'td']);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const first = context.__novelSheet().rows[0];
  assert.strictEqual(first[col.VOLUME - 1], 'hashire_merosu');
  assert.strictEqual(first[col.TITLE - 1], '試しの話');
  assert.strictEqual(first[col.WORK - 1], NOVEL);
  // 本文の全文はシートに置かず、元データフォルダの JSON に置く
  const json = Object.values(context.__files).find((f) => f.name === 'hashire_merosu.paragraphs.json');
  assert.ok(json, 'JSON を保存した');
  assert.strictEqual(JSON.parse(json.content).chapters[0].paragraphs[0].text, 'メロスは激怒した。');
});

test('小説の取り込み: 2回取り込んでも、行と JSON は増えない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext('ingestNovel()', context);

  assert.deepStrictEqual(paragraphIds(context), ['ta', 'tb', 'tc', 'td']);
  const jsons = Object.values(context.__files).filter((f) => f.name.endsWith('.paragraphs.json'));
  assert.strictEqual(jsons.length, 1);
});

// 段落の ID は本文のハッシュなので、取り込み直しで本文が変わると、変わった段落が新しい行として
// 足され、古い行も残る（JSON は上書きされ、古い行の本文はビューワーに出なくなる）
test('小説の取り込み: 取り込み済みの巻の PDF・画像は、AI を呼ぶ前に止める（費用がかかり、本文が変わると行が重なる）', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'a.pdf', content: 'x' }] });
  vm.runInContext('ingestNovel()', context);
  const rowsBefore = JSON.stringify(context.__novelSheet().rows);
  const callsBefore = context.__calls.length;

  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(context.__calls.length, callsBefore, 'API を呼ばない');
  assert.strictEqual(JSON.stringify(context.__novelSheet().rows), rowsBefore);
  const last = context.__alerts[context.__alerts.length - 1];
  assert.match(last, /取り込み済み/);
  assert.match(last, /別の作品/);
});

test('小説の取り込み: TXT の本文が前回と違えば、行も JSON も書かずに止める', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const json = Object.values(context.__files).find((f) => f.name.endsWith('.paragraphs.json'));
  const jsonBefore = json.content;
  context.__ingestFor = () => {
    const changed = ingestResponse();
    changed.chapters[0].paragraphs[0] = Object.assign({}, changed.chapters[0].paragraphs[0],
      { paragraph_id: 'tz', text: 'メロスは激怒した！' });
    return changed;
  };

  vm.runInContext('ingestNovel()', context);

  assert.deepStrictEqual(paragraphIds(context), ['ta', 'tb', 'tc', 'td'], '行は増えない');
  assert.strictEqual(json.content, jsonBefore, 'JSON は前のまま');
  const last = context.__alerts[context.__alerts.length - 1];
  assert.match(last, /前回と違/);
  assert.match(last, /別の作品/);
});

test('小説の取り込み: TXT が複数あれば番号で選ぶ', () => {
  const context = novelContext({ extraFiles: [{ id: 'txt-2', name: 'ginga.txt', content: '本文' }] });
  context.__promptAnswers.push('2');

  vm.runInContext('ingestNovel()', context);

  const ingest = context.__calls.find((c) => c.url.endsWith('/novel/ingest'));
  assert.strictEqual(ingest.payload.filename, 'hashire_merosu.txt');
  assert.ok(context.__prompts[0].includes('ginga.txt'));
});

function ingestTwoVolumesWithSameText_() {
  const context = novelContext({ extraFiles: [{ id: 'txt-2', name: 'ginga.txt', content: '本文' }] });
  // 2 つの巻の本文が同じ（「はい」など同じ文の段落が別の巻にある場合を、極端にしたもの）
  context.__promptAnswers.push('2');
  vm.runInContext('ingestNovel()', context);
  context.__promptAnswers.push('1');
  vm.runInContext('ingestNovel()', context);
  return context;
}

test('小説の取り込み: 別の巻に同じ文の段落があっても、後の巻の行を作る', () => {
  const context = ingestTwoVolumesWithSameText_();

  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows.filter((row) => String(row[col.PARAGRAPH_ID - 1] || '') !== '');
  assert.strictEqual(rows.length, 8);
  const ids = rows.map((row) => row[col.PARAGRAPH_ID - 1]);
  assert.strictEqual(new Set(ids).size, 8, 'ID は作品の中で重ならない');
  const ginga = rows.filter((row) => row[col.VOLUME - 1] === 'ginga');
  assert.strictEqual(ginga.length, 4);
  // 保存した本文の ID も、シートの行と同じ
  const json = Object.values(context.__files).find((f) => f.name === 'ginga.paragraphs.json');
  const jsonIds = JSON.parse(json.content).chapters
    .flatMap((chapter) => chapter.paragraphs.map((p) => p.paragraph_id));
  assert.deepStrictEqual(jsonIds, ginga.map((row) => row[col.PARAGRAPH_ID - 1]));
});

test('小説の取り込み: 別の巻と同じ文の段落がある巻を取り込み直しても、行は増えず止まらない', () => {
  const context = ingestTwoVolumesWithSameText_();
  context.__promptAnswers.push('1');
  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(paragraphIds(context).length, 8);
  assert.ok(!context.__alerts.some((a) => a.includes('前回と違')), '本文が違うとは言わない');
});

test('小説の取り込み: 以前の不具合で行が作られなかった段落は、取り込み直しで足す', () => {
  const context = novelContext({ extraFiles: [{ id: 'txt-2', name: 'ginga.txt', content: '本文' }] });
  context.__promptAnswers.push('2');
  vm.runInContext('ingestNovel()', context);
  // 以前の作り: 後の巻では、同じ ID の段落の行が作られなかった（ここでは 1 行だけ作られた形にする）
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const row = context.__novelSheet().rows[0].slice();
  row[col.VOLUME - 1] = 'ginga';
  row[col.PARAGRAPH_ID - 1] = 'tz';
  context.__novelSheet().rows.push(row);
  context.__ingestFor = () => {
    const doc = ingestResponse();
    doc.chapters[0].paragraphs.unshift({ paragraph_id: 'tz', number: 0, text: '別の段落。', kind: '地の文', break_before: false });
    return doc;
  };

  context.__promptAnswers.push('1');
  vm.runInContext('ingestNovel()', context);

  assert.ok(!context.__alerts.some((a) => a.includes('前回と違')), '欠けた行を足すだけなので止めない');
  const ginga = context.__novelSheet().rows.filter((r) => r[col.VOLUME - 1] === 'ginga');
  assert.strictEqual(ginga.length, 5);
});

test('小説の取り込み: 漫画の作品では止めて、小説の追加を案内する', () => {
  const context = novelContext();
  vm.runInContext('setActiveWork(' + JSON.stringify(WORK) + ')', context);

  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(context.__calls.length, 0);
  assert.ok(context.__alerts.some((a) => a.includes('小説の作品ではありません')));
});

test('小説の取り込み: 印を付けた後、始める前に失敗しても、実行中の印を残さない（JUL-659 の B7）', () => {
  const context = novelContext();
  vm.runInContext(`clearNovelTrigger_ = function () {
    if (currentNovelRun_()) throw new Error('予約を消せません');
  };`, context);
  assert.throws(() => vm.runInContext('ingestNovel()', context), /予約を消せません/);
  assert.strictEqual(vm.runInContext('currentNovelRun_()', context), null);
});

test('小説の分析: 印を付けた後、始める前に失敗しても、実行中の印を残さない（JUL-659 の B7）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext(`clearNovelResume_ = function () {
    if (currentNovelRun_()) throw new Error('予約を消せません');
  };`, context);
  assert.throws(() => vm.runInContext('runTextAnnotation()', context), /予約を消せません/);
  assert.strictEqual(vm.runInContext('currentNovelRun_()', context), null);
});

test('費用の記録: Drive に書けなくても、使った額を失わず、次の実行の上限の判定に入れる（JUL-659 の B12）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext(`(function () {
    var write = writeNovelJsonFile_;
    writeNovelJsonFile_ = function (folder, name, doc) {
      if (name === NOVEL_COST_NAME) throw new Error('書けません');
      return write(folder, name, doc);
    };
  })();`, context);
  vm.runInContext('runTextAnnotation()', context);
  const record = vm.runInContext(`readNovelCost_(${JSON.stringify(NOVEL)})`, context);
  assert.ok(record.total > 0, '使った額が残る: ' + JSON.stringify(record));
});

/** 費用の記録の Drive への書き込みを、fail() が真の間だけ失敗させる。 */
function failCostWrites(context) {
  vm.runInContext(`var __failCost = false; (function () {
    var write = writeNovelJsonFile_;
    writeNovelJsonFile_ = function (folder, name, doc) {
      if (name === NOVEL_COST_NAME && __failCost) throw new Error('書けません');
      return write(folder, name, doc);
    };
  })();`, context);
}

test('費用の記録: 保存の直前の読み直しに失敗しても、使った額を記録し、次の実行の上限の判定に入れる', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const work = JSON.stringify({ name: NOVEL, model: '' });
  vm.runInContext(`var __meter = openCostMeter_(${work}, function () { return 60; }, 1);
    __meter.add({}, null);
    var __read = readNovelCost_; readNovelCost_ = function () { throw new Error('読めません'); };
    try { __meter.save(false); } catch (e) {}
    readNovelCost_ = __read;`, context);
  assert.strictEqual(vm.runInContext(`readNovelCost_(${JSON.stringify(NOVEL)}).since`, context), 60);
});

test('費用の記録: 終わりの 0 に戻す書き込みが Drive に書けなくても、上限と比べる額は 0 に戻る（合計は減らさない）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  failCostWrites(context);
  const name = JSON.stringify(NOVEL);
  vm.runInContext(`writeNovelCost_(${name}, { total: 80, since: 80, transcribeSince: 50 });
    __failCost = true;
    writeNovelCost_(${name}, { total: 80, since: 0, transcribeSince: 0 });`, context);
  const record = vm.runInContext(`readNovelCost_(${name})`, context);
  assert.strictEqual(record.since, 0);
  assert.strictEqual(record.transcribeSince, 0);
  assert.strictEqual(record.total, 80);
  const work = JSON.stringify({ name: NOVEL, model: '' });
  assert.strictEqual(vm.runInContext(`openCostMeter_(${work}, function () { return 30; }, 1).exceeds({})`, context), false,
    '次の 30 円は上限の内');
});

test('費用の記録: Drive に書けた後に古い控えを消せなくても、新しいほうの記録を使う', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  failCostWrites(context);
  const name = JSON.stringify(NOVEL);
  vm.runInContext(`__failCost = true;
    writeNovelCost_(${name}, { total: 80, since: 0 });
    __failCost = false;
    var __props = PropertiesService.getDocumentProperties(), __del = __props.deleteProperty;
    __props.deleteProperty = function (key) { if (/^NOVEL_COST_FALLBACK/.test(key)) throw new Error('消せません'); return __del.call(__props, key); };
    try { writeNovelCost_(${name}, { total: 140, since: 60 }); } catch (e) {}
    __props.deleteProperty = __del;`, context);
  const record = vm.runInContext(`readNovelCost_(${name})`, context);
  assert.strictEqual(record.since, 60);
  assert.strictEqual(record.total, 140);
});

test('費用の記録: Drive と控えの書いた時刻が同じなら、上限と比べる額は大きいほうを使う（安全側）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const name = JSON.stringify(NOVEL);
  vm.runInContext(`writeNovelCost_(${name}, { total: 80, since: 0 })`, context);
  const drive = Object.values(context.__files).find((f) => f.name === '分析の費用.json');
  const at = JSON.parse(drive.content).savedAt;
  vm.runInContext(`PropertiesService.getDocumentProperties().setProperty(novelCostFallbackKey_(${name}),
    JSON.stringify({ total: 140, since: 60, transcribeSince: 20, savedAt: ${at} }))`, context);
  const record = vm.runInContext(`readNovelCost_(${name})`, context);
  assert.strictEqual(record.since, 60);
  assert.strictEqual(record.transcribeSince, 20);
  assert.strictEqual(record.total, 140);
});

test('費用の記録: Drive に書けずに止まっても、次の実行は控えの額で上限を判定する', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  failCostWrites(context);
  const work = JSON.stringify({ name: NOVEL, model: '' });
  const limit = vm.runInContext('readNovelCostLimit_()', context);
  vm.runInContext(`__failCost = true;
    var __m = openCostMeter_(${work}, function () { return ${limit} * 0.6; }, 1);
    __m.add({}, null); __m.save(false);`, context);
  assert.strictEqual(vm.runInContext(`openCostMeter_(${work}, function () { return ${limit} * 0.6; }, 1).exceeds({})`, context), true,
    '控えの額を足すと上限を超える');
});

test('小説の分析: 章ごとに送り、シーン・分類・感情・話者が段落の行に入る', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);

  vm.runInContext('runTextAnnotation()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/annotate-text'));
  // 章が2つなので2回。本文は JSON から読んで送る
  assert.strictEqual(sent.length, 2);
  assert.deepStrictEqual(sent[0].payload.paragraphs.map((p) => p.paragraph_id), ['ta', 'tb', 'tc']);
  assert.strictEqual(sent[0].payload.paragraphs[0].text, 'メロスは激怒した。');
  assert.strictEqual(sent[0].payload.start_scene, 1);
  assert.strictEqual(sent[1].payload.start_scene, 1);
  assert.ok(Array.isArray(sent[0].payload.taxonomy.categories));

  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  assert.deepStrictEqual(rows.map((r) => r[col.SCENE - 1]), [1, 1, 2, 1]);
  assert.strictEqual(rows[0][col.MID_CAT - 1], '衝突');
  assert.strictEqual(rows[0][col.SCENE_EMOTION - 1], 'メロス:怒り:王');
  assert.strictEqual(rows[1][col.SPEAKER - 1], 'メロス');
  assert.strictEqual(rows[0][col.VIEWPOINT - 1], '語り手');
  // AI が読み取った人物は名簿に足す（2回目には名簿として送る）
  assert.deepStrictEqual(sent[1].payload.characters, ['メロス', '王']);
  assert.ok(context.__alerts.some((a) => a.includes('分析しました')));
});

test('小説の分析: _categories が空なら、API を呼ばずに止めて案内する（漫画と同じ）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext('readTaxonomy_ = function () { return { version: "x", categories: [] }; };', context);
  const before = context.__calls.length;

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, before);
  assert.match(context.__alerts[context.__alerts.length - 1], /_categories/);
});

test('小説の分析: もう一度実行すると、済んだ段落は送らない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext('runTextAnnotation()', context);
  const before = context.__calls.length;

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, before);
  assert.ok(context.__alerts.some((a) => a.includes('分析の済んでいない段落はありません')));
});

test('小説の分析: works の「モデル」列の指定を API に渡す', () => {
  const context = novelContext({ model: 'gemini-3.8-flash' });
  vm.runInContext('ingestNovel()', context);
  vm.runInContext('runTextAnnotation()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/annotate-text'));
  assert.strictEqual(sent[0].payload.model, 'gemini-3.8-flash');
});

// AI の記録: 分析者が直すと、シートの列の AI の値は消える。後で AI と人の値を比べられるよう、
// AI が返した値を作品の「01_元データ/AIの記録」に JSON で残す
function aiLogs(context, prefix) {
  return Object.values(context.__subfolders['AIの記録'] || {})
    .filter((f) => f.name.startsWith(prefix))
    .map((f) => JSON.parse(f.content));
}

test('小説の分析: AI が返した値を「AIの記録」に残す（人が入力済みでシートに書かなかった値も）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  const ta = rows.find((r) => r[col.PARAGRAPH_ID - 1] === 'ta');
  ta[col.MID_CAT - 1] = '人の値';

  vm.runInContext('runTextAnnotation()', context);

  const logs = aiLogs(context, 'ai_paragraphs_');
  assert.strictEqual(logs.length, 1, '1回の分析で1ファイル');
  assert.strictEqual(logs[0].kind, 'paragraphs');
  assert.strictEqual(logs[0].work, NOVEL);
  assert.deepStrictEqual(logs[0].records.map((r) => r.id).sort(), ['ta', 'tb', 'tc', 'td']);
  const record = logs[0].records.find((r) => r.id === 'ta');
  assert.strictEqual(record.mid_category, '衝突', 'AI の値を残す');
  assert.strictEqual(record.model, 'gemini-3.5-flash-lite');
  assert.strictEqual(ta[col.MID_CAT - 1], '人の値', 'シートの人の値はそのまま');
});

test('小説の分析: AI の記録に失敗しても、分析は止めない', () => {
  const context = novelContext();
  context.__failCreateFolder = true;
  vm.runInContext('ingestNovel()', context);
  vm.runInContext('runTextAnnotation()', context);
  assert.ok(context.__alerts.some((a) => a.includes('分析しました')));
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  assert.strictEqual(context.__novelSheet().rows[0][col.MID_CAT - 1], '衝突');
});

test('AI の記録: 同じ実行（開始時刻）の2回目の呼び出しは、同じファイルに書き足す', () => {
  const context = novelContext();
  const started = Date.UTC(2026, 11, 25, 12, 40, 5);
  vm.runInContext(`recordAiOutput_(${JSON.stringify(NOVEL)}, 'panels', ${started}, 'm', [{ panel_id: 'P1', scene: 1, mid_category: '衝突' }]);` +
    `recordAiOutput_(${JSON.stringify(NOVEL)}, 'panels', ${started}, 'm', [{ panel_id: 'P2', scene: 2 }]);`, context);
  const files = Object.values(context.__subfolders['AIの記録']);
  assert.deepStrictEqual(files.map((f) => f.name), ['ai_panels_20261225-124005Z.json']);
  assert.deepStrictEqual(JSON.parse(files[0].content).records.map((r) => r.id), ['P1', 'P2']);
});

// 作品ごとのモデル（works の「モデル」列）は、文字の分析だけでなく、画像を見る AI
// （小説の文字起こし・漫画の分析）にも効かせる（docs/NOVEL_DESIGN.md §4）
test('小説の取り込み: PDF の文字起こしに、作品のモデルを送る', () => {
  const context = novelContext({ model: 'gemini-3.8-flash', files: [{ id: 'pdf-1', name: 'a.pdf', content: 'x' }] });
  vm.runInContext('ingestNovel()', context);
  const ingest = context.__calls.find((c) => c.url.endsWith('/novel/ingest'));
  assert.strictEqual(ingest.payload.model, 'gemini-3.8-flash');
});

test('小説の取り込み: TXT は AI を使わないので、モデルを送らない', () => {
  const context = novelContext({ model: 'gemini-3.8-flash' });
  vm.runInContext('ingestNovel()', context);
  const ingest = context.__calls.find((c) => c.url.endsWith('/novel/ingest'));
  assert.strictEqual(ingest.payload.model, undefined);
});

function mangaBatchContext(model) {
  const context = defaultContext();
  const worksCol = vm.runInContext('WORKS_COL', context);
  const row = new Array(vm.runInContext('WORKS_HEADERS.length', context)).fill('');
  row[worksCol.NAME - 1] = '試しの漫画';
  row[worksCol.SUFFIX - 1] = '試しの漫画';
  row[worksCol.MODEL - 1] = model;
  context.__sheets.works.rows.push(row);
  vm.runInContext('resetWorkSuffixCache_()', context);
  context.__sent = [];
  vm.runInContext(`
    getAnnotateProgress = function () {
      return { work: '試しの漫画', title: '第1話', fileId: 'f', pageIndex: 0, nextScene: 1,
        context: '', sceneCount: 0, startedAt: 0 };
    };
    listPagesForTitle_ = function () { return [{ volume: '1', page: 1, panels: [] }]; };
    warmUpApi_ = function () {};
    writeAnnotations = function () { return { updated: 0 }; };
    recordAiOutput_ = function () { return true; };
    saveAnnotateProgress_ = function () {};
    finishAnnotation_ = function () {};
    callAnnotateApi_ = function (payload) {
      __sent.push(payload);
      return { panels: [], characters: [], next_scene: 1, context: '', scene_count: 0, model: 'm' };
    };`, context);
  return context;
}

test('漫画の AI 分析: 作品のモデルを /annotate に送る', () => {
  const context = mangaBatchContext('gemini-3.8-flash');
  vm.runInContext('processAnnotationBatch_()', context);
  assert.strictEqual(context.__sent.length, 1);
  assert.strictEqual(context.__sent[0].model, 'gemini-3.8-flash');
});

// 登場人物の別名: 分析者が _characters の「別名」に書いた呼び名を、AI の値では本名にそろえる
test('登場人物の別名: 小説の分析で、AI が別名で返した人物を本名で段落に書き、名簿に別名を足さない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const charactersName = '_characters_' + NOVEL;
  context.__sheets[charactersName] = makeSheet(charactersName, 4, [['メロス', '牧人、若者', '', '']]);
  const original = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = (url, params) => {
    const response = original(url, params);
    if (!url.endsWith('/annotate-text')) return response;
    const text = response.getContentText().replace(/メロス/g, '牧人');
    return { getResponseCode: () => 200, getContentText: () => text };
  };

  vm.runInContext('runTextAnnotation()', context);

  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  assert.strictEqual(rows[0][col.SUBJECT - 1], 'メロス');
  assert.strictEqual(rows[0][col.SCENE_CHARS - 1], 'メロス,王');
  assert.strictEqual(rows[0][col.SCENE_EMOTION - 1], 'メロス:怒り:王');
  assert.strictEqual(rows[1][col.SPEAKER - 1], 'メロス');
  const names = context.__sheets[charactersName].rows.map((r) => r[0]);
  assert.ok(!names.includes('牧人'), '別名を名簿に足さない: ' + names.join(','));
  assert.ok(names.includes('王'));
  const sent = context.__calls.filter((c) => c.url.endsWith('/annotate-text'));
  assert.deepStrictEqual(sent[1].payload.characters, ['メロス', '王']);
});

test('登場人物の別名: 漫画の分析でも、AI が別名で返した人物を本名で書く', () => {
  const context = mangaBatchContext('');
  const charactersName = '_characters_試しの漫画';
  context.__sheets[charactersName] = makeSheet(charactersName, 4, [['斉藤', '研修医', '', '']]);
  context.__written = [];
  vm.runInContext(`
    writeAnnotations = function (rows) { __written.push(rows); return { updated: rows.length }; };
    callAnnotateApi_ = function (payload) {
      __sent.push(payload);
      return { panels: [{ panel_id: 'x1', scene: 1, subject: '研修医', object: '院長',
        scene_characters: '研修医,院長', panel_characters: '研修医',
        scene_emotions: '研修医:驚く:院長', panel_emotions: '' }],
        characters: ['研修医', '院長'], next_scene: 2, context: '', scene_count: 1, model: 'm' };
    };`, context);

  vm.runInContext('processAnnotationBatch_()', context);

  const panel = context.__written[0][0];
  assert.strictEqual(panel.subject, '斉藤');
  assert.strictEqual(panel.scene_characters, '斉藤,院長');
  assert.strictEqual(panel.panel_characters, '斉藤');
  assert.strictEqual(panel.scene_emotions, '斉藤:驚く:院長');
  const names = context.__sheets[charactersName].rows.map((r) => r[0]);
  assert.ok(!names.includes('研修医'), '別名を名簿に足さない: ' + names.join(','));
});

test('漫画の AI 分析: 作品のモデルが空なら空で送る（API の既定を使う）', () => {
  const context = mangaBatchContext('');
  vm.runInContext('processAnnotationBatch_()', context);
  assert.strictEqual(context.__sent[0].model, '');
});

test('小説の分析: 取り込む前なら、取り込みを案内して API を呼ばない', () => {
  const context = novelContext();
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(context.__calls.length, 0);
  assert.ok(context.__alerts.some((a) => a.includes('小説を取り込む')));
});

test('小説の分析: 漫画の「AIで物語構造を分析」は、小説の作品では止めて案内する', () => {
  const context = novelContext();
  vm.runInContext('runAnnotation()', context);
  assert.strictEqual(context.__calls.length, 0);
  assert.ok(context.__alerts.some((a) => a.includes('小説')));
});

test('小説: メニューに追加・取り込み・分析がある', () => {
  const context = defaultContext();
  vm.runInContext('onOpen()', context);
  const novel = context.__allMenus.find((menu) => menu.title === '小説');
  const top = context.__menus.find((menu) => menu.title === 'コマ注釈');
  assert.ok(top.items.some((item) => item.submenu === '小説'), 'コマ注釈の下にある');
  assert.ok(novel, '小説のメニューがある');
  assert.deepStrictEqual(novel.items.filter((i) => i.handler).map((i) => i.handler),
    ['addNovelWork', 'ingestNovel', 'runTextAnnotation', 'openNovelViewer', 'compareAiWithSheet']);
});

test('小説: 作品を消すと段落のシートも消える（作品ごとのシートの種類に入っている）', () => {
  const context = defaultContext();
  assert.ok(Array.from(vm.runInContext('WORK_SHEET_KINDS', context)).includes('paragraphs'));
});

test('頒布用に初期化: データを渡すときも、小説の段落のシートは配らない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  assert.ok(context.__novelSheet(), '前提: 段落のシートがある');
  vm.runInContext('removeResumeTriggers_ = function () {};', context);
  context.__alertAnswers.push('YES');

  vm.runInContext('prepareForDistribution()', context);

  assert.ok(!context.__novelSheet(), '段落のシートは消える');
  assert.ok(context.__sheet('panels'), '漫画のコマのシートは残る');
});

test('works の列移行: 種別とモデルの無い古い works は、見出しの名前で移る', () => {
  const context = defaultContext();
  const old = ['作品名', '著作者名', '出典URL', '備考', '登録日', 'シート接尾辞', '元データフォルダID', 'ページ画像フォルダID'];
  context.__sheets.works = makeSheetWithHeaders('works', old,
    [[WORK, '著者', '', '', '2026-09-20', WORK, 'src', 'pages']]);
  vm.runInContext('ensureWorksSheet_()', context);
  const works = vm.runInContext('readWorks()', context);
  assert.strictEqual(works[0].name, WORK);
  assert.strictEqual(works[0].sourceFolderId, 'src');
  assert.strictEqual(works[0].kind, '');
});


test('伝播: 漫画で、別の話の同じシーン番号の値を上書きしない', () => {
  const context = makeContext({ panelPages: [4, 5], allPages: [4, 5] });
  const col = vm.runInContext('PANELS_COL', context);
  const rows = context.__sheet('panels').rows;
  rows.forEach((row, i) => {
    row[col.TITLE - 1] = i < 5 ? '第1話' : '第2話';
    row[col.SCENE - 1] = 1;
  });
  rows[0][col.SUBJECT - 1] = '斉藤';
  rows[5][col.SUBJECT - 1] = '出久';

  vm.runInContext('propagateSceneValues()', context);

  assert.deepStrictEqual(rows.map((r) => r[col.SUBJECT - 1]),
    ['斉藤', '斉藤', '斉藤', '斉藤', '斉藤', '出久', '出久', '出久', '出久', '出久']);
});

test('伝播: 小説の作品では、段落のシートでシーン単位の項目をそろえる', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  rows.forEach((row) => { row[col.SCENE - 1] = 1; });
  rows[1][col.MID_CAT - 1] = '衝突';
  rows[1][col.SYNOPSIS - 1] = '人が書いたあらすじ';

  vm.runInContext('propagateSceneValues()', context);

  // 章（タイトル）が違う 4 段落目には波及しない
  assert.deepStrictEqual(rows.map((r) => r[col.MID_CAT - 1]), ['衝突', '衝突', '衝突', '']);
  assert.strictEqual(rows[0][col.SYNOPSIS - 1], '人が書いたあらすじ');
  assert.ok(context.__panels === undefined);
});


// ---- 小説: 画像・PDF の取り込み ----

/** PDF のページの範囲ごとに、2段落ずつ返す偽の取り込み。全 20 ページ。 */
function pdfIngest(payload) {
  const start = payload.page_range ? payload.page_range[0] : 1;
  return {
    title: 'melos', author: '', colophon: '', paragraph_count: 2, source_pages: 20,
    chapters: [{ title: start === 1 ? '一' : '', paragraphs: ['a', 'b'].map((x, i) => ({
      paragraph_id: 'p' + start + x, number: i + 1, text: 'ページ' + start + 'の' + x, kind: '地の文', rubies: [], break_before: false
    })) }]
  };
}

test('小説の取り込み（PDF）: 文字の層で読めたら1回で終わり、文字起こしの注意を出さない', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = (payload) => Object.assign(pdfIngest(payload), { source_pages: null, method: 'text_layer' });

  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).length, 1);
  const done = JSON.stringify(context.__alerts[context.__alerts.length - 1]);
  assert.ok(done.includes('取り込みました'), done);
  assert.ok(!done.includes('文字起こしの結果です'), done);
});

test('小説の取り込み（PDF）: 文字起こしで読んだら注意を出す', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = (payload) => Object.assign(pdfIngest(payload), { method: 'transcription' });

  vm.runInContext('ingestNovel()', context);

  assert.ok(JSON.stringify(context.__alerts[context.__alerts.length - 1]).includes('文字起こしの結果です'));
});

test('小説の取り込み（PDF）: 名簿があれば毎回送り、TXT では送らない', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__sheets['_characters_' + NOVEL] = makeSheet('_characters_' + NOVEL, 1, [['巳之助'], ['']]);
  context.__ingestFor = pdfIngest;

  vm.runInContext('ingestNovel()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.characters);
  assert.deepStrictEqual(sent, [['巳之助'], ['巳之助'], ['巳之助']]);
  // 途中の記録（続きから進めるための単位）には名簿を入れない
  const txt = novelContext();
  txt.__sheets['_characters_' + NOVEL] = makeSheet('_characters_' + NOVEL, 1, [['巳之助']]);
  vm.runInContext('ingestNovel()', txt);
  const ingest = txt.__calls.find((c) => c.url.endsWith('/novel/ingest'));
  assert.deepStrictEqual(ingest.payload, { drive_file_id: 'txt-1', filename: 'hashire_merosu.txt' });
});

test('小説の取り込み（PDF）: 8 ページずつ分けて起こし、1つの本文にまとめる', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = pdfIngest;

  vm.runInContext('ingestNovel()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.page_range);
  assert.deepStrictEqual(sent, [[1, 8], [9, 16], [17, 20]]);
  assert.deepStrictEqual(paragraphIds(context), ['p1a', 'p1b', 'p9a', 'p9b', 'p17a', 'p17b']);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  assert.deepStrictEqual(rows.map((r) => r[col.PARAGRAPH - 1]), [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(rows[5][col.TITLE - 1], '一');
  assert.strictEqual(rows[0][col.VOLUME - 1], 'melos');
  const json = Object.values(context.__files).find((f) => f.name === 'melos.paragraphs.json');
  assert.strictEqual(JSON.parse(json.content).chapters[0].paragraphs.length, 6);
});

test('小説の取り込み（画像）: 画像は名前の順に1枚ずつ起こし、まとめて「画像」の巻にする', () => {
  const context = novelContext({ files: [
    { id: 'img-2', name: 'p002.png', content: '' }, { id: 'img-1', name: 'p001.png', content: '' }
  ] });
  context.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1,
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'i-' + payload.drive_file_id, number: 1, text: payload.filename, kind: '地の文', rubies: [], break_before: false }] }]
  });

  vm.runInContext('ingestNovel()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.filename);
  assert.deepStrictEqual(sent, ['p001.png', 'p002.png']);
  assert.deepStrictEqual(paragraphIds(context), ['i-img-1', 'i-img-2']);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  assert.strictEqual(context.__novelSheet().rows[0][col.VOLUME - 1], '画像');
  assert.ok(Object.values(context.__files).some((f) => f.name === '画像.paragraphs.json'));
});

test('小説の取り込み（画像）: 見出しの無い画像は作品名の1章になり、分け目の段落と名前がつながる', () => {
  const context = novelContext({ files: [1, 2, 3].map((n) => ({ id: 'img-' + n, name: 'p00' + n + '.png', content: '' })) });
  const texts = {
    'p001.png': ['朝になった。', '巳之助は長い峠の道を朝から夕方まで休まずに歩いて、足の'],
    'p002.png': ['裏が痛くなった。', '夜になった。'], 'p003.png': ['次の朝になった。']
  };
  context.__ingestFor = (payload) => {
    const name = payload.filename.replace('.png', '');
    return {
      title: name, author: '', colophon: '', paragraph_count: 2, source_pages: null, method: 'transcription',
      chapters: [{ title: name, paragraphs: texts[payload.filename].map((text, i) => ({
        paragraph_id: name + '-' + i, number: i + 1, text, kind: '地の文', rubies: [], break_before: false
      })) }],
      part: { head: name === 'p002' ? 'continues' : 'new', tail_break: false, name_counts: { 巳之助: 5 } }
    };
  };
  // 途中で止めて再開しても同じになる
  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 0;', context);
  vm.runInContext('ingestNovel()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const firstRows = JSON.stringify(context.__novelSheet().rows.slice(0, 2));
  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 60000;', context);
  context.__alertAnswers.push('YES');
  vm.runInContext('ingestNovel()', context);

  const rows = context.__novelSheet().rows;
  assert.deepStrictEqual(rows.map((r) => [r[col.TITLE - 1], r[col.PARAGRAPH - 1], r[col.PARAGRAPH_ID - 1]]), [
    [NOVEL, 1, 'p001-0'], [NOVEL, 2, 'p001-1'], [NOVEL, 3, 'p002-1'], [NOVEL, 4, 'p003-0']
  ]);
  assert.strictEqual(JSON.stringify(rows.slice(0, 2)), firstRows, '書いた行は書き換えない');
  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.characters);
  assert.deepStrictEqual(sent, [undefined, ['巳之助'], ['巳之助']]);

  // 分析には、つないだ本文が1つの章として1回で送られる
  vm.runInContext('runTextAnnotation()', context);
  const annotate = context.__calls.filter((c) => c.url.endsWith('/annotate-text'));
  assert.strictEqual(annotate.length, 1);
  assert.strictEqual(annotate[0].payload.paragraphs[1].text, texts['p001.png'][1] + '裏が痛くなった。');
});

test('小説の取り込み（画像）: 文字起こしの前に、ページ数・費用の見込み・モデルを出し、取り消せば AI を呼ばない', () => {
  const context = novelContext({ files: [1, 2, 3].map((n) => ({ id: 'img-' + n, name: 'p00' + n + '.png', content: '' })) });
  context.__alertAnswers.push('CANCEL');

  vm.runInContext('ingestNovel()', context);

  const shown = context.__alerts[0];
  assert.ok(shown.includes('3 ページ'), shown);
  assert.ok(shown.includes('約 1 円'), shown);
  assert.ok(shown.includes('gemini-3.5-flash-lite'), shown);
  assert.strictEqual(context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).length, 0);
});

test('小説の取り込み（画像）: ページの番号が飛んでいれば、文字に起こす前に知らせる', () => {
  const context = novelContext({ files: [1, 2, 4].map((n) => ({ id: 'img-' + n, name: 'p00' + n + '.png', content: '' })) });
  context.__alertAnswers.push('CANCEL');

  vm.runInContext('ingestNovel()', context);

  assert.ok(context.__alerts[0].includes('番号の抜け'), context.__alerts[0]);
  assert.ok(context.__alerts[0].includes('3'), context.__alerts[0]);
  assert.strictEqual(context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).length, 0);
});

test('小説の取り込み（PDF）: 最初の 8 ページの前と、全ページ数が分かった後の 2 回、費用を確かめる', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = (payload) => Object.assign(pdfIngest(payload), { method: 'transcription' });
  context.__alertAnswers.push('OK', 'CANCEL');

  vm.runInContext('ingestNovel()', context);

  assert.ok(context.__alerts[0].includes('8 ページ'), context.__alerts[0]);
  assert.ok(context.__alerts[0].includes('文字の層があれば'), context.__alerts[0]);
  assert.ok(context.__alerts[1].includes('残り 12 ページ'), context.__alerts[1]);
  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.page_range);
  assert.deepStrictEqual(sent, [[1, 8]], '取り消したら残りを送らない');
  assert.deepStrictEqual(paragraphIds(context), ['p1a', 'p1b'], '済んだ分は残す');

  // もう一度選ぶと、続きから（済んだ 8 ページは送り直さない）
  context.__alertAnswers.push('YES');
  vm.runInContext('ingestNovel()', context);
  const again = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.page_range);
  assert.deepStrictEqual(again, [[1, 8], [9, 16], [17, 20]]);
});

test('小説の取り込み（PDF）: 文字の層で読めたら、2 回目の確認は出ない（費用がかからない）', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = (payload) => Object.assign(pdfIngest(payload), { source_pages: null, method: 'text_layer' });

  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(context.__alerts.filter((a) => a.includes('AI で文字に起こす')).length, 1);
});

test('小説の取り込み（画像）: 文字起こしの見込みを費用の記録に足し、上限に達したら次の画像を送らずに止める', () => {
  const context = novelContext({ files: [1, 2, 3, 4, 5].map((n) => ({ id: 'img-' + n, name: 'p00' + n + '.png', content: '' })) });
  context.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription',
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'i-' + payload.drive_file_id, number: 1, text: payload.filename, kind: '地の文', rubies: [], break_before: false }] }]
  });

  vm.runInContext('ingestNovel()', context);

  // 実績は返らないので、見込み（5 ページ 1.4 円）を足す
  const cost = Object.values(context.__files).find((f) => f.name === '分析の費用.json');
  assert.ok(cost, '費用の記録がある');
  assert.ok(Math.abs(JSON.parse(cost.content).total - 1.4) < 1e-6, cost.content);

  // 文字起こしの上限と比べる額が 1.9 円のとき、上限 2 円なら 1 枚目（0.28 円）で超えるので送らない
  // （分析の積み上げ since とは別に持つ。12/27 のレビューの指摘）
  const limited = novelContext({ files: [
    { id: 'img-1', name: 'p001.png', content: '' },
    { id: 'cost-1', name: '分析の費用.json', content: JSON.stringify({ total: 1.9, since: 0, transcribeSince: 1.9 }) }
  ] });
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('NOVEL_COST_LIMIT_YEN', '2')", limited);
  vm.runInContext('ingestNovel()', limited);
  assert.strictEqual(limited.__calls.filter((c) => c.url.endsWith('/novel/ingest')).length, 0);
  assert.ok(limited.__alerts.some((a) => a.includes('上限')), limited.__alerts.join('\n---\n'));
});

test('小説の取り込み（画像）: API が使用量を返せば、見込みではなく実績を費用の記録に足す', () => {
  const context = novelContext({ files: [1, 2].map((n) => ({ id: 'img-' + n, name: 'p00' + n + '.png', content: '' })) });
  context.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription',
    usage: { cost_usd: 0.01 },
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'u-' + payload.drive_file_id, number: 1, text: payload.filename, kind: '地の文', rubies: [], break_before: false }] }]
  });

  vm.runInContext('ingestNovel()', context);

  const cost = Object.values(context.__files).find((f) => f.name === '分析の費用.json');
  // 0.01 ドル × 160 円 × 2 枚 = 3.2 円（見込みなら 0.56 円）
  assert.ok(Math.abs(JSON.parse(cost.content).total - 3.2) < 1e-6, cost.content);
});

test('小説の取り込み（PDF）: 時間切れで止まっても、次の実行で続きから進み、行は重ならない', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = pdfIngest;
  // 1回の実行で 1 回分だけ進むようにする
  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 0;', context);

  vm.runInContext('ingestNovel()', context);
  assert.deepStrictEqual(paragraphIds(context), ['p1a', 'p1b']);
  assert.ok(context.__alerts.some((a) => a.includes('一時停止')));

  context.__alertAnswers.push('YES');
  vm.runInContext('ingestNovel()', context);
  context.__alertAnswers.push('YES');
  vm.runInContext('ingestNovel()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.page_range);
  assert.deepStrictEqual(sent, [[1, 8], [9, 16], [17, 20]]);
  assert.deepStrictEqual(paragraphIds(context), ['p1a', 'p1b', 'p9a', 'p9b', 'p17a', 'p17b']);
  assert.ok(context.__alerts[context.__alerts.length - 1].includes('取り込みました'));
});

test('小説の取り込み（PDF）: 続きを破棄して同じ PDF を選び直すと、取り込み済みとして止める（起こし直すと行が重なる）', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = pdfIngest;
  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 0;', context);
  vm.runInContext('ingestNovel()', context);

  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 60000;', context);
  context.__alertAnswers.push('NO');
  vm.runInContext('ingestNovel()', context);

  const sent = context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.page_range);
  assert.deepStrictEqual(sent, [[1, 8]], '1〜8 ページを起こし直さない');
  assert.deepStrictEqual(paragraphIds(context), ['p1a', 'p1b']);
  assert.match(context.__alerts[context.__alerts.length - 1], /取り込み済み/);
});


// ---- 伝播の影響を調べる（読むだけ） ----

function damagedContext() {
  const context = makeContext({ panelPages: [4, 5, 6], allPages: [4, 5, 6] });
  const col = vm.runInContext('PANELS_COL', context);
  const rows = context.__sheet('panels').rows;
  // 第1話のシーン1（5コマ）の値が、第2話のシーン1（5コマ）に写った状態
  rows.forEach((row, i) => {
    row[col.TITLE - 1] = i < 5 ? '第1話' : (i < 10 ? '第2話' : '第3話');
    row[col.SCENE - 1] = 1;
    if (i < 10) {
      row[col.SUBJECT - 1] = '斉藤';
      row[col.MID_CAT - 1] = '葛藤';
      row[col.SYNOPSIS - 1] = '研修医の夜';
    } else {
      row[col.SUBJECT - 1] = '出久';
      row[col.SYNOPSIS - 1] = '別の夜';
    }
  });
  return context;
}

test('伝播の影響: 怪しいシーンの一覧を出し、シートの値は変えない', () => {
  const context = damagedContext();
  const before = JSON.stringify(context.__sheets);

  vm.runInContext('checkPropagationDamage()', context);

  assert.strictEqual(JSON.stringify(context.__sheets), before, 'シートは変わらない');
  assert.strictEqual(context.__dialogs.length, 1);
  const html = context.__dialogs[0].html;
  assert.ok(html.includes('確度高 1'), html);
  assert.ok(html.includes(WORK + '\t' + VOLUME + '\t第2話\t1\t主語・中カテゴリ・あらすじ\t高\t5\t' + VOLUME + ' 第1話'));
  assert.ok(!html.includes('第3話\t1'));
  // 表を選ぶ手間を省くボタン（クリップボードは GAS の枠の中では使えないことがあるので、選ぶだけ）
  assert.ok(/<button[^>]*onclick="[^"]*\.select\(\)/.test(html), html);
});

test('伝播の影響: 怪しいシーンが無ければ、そう伝える', () => {
  const context = makeContext({ panelPages: [4], allPages: [4] });
  vm.runInContext('checkPropagationDamage()', context);
  assert.ok(context.__alerts.some((a) => a.includes('見つかりませんでした')));
});

test('伝播の影響: メニューの「確認」の並びにある', () => {
  const context = defaultContext();
  vm.runInContext('onOpen()', context);
  const top = context.__menus.find((menu) => menu.title === 'コマ注釈');
  assert.ok(top.items.some((item) => item.handler === 'checkPropagationDamage'));
});


test('承認者の確認: 読むだけで、伝播の影響があれば次に押すものを示す', () => {
  const context = damagedContext();
  const before = JSON.stringify(context.__sheets);

  vm.runInContext('checkForApprover()', context);

  assert.strictEqual(JSON.stringify(context.__sheets), before, 'シートは変わらない');
  const html = context.__dialogs[0].html;
  assert.ok(html.includes('次に押すもの'), html);
  assert.ok(html.includes('伝播'), html);
});

function approverApiContext(code) {
  const context = defaultContext();
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('API_URL', 'https://api.example/');" +
    "PropertiesService.getScriptProperties().setProperty('API_KEY', 'k');", context);
  context.__fetched = [];
  context.UrlFetchApp = {
    fetch: (url, params) => {
      context.__fetched.push({ url, payload: params && params.payload ? JSON.parse(params.payload) : null });
      return { getResponseCode: () => code, getContentText: () => '{"detail":"x"}' };
    }
  };
  return context;
}

test('承認者の確認: API の鍵を、AI を呼ばない要求（知らないモデル → 400）で確かめる', () => {
  const context = approverApiContext(400);

  vm.runInContext('checkForApprover()', context);

  assert.strictEqual(context.__fetched.length, 1);
  assert.match(context.__fetched[0].url, /^https:\/\/api\.example\/novel\/ingest$/);
  assert.strictEqual(context.__fetched[0].payload.model, 'no-such-model', 'モデルの確かめで止まり、Drive も AI も呼ばない');
  assert.ok(!context.__dialogs[0].html.includes('API_KEY'), context.__dialogs[0].html);
});

test('承認者の確認: API の鍵が違えば（401）、API_KEY を直すことを示す', () => {
  const context = approverApiContext(401);

  vm.runInContext('checkForApprover()', context);

  assert.ok(context.__dialogs[0].html.includes('API_KEY'), context.__dialogs[0].html);
});

test('承認者の確認: API が例外で繋がらなくても、確認の画面は出る', () => {
  const context = approverApiContext(400);
  context.UrlFetchApp = { fetch: () => { throw new Error('DNS error'); } };

  vm.runInContext('checkForApprover()', context);

  assert.ok(context.__dialogs[0].html.includes('DNS error'), context.__dialogs[0].html);
});

test('承認者の確認: 移行の前でも止まらず、★ を押すように示す', () => {
  const context = preSplitContext([WORK]);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  context.__sheets.panels = makeSheetWithHeaders('panels', Array.from(headers), [
    legacyPanelRow(context, headers, WORK, 4, 'p004-a')
  ]);

  vm.runInContext('checkForApprover()', context);

  const html = context.__dialogs[0].html;
  assert.ok(html.includes('★ 最初にこれを押す'), html);
  assert.ok(!context.__alerts.some((a) => a.includes('先に初期セットアップ')), '移行を促す警告では止めない');
});

test('承認者の確認: メニューの一番上の近くにある', () => {
  const context = defaultContext();
  vm.runInContext('onOpen()', context);
  const top = context.__menus.find((menu) => menu.title === 'コマ注釈');
  assert.ok(top.items.slice(0, 3).some((item) => item.handler === 'checkForApprover'));
});

// ---- 伝播の影響を戻す（PropagationRestore.gs） ----

const COPY_URL = 'https://docs.google.com/spreadsheets/d/copy_of_old_version_0001/edit';

/** 伝播の前の版のコピーを用意する。第2話のシーン1は元の値を持つ。 */
function restoreContext() {
  const context = damagedContext();
  const col = vm.runInContext('PANELS_COL', context);
  const headers = vm.runInContext('PANELS_HEADERS', context);
  const current = context.__sheet('panels');
  const oldRows = current.rows.map((row, i) => {
    const copy = row.slice();
    if (i >= 5 && i < 10) {
      copy[col.SUBJECT - 1] = '出久';
      copy[col.MID_CAT - 1] = '到来';
      copy[col.SYNOPSIS - 1] = i === 9 ? '' : '第2話の元のあらすじ';
    }
    return copy;
  });
  // 古い版は列の並びが違うことがある（見出しの名前で読むことを確かめる）
  const order = headers.map((_, i) => i).reverse();
  const copySheet = makeSheetWithHeaders(current.getName(), order.map((i) => headers[i]),
    oldRows.map((row) => order.map((i) => row[i])));
  context.__opened = [];
  context.SpreadsheetApp.openById = (id) => {
    context.__opened.push(id);
    return { getSheetByName: (name) => (name === current.getName() ? copySheet : null) };
  };
  return context;
}

test('戻す（比べる）: 版のコピーと今の値を並べて見せ、シートは変えない', () => {
  const context = restoreContext();
  const before = JSON.stringify(context.__sheets);
  context.__promptAnswers.push(COPY_URL);

  vm.runInContext('comparePropagationRestore()', context);

  assert.strictEqual(JSON.stringify(context.__sheets), before, 'シートは変わらない');
  assert.deepStrictEqual(context.__opened, ['copy_of_old_version_0001']);
  const html = context.__dialogs[0].html;
  assert.ok(html.includes('版の値に戻す 14'), html);
  assert.ok(html.includes('版では空 1 / 版にこのコマが無い 0'), html);
  assert.ok(html.includes(WORK + '\t' + VOLUME + '\t第2話\t1\tp005-aaa1\tあらすじ\t研修医の夜\t第2話の元のあらすじ\t版の値に戻す'), html);
  assert.ok(html.includes('承認'), '書き戻しは承認の後だと伝える');
});

test('戻す（比べる）: URL が読めなければ、開かずに止める', () => {
  const context = restoreContext();
  context.__promptAnswers.push('コピーのURLです');
  vm.runInContext('comparePropagationRestore()', context);
  assert.deepStrictEqual(context.__opened, []);
  assert.ok(context.__alerts.some((a) => a.includes('URL')));
});

test('戻す（書き戻す）: 承認の印が無ければ、何も書かない', () => {
  const context = restoreContext();
  context.__promptAnswers.push(COPY_URL);
  vm.runInContext('comparePropagationRestore()', context);
  const before = JSON.stringify(context.__sheets);

  context.__alertAnswers.push('YES');
  vm.runInContext('restorePropagationValues()', context);

  assert.strictEqual(JSON.stringify(context.__sheets), before);
  assert.ok(context.__alerts.some((a) => a.includes('承認')));
});

test('戻す（書き戻す）: 承認の後は「版の値に戻す」の欄だけを panel_id で書き、印は1回で消える', () => {
  const context = restoreContext();
  const col = vm.runInContext('PANELS_COL', context);
  context.__promptAnswers.push(COPY_URL);
  vm.runInContext('comparePropagationRestore()', context);
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('PROPAGATION_RESTORE_APPROVED', 'TRUE')", context);
  const rows = context.__sheet('panels').rows;
  rows[6][col.NOTE - 1] = '分析者のメモ';

  context.__alertAnswers.push('YES');
  vm.runInContext('restorePropagationValues()', context);

  assert.deepStrictEqual(rows.slice(5, 10).map((r) => r[col.SUBJECT - 1]), ['出久', '出久', '出久', '出久', '出久']);
  assert.deepStrictEqual(rows.slice(5, 10).map((r) => r[col.SYNOPSIS - 1]),
    ['第2話の元のあらすじ', '第2話の元のあらすじ', '第2話の元のあらすじ', '第2話の元のあらすじ', '研修医の夜']);
  assert.deepStrictEqual(rows.slice(0, 5).map((r) => r[col.SYNOPSIS - 1]), Array(5).fill('研修医の夜'), '出どころの話は変えない');
  assert.strictEqual(rows[6][col.NOTE - 1], '分析者のメモ');
  assert.strictEqual(vm.runInContext("PropertiesService.getScriptProperties().getProperty('PROPAGATION_RESTORE_APPROVED')", context), null);

  // 2回目は印が無いので書かない
  rows[5][col.SUBJECT - 1] = '手で直した';
  context.__alertAnswers.push('YES');
  vm.runInContext('restorePropagationValues()', context);
  assert.strictEqual(rows[5][col.SUBJECT - 1], '手で直した');
});

test('戻す（書き戻す）: 確かめる問いで「いいえ」なら書かず、印も残す', () => {
  const context = restoreContext();
  context.__promptAnswers.push(COPY_URL);
  vm.runInContext('comparePropagationRestore()', context);
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('PROPAGATION_RESTORE_APPROVED', 'TRUE')", context);
  const before = JSON.stringify(context.__sheets);
  context.__alertAnswers.push('NO');
  vm.runInContext('restorePropagationValues()', context);
  assert.strictEqual(JSON.stringify(context.__sheets), before);
  assert.strictEqual(vm.runInContext("PropertiesService.getScriptProperties().getProperty('PROPAGATION_RESTORE_APPROVED')", context), 'TRUE');
});

test('戻す: メニューの「確認」の並びに、比べる・書き戻すがある', () => {
  const context = defaultContext();
  vm.runInContext('onOpen()', context);
  const top = context.__menus.find((menu) => menu.title === 'コマ注釈');
  assert.ok(top.items.some((item) => item.handler === 'comparePropagationRestore'));
  assert.ok(top.items.some((item) => item.handler === 'restorePropagationValues'));
});

// ---- 小説のビューワー（NovelViewer.gs） ----

// vm の別レルムの値を比べられる形にする
const norm = (value) => JSON.parse(JSON.stringify(value));

function viewerContext() {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext('runTextAnnotation()', context);
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ', ''], [['甲', '衝突', '口論', '決闘']]);
  return context;
}

test('小説のビューワー: 章の段落を、JSON の本文とシートの値を合わせて返す', () => {
  const context = viewerContext();
  const data = norm(vm.runInContext("getNovelViewerData('', '')", context));

  assert.strictEqual(data.work, NOVEL);
  assert.deepStrictEqual(data.chapters, [
    { volume: 'hashire_merosu', title: '試しの話' }, { volume: 'hashire_merosu', title: '二' }
  ]);
  assert.deepStrictEqual(data.rows.map((r) => r.paragraph_id), ['ta', 'tb', 'tc']);
  assert.strictEqual(data.rows[0].text, 'メロスは激怒した。');
  assert.strictEqual(data.rows[1].kind, '会話');
  assert.strictEqual(data.rows[1].speaker, 'メロス');
  assert.strictEqual(data.rows[0].midCat, '衝突');
  assert.deepStrictEqual(data.categories, [{ domain: '甲', mid: '衝突', subs: ['口論', '決闘'] }]);

  const second = norm(vm.runInContext("getNovelViewerData('hashire_merosu', '二')", context));
  assert.deepStrictEqual(second.rows.map((r) => r.paragraph_id), ['td']);
});

test('小説のビューワー: 開いて読むだけなら、シートは変わらない', () => {
  const context = viewerContext();
  const before = JSON.stringify(context.__novelSheet().rows);
  vm.runInContext("getNovelViewerData('', '')", context);
  assert.strictEqual(JSON.stringify(context.__novelSheet().rows), before);
});

test('小説のビューワー: 保存は paragraph_id で突き合わせ、決まった列だけに書く', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  rows[2][col.NOTE - 1] = '分析者のメモ';

  const result = norm(vm.runInContext(`saveNovelViewerChanges(${JSON.stringify(NOVEL)}, [
    { paragraph_id: 'tc', values: { scene: 3, synopsis: '走り出す', midCat: '到来', NOTE: '書かない', flashback: true } },
    { paragraph_id: 'zz', values: { scene: 9 } }
  ])`, context));

  assert.strictEqual(result.updated, 1);
  assert.strictEqual(rows[2][col.SCENE - 1], 3);
  assert.strictEqual(rows[2][col.SYNOPSIS - 1], '走り出す');
  assert.strictEqual(rows[2][col.MID_CAT - 1], '到来');
  assert.strictEqual(rows[2][col.FLASHBACK - 1], true);
  assert.strictEqual(rows[2][col.NOTE - 1], '分析者のメモ');
  assert.strictEqual(rows[0][col.SCENE - 1], 1);
});

test('小説のビューワー: シートでまだ分析していない段落（シーンが空）には書かない', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  rows[3][col.SCENE - 1] = '';
  rows[3][col.SYNOPSIS - 1] = '';
  const id = rows[3][col.PARAGRAPH_ID - 1];

  const result = norm(vm.runInContext(`saveNovelViewerChanges(${JSON.stringify(NOVEL)}, [
    { paragraph_id: ${JSON.stringify(id)}, values: { scene: 4, synopsis: '先に書いた' } }
  ])`, context));

  assert.strictEqual(result.updated, 0);
  assert.strictEqual(rows[3][col.SCENE - 1], '');
  assert.strictEqual(rows[3][col.SYNOPSIS - 1], '');
});

test('小説のビューワー: 開いた後に作業中の作品が変わっていたら、保存しない', () => {
  const context = viewerContext();
  assert.throws(() => vm.runInContext("saveNovelViewerChanges('別の作品', [])", context), /作品/);
});


// ---- 小説の本文の直し（NovelEdit.gs。設計は docs/NOVEL_TEXT_EDIT.md） ----

const NOVEL_VOLUME = 'hashire_merosu';

/** 元の取り込みの本文と、直した本文の JSON。無ければ null。 */
function novelJson(context, suffix) {
  const file = Object.values(context.__files).find((f) => f.name === NOVEL_VOLUME + suffix);
  return file ? JSON.parse(file.content) : null;
}

/** 画面の保存を呼ぶ。revision を省くと、今の版で送る。 */
function saveEdits(context, request) {
  const edited = novelJson(context, '.edited.json');
  const full = Object.assign({
    volume: NOVEL_VOLUME, revision: edited ? edited.revision : 0, ops: [], changes: []
  }, request);
  return norm(vm.runInContext(
    `saveNovelEdits(${JSON.stringify(NOVEL)}, ${JSON.stringify(full)})`, context));
}

/** paragraph_id → 「本文の直し」の印。 */
function editMarks(context) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  return Object.fromEntries(context.__novelSheet().rows
    .filter((row) => row[col.PARAGRAPH_ID - 1])
    .map((row) => [row[col.PARAGRAPH_ID - 1], row[col.TEXT_EDIT - 1] || '']));
}

function novelRow(context, id) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  return context.__novelSheet().rows.find((row) => row[col.PARAGRAPH_ID - 1] === id);
}

test('本文の直し: 書き換えは別の JSON に置き、元の取り込みの本文は変えない', () => {
  const context = viewerContext();
  const before = JSON.stringify(novelJson(context, '.paragraphs.json'));

  const result = saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: 'メロスは、激怒した。' }] });

  assert.strictEqual(result.revision, 1);
  assert.strictEqual(JSON.stringify(novelJson(context, '.paragraphs.json')), before);
  const edited = novelJson(context, '.edited.json');
  assert.strictEqual(edited.chapters[0].paragraphs[0].text, 'メロスは、激怒した。');
  assert.strictEqual(edited.chapters[0].paragraphs[0].paragraph_id, 'ta', 'ID は変えない');
});

test('本文の直し: シートは冒頭と印だけが変わり、分析の値はそのまま', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const before = context.__novelSheet().rows.map((row) => row.slice(0, 23));

  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: 'メロスは、激怒した。' }] });

  assert.strictEqual(novelRow(context, 'ta')[col.OPENING - 1], 'メロスは、激怒した。');
  assert.deepStrictEqual(editMarks(context), { ta: '本文（要再分析）', tb: '', tc: '', td: '' });
  before[0][col.OPENING - 1] = 'メロスは、激怒した。';
  assert.deepStrictEqual(context.__novelSheet().rows.map((row) => row.slice(0, 23)), before);
});

/** 「本文の直し」の列が無かった前の版の段落のシートに置き換える。 */
function useOldParagraphSheet(context, extraHeaders, extraCells) {
  const headers = vm.runInContext('PARAGRAPHS_HEADERS', context);
  const old = Array.from(headers).filter((name) => name !== '本文の直し');
  assert.strictEqual(old.length, 23);
  const rows = context.__novelSheet().rows.map((row) => row.slice(0, 23).concat(extraCells || []));
  const sheet = makeSheet('paragraphs_' + NOVEL, 23, rows);
  rows[-1] = old.concat(extraHeaders || []);
  context.__sheets['paragraphs_' + NOVEL] = sheet;
  return sheet;
}

test('段落のシートの移行: 初期セットアップで「本文の直し」の列が末尾に足され、今の値は動かない', () => {
  const context = viewerContext();
  const sheet = useOldParagraphSheet(context);
  const before = sheet.rows.map((row) => row.slice());

  vm.runInContext('setupSheets()', context);

  assert.deepStrictEqual(Array.from(sheet.rows[-1]), Array.from(vm.runInContext('PARAGRAPHS_HEADERS', context)));
  assert.strictEqual(sheet.rows[-1][23], '本文の直し');
  assert.deepStrictEqual(sheet.rows.map((row) => row.slice(0, 23)), before);
});

test('段落のシートの移行: 分析者が右に足した列は消さず、1つ右へ移す', () => {
  const context = viewerContext();
  const sheet = useOldParagraphSheet(context, ['私のメモ', ''], ['大事', '見出しの無い列']);

  vm.runInContext('setupSheets()', context);
  vm.runInContext('setupSheets()', context);

  assert.deepStrictEqual(Array.from(sheet.rows[-1]).slice(22), ['作品', '本文の直し', '私のメモ', '']);
  assert.deepStrictEqual(sheet.rows[0].slice(22), [NOVEL, '', '大事', '見出しの無い列']);
});

test('段落のシートの移行: 列の順が違っていても、見出しの名前で対応づける', () => {
  const context = viewerContext();
  const sheet = useOldParagraphSheet(context);
  const before = sheet.rows.map((row) => row.slice());
  // 「備考」（12 列目）と「あらすじ」（13 列目）を入れ替えたシート
  [sheet.rows[-1], ...sheet.rows].forEach((row) => { [row[11], row[12]] = [row[12], row[11]]; });

  vm.runInContext('setupSheets()', context);

  assert.deepStrictEqual(sheet.rows.map((row) => row.slice(0, 23)), before);
});

test('段落のシートの移行: 初期セットアップをしなくても、直しを保存すれば列が移る', () => {
  const context = viewerContext();
  const sheet = useOldParagraphSheet(context, ['私のメモ'], ['大事']);
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  assert.strictEqual(sheet.rows[-1][23], '本文の直し');
  assert.strictEqual(sheet.rows[0][24], '大事');
  assert.strictEqual(editMarks(context).ta, '本文（要再分析）');
});

test('シーン値を伝播: 論理削除した段落の値は使わず、その行も書き換えない', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const [ta, tb] = ['ta', 'tb'].map((id) => novelRow(context, id));
  ta[col.DELETED - 1] = true;
  ta[col.SUBJECT - 1] = '消した行の主語';
  tb[col.SUBJECT - 1] = '生きた行の主語';

  vm.runInContext('propagateSceneValues()', context);

  assert.strictEqual(tb[col.SUBJECT - 1], '生きた行の主語');
  assert.strictEqual(ta[col.SUBJECT - 1], '消した行の主語');
});

test('本文の直し: まだ分析していない段落には「要再分析」を付けない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  assert.strictEqual(editMarks(context).ta, '本文');
});

test('本文の直し: ビューワーは直した本文・元の本文・要再分析の章を返す', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });

  const data = norm(vm.runInContext("getNovelViewerData('', '')", context));

  assert.strictEqual(data.revision, 1);
  assert.strictEqual(data.rows[0].text, '直した。');
  assert.strictEqual(data.rows[0].originalText, 'メロスは激怒した。');
  assert.strictEqual(data.rows[0].restorable, true);
  assert.strictEqual(data.rows[0].mark, '本文（要再分析）');
  assert.strictEqual(data.rows[1].originalText, undefined);
  assert.deepStrictEqual(data.chapters, [
    { volume: NOVEL_VOLUME, title: '試しの話', stale: true }, { volume: NOVEL_VOLUME, title: '二' }
  ]);
});

test('本文の直し: 画面を開いた後にほかで直されていたら、何も書かずに止める', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '先の直し。' }] });
  assert.throws(() => saveEdits(context, {
    revision: 0, ops: [{ op: 'text', id: 'ta', text: '後の直し。' }],
    changes: [{ paragraph_id: 'ta', values: { synopsis: '書かない' } }]
  }), /開き直/);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  assert.strictEqual(novelJson(context, '.edited.json').chapters[0].paragraphs[0].text, '先の直し。');
  assert.notStrictEqual(novelRow(context, 'ta')[col.SYNOPSIS - 1], '書かない');
});

test('本文の直し: 取り込みの途中の巻は直せない', () => {
  const context = viewerContext();
  vm.runInContext(`saveNovelIngestProgress_({ work: ${JSON.stringify(NOVEL)}, volume: '${NOVEL_VOLUME}', units: [1, 2], next: 1 })`, context);
  assert.throws(() => saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] }), /取り込みの途中/);
  assert.strictEqual(novelJson(context, '.edited.json'), null);
});

test('本文の直し: 本文とシーンの直しを、1回の保存で両方書く', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const result = saveEdits(context, {
    ops: [{ op: 'text', id: 'ta', text: '直した。' }],
    changes: [{ paragraph_id: 'ta', values: { synopsis: '新しいあらすじ' } }]
  });
  assert.strictEqual(result.updated, 1);
  assert.strictEqual(novelRow(context, 'ta')[col.SYNOPSIS - 1], '新しいあらすじ');
  assert.strictEqual(novelRow(context, 'ta')[col.OPENING - 1], '直した。');
});

test('本文の直し: シーンの直しだけなら、直した本文のファイルも印も作らない', () => {
  const context = viewerContext();
  saveEdits(context, { changes: [{ paragraph_id: 'ta', values: { synopsis: '新しいあらすじ' } }] });
  assert.strictEqual(novelJson(context, '.edited.json'), null);
  assert.deepStrictEqual(editMarks(context), { ta: '', tb: '', tc: '', td: '' });
});

test('本文の直し: 「分析はこのままでよい」で、その章の要再分析だけを外す', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }, { op: 'text', id: 'td', text: '次の朝だ。' }] });
  saveEdits(context, { title: '試しの話', dismissStale: true });
  assert.deepStrictEqual(editMarks(context), { ta: '本文', tb: '', tc: '', td: '本文（要再分析）' });
});

test('本文の直し: 分析し直すと、直した本文を送り、要再分析が外れて種類は残る', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }, { op: 'text', id: 'td', text: '次の朝だ。' }] });
  ['ta', 'tb', 'tc'].forEach((id) => { novelRow(context, id)[col.SCENE - 1] = ''; });
  const sentBefore = context.__calls.length;

  vm.runInContext('runTextAnnotation()', context);

  const sent = context.__calls.slice(sentBefore).filter((c) => c.url.endsWith('/annotate-text'));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].payload.paragraphs[0].text, '直した。');
  assert.deepStrictEqual(editMarks(context), { ta: '本文', tb: '', tc: '', td: '本文（要再分析）' });
});

test('本文の直し: 直した後に同じ TXT を取り込み直しても、止まらず、直しも残る', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  const rows = JSON.stringify(context.__novelSheet().rows);
  const edited = JSON.stringify(novelJson(context, '.edited.json'));

  vm.runInContext('ingestNovel()', context);

  assert.match(context.__alerts[context.__alerts.length - 1], /直した本文/);
  assert.strictEqual(JSON.stringify(context.__novelSheet().rows), rows);
  assert.strictEqual(JSON.stringify(novelJson(context, '.edited.json')), edited);
});

test('本文の直し: 直した後に違う TXT を取り込むと、今までどおり書かずに止める', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  const original = JSON.stringify(novelJson(context, '.paragraphs.json'));
  context.__ingestFor = () => {
    const changed = ingestResponse();
    changed.chapters[0].paragraphs[1].paragraph_id = 'tz';
    return changed;
  };
  vm.runInContext('ingestNovel()', context);
  assert.match(context.__alerts[context.__alerts.length - 1], /前回と違/);
  assert.strictEqual(JSON.stringify(novelJson(context, '.paragraphs.json')), original);
});

test('本文の直し: 元の本文と同じに書き換えると、直しの記録が消える', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: 'メロスは激怒した。' }] });
  assert.strictEqual(novelJson(context, '.edited.json').chapters[0].paragraphs[0].edits, undefined);
  assert.strictEqual(editMarks(context).ta, '元に戻した（要再分析）');
});

test('本文の直し: 巻を元の取り込みの本文に戻せる（分析の値は残る）', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }, { op: 'text', id: 'td', text: '次の朝だ。' }] });

  const result = norm(vm.runInContext(
    `restoreNovelVolume(${JSON.stringify(NOVEL)}, '${NOVEL_VOLUME}', 1)`, context));

  assert.strictEqual(result.revision, 2);
  assert.deepStrictEqual(novelJson(context, '.edited.json').chapters, novelJson(context, '.paragraphs.json').chapters);
  assert.strictEqual(novelRow(context, 'ta')[col.OPENING - 1], 'メロスは激怒した。');
  assert.strictEqual(novelRow(context, 'ta')[col.MID_CAT - 1], '衝突');
  assert.deepStrictEqual(editMarks(context),
    { ta: '元に戻した（要再分析）', tb: '', tc: '', td: '元に戻した（要再分析）' });
});

test('本文の直し: AI と人の比較は、直した後も同じ段落どうしで比べる', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  vm.runInContext('compareAiWithSheet()', context);
  const html = context.__dialogs[context.__dialogs.length - 1].html;
  assert.match(html, /突き合わせた段落: 4（AI の記録だけにある 0・シートだけにある 0）/);
});


/** シートの並びの、論理削除していない段落の ID。 */
function liveIds(context) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  return context.__novelSheet().rows
    .filter((row) => row[col.PARAGRAPH_ID - 1] && row[col.DELETED - 1] !== true)
    .map((row) => row[col.PARAGRAPH_ID - 1]);
}

function novelCell(context, id, key) {
  return novelRow(context, id)[vm.runInContext('PARAGRAPHS_COL', context)[key] - 1];
}

function editedTexts(context) {
  return novelJson(context, '.edited.json').chapters.map((c) => c.paragraphs.map((p) => p.paragraph_id + ':' + p.text));
}

test('段落をつなぐ: 前の ID を残し、後ろの行は値を残したまま論理削除する', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  novelRow(context, 'tb')[col.NOTE - 1] = '分析者のメモ';
  novelRow(context, 'tb')[col.CHECKED - 1] = true;
  const before = novelRow(context, 'tb').slice(0, 21);

  saveEdits(context, { ops: [{ op: 'merge', id: 'tb', into: 'ta' }] });

  assert.deepStrictEqual(editedTexts(context), [['ta:メロスは激怒した。「待て」', 'tc:空は青い。'], ['td:次の朝。']]);
  assert.deepStrictEqual(liveIds(context), ['ta', 'tc', 'td']);
  assert.strictEqual(context.__novelSheet().rows.length, 4, '行は物理削除しない');
  assert.deepStrictEqual(novelRow(context, 'tb').slice(0, 21), before, 'シーン番号も含めて値を残す');
  assert.strictEqual(novelCell(context, 'ta', 'OPENING'), 'メロスは激怒した。「待て」');
  assert.strictEqual(novelCell(context, 'tc', 'PARAGRAPH'), 2, '章の中の番号を振り直す');
  assert.deepStrictEqual(editMarks(context), { ta: '切れ目（要再分析）', tb: '前の段落とつないだ', tc: '', td: '' });
});

test('段落を分ける: 前半が元の ID、後半は新しい ID で、元の行のすぐ下に入る', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  Object.assign(novelRow(context, 'ta'), { [col.NOTE - 1]: 'メモ', [col.CHECKED - 1]: true, [col.SPEAKER - 1]: '王' });

  saveEdits(context, { ops: [{ op: 'split', id: 'ta', at: 4, newId: 'ta-s1' }] });

  assert.deepStrictEqual(paragraphIds(context), ['ta', 'ta-s1', 'tb', 'tc', 'td']);
  assert.deepStrictEqual(editedTexts(context)[0], ['ta:メロスは', 'ta-s1:激怒した。', 'tb:「待て」', 'tc:空は青い。']);
  assert.deepStrictEqual(['ta', 'ta-s1', 'tb', 'tc'].map((id) => novelCell(context, id, 'PARAGRAPH')), [1, 2, 3, 4]);
  // シーン単位の項目は複製し、段落単位の項目・話者・備考・確認済は空から始める
  ['VOLUME', 'TITLE', 'SCENE', 'SUBJECT', 'MID_CAT', 'SUB_CAT', 'OBJECT', 'SYNOPSIS', 'SCENE_CHARS',
    'SCENE_EMOTION', 'VIEWPOINT', 'WORK'].forEach((key) => {
    assert.strictEqual(novelCell(context, 'ta-s1', key), novelCell(context, 'ta', key), key);
  });
  assert.deepStrictEqual(['NOTE', 'SPEAKER', 'PARAGRAPH_CHARS', 'PARAGRAPH_EMOTION', 'CHECKED', 'DELETED', 'KIND', 'OPENING']
    .map((key) => novelCell(context, 'ta-s1', key)), ['', '', '', '', false, false, '地の文', '激怒した。']);
  assert.strictEqual(novelCell(context, 'ta', 'NOTE'), 'メモ', '元の行の値は残る');
  assert.strictEqual(editMarks(context)['ta-s1'], '切れ目（要再分析）');
});

test('段落を分ける: 分けた段落も、分析し直すと送られる', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  saveEdits(context, { ops: [{ op: 'split', id: 'ta', at: 4, newId: 'ta-s1' }] });
  vm.runInContext('runTextAnnotation()', context);
  const sent = context.__calls.filter((c) => c.url.endsWith('/annotate-text'));
  assert.deepStrictEqual(sent[0].payload.paragraphs.map((p) => p.paragraph_id), ['ta', 'ta-s1', 'tb', 'tc']);
  assert.notStrictEqual(novelCell(context, 'ta-s1', 'SCENE'), '');
  assert.strictEqual(editMarks(context)['ta-s1'], '切れ目');
});

test('段落を分ける: 分けた段落に、同じ保存でシーンの値も書ける', () => {
  const context = viewerContext();
  saveEdits(context, {
    ops: [{ op: 'split', id: 'ta', at: 4, newId: 'ta-s1' }],
    changes: [{ paragraph_id: 'ta-s1', values: { scene: 2, synopsis: '怒る' } }]
  });
  assert.strictEqual(novelCell(context, 'ta-s1', 'SCENE'), 2);
  assert.strictEqual(novelCell(context, 'ta-s1', 'SYNOPSIS'), '怒る');
  assert.strictEqual(novelCell(context, 'ta', 'SCENE'), 1);
});

test('段落を分ける: 使った ID は、論理削除した後も使い回さない', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'split', id: 'ta', at: 4, newId: 'ta-s1' }] });
  saveEdits(context, { ops: [{ op: 'merge', id: 'ta-s1', into: 'ta' }] });
  const data = norm(vm.runInContext("getNovelViewerData('', '')", context));
  assert.deepStrictEqual(data.splitIds, ['ta-s1']);
  assert.throws(() => saveEdits(context, { ops: [{ op: 'split', id: 'ta', at: 4, newId: 'ta-s1' }] }), /ID/);
});

test('段落を分ける: 分けた所をつなぎ直して元の本文に戻れば、直しの記録が消える', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'split', id: 'ta', at: 4, newId: 'ta-s1' }] });
  saveEdits(context, { ops: [{ op: 'merge', id: 'ta-s1', into: 'ta' }] });
  const paragraph = novelJson(context, '.edited.json').chapters[0].paragraphs[0];
  assert.strictEqual(paragraph.text, 'メロスは激怒した。');
  assert.strictEqual(paragraph.edits, undefined);
  assert.strictEqual(editMarks(context).ta, '元に戻した（要再分析）');
});

test('つなぐ前に戻す: 論理削除した行が、入っていた値のまま戻る', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  novelRow(context, 'tb')[col.NOTE - 1] = '分析者のメモ';
  saveEdits(context, { ops: [{ op: 'merge', id: 'tb', into: 'ta' }] });

  const data = norm(vm.runInContext("getNovelViewerData('', '')", context));
  assert.strictEqual(data.rows[0].restorable, false, '書き換えだけでは戻せない');
  assert.deepStrictEqual(data.rows[0].merged.map((r) => [r.paragraph_id, r.text, r.scene]), [['tb', '「待て」', 1]]);

  saveEdits(context, { ops: [{ op: 'unmerge', id: 'ta' }] });

  assert.deepStrictEqual(liveIds(context), ['ta', 'tb', 'tc', 'td']);
  assert.strictEqual(novelCell(context, 'tb', 'NOTE'), '分析者のメモ');
  assert.deepStrictEqual(novelJson(context, '.edited.json').chapters, novelJson(context, '.paragraphs.json').chapters);
});

test('分析者が自分で論理削除した段落は、直しても復活せず、飛ばしてつなげる', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  novelRow(context, 'tb')[col.DELETED - 1] = true;
  saveEdits(context, { ops: [{ op: 'merge', id: 'tc', into: 'ta' }] });
  assert.deepStrictEqual(liveIds(context), ['ta', 'td']);
  vm.runInContext(`restoreNovelVolume(${JSON.stringify(NOVEL)}, '${NOVEL_VOLUME}', 1)`, context);
  assert.deepStrictEqual(liveIds(context), ['ta', 'tc', 'td']);
});

test('巻を元に戻す: つないだ段落は戻り、分けてできた段落は論理削除になる', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [
    { op: 'merge', id: 'tb', into: 'ta' }, { op: 'split', id: 'tc', at: 2, newId: 'tc-s1' }] });
  assert.deepStrictEqual(liveIds(context), ['ta', 'tc', 'tc-s1', 'td']);

  vm.runInContext(`restoreNovelVolume(${JSON.stringify(NOVEL)}, '${NOVEL_VOLUME}', 1)`, context);

  assert.deepStrictEqual(liveIds(context), ['ta', 'tb', 'tc', 'td']);
  assert.deepStrictEqual(['ta', 'tb', 'tc'].map((id) => novelCell(context, id, 'PARAGRAPH')), [1, 2, 3]);
  assert.strictEqual(novelCell(context, 'tc', 'OPENING'), '空は青い。');
});

test('巻を元に戻す: 戻した段落の古いシーン番号は、別のシーンに混ざらない', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  // tb だけのシーン 2、tc はシーン 3。tb をつないだ後、tc はシーン 2 に詰める
  Object.assign(novelRow(context, 'tb'), { [col.SCENE - 1]: 2, [col.SYNOPSIS - 1]: 'tb だけのシーン' });
  novelRow(context, 'tc')[col.SCENE - 1] = 3;
  saveEdits(context, {
    ops: [{ op: 'merge', id: 'tb', into: 'ta' }], changes: [{ paragraph_id: 'tc', values: { scene: 2 } }] });

  vm.runInContext(`restoreNovelVolume(${JSON.stringify(NOVEL)}, '${NOVEL_VOLUME}', 1)`, context);

  assert.deepStrictEqual(['ta', 'tb', 'tc'].map((id) => novelCell(context, id, 'SCENE')), [1, 2, 3]);
  assert.strictEqual(novelCell(context, 'tb', 'SYNOPSIS'), 'tb だけのシーン');
});

test('保存の途中でシートに書けなかったときは、もう一度の保存で行が合う', () => {
  const context = viewerContext();
  vm.runInContext('var realWrite_ = writeNovelRowChanges_; writeNovelRowChanges_ = function () { throw new Error("時間切れ"); };', context);
  assert.throws(() => saveEdits(context, { ops: [
    { op: 'merge', id: 'tb', into: 'ta' }, { op: 'split', id: 'tc', at: 2, newId: 'tc-s1' }] }), /時間切れ/);
  vm.runInContext('writeNovelRowChanges_ = realWrite_;', context);

  saveEdits(context, { ops: [{ op: 'text', id: 'td', text: '次の朝だ。' }] });

  assert.deepStrictEqual(liveIds(context), ['ta', 'tc', 'tc-s1', 'td']);
  assert.deepStrictEqual(editMarks(context), { ta: '切れ目（要再分析）', tb: '前の段落とつないだ',
    tc: '切れ目（要再分析）', 'tc-s1': '切れ目（要再分析）', td: '本文（要再分析）' });
});

test('同じ文が前の巻にもあって行の無い段落は、直しても行を足さない', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  novelRow(context, 'tb')[col.VOLUME - 1] = '前の巻';
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  assert.strictEqual(paragraphIds(context).length, 4);
  assert.strictEqual(novelRow(context, 'tb')[col.VOLUME - 1], '前の巻');
});

// ---- 小説の章をつなぐ・分ける・題を直す ----

/** 画像を1枚ずつ取り込んだ前の版の作品（1枚ごとに章ができている）を作り、分析しておく。 */
function pagedContext() {
  const context = novelContext();
  const paragraph = (id, number, text) => ({ paragraph_id: id, number, text, kind: '地の文', rubies: [], break_before: false });
  context.__ingestFor = () => ({
    title: '話', author: '', colophon: '', paragraph_count: 6,
    chapters: ['p001', 'p002', 'p003'].map((title, i) => ({
      title, paragraphs: [paragraph('x' + i, 1, title + 'の一。'), paragraph('y' + i, 2, title + 'の二。')]
    }))
  });
  vm.runInContext('ingestNovel()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  // 章ごとに、シーン 1・2（あらすじは段落ごとに違う）
  context.__novelSheet().rows.forEach((row, i) => {
    row[col.SCENE - 1] = (i % 2) + 1;
    row[col.SYNOPSIS - 1] = 'あらすじ' + i;
  });
  return context;
}

function novelColumn(context, key) {
  return Object.fromEntries(liveIds(context).map((id) => [id, novelCell(context, id, key)]));
}

const PAGED_IDS = ['x0', 'y0', 'x1', 'y1', 'x2', 'y2'];
const byPagedId = (values) => Object.fromEntries(PAGED_IDS.map((id, i) => [id, values[i]]));

test('章をつなぐ: 後ろの章をまとめて1つにし、シーン番号を続きにして、値は変えない', () => {
  const context = pagedContext();
  const synopses = novelColumn(context, 'SYNOPSIS');

  saveEdits(context, { chapterOps: [{ op: 'mergeChapters', id: 'y0', throughTitle: 'p003' }] });

  assert.deepStrictEqual(novelJson(context, '.edited.json').chapters.map((c) => [c.title, c.paragraphs.length]), [['p001', 6]]);
  assert.deepStrictEqual(novelColumn(context, 'TITLE'), byPagedId(Array(6).fill('p001')));
  assert.deepStrictEqual(novelColumn(context, 'SCENE'), byPagedId([1, 2, 3, 4, 5, 6]));
  assert.deepStrictEqual(novelColumn(context, 'PARAGRAPH'), byPagedId([1, 2, 3, 4, 5, 6]));
  assert.deepStrictEqual(novelColumn(context, 'SYNOPSIS'), synopses);
  assert.deepStrictEqual(editMarks(context), byPagedId(['', '', '章の区切り（要再分析）', '', '章の区切り（要再分析）', '']));
});

test('章をつなぐ: 前の章とつなぐと、前の章の題になる。シートで直した題を使う', () => {
  const context = pagedContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  ['x0', 'y0'].forEach((id) => { novelRow(context, id)[col.TITLE - 1] = '第一章'; });
  saveEdits(context, { chapterOps: [{ op: 'mergeChapters', fromTitle: '第一章', through: 'x1' }] });
  assert.deepStrictEqual(novelColumn(context, 'TITLE'), byPagedId(['第一章', '第一章', '第一章', '第一章', 'p003', 'p003']));
  assert.deepStrictEqual(novelColumn(context, 'SCENE'), byPagedId([1, 2, 3, 4, 1, 2]));
});

test('章を分ける: 後半だけシーン番号を 1 から振り直し、境目の両側に印を付ける', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  saveEdits(context, { chapterOps: [{ op: 'splitChapter', id: 'tc', title: '一の二' }] });

  assert.deepStrictEqual(novelJson(context, '.edited.json').chapters.map((c) => [c.title, c.paragraphs.map((p) => p.number)]),
    [['', [1, 2]], ['一の二', [1]], ['二', [1]]]);
  assert.deepStrictEqual(novelColumn(context, 'TITLE'), { ta: '試しの話', tb: '試しの話', tc: '一の二', td: '二' });
  assert.deepStrictEqual(novelColumn(context, 'SCENE'), { ta: 1, tb: 1, tc: 1, td: 1 });
  assert.deepStrictEqual(editMarks(context), { ta: '', tb: '章の区切り（要再分析）', tc: '章の区切り（要再分析）', td: '' });
  // 題は文字として書く（「1-2」が日付に変わらないように）
  assert.deepStrictEqual(context.__novelSheet().formats, [{ row: 4, col: col.TITLE, numRows: 1, format: '@' }]);
});

test('章の題を直す: 題だけを変え、シーン番号は変えず、要再分析にもしない', () => {
  const context = pagedContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  novelRow(context, 'y1')[col.SCENE - 1] = 5; // 分析者が振った、飛びのある番号
  saveEdits(context, { chapterOps: [{ op: 'title', id: 'x1', title: '第二章' }] });
  assert.deepStrictEqual(novelColumn(context, 'TITLE'), byPagedId(['p001', 'p001', '第二章', '第二章', 'p003', 'p003']));
  assert.strictEqual(novelCell(context, 'y1', 'SCENE'), 5);
  assert.deepStrictEqual(editMarks(context), byPagedId(['', '', '章の題', '', '', '']));
});

test('章の題: 同じ巻にある題と空の題は、何も書かずに止める', () => {
  const context = pagedContext();
  const before = JSON.stringify(context.__novelSheet().rows);
  assert.throws(() => saveEdits(context, { chapterOps: [{ op: 'title', id: 'x1', title: 'p003' }] }), /同じ題/);
  assert.throws(() => saveEdits(context, { chapterOps: [{ op: 'splitChapter', id: 'y1', title: 'p001' }] }), /同じ題/);
  assert.throws(() => saveEdits(context, { chapterOps: [{ op: 'splitChapter', id: 'y1', title: ' ' }] }), /題/);
  assert.throws(() => saveEdits(context, { chapterOps: [{ op: 'splitChapter', id: 'x1', title: '新' }] }), /先頭/);
  assert.strictEqual(JSON.stringify(context.__novelSheet().rows), before);
  assert.strictEqual(novelJson(context, '.edited.json'), null);
});

test('章の直し: 本文・シーンの直しと一緒に、1回の保存で送れる', () => {
  const context = pagedContext();
  const result = saveEdits(context, {
    ops: [{ op: 'split', id: 'y0', at: 5, newId: 'y0-s1' }],
    changes: [{ paragraph_id: 'y0-s1', values: { scene: 3, synopsis: '新しいシーン' } }],
    chapterOps: [{ op: 'splitChapter', id: 'y0-s1', title: '第二章' }, { op: 'mergeChapters', id: 'y0-s1', throughTitle: 'p002' }]
  });
  assert.strictEqual(result.revision, novelJson(context, '.edited.json').revision);
  assert.deepStrictEqual(liveIds(context).map((id) => [id, novelCell(context, id, 'TITLE'), novelCell(context, id, 'SCENE')]), [
    ['x0', 'p001', 1], ['y0', 'p001', 2], ['y0-s1', '第二章', 1], ['x1', '第二章', 2], ['y1', '第二章', 3], ['x2', 'p003', 1], ['y2', 'p003', 2]]);
  assert.strictEqual(novelCell(context, 'y0-s1', 'SYNOPSIS'), '新しいシーン');
});

test('章の直し: つないだ章を同じ所で分け直すと、直しの記録が消える', () => {
  const context = pagedContext();
  saveEdits(context, { chapterOps: [{ op: 'mergeChapters', id: 'y0', throughTitle: 'p002' }] });
  saveEdits(context, { chapterOps: [{ op: 'splitChapter', id: 'x1', title: 'p002' }] });
  assert.deepStrictEqual(novelJson(context, '.edited.json').chapters, novelJson(context, '.paragraphs.json').chapters);
  assert.deepStrictEqual(novelColumn(context, 'SCENE'), byPagedId([1, 2, 1, 2, 1, 2]));
  assert.strictEqual(editMarks(context).x1, '元に戻した（要再分析）');
});

test('巻を元に戻す: 章の区切り・題・シーン番号も、取り込んだときの形に戻る', () => {
  const context = pagedContext();
  saveEdits(context, {
    chapterOps: [{ op: 'mergeChapters', id: 'y0', throughTitle: 'p003' }, { op: 'title', id: 'x0', title: '全部' }] });
  saveEdits(context, { ops: [{ op: 'merge', id: 'x1', into: 'y0' }],
    changes: [{ paragraph_id: 'y1', values: { scene: 3 } }, { paragraph_id: 'x2', values: { scene: 4 } }, { paragraph_id: 'y2', values: { scene: 5 } }] });
  const revision = novelJson(context, '.edited.json').revision;

  vm.runInContext(`restoreNovelVolume(${JSON.stringify(NOVEL)}, '${NOVEL_VOLUME}', ${revision})`, context);

  assert.deepStrictEqual(liveIds(context), PAGED_IDS);
  assert.deepStrictEqual(novelColumn(context, 'TITLE'), byPagedId(['p001', 'p001', 'p002', 'p002', 'p003', 'p003']));
  assert.deepStrictEqual(novelColumn(context, 'SCENE'), byPagedId([1, 2, 1, 2, 1, 2]));
  assert.deepStrictEqual(novelColumn(context, 'SYNOPSIS'), byPagedId([0, 1, 2, 3, 4, 5].map((i) => 'あらすじ' + i)));
});

test('本文の直しは、分析者がシートで直した題に触らない', () => {
  const context = pagedContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  novelRow(context, 'x0')[col.TITLE - 1] = '第一章';
  saveEdits(context, { ops: [{ op: 'text', id: 'x0', text: '直した。' }] });
  assert.strictEqual(novelCell(context, 'x0', 'TITLE'), '第一章');
});

// ---- 漫画を1冊入れる通し（取り込み → 分析 → ビューワー → 取り込み直し） ----

const WALK = '試し漫画';
const PDF_1 = 'FILE_ONE_1234567';
const PDF_2 = 'FILE_TWO_1234567';

/**
 * 偽の API・トリガーで、漫画の取り込みから分析までを通せる環境を作る。
 *
 * PDF は 9 ページ（1 = 表紙、2〜5 = 第1話、6〜9 = 第2話）、1ページ3コマ。
 * 分析は 2 コマで1シーンを返す。話の境目・コマ数・応答は walk.* で変えられる。
 *
 * @param {{realDrive: boolean}=} options realDrive なら、ページ画像と AI の記録の保存を
 *     空の関数に差し替えず、偽の Drive に書かせる
 */
function walkContext(options) {
  const realDrive = Boolean(options && options.realDrive);
  const context = defaultContext();
  const run = (code) => vm.runInContext(code, context);
  const triggers = [];
  const walk = {
    calls: [], chapters: { 2: '第1話', 6: '第2話' }, panelsPerPage: 3,
    sceneSize: 2, tag: 'A', before: null, run, triggers
  };
  context.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (trigger) => { triggers.splice(triggers.indexOf(trigger), 1); },
    newTrigger: (name) => {
      const builder = {
        timeBased: () => builder,
        after: () => builder,
        create: () => { triggers.push({ getHandlerFunction: () => name }); }
      };
      return builder;
    }
  };

  const answers = {
    '/extract-structure': (body) => ({
      toc_titles: [],
      pages: range(body.page_range[0], Math.min(body.page_range[1], 9)).map((page) => ({
        page, page_type: page === 1 ? '表紙' : '本編',
        chapter_title: walk.chapters[page] || '', confidence: 0.9
      }))
    }),
    '/detect': (body) => ({
      model: 'yolo', dataset: 'manga109',
      pages: range(body.page_range[0], body.page_range[1]).map((page) => ({
        page, width: 100, height: 100, coverage: 0.8, image_base64: 'x',
        panels: range(1, walk.panelsPerPage).map((order) => ({
          conf: 0.9, order, bbox: [0.1, 0.1 * order, 0.3, 0.1]
        }))
      }))
    }),
    '/page-images': (body) => ({
      pages: body.pages.map((page) => ({ page, image_base64: 'x' }))
    }),
    '/annotate': (body) => {
      const refs = body.pages.flatMap((page) => page.panels);
      const count = Math.ceil(refs.length / walk.sceneSize);
      return {
        panels: refs.map((ref, index) => {
          const scene = body.start_scene + Math.floor(index / walk.sceneSize);
          return {
            panel_id: ref.panel_id, scene, subject: walk.tag + scene,
            mid_category: '中', sub_category: '小', summary: walk.tag + scene
          };
        }),
        characters: [], next_scene: body.start_scene + count,
        context: '', scene_count: count, model: 'm',
        ...(walk.yen === undefined ? {} : { usage: { cost_usd: walk.yen / 160 } })
      };
    }
  };
  walk.answers = answers;
  context.UrlFetchApp = {
    fetch: (url, params) => {
      const endpoint = url.replace('http://fake', '');
      const body = params && params.payload ? JSON.parse(params.payload) : null;
      walk.calls.push({ endpoint, body });
      const failed = walk.before ? walk.before(endpoint, body) : null;
      if (failed) return { getResponseCode: () => 500, getContentText: () => failed };
      const answer = answers[endpoint] ? answers[endpoint](body) : {};
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(answer) };
    }
  };

  context.__sheets._categories = makeSheet('_categories', 3, [['領域', '中', '小']]);
  run(`
    PropertiesService.getScriptProperties().setProperty('API_URL', 'http://fake');
    PropertiesService.getScriptProperties().setProperty('API_KEY', 'k');
    ensureApiCanReadSources = function () {};
    shareSourcesWithApi = function () {};
    ensureWorkFolders_ = function () { return { sourceFolderId: 's', pagesFolderId: 'p' }; };
    surveyDuplicateImages_ = function () { return { trashIds: [], files: {} }; };
    trashImageFiles_ = function () { return 0; };
    registerWork_('${WALK}', '');
    resetWorkSuffixCache_();
    setActiveWork('${WALK}');
    panelsSheetFor_('${WALK}');`);
  if (realDrive) {
    installFakeDrive(context, {});
  } else {
    run(`savePageImage_ = function (work, volume, page) { return 'img_' + volume + page; };
      recordAiOutput_ = function () { return true; };`);
  }

  const col = run('PANELS_COL');
  walk.col = col;
  walk.sheetRows = () => context.__sheets['panels_' + WALK].rows;
  walk.rows = (volume, title) => walk.sheetRows().filter((row) =>
    row[col.PANEL_ID - 1] &&
    (volume === undefined || String(row[col.VOLUME - 1]) === volume) &&
    (title === undefined || row[col.TITLE - 1] === title));
  walk.values = (rows, name) => rows.map((row) => row[col[name] - 1]);
  walk.drain = () => {
    for (let n = 0; triggers.length > 0 && n < 30; n++) {
      run(triggers.shift().getHandlerFunction() + '()');
    }
  };
  walk.detect = (volumes, extra) => {
    run(`startDetectionFromForm(${JSON.stringify({
      work: WALK, volumes, scanStructure: true, ...extra
    })})`);
    walk.drain();
  };
  walk.analyze = (title, alertAnswers) => {
    context.__alertAnswers.push(...(alertAnswers || []));
    context.__promptAnswers.push(title);
    run('runAnnotation()');
    walk.drain();
    context.__alertAnswers.length = 0;
    context.__promptAnswers.length = 0;
  };
  walk.sent = () => walk.calls.filter((call) => call.endpoint === '/annotate');
  // ビューワーの編集モードで、1ページのコマを change で書き換えて保存する
  walk.edit = (page, change) => {
    const edits = norm(run(`getViewerData('${WALK}', '1巻', ${page})`)).panels
      .map((panel) => ({ panelId: panel.panelId, bbox: panel.bbox, deleted: false }));
    change(edits);
    run(`saveEdits('${WALK}', '1巻', ${page}, ${JSON.stringify(edits)})`);
  };
  // 2番目の位置にコマを描き足して保存する
  walk.draw = (page, panelId) => walk.edit(page, (edits) => {
    edits.splice(1, 0, { panelId, bbox: [0.5, 0.5, 0.3, 0.3], deleted: false });
  });
  walk.alerts = context.__alerts;
  walk.context = context;
  return walk;
}

test('漫画の通し: 取り込みから分析まで進み、シーンと値が入る', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  assert.strictEqual(walk.rows().length, 24);

  walk.analyze('第1話');
  const rows = walk.rows('1巻', '第1話');
  assert.deepStrictEqual(walk.values(rows, 'SCENE'), [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  assert.strictEqual(rows[2][walk.col.SUBJECT - 1], 'A2');
});

test('取り込み直し: 同じ巻は、コマの数が前と違っても行を足さず、値も変えない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.analyze('第1話');
  const before = JSON.stringify(walk.rows());

  walk.panelsPerPage = 5;
  walk.detect('1巻,' + PDF_1);
  assert.strictEqual(JSON.stringify(walk.rows()), before);
});

// 手で直した chapters は、確認済の印があれば取り込み直しで消さない（読み直すと手直しが消える）
function fixChaptersByHand(walk) {
  const sheet = walk.context.__sheets['chapters_' + WALK];
  const ccol = walk.run('CHAPTERS_COL');
  // 第1話を 2〜6 ページ、第2話を 7〜9 ページに直し、題も直して確認済にする
  sheet.rows.forEach((row) => {
    if (row[ccol.TITLE - 1] === '第1話') { row[ccol.END_PAGE - 1] = 6; row[ccol.TITLE - 1] = '第一話 はじまり'; }
    if (row[ccol.TITLE - 1] === '第2話') { row[ccol.START_PAGE - 1] = 7; }
    if (row[ccol.TITLE - 1]) row[ccol.CHECKED - 1] = true;
  });
  return { sheet, ccol };
}

[
  ['共有の確かめ', 'ensureApiCanReadSources'],
  ['PDF の共有', 'shareSourcesWithApi']
].forEach(([label, fn]) => {
  test('検出のやり直し（置き換え）: ' + label + 'で失敗したら、今ある巻の行を消さない（JUL-659 の B5）', () => {
    const walk = walkContext();
    walk.detect('1巻,' + PDF_1);
    const before = walk.rows('1巻').length;
    assert.ok(before > 0);
    walk.run(fn + " = function () { throw new Error('失敗'); };");
    assert.throws(() => walk.run(`startDetectionFromForm(${JSON.stringify({
      work: WALK, volumes: '1巻,' + PDF_1, scanStructure: true, replaceExisting: true })})`), /失敗/);
    assert.strictEqual(walk.rows('1巻').length, before, '行が残る');
  });
});

/** 置き換えを始めるだけにして、予約を流さない。 */
function startReplace(walk, volumes) {
  walk.run(`startDetectionFromForm(${JSON.stringify({
    work: WALK, volumes, scanStructure: true, replaceExisting: true })})`);
}

test('検出のやり直し（置き換え）: 最初の応答が失敗（共有できていないなど）なら、今ある巻の行を消さない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const before = walk.rows('1巻').length;
  walk.before = () => 'Drive から読めません';
  walk.detect('1巻,' + PDF_1, { replaceExisting: true });
  assert.strictEqual(walk.rows('1巻').length, before, '行が残る');
});

test('検出のやり直し（置き換え）: 始めてから消すまでの間に分析が始まっていれば、消さない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.rows('1巻')[0][walk.col.NOTE - 1] = '目印';  // 消えて検出し直されたら、この値は無くなる
  const before = JSON.stringify(walk.rows('1巻'));
  startReplace(walk, '1巻,' + PDF_1);
  walk.run("saveAnnotateProgress_({ work: '" + WALK + "', volume: '1巻', title: '第1話' })");
  walk.drain();
  assert.strictEqual(JSON.stringify(walk.rows('1巻')), before, '行が残る');
});

test('検出のやり直し（置き換え）: 2 巻目の最初の応答が失敗なら、2 巻目の行は残る（1 巻目だけ置き換わる）', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1 + '\n2巻,' + PDF_2);
  const before2 = walk.rows('2巻').length;
  assert.ok(before2 > 0);
  walk.before = (endpoint, body) => body && body.drive_file_id === PDF_2 ? '読めません' : null;
  walk.detect('1巻,' + PDF_1 + '\n2巻,' + PDF_2, { replaceExisting: true });
  assert.strictEqual(walk.rows('2巻').length, before2, '2 巻目の行が残る');
  assert.ok(walk.rows('1巻').length > 0, '1 巻目は検出し直した');
});

test('検出のやり直し（置き換え）: 巻の PDF の記録に失敗したら、今ある巻の行を消さない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.rows('1巻')[0][walk.col.NOTE - 1] = '目印';
  const before = JSON.stringify(walk.rows('1巻'));
  walk.run("saveVolumeFiles_ = function () { throw new Error('記録できません'); };");
  walk.detect('1巻,' + PDF_1, { replaceExisting: true });
  assert.strictEqual(JSON.stringify(walk.rows('1巻')), before, '行が残る');
});

test('検出のやり直し（置き換え）: 行を消すのに失敗したら、巻の PDF の記録を古い PDF に戻す', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.run("removeVolumeRows_ = function () { throw new Error('消せません'); };");
  walk.detect('1巻,' + PDF_2, { replaceExisting: true });
  const files = JSON.parse(walk.run('JSON.stringify(readVolumeFiles_())'));
  assert.strictEqual(files[walk.run("volumeFileKey_('" + WALK + "', '1巻')")], PDF_1);
});

test('検出のやり直し（置き換え）: ロックを待つ間に中止されたら、消さず、進み具合も戻さない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.rows('1巻')[0][walk.col.NOTE - 1] = '目印';
  const before = JSON.stringify(walk.rows('1巻'));
  startReplace(walk, '1巻,' + PDF_1);
  walk.run(`(function () {
    var original = withNovelEditLock_;
    withNovelEditLock_ = function (callback) { clearDetectProgress(); withNovelEditLock_ = original; return original(callback); };
  })();`);
  walk.drain();
  assert.strictEqual(JSON.stringify(walk.rows('1巻')), before, '行が残る');
  assert.strictEqual(walk.run('getDetectProgress()'), null, '中止を取り消さない');
});

test('検出のやり直し（置き換え）: ページの行を消すのに失敗しても、コマの行は残る（コマは最後に消す）', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.rows('1巻')[0][walk.col.NOTE - 1] = '目印';
  const before = JSON.stringify(walk.rows('1巻'));
  // 巻の行を消す途中で、ページのシートだけ失敗させる
  walk.run(`(function () {
    var removing = false, remove = removeVolumeRows_, sheetOf = existingWorkSheet_;
    removeVolumeRows_ = function (w, v) { removing = true; try { return remove(w, v); } finally { removing = false; } };
    existingWorkSheet_ = function (kind, w) {
      if (removing && kind === 'pages') throw new Error('消せません');
      return sheetOf(kind, w);
    };
  })();`);
  walk.detect('1巻,' + PDF_1, { replaceExisting: true });
  assert.strictEqual(JSON.stringify(walk.rows('1巻')), before, 'コマの行が残る');
});

test('検出のやり直し（置き換え）: 確認済の話構成があっても、最初の応答が届くまで今あるコマの題を書き換えない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  fixChaptersByHand(walk);
  const before = JSON.stringify(walk.rows('1巻'));
  walk.before = () => 'Drive から読めません';
  walk.detect('1巻,' + PDF_1, { replaceExisting: true });
  assert.strictEqual(JSON.stringify(walk.rows('1巻')), before, 'コマの行は元のまま');
});

test('検出のやり直し（置き換え）: 共通の PDF の記録も、行を消すまで替えない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  startReplace(walk, '1巻,' + PDF_2);
  assert.strictEqual(walk.run("PropertiesService.getScriptProperties().getProperty('PDF_FILE_ID')"), PDF_1);
  walk.drain();
  assert.strictEqual(walk.run("PropertiesService.getScriptProperties().getProperty('PDF_FILE_ID')"), PDF_2);
});

test('検出の開始: 進み具合の記録は、置き換えの削除と同じロックの中で書く（削除の途中に別の検出を始めさせない）', () => {
  const walk = walkContext();
  walk.run(`(function () {
    var original = withNovelEditLock_, save = saveDetectProgress_, locked = false;
    __savedOutside = 0;
    withNovelEditLock_ = function (callback) { locked = true; try { return original(callback); } finally { locked = false; } };
    saveDetectProgress_ = function (p) { if (!locked) __savedOutside += 1; return save(p); };
  })();`);
  walk.run(`startDetectionFromForm(${JSON.stringify({ work: WALK, volumes: '1巻,' + PDF_1, scanStructure: true })})`);
  assert.strictEqual(walk.run('__savedOutside'), 0);
});

test('検出のやり直し（置き換え）: 共通の PDF の記録に失敗したら、巻ごとの記録も戻す', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.run(`(function () {
    var props = PropertiesService.getScriptProperties(), set = props.setProperty;
    props.setProperty = function (key, value) {
      if (key === 'PDF_FILE_ID' && value === '${PDF_2}') throw new Error('記録できません');
      return set.call(props, key, value);
    };
  })();`);
  walk.detect('1巻,' + PDF_2, { replaceExisting: true });
  const files = JSON.parse(walk.run('JSON.stringify(readVolumeFiles_())'));
  assert.strictEqual(files[walk.run("volumeFileKey_('" + WALK + "', '1巻')")], PDF_1);
});

test('検出の開始（置き換えなし）: ロックを取れなければ、巻の PDF の記録も替えない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.run("withNovelEditLock_ = function () { throw new Error('ほかの人が保存しています'); };");
  assert.throws(() => walk.run(`startDetectionFromForm(${JSON.stringify({
    work: WALK, volumes: '1巻,' + PDF_2, scanStructure: true })})`), /保存しています/);
  const files = JSON.parse(walk.run('JSON.stringify(readVolumeFiles_())'));
  assert.strictEqual(files[walk.run("volumeFileKey_('" + WALK + "', '1巻')")], PDF_1);
  assert.strictEqual(walk.run("PropertiesService.getScriptProperties().getProperty('PDF_FILE_ID')"), PDF_1);
});

test('検出の開始: 巻ごとの PDF の記録が書けない（戻しも書けない）ときも、共通の PDF の記録は戻す', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.run(`(function () {
    var props = PropertiesService.getScriptProperties(), set = props.setProperty;
    props.setProperty = function (key, value) {
      if (key === VOLUME_FILES_KEY) throw new Error('記録できません');
      return set.call(props, key, value);
    };
  })();`);
  assert.throws(() => walk.run(`startDetectionFromForm(${JSON.stringify({
    work: WALK, volumes: '1巻,' + PDF_2, scanStructure: true })})`), /記録できません/);
  assert.strictEqual(walk.run("PropertiesService.getScriptProperties().getProperty('PDF_FILE_ID')"), PDF_1);
});

test('画像の取り込み: 確認の画面の間に検出が始まっていれば、その進み具合を上書きしない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.run("pagesMissingImages = function () { return [2]; }; volumesMissingImages_ = function () { return ['1巻']; };");
  const other = { work: WALK, queue: [], startedAt: 12345, phase: 'detect' };
  walk.context.__alertAnswers.push(() => { walk.run('saveDetectProgress_(' + JSON.stringify(other) + ')'); return 'OK'; });
  walk.run('importPageImages()');
  assert.strictEqual(walk.run('getDetectProgress().startedAt'), 12345);
});

test('検出のやり直し（置き換え）: 行を消すまでは、巻の PDF の記録を新しい PDF に替えない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  startReplace(walk, '1巻,' + PDF_2);
  const files = JSON.parse(walk.run('JSON.stringify(readVolumeFiles_())'));
  assert.strictEqual(files[walk.run("volumeFileKey_('" + WALK + "', '1巻')")], PDF_1, 'まだ古い PDF');
  walk.drain();
  const after = JSON.parse(walk.run('JSON.stringify(readVolumeFiles_())'));
  assert.strictEqual(after[walk.run("volumeFileKey_('" + WALK + "', '1巻')")], PDF_2, '置き換えたら新しい PDF');
});

test('取り込み直し: 話の扉が 1 つも見つからなければ、今ある未確認の話構成を消さずに止める（JUL-659 の B11）', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const sheet = walk.run("existingWorkSheet_('chapters', '" + WALK + "')");
  const before = JSON.stringify(sheet.rows);
  assert.ok(sheet.rows.some((row) => row[0] !== '' && row[0] !== undefined));
  walk.chapters = {};  // 読み直すと扉が無い
  walk.detect('1巻,' + PDF_1);
  assert.strictEqual(JSON.stringify(sheet.rows), before, '話構成が残る');
});

test('取り込み直し（置き換え）: 話の扉が 1 つも見つからなければ、今ある未確認の話構成を消さない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const sheet = walk.run("existingWorkSheet_('chapters', '" + WALK + "')");
  const before = JSON.stringify(sheet.rows);
  walk.chapters = {};
  walk.detect('1巻,' + PDF_1, { replaceExisting: true });
  assert.strictEqual(JSON.stringify(sheet.rows), before, '話構成が残る');
});

test('取り込み直し: 確認済の chapters は読み直さず、手で直した区切りと題を使う', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const { sheet, ccol } = fixChaptersByHand(walk);
  const chaptersBefore = JSON.stringify(sheet.rows);
  walk.calls.length = 0;

  walk.detect('1巻,' + PDF_1, { replaceExisting: true });

  assert.strictEqual(walk.calls.filter((c) => c.endpoint === '/extract-structure').length, 0,
    '作品構造を読み直さない（費用と時間がかからない）');
  assert.strictEqual(JSON.stringify(sheet.rows), chaptersBefore, 'chapters は手直しのまま');
  const page6 = walk.rows('1巻').filter((row) => row[walk.col.PAGE - 1] === 6);
  assert.ok(page6.length > 0);
  assert.ok(page6.every((row) => row[walk.col.TITLE - 1] === '第一話 はじまり'), '手で直した区切りで題が付く');
  assert.ok(sheet.rows.some((row) => row[ccol.CHECKED - 1] === true));
});

test('取り込み直し: 置き換えを選ばなくても、確認済の chapters は読み直さず残す', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const { sheet } = fixChaptersByHand(walk);
  const chaptersBefore = JSON.stringify(sheet.rows);
  walk.calls.length = 0;
  walk.detect('1巻,' + PDF_1);
  assert.strictEqual(walk.calls.filter((c) => c.endpoint === '/extract-structure').length, 0);
  assert.strictEqual(JSON.stringify(sheet.rows), chaptersBefore);
});

test('取り込み直し: 確認済の印が無い chapters は、今までどおり読み直す', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.calls.length = 0;
  walk.detect('1巻,' + PDF_1, { replaceExisting: true });
  assert.ok(walk.calls.some((c) => c.endpoint === '/extract-structure'));
});

test('取り込み直し: 確認済の chapters は、別の巻の取り込みでは使わない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  fixChaptersByHand(walk);
  walk.calls.length = 0;
  walk.detect('2巻,' + PDF_2);
  assert.ok(walk.calls.some((c) => c.endpoint === '/extract-structure'), '2巻は読む');
});

test('取り込み直し: 巻数が「1」でシートが数値に変えても、行が重ならない', () => {
  const walk = walkContext();
  walk.detect('1,' + PDF_1);
  // スプレッドシートは文字の「1」を数値として保存する
  walk.sheetRows().forEach((row) => { row[walk.col.VOLUME - 1] = 1; });
  walk.detect('1,' + PDF_1);
  assert.strictEqual(walk.rows().length, 24);
});

test('分析: 巻数が数値で入っていても、API には文字で送る', () => {
  const walk = walkContext();
  walk.detect('1,' + PDF_1);
  walk.sheetRows().forEach((row) => { row[walk.col.VOLUME - 1] = 1; });
  walk.analyze('第1話');
  assert.strictEqual(walk.sent()[0].body.volume, '1');
  assert.strictEqual(walk.sent()[0].body.drive_file_id, PDF_1);
});

test('取り込み直し: 同じ PDF を別の巻数で指定したら、取り込む前に止める', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  assert.throws(() => walk.detect('2巻,' + PDF_1), /1巻/);
  assert.strictEqual(walk.rows().length, 24);
});

test('取り込み: 1回の指定の中で同じ PDF が2回あれば止める', () => {
  const walk = walkContext();
  assert.throws(() => walk.detect('1巻,' + PDF_1 + '\n2巻,' + PDF_1), /同じ PDF/);
});

test('取り込み直し: 前の巻の行がもう無ければ、同じ PDF を別の巻数で取り込める', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.sheetRows().length = 0;
  walk.detect('2巻,' + PDF_1);
  assert.strictEqual(walk.rows('2巻').length, 24);
});

test('取り込み直し: 話の境目が変わっても、別のシーンが同じ番号に混ざらない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.analyze('第1話');
  walk.analyze('第2話');
  walk.chapters = { 2: '第1話', 5: '第2話' };
  walk.detect('1巻,' + PDF_1);

  // p5 の3コマ（元は第1話）が第2話の先頭に移り、元の第2話の番号はその後ろに続く
  assert.deepStrictEqual(walk.values(walk.rows('1巻', '第2話'), 'SCENE'),
    [1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8]);
});

test('分析: 2巻目の話は、2巻目の PDF を送る', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.chapters = { 2: '第3話' };
  walk.detect('2巻,' + PDF_2);
  walk.analyze('第3話');
  assert.ok(walk.sent().length > 0);
  walk.sent().forEach((call) => {
    assert.strictEqual(call.body.drive_file_id, PDF_2);
    assert.strictEqual(call.body.volume, '2巻');
  });
});

test('分析: 同じ題の話が2つの巻にあれば「巻 題」で選び、選んだ巻だけを分析する', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1 + '\n2巻,' + PDF_2);

  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 0, '題だけでは決められないので送らない');

  walk.analyze('2巻 第1話');
  walk.sent().forEach((call) => {
    assert.strictEqual(call.body.drive_file_id, PDF_2);
    call.body.pages.forEach((page) => assert.strictEqual(page.panels.length, 3));
  });
  assert.deepStrictEqual(walk.values(walk.rows('2巻', '第1話'), 'SCENE'),
    [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  assert.ok(walk.values(walk.rows('1巻', '第1話'), 'SCENE').every((scene) => scene === ''));
});

test('分析: その巻の PDF の記録が無ければ、別の巻の PDF を送らずに止める', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.rows('1巻', '第2話').forEach((row) => { row[walk.col.VOLUME - 1] = '2巻'; });
  walk.analyze('第2話');
  assert.strictEqual(walk.sent().length, 0);
  assert.ok(walk.alerts.some((text) => text.includes('2巻') && text.includes('コマ検出')));
});

test('分析: 途中で作業対象の作品を変えても、シーン番号は分析した作品で振り直す', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.analyze('第1話');
  walk.rows('1巻', '第1話').forEach((row) => { row[walk.col.SCENE - 1] += 3; });
  walk.run(`setActiveWork('${WORK}'); finishAnnotation_({ work: '${WALK}', title: '第1話' })`);
  assert.strictEqual(walk.rows()[0][walk.col.SCENE - 1], 1);
});

test('分析のやり直し: 削除したコマの古い番号で、シーンの順番が崩れない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.analyze('第1話');
  const first = walk.rows()[0];
  first[walk.col.DELETED - 1] = true;
  first[walk.col.SCENE - 1] = 5;
  walk.analyze('第1話', ['OK']);
  assert.deepStrictEqual(walk.values(walk.rows('1巻', '第1話').slice(1), 'SCENE'),
    [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6]);
});

/** 第1話だけの巻で、2回目の API から失敗し続けて中断した状態を作る。 */
function abortedWalk() {
  const walk = walkContext();
  walk.chapters = { 1: '第1話' };
  walk.detect('1巻,' + PDF_1);
  let count = 0;
  walk.before = (endpoint) => (endpoint === '/annotate' && ++count > 1 ? 'だめ' : null);
  walk.analyze('第1話');
  walk.before = null;
  walk.calls.length = 0;
  return walk;
}

test('分析の選び直し: 値が入っている話は、案内して確かめるまで始めない', () => {
  const walk = abortedWalk();
  const before = JSON.stringify(walk.rows());
  walk.analyze('第1話', ['NO', 'CANCEL']);

  assert.strictEqual(walk.sent().length, 0);
  assert.strictEqual(JSON.stringify(walk.rows()), before);
  assert.ok(walk.alerts.slice(-1)[0].includes('12'), '値の入っているコマの数を示す');
  // やめたときは、前の続きから再開できる
  assert.strictEqual(walk.run('getAnnotateProgress()').pageIndex, 4);
});

test('分析の選び直し: 確かめて進めれば最初から分析し、人の値は残り、行は増えない', () => {
  const walk = abortedWalk();
  walk.rows()[0][walk.col.SUBJECT - 1] = '人の主語';
  walk.analyze('第1話', ['NO', 'OK']);

  assert.strictEqual(walk.sent()[0].body.start_scene, 1);
  assert.strictEqual(walk.rows()[0][walk.col.SUBJECT - 1], '人の主語');
  assert.strictEqual(walk.rows().length, 27);
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
});

test('分析: ビューワーでシーンだけ付けた話も、番号が付け直されることを先に案内する', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.rows()[0][walk.col.SCENE - 1] = 7;
  walk.analyze('第1話', ['CANCEL']);
  assert.strictEqual(walk.sent().length, 0);
  assert.strictEqual(walk.rows()[0][walk.col.SCENE - 1], 7);
  assert.ok(walk.alerts.slice(-1)[0].includes('シーン番号'));
});

test('分析: まだ何も入っていない話は、費用の確認だけで始める', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const count = walk.alerts.length;
  walk.analyze('第1話');
  assert.strictEqual(walk.alerts.length, count + 1);
  assert.match(walk.alerts[count], /費用の見込み/);
  assert.ok(walk.sent().length > 0);
});

test('中止: AI 分析の応答を待つ間に中止したら、書き込まず、続きも予約しない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.before = (endpoint) => {
    if (endpoint === '/annotate') walk.run('clearAnnotateProgress()');
  };
  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 1);
  assert.ok(walk.values(walk.rows(), 'SUBJECT').every((value) => value === ''));
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
});

test('中止: AI 分析の応答が失敗でも、中止した進捗を復活させない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.before = (endpoint) => {
    if (endpoint !== '/annotate') return null;
    walk.run('clearAnnotateProgress()');
    return 'だめ';
  };
  walk.analyze('第1話');
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
  assert.strictEqual(walk.triggers.length, 0);
});

['/extract-structure', '/detect'].forEach((target) => {
  ['', 'だめ'].forEach((failure) => {
    test('中止: コマ検出（' + target + '）の応答を待つ間に中止したら進まない' +
      (failure ? '（応答が失敗）' : ''), () => {
      const walk = walkContext();
      walk.before = (endpoint) => {
        if (endpoint !== target) return null;
        walk.run('clearDetectProgress()');
        return failure || null;
      };
      walk.detect('1巻,' + PDF_1);
      assert.strictEqual(walk.calls.filter((call) => call.endpoint === target).length, 1);
      assert.strictEqual(walk.rows().length, 0);
      assert.strictEqual(walk.run('getDetectProgress()'), null);
      assert.strictEqual(walk.triggers.length, 0);
    });
  });
});

test('描き足したコマ: 作品の列が埋まり、「データを整える」で消えずに読む順へ入る', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.draw(3, 'p003-zzzz');
  const drawn = () => walk.rows().find((row) => row[walk.col.PANEL_ID - 1] === 'p003-zzzz');
  assert.strictEqual(drawn()[walk.col.WORK - 1], WALK);

  // 2回続けて整えても、挟まれた前後のコマを二重取込と取り違えない
  walk.run('tidyData()');
  walk.run('tidyData()');
  assert.strictEqual(walk.rows().length, 25);
  assert.strictEqual(walk.rows().indexOf(drawn()), 4);
  assert.deepStrictEqual(walk.values(walk.rows(), 'KOMA'), range(1, 25));
});

test('描き足したコマ: 作品の列が空の古い行も、整えると同じ作品の読む順に入る', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.draw(3, 'p003-zzzz');
  walk.rows().forEach((row) => {
    if (row[walk.col.PANEL_ID - 1] === 'p003-zzzz') row[walk.col.WORK - 1] = '';
  });
  walk.run('tidyData()');
  assert.strictEqual(walk.rows()[4][walk.col.PANEL_ID - 1], 'p003-zzzz');
  assert.deepStrictEqual(walk.values(walk.rows(), 'KOMA'), range(1, 25));
});

// ---- AI と人の値を比べる（AiCompare.gs） ----

const lastOf = (list) => list[list.length - 1];

/** 小説を取り込んで AI 分析まで済ませ、分析者が「ta」の中カテゴリを直した状態。 */
function correctedNovelContext() {
  const context = novelContext();
  vm.runInContext('ingestNovel(); runTextAnnotation();', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  context.__novelSheet().rows[0][col.MID_CAT - 1] = '人の値';
  return context;
}

const compareSheet = (context, work) => context.__sheets['_ai_compare_' + work];

test('AI と人の比較: 漫画の側のメニューにもある', () => {
  assert.ok(topMenuItems(defaultContext()).some((item) => item.handler === 'compareAiWithSheet'));
});

test('AI と人の比較: 小説は、一致率の表を見せ、直された所を別のシートに書く。段落のシートは変えない', () => {
  const context = correctedNovelContext();
  const before = JSON.stringify(context.__novelSheet().rows);
  const calls = context.__calls.length;

  vm.runInContext('compareAiWithSheet()', context);

  const { title, html } = lastOf(context.__dialogs);
  assert.match(title, /AI と人の値/);
  assert.match(html, /中カテゴリ<\/td><td[^>]*>4<\/td><td[^>]*>3<\/td><td[^>]*>75\.0%/);
  assert.match(html, /段落の登場人物/);
  assert.match(html, /甘めに出ます/);
  assert.match(html, /_ai_compare_試しの話/);
  const rows = compareSheet(context, NOVEL).rows;
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(Array.from(rows[0]).slice(3, 8), ['段落 1', '中カテゴリ', '衝突', '人の値', 'ta']);
  assert.strictEqual(JSON.stringify(context.__novelSheet().rows), before, '分析者のシートはそのまま');
  assert.strictEqual(context.__calls.length, calls, 'API を呼ばない');
});

test('AI と人の比較: もう一度実行すると一覧を作り直し、前の行を残さない', () => {
  const context = correctedNovelContext();
  vm.runInContext('compareAiWithSheet()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  context.__novelSheet().rows[0][col.MID_CAT - 1] = '衝突';

  vm.runInContext('compareAiWithSheet()', context);

  assert.ok(compareSheet(context, NOVEL).rows.every((row) => row.every((value) => value === '')));
  assert.match(lastOf(context.__dialogs).html, /直された所: 0 件/);
});

test('AI と人の比較: 漫画は、複数の記録をまとめ、コマのシートと panel_id で比べる', () => {
  const context = novelContext();
  vm.runInContext('setActiveWork(' + JSON.stringify(WORK) + ')', context);
  const col = vm.runInContext('PANELS_COL', context);
  const rows = context.__sheet('panels').rows;
  rows[0][col.MID_CAT - 1] = '到来';
  rows[1][col.MID_CAT - 1] = '<b>葛藤</b>';
  const id = (i) => rows[i][col.PANEL_ID - 1];
  [[1, id(0)], [2, id(1)]].forEach(([day, panelId]) => vm.runInContext(
    `recordAiOutput_(${JSON.stringify(WORK)}, 'panels', ${Date.UTC(2026, 11, day)}, 'm',
      [{ panel_id: ${JSON.stringify(panelId)}, scene: 1, mid_category: '到来' }])`, context));

  vm.runInContext('compareAiWithSheet()', context);

  const list = compareSheet(context, WORK).rows;
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0][3], 'p.4 コマ2');
  assert.match(lastOf(context.__dialogs).html, /突き合わせたコマ: 2/);
});

test('AI と人の比較: 記録が無ければ案内して終え、シートもフォルダも作らない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel(); compareAiWithSheet();', context);
  assert.match(lastOf(context.__alerts), /AI 分析をすると記録が残ります/);
  assert.strictEqual(context.__dialogs.length, 0);
  assert.strictEqual(compareSheet(context, NOVEL), undefined);
  assert.deepStrictEqual(Object.keys(context.__subfolders), []);
});

test('AI と人の比較: 読めない記録は飛ばし、その名前を画面に出す', () => {
  const context = correctedNovelContext();
  context.__subfolders['AIの記録'].bad = { id: 'bad', name: 'ai_paragraphs_<bad>.json', content: '{壊れた' };
  vm.runInContext('compareAiWithSheet()', context);
  assert.match(lastOf(context.__dialogs).html, /読めなかった記録[^<]*ai_paragraphs_&lt;bad&gt;\.json/);
  assert.strictEqual(compareSheet(context, NOVEL).rows.length, 1);
});

test('AI と人の比較: 記録のフォルダを開けないときは、記録が無いとは言わずに知らせる', () => {
  const context = correctedNovelContext();
  context.DriveApp.getFolderById = () => { throw new Error('権限がありません'); };
  vm.runInContext('compareAiWithSheet()', context);
  assert.match(lastOf(context.__alerts), /開けませんでした[\s\S]*権限がありません/);
});

test('AI と人の比較: 比較のシートは、作品を消すと消え、頒布ではデータを渡すときも配らない', () => {
  ['YES', 'NO'].forEach((button) => {
    const context = correctedNovelContext();
    vm.runInContext('compareAiWithSheet(); removeResumeTriggers_ = function () {};', context);
    assert.ok(compareSheet(context, NOVEL), '前提: 比較のシートがある');
    context.__alertAnswers.push(button);
    vm.runInContext('prepareForDistribution()', context);
    assert.strictEqual(compareSheet(context, NOVEL), undefined);
  });
  const context = correctedNovelContext();
  vm.runInContext(`compareAiWithSheet(); removeWorkRows_(${JSON.stringify(NOVEL)});`, context);
  assert.strictEqual(compareSheet(context, NOVEL), undefined);
});

// ---- 漫画のビューワー: 出典とシーンの始まりの番号 ----------------------

const VIEWER_HTML = fs.readFileSync(path.join(GAS_DIR, 'viewer.html'), 'utf8');

/** viewer.html の中の関数を1つ取り出す（画面の土台が無くても、その関数だけを動かすため）。 */
function viewerFunction(name) {
  const found = VIEWER_HTML.match(new RegExp('\\n    function ' + name + '\\([\\s\\S]*?\\n    }\\n'));
  assert.ok(found, 'viewer.html に ' + name + ' がある');
  return found[0];
}

/** works の1行目（漫画の作品）の著作者名と出典URL を書く。 */
function setCredit(context, author, url) {
  const col = vm.runInContext('WORKS_COL', context);
  const row = context.__sheets.works.rows[0];
  row[col.AUTHOR - 1] = author;
  row[col.SOURCE_URL - 1] = url;
}

test('ビューワーの出典: works の著作者名と出典URL を、画面を開くときに渡す', () => {
  const context = defaultContext();
  setCredit(context, '作者甲', 'https://example.com/a');
  assert.strictEqual(vm.runInContext('getViewerBootstrap(null).credit', context),
    WORK + '　作者甲（出典: https://example.com/a）');
});

test('ビューワーの出典: works に出典が無ければ既定の出典（無い作品では空）、ページが無くても出典は渡す', () => {
  const context = defaultContext();
  // 試験の作品は既定の出典のある作品なので、works が空でも出典が出る（列の移行前のシートと同じ）
  assert.match(vm.runInContext('getViewerBootstrap(null).credit', context), /佐藤秀峰/);
  setCredit(context, '作者甲', '');
  context.__sheet('pages').rows.length = 0;
  assert.strictEqual(vm.runInContext('getViewerBootstrap(null).credit', context), WORK + '　作者甲');
});

test('ビューワーの出典: 画面に特定の作品の出典を書き込まない', () => {
  ['ブラックジャック', '佐藤秀峰', 'densho810'].forEach((word) => {
    assert.ok(!VIEWER_HTML.includes(word), word + ' が viewer.html に残っている');
  });
  assert.ok(VIEWER_HTML.includes('id="credit"'), '出典の欄がある');
  assert.ok(/getElementById\('credit'\)\.textContent = bootstrap\.credit/.test(VIEWER_HTML),
    '受け取った出典を欄に入れる');
});

test('ビューワーのシーン: シーンの無いページは、同じ話の前のページの番号から始まる', () => {
  const context = makeContext({ panelPages: [4, 5, 6], allPages: [4, 5, 6] });
  const col = vm.runInContext('PANELS_COL', context);
  const rows = context.__sheet('panels').rows;
  rows.forEach((row, i) => {
    if (row[col.PAGE - 1] === 4) row[col.SCENE - 1] = i < 2 ? 1 : 2;
    if (row[col.PAGE - 1] === 6) row[col.TITLE - 1] = '第2話';
  });
  // 論理削除したコマの古い番号は数えない
  rows[4][col.SCENE - 1] = 9;
  rows[4][col.DELETED - 1] = true;
  const start = (page) => vm.runInContext(
    'getViewerData(' + JSON.stringify(WORK) + ', ' + JSON.stringify(VOLUME) + ', ' + page + ').startScene', context);

  assert.strictEqual(start(4), 2);
  assert.strictEqual(start(5), 2, '前のページの続き');
  assert.strictEqual(start(6), 1, '次の話の最初のページ');
});

test('ビューワーのシーン: 別の巻の同じ題の話の番号は引き継がない', () => {
  const context = makeContext({ panelPages: [4, 5], allPages: [4, 5] });
  const col = vm.runInContext('PANELS_COL', context);
  context.__sheet('panels').rows.forEach((row) => {
    if (row[col.PAGE - 1] !== 4) return;
    row[col.VOLUME - 1] = '2巻';
    row[col.SCENE - 1] = 8;
  });
  assert.strictEqual(vm.runInContext(
    'getViewerData(' + JSON.stringify(WORK) + ', ' + JSON.stringify(VOLUME) + ', 5).startScene', context), 1);
});

test('ビューワーのシーン: 画面の作業状態は、受け取った番号から始まる', () => {
  const sandbox = vm.createContext({
    state: { data: { startScene: 5, panels: [{ panelId: 'a', bbox: [0, 0, 1, 1], koma: 1, scene: '' }] } },
    updateModeControls: () => {}
  });
  vm.runInContext(viewerFunction('resetModeState') + '; resetModeState();', sandbox);
  assert.strictEqual(sandbox.state.currentScene, 5);
  assert.strictEqual(JSON.stringify(sandbox.state.sceneAssign), '{}', '割り当ては勝手に入れない');
});

// ---- 小説の作品での案内と、文面の誤り --------------------------------

/** works から漫画の作品を外し、小説だけを登録した状態にする。 */
function novelOnlyContext() {
  const context = novelContext();
  context.__sheets.works.rows.splice(0, 1);
  ['panels', 'pages', 'chapters', '_characters'].forEach((kind) => {
    delete context.__sheets[kind + '_' + WORK];
  });
  vm.runInContext('resetWorkSuffixCache_()', context);
  return context;
}

test('AI分析の完了の通知: シートに無い「確信度」で案内せず、使えるメニューを案内する', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.analyze('第1話');

  const done = walk.context.__toasts.filter((text) => text.includes('AI分析 完了'));
  assert.strictEqual(done.length, 1);
  assert.ok(!done[0].includes('確信'), done[0]);
  // 案内したメニューが、名前のとおりにある
  assert.ok(done[0].includes('AI と人の値を比べる'), done[0]);
  vm.runInContext('onOpen()', walk.context);
  const top = walk.context.__menus.find((menu) => menu.title === 'コマ注釈');
  assert.ok(top.items.some((item) => item.label === 'AI と人の値を比べる'));
});

test('整える: 小説の作品では案内して止め、コマとページの空のシートを作らない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const before = Object.keys(context.__sheets).sort();
  context.__alerts.length = 0;

  vm.runInContext('tidyData()', context);

  assert.deepStrictEqual(Object.keys(context.__sheets).sort(), before, 'シートが増えない');
  assert.strictEqual(context.__alerts.length, 1);
  assert.ok(context.__alerts[0].includes(NOVEL) && context.__alerts[0].includes('小説'), context.__alerts[0]);
});

test('データの状況: 小説だけのときは段落の数と分析済みの数を出し、コマ検出を勧めない', () => {
  const context = novelOnlyContext();
  vm.runInContext('ingestNovel()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const rows = context.__novelSheet().rows;
  rows[0][col.SCENE - 1] = 1;
  rows[1][col.SCENE - 1] = 1;
  // 論理削除した段落は、分析済みにも残りにも数えない
  rows[3][col.SCENE - 1] = 2;
  rows[3][col.DELETED - 1] = true;

  const report = vm.runInContext('buildDataDiagnosis()', context);

  assert.ok(!report.includes('コマ検出'), report);
  assert.ok(report.includes(NOVEL + ' / hashire_merosu: 3段落 / 分析済み 2 / 論理削除 1'), report);
  assert.ok(report.includes('まだ分析していない段落が 1'), report);
});

test('データの状況: まだ取り込んでいない小説では、小説の取り込みを案内する', () => {
  const report = vm.runInContext('buildDataDiagnosis()', novelOnlyContext());
  assert.ok(report.includes('小説を取り込む'), report);
  assert.ok(!report.includes('コマ検出'), report);
});

test('データの状況: 小説が作業対象でも、漫画の作品名や巻数の食い違いとは言わない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const report = vm.runInContext('buildDataDiagnosis()', context);
  assert.ok(report.includes('■ panels（コマ）'), '漫画の数も出す');
  assert.ok(report.includes(NOVEL + ' / hashire_merosu: 4段落'), report);
  assert.ok(!report.includes('食い違って'), report);
});

test('データの状況: 漫画だけのときは今までどおりで、段落の欄は出さない', () => {
  const context = defaultContext();
  const report = vm.runInContext('buildDataDiagnosis()', context);
  assert.ok(report.includes('■ panels（コマ）') && report.includes('■ ビューワーに出るページ'));
  assert.ok(!report.includes('段落'), report);
  context.__sheet('panels').rows.length = 0;
  assert.ok(vm.runInContext('buildDataDiagnosis()', context).includes('「コマ検出を実行」が必要です'));
});

test('作品の削除: 小説では、確認の画面と終わりの通知に段落の行数を出す', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  context.__alerts.length = 0;
  context.__promptAnswers.push(NOVEL);

  vm.runInContext('deleteWork()', context);

  assert.ok(context.__alerts[0].includes('・段落: 4 行'), context.__alerts[0]);
  assert.ok(!context.__alerts[0].includes('コマ: 0 行'), context.__alerts[0]);
  assert.ok(context.__toasts[context.__toasts.length - 1].includes('段落 4 行'));
  assert.ok(!context.__novelSheet(), '段落のシートは消える');
});

test('作品の削除: 漫画の確認の画面は、コマ・ページ・話構成の行数を出す', () => {
  const context = makeContext({ panelPages: [4, 5], allPages: [4, 5] });
  context.__promptAnswers.push(WORK);
  context.__alertAnswers.push('CANCEL');

  vm.runInContext('deleteWork()', context);

  ['・コマ: 10 行', '・ページ: 2 行', '・話構成: 0 行'].forEach((line) => {
    assert.ok(context.__alerts[0].includes(line), context.__alerts[0]);
  });
  assert.ok(!context.__alerts[0].includes('段落'));
  assert.ok(context.__sheet('panels'), '取り消せば残る');
});

test('初期セットアップ: 完了の画面に、作った共通のシートを全部並べる', () => {
  const context = defaultContext();
  const before = Object.keys(context.__sheets);
  vm.runInContext('setupSheets()', context);
  const done = context.__alerts.find((text) => text.includes('セットアップ完了'));
  const line = done.split('\n').find((text) => text.includes('共通のシートは'));
  const created = Object.keys(context.__sheets).filter((name) => !before.includes(name));
  assert.ok(created.includes('_category_notes'), '前提: _category_notes ができる');
  created.concat('works').forEach((name) => {
    assert.ok(line.includes(name), name + ' が一覧に無い: ' + line);
  });
});

test('初期セットアップ: 小説の作品には、コマ・ページ・話構成のシートを作らず、段落のシートを作る', () => {
  const context = novelContext();
  vm.runInContext('setupSheets()', context);
  const names = Object.keys(context.__sheets);
  ['panels_', 'pages_', 'chapters_'].forEach((prefix) => {
    assert.ok(!names.includes(prefix + NOVEL), prefix + NOVEL + ' ができている');
  });
  assert.ok(names.includes('paragraphs_' + NOVEL), '段落のシートが無い');
  assert.ok(names.includes('_characters_' + NOVEL), '人物のシートが無い');
  const done = context.__alerts.find((text) => text.includes('セットアップ完了'));
  assert.match(done, new RegExp('「' + NOVEL + '」: 段落 '));
});

// ---- 小説: 長い作品（100 章 × 3 巻）を、途中で止まっても続きから進める ----
//
// GAS の1回の実行は 6 分で打ち切られるので、長い作品は何回にも分けて進む。
// 有料の呼び出しを同じ段落に2度しないことを、偽物の API に届いた呼び出しで確かめる。

const LONG_VOLUMES = ['1巻', '2巻', '3巻'];
const LONG_CHAPTERS = 100;

/** 1巻分の取り込みの応答。100 章、1章に 3 段落。 */
function longIngestResponse(filename) {
  const volume = filename.replace('.txt', '');
  const chapters = Array.from({ length: LONG_CHAPTERS }, (_, c) => ({
    title: '第' + (c + 1) + '章',
    paragraphs: [1, 2, 3].map((n) => ({
      paragraph_id: [volume, c + 1, n].join('-'), number: n, text: volume + 'の' + (c + 1) + '章の段落' + n + '。',
      kind: '地の文', rubies: [], break_before: false
    }))
  }));
  return { title: volume, author: '', colophon: '', paragraph_count: LONG_CHAPTERS * 3, chapters };
}

/**
 * 時計を偽物にし、API を1回呼ぶごとに secondsPerCall だけ進める。
 * hook(url, payload, 何回目か) が値を返せばそれを応答にする（例外を投げれば、API の失敗になる）。
 */
function useFakeClock(context, secondsPerCall, hook) {
  context.__clock = { now: Date.UTC(2026, 11, 26, 3, 0, 0) };
  vm.runInContext('Date.now = function () { return __clock.now; };', context);
  const original = context.UrlFetchApp.fetch;
  let count = 0;
  context.UrlFetchApp.fetch = (url, params) => {
    context.__clock.now += secondsPerCall * 1000;
    count += 1;
    const response = original(url, params);
    const body = hook && hook(url, params.payload ? JSON.parse(params.payload) : null, count);
    return body ? { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) } : response;
  };
}

/** Script Properties の1件の上限（9KB）を、本物と同じように超えたら失敗させる。 */
function limitPropertySize(context) {
  vm.runInContext('__store = PropertiesService.getDocumentProperties(); __set = __store.setProperty;', context);
  context.__store.setProperty = (key, value) => {
    if (Buffer.byteLength(String(value), 'utf8') > 9 * 1024) throw new Error('引数が大きすぎます: value');
    return context.__set(key, value);
  };
}

/** 3 巻を取り込んだ状態を作る。 */
function longNovelContext() {
  const context = novelContext({
    files: LONG_VOLUMES.map((volume, i) => ({ id: 'txt-' + i, name: volume + '.txt', content: '' }))
  });
  context.__ingestFor = (payload) => longIngestResponse(payload.filename);
  LONG_VOLUMES.forEach((_, i) => {
    context.__promptAnswers.push(String(i + 1));
    vm.runInContext('ingestNovel()', context);
  });
  context.__calls.length = 0;
  // 300 章の見込みは既定の上限（100 円）を超えるので、上げておく
  context.PropertiesService.getScriptProperties().setProperty('NOVEL_COST_LIMIT_YEN', '1000');
  return context;
}

/** /annotate-text に送った段落の ID（送った順）。 */
function sentParagraphs(context) {
  return context.__calls.filter((c) => c.url.endsWith('/annotate-text'))
    .flatMap((c) => c.payload.paragraphs.map((p) => p.paragraph_id));
}

/** 「分析しました」と出るまで分析を繰り返し、実行の回数を返す。 */
function analyzeToEnd(context, maxRuns) {
  for (let run = 1; run <= maxRuns; run++) {
    vm.runInContext('runTextAnnotation()', context);
    if (lastAlert(context).startsWith('分析しました')) return run;
  }
  throw new Error(maxRuns + ' 回の実行で終わらない: ' + lastAlert(context));
}

function lastAlert(context) { return context.__alerts[context.__alerts.length - 1]; }

function sceneOf(context, id) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  return context.__novelSheet().rows.find((r) => r[col.PARAGRAPH_ID - 1] === id)[col.SCENE - 1];
}

test('長い小説: 100 章 × 3 巻を取り込むと、900 段落の行ができ、巻ごとに API は1回', () => {
  const context = longNovelContext();
  assert.strictEqual(paragraphIds(context).length, 900);
  assert.strictEqual(new Set(paragraphIds(context)).size, 900);
});

test('長い小説の分析: 時間切れで何度止まっても続きから進み、どの段落も1度しか送らない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);

  vm.runInContext('runTextAnnotation()', context);
  assert.match(lastAlert(context), /時間切れで一時停止/);
  const firstRun = sentParagraphs(context);
  assert.ok(firstRun.length > 0 && firstRun.length < 900);
  const runs = analyzeToEnd(context, 60);

  assert.ok(runs > 10, '何回にも分かれる: ' + runs);
  assert.deepStrictEqual(sentParagraphs(context), paragraphIds(context), '送った順はシートの順。重なりも抜けも無い');
  assert.strictEqual(context.__calls.length, 300, '1章に1回');
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  assert.ok(context.__novelSheet().rows.every((r) => r[col.SCENE - 1] !== ''));
  assert.ok(context.__calls.every((c) => c.payload.start_scene === 1), 'シーン番号は章ごとに 1 から');

  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(context.__calls.length, 300, '済んだ後は送らない');
});

test('長い小説の分析: 途中で API が失敗しても、済んだ章は送り直さない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25, (url, payload, count) => {
    if (count === 5) throw new Error('接続できません');
  });
  assert.throws(() => vm.runInContext('runTextAnnotation()', context), /接続できません/);
  const failed = context.__calls.pop();
  analyzeToEnd(context, 60);

  assert.deepStrictEqual(sentParagraphs(context), paragraphIds(context));
  assert.strictEqual(context.__calls[4].payload.paragraphs[0].paragraph_id, failed.payload.paragraphs[0].paragraph_id);
});

test('長い小説の分析: 応答を受け取った後の書き込みに失敗しても、次の実行はその応答を書き、同じ章を送らない', () => {
  // 書き込みの始め（列）・名簿への追加のどちらで失敗しても同じ
  ['writeTextAnnotationColumns_', 'appendCharacters_'].forEach((name) => {
    const context = longNovelContext();
    useFakeClock(context, 25);
    vm.runInContext(`__original = ${name}; __writes = 0;
      ${name} = function () {
        __writes += 1;
        if (__writes === 3) throw new Error('スプレッドシートのサービスに接続できません');
        return __original.apply(null, arguments);
      };`, context);

    assert.throws(() => vm.runInContext('runTextAnnotation()', context), /サービスに接続/);
    assert.strictEqual(context.__calls.length, 3);
    analyzeToEnd(context, 60);

    assert.deepStrictEqual(sentParagraphs(context), paragraphIds(context), name);
    assert.strictEqual(sceneOf(context, '1巻-3-1'), 1);
  });
});

test('長い小説の分析: 取っておいた応答は1度だけ使う（シーンを空にした段落は、新しく分析する）', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  vm.runInContext(`__original = writeTextAnnotationColumns_;
    writeTextAnnotationColumns_ = function () { throw new Error('書けません'); };`, context);
  assert.throws(() => vm.runInContext('runTextAnnotation()', context), /書けません/);
  vm.runInContext('writeTextAnnotationColumns_ = __original; runTextAnnotation();', context);
  assert.deepStrictEqual(sentParagraphs(context), ['ta', 'tb', 'tc', 'td']);

  const col = vm.runInContext('PARAGRAPHS_COL', context);
  context.__novelSheet().rows.forEach((r) => { r[col.SCENE - 1] = ''; });
  vm.runInContext('runTextAnnotation()', context);
  assert.deepStrictEqual(sentParagraphs(context), ['ta', 'tb', 'tc', 'td', 'ta', 'tb', 'tc', 'td']);
});

test('小説の分析: AI がシーンを付けなかった段落を、同じ実行の中で送り続けない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  context.__calls.length = 0;
  useFakeClock(context, 25, (url, payload) => {
    const body = fakeAnnotateText(payload);
    body.paragraphs.forEach((p) => { if (p.paragraph_id === 'tb') p.scene = null; });
    return body;
  });

  vm.runInContext('runTextAnnotation()', context);

  assert.deepStrictEqual(sentParagraphs(context), ['ta', 'tb', 'tc', 'td']);
  assert.match(lastAlert(context), /シーンの付かなかった段落 1/);
});

test('長い小説の分析: 「実行中の処理を中止」で、次の章を送らずに止まり、次の実行で続きから進む', () => {
  const context = longNovelContext();
  useFakeClock(context, 25, (url, payload, count) => {
    if (count === 3) vm.runInContext('cancelAllProcesses()', context);
  });

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, 3, '中止の後は送らない');
  assert.match(lastAlert(context), /中止しました/);
  assert.strictEqual(sceneOf(context, '1巻-3-1'), 1, '受け取った応答は書く');
  analyzeToEnd(context, 60);
  assert.deepStrictEqual(sentParagraphs(context), paragraphIds(context));
});

test('小説の分析: 実行中にもう一度選んでも、2つ目は API を呼ばずに止まる', () => {
  const context = longNovelContext();
  useFakeClock(context, 25, (url, payload, count) => {
    if (count === 1) vm.runInContext('runTextAnnotation()', context);
  });

  vm.runInContext('runTextAnnotation()', context);

  const sent = sentParagraphs(context);
  assert.strictEqual(new Set(sent).size, sent.length, '同じ段落を2度送らない');
  assert.ok(context.__alerts.some((a) => a.includes('実行中です')));
});

test('小説の分析: 打ち切られて実行中の印が残っても、時間がたてば始められる', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext("beginNovelRun_('分析');", context);
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(context.__calls.length, 0);

  context.__clock.now += 10 * 60 * 1000;
  vm.runInContext('runTextAnnotation()', context);
  assert.ok(context.__calls.length > 0);
});

/** 画像の1枚を1段落にした偽の取り込み。 */
function imageIngest(payload) {
  return {
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription',
    chapters: [{ title: '', paragraphs: [{
      paragraph_id: payload.drive_file_id, number: 1, text: payload.filename + 'の本文。', kind: '地の文', rubies: [], break_before: false
    }] }]
  };
}

/** 画像 300 枚の作品（1冊分）。 */
function manyImagesContext() {
  const context = novelContext({ files: Array.from({ length: 300 }, (_, i) => ({
    // 本物の Drive の ID と同じ 33 字にする（途中の記録の大きさが変わる）
    id: 'img-' + String(i + 1).padStart(29, '0'), name: 'p' + String(i + 1).padStart(3, '0') + '.png', content: ''
  })) });
  context.__ingestFor = imageIngest;
  limitPropertySize(context);
  return context;
}

function sentIngest(context) {
  return context.__calls.filter((c) => c.url.endsWith('/novel/ingest'))
    .map((c) => c.payload.filename + (c.payload.page_range ? ':' + c.payload.page_range.join('-') : ''));
}

function ingestToEnd(context, maxRuns) {
  for (let run = 1; run <= maxRuns; run++) {
    context.__alertAnswers.length = 0;
    if (context.__alerts.length > 0) context.__alertAnswers.push('YES');
    vm.runInContext('ingestNovel()', context);
    if (lastAlert(context).startsWith('取り込みました')) return run;
  }
  throw new Error(maxRuns + ' 回の実行で終わらない: ' + lastAlert(context));
}

test('長い小説の取り込み（画像 300 枚）: 途中の記録が上限を超えず、同じ画像を2度送らない', () => {
  const context = manyImagesContext();
  useFakeClock(context, 20);

  const runs = ingestToEnd(context, 60);

  assert.ok(runs > 10, '何回にも分かれる: ' + runs);
  assert.strictEqual(sentIngest(context).length, 300);
  assert.strictEqual(new Set(sentIngest(context)).size, 300);
  assert.strictEqual(paragraphIds(context).length, 300);
});

test('長い小説の取り込み（PDF 3 巻、各 800 ページ）: 巻ごとに続きから進み、同じ範囲を2度送らない', () => {
  const context = novelContext({ files: LONG_VOLUMES.map((v, i) => ({ id: 'pdf-' + i, name: v + '.pdf', content: '' })) });
  limitPropertySize(context);
  context.__ingestFor = (payload) => Object.assign(pdfIngest(payload), { source_pages: 800 });
  useFakeClock(context, 25);
  // 3 巻で約 670 円の見込みになるので、上限を上げておく（上限で止まる動きは別のテストで確かめる）
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('NOVEL_COST_LIMIT_YEN', '1000')", context);

  LONG_VOLUMES.forEach((_, i) => {
    context.__promptAnswers.push(String(i + 1));
    ingestToEnd(context, 60);
    context.__alerts.length = 0;
  });

  assert.strictEqual(sentIngest(context).length, 300);
  assert.strictEqual(new Set(sentIngest(context)).size, 300);
  assert.strictEqual(new Set(paragraphIds(context)).size, 600);
});

test('小説の取り込み（PDF）: 起こした後の書き込みに失敗しても、同じ範囲を送り直さず、本文も重ならない', () => {
  // 1 回目の範囲・途中の範囲・最後の範囲のどこで失敗しても同じ
  [1, 2, 3].forEach((failAt) => {
    const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
    context.__ingestFor = pdfIngest;
    vm.runInContext(`__original = appendParagraphRows_; __writes = 0;
      appendParagraphRows_ = function (sheet, rows) {
        __writes += 1;
        if (__writes === ${failAt}) throw new Error('書けません');
        return __original(sheet, rows);
      };`, context);

    assert.throws(() => vm.runInContext('ingestNovel()', context), /書けません/);
    context.__alertAnswers.push('YES');
    vm.runInContext('ingestNovel()', context);

    assert.deepStrictEqual(sentIngest(context), ['melos.pdf:1-8', 'melos.pdf:9-16', 'melos.pdf:17-20']);
    assert.deepStrictEqual(paragraphIds(context), ['p1a', 'p1b', 'p9a', 'p9b', 'p17a', 'p17b']);
    const json = Object.values(context.__files).find((f) => f.name === 'melos.paragraphs.json');
    assert.strictEqual(JSON.parse(json.content).paragraph_count, 6);
  });
});

test('小説の取り込み（PDF）: 途中で「実行中の処理を中止」を選ぶと止まり、続きから進められる', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = pdfIngest;
  useFakeClock(context, 25, (url, payload, count) => {
    if (count === 2) vm.runInContext('cancelAllProcesses()', context);
  });

  vm.runInContext('ingestNovel()', context);
  assert.match(lastAlert(context), /中止しました/);
  assert.strictEqual(sentIngest(context).length, 2);
  context.__alertAnswers.push('YES');
  vm.runInContext('ingestNovel()', context);

  assert.deepStrictEqual(sentIngest(context), ['melos.pdf:1-8', 'melos.pdf:9-16', 'melos.pdf:17-20']);
});

test('小説の取り込み（PDF）: 途中の記録が別の取り込みで消えても、同じ PDF を選べば続きから進む', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = pdfIngest;
  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 0; ingestNovel(); clearNovelIngestProgress_(); NOVEL_INGEST_DEADLINE_MS = 60000;', context);

  vm.runInContext('ingestNovel()', context);

  assert.deepStrictEqual(sentIngest(context), ['melos.pdf:1-8', 'melos.pdf:9-16', 'melos.pdf:17-20']);
  assert.strictEqual(paragraphIds(context).length, 6);
});

test('小説の取り込み（PDF）: 前の版が残した途中の記録（範囲の一覧つき）からも、続きへ進む', () => {
  const context = novelContext({ files: [{ id: 'pdf-1', name: 'melos.pdf', content: '' }] });
  context.__ingestFor = pdfIngest;
  vm.runInContext('NOVEL_INGEST_DEADLINE_MS = 0; ingestNovel(); NOVEL_INGEST_DEADLINE_MS = 60000;', context);
  const json = Object.values(context.__files).find((f) => f.name === 'melos.paragraphs.json');
  const doc = JSON.parse(json.content);
  delete doc.ingest;
  json.content = JSON.stringify(doc);
  const units = [[1, 8], [9, 16], [17, 20]].map((range) => ({ drive_file_id: 'pdf-1', filename: 'melos.pdf', page_range: range }));
  context.__old = JSON.stringify({ work: NOVEL, kind: 'pdf', volume: 'melos', units, next: 1 });
  vm.runInContext('PropertiesService.getDocumentProperties().setProperty(NOVEL_INGEST_PROGRESS_KEY, __old)', context);

  context.__alertAnswers.push('YES');
  vm.runInContext('ingestNovel()', context);

  assert.deepStrictEqual(sentIngest(context), ['melos.pdf:1-8', 'melos.pdf:9-16', 'melos.pdf:17-20']);
  assert.strictEqual(paragraphIds(context).length, 6);
});

// ---- 小説: 分析の費用の見込みと上限（NovelCost.gs） ----

const COST_LIMIT_KEY = 'NOVEL_COST_LIMIT_YEN';

/** 1回ごとに yen 円かかったと返す API にして、長い作品の分析を試す状態を作る。 */
function costContext(limit, yen, usage) {
  const context = longNovelContext();
  const props = context.PropertiesService.getScriptProperties();
  if (limit === null) props.deleteProperty(COST_LIMIT_KEY);
  else props.setProperty(COST_LIMIT_KEY, limit);
  useFakeClock(context, 25, (url, payload) => Object.assign(fakeAnnotateText(payload),
    usage === null ? {} : { usage: { cost_usd: yen / 160 } }));
  context.__alerts.length = 0;
  return context;
}

test('小説の費用: 始める前に、残りの章・字数・見込みの金額・上限を示し、キャンセルなら API を呼ばない', () => {
  const context = costContext('500', 1);
  context.__alertAnswers.push('CANCEL');

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, 0);
  assert.strictEqual(context.__alerts.length, 1);
  const text = context.__alerts[0];
  assert.match(text, /残り 300 章・900 段落・約 [\d,]+ 字/);
  assert.match(text, /費用の見込み 約 \d+ 円/);
  assert.match(text, /上限 500 円/);
  assert.match(text, /gemini-3\.5-flash-lite/);
});

test('小説の費用: 見込みが上限（未設定なら 100 円）を超えるなら始めず、上げ方を案内する', () => {
  const context = costContext(null, 1);

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, 0);
  assert.match(lastAlert(context), /上限（100 円）を超える/);
  assert.match(lastAlert(context), /NOVEL_COST_LIMIT_YEN/);
});

test('小説の費用: 見込みは、まだ分析していない章だけで数える', () => {
  const context = costContext('500', 1);
  vm.runInContext('runTextAnnotation()', context);
  const done = context.__calls.length;
  context.__alertAnswers.push('CANCEL');
  vm.runInContext('runTextAnnotation()', context);
  assert.match(lastAlert(context), new RegExp('残り ' + (300 - done) + ' 章'));
  assert.match(lastAlert(context), new RegExp('これまでの実績 ' + done + '\\.0 円'));
});

test('小説の費用: 実績が見込みより高く、上限に達しそうなら次の章を送らずに止まる。続きは次の実行で進む', () => {
  const context = costContext('300', 40);

  vm.runInContext('runTextAnnotation()', context);

  // 40 円 × 7 回 = 280 円。次も 40 円なら 300 円を超えるので送らない
  assert.strictEqual(context.__calls.length, 7);
  assert.match(lastAlert(context), /費用の上限/);

  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(context.__calls.length, 14, '確かめ直して始めると、上限はまた 0 円から数える');
  const sent = sentParagraphs(context);
  assert.strictEqual(new Set(sent).size, sent.length);
});

test('小説の費用: 時間切れをまたいで実績を足し、合わせて上限で止まる', () => {
  // 1 回 20 円 × 1 実行 11 回 = 220 円なので、1 回目は時間切れ、2 回目の途中で 300 円に届く
  const context = costContext('300', 20);
  vm.runInContext('runTextAnnotation()', context);
  assert.match(lastAlert(context), /時間切れ/);
  vm.runInContext('runTextAnnotation()', context);
  assert.match(lastAlert(context), /費用の上限/);
  assert.strictEqual(context.__calls.length, 15);
});

test('小説の費用: API が使用量を返さなければ（前の版の API）、見込みで数える', () => {
  const context = costContext('500', 0, null);
  vm.runInContext('runTextAnnotation()', context);
  const ledger = Object.values(context.__files).find((f) => f.name === '分析の費用.json');
  assert.ok(JSON.parse(ledger.content).total > 0);
});

test('小説の費用: API が失敗しても、それまでの実績は残る', () => {
  const context = costContext('500', 10);
  const fetch = context.UrlFetchApp.fetch;
  let count = 0;
  context.UrlFetchApp.fetch = (url, params) => {
    count += 1;
    if (count === 4) return { getResponseCode: () => 429, getContentText: () => '上限' };
    return fetch(url, params);
  };
  assert.throws(() => vm.runInContext('runTextAnnotation()', context), /429/);
  const ledger = Object.values(context.__files).find((f) => f.name === '分析の費用.json');
  assert.strictEqual(JSON.parse(ledger.content).total, 30, '断られた呼び出し（429）は数えない');
});

test('小説の費用: 単価の分からないモデルなら、API を呼ばずに止める', () => {
  const context = novelContext({ model: 'some-unknown-model' });
  vm.runInContext('ingestNovel()', context);
  context.__calls.length = 0;
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(context.__calls.length, 0);
  assert.match(lastAlert(context), /単価/);
});

// ---- 漫画: 分析の費用の見込みと上限（AnnotateCost.gs） ----

/** 1 話 9 ページの巻を取り込み、1 ページずつ送る（9 回の呼び出し）状態を作る。1 回 yen 円かかる。 */
function mangaCostWalk(limit, yen) {
  const walk = walkContext();
  walk.chapters = { 1: '第1話' };
  walk.detect('1巻,' + PDF_1);
  walk.run('ANNOTATE_PAGES_PER_CALL = 1;');
  if (limit !== null) {
    walk.run(`PropertiesService.getScriptProperties().setProperty('${COST_LIMIT_KEY}', '${limit}')`);
  }
  walk.yen = yen;
  walk.alerts.length = 0;
  return walk;
}

/** 費用の記録のファイルの額（書いた時刻 savedAt は、読むときに新しいほうを選ぶためのもので、額ではないので除く）。 */
const withoutSavedAt = (record) => { const copy = Object.assign({}, record); delete copy.savedAt; return copy; };
const mangaLedger = (walk) => withoutSavedAt(JSON.parse(walk.context.__driveFiles['分析の費用.json']));

/** works の「モデル」列を書き換える。 */
function setWalkModel(walk, model) {
  const col = walk.run('WORKS_COL');
  walk.context.__sheets.works.rows.find((row) => row[col.NAME - 1] === WALK)[col.MODEL - 1] = model;
}

test('漫画の費用: 始める前に、残りのページ・話・見込み・上限を示し、キャンセルなら API を呼ばず進捗も作らない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.alerts.length = 0;
  walk.analyze('第1話', ['CANCEL']);

  assert.strictEqual(walk.sent().length, 0);
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
  assert.strictEqual(walk.alerts.length, 1);
  assert.match(walk.alerts[0], /残り 1 話・4 ページ（API の呼び出し 1 回）/);
  assert.match(walk.alerts[0], /費用の見込み 約 \d+ 円（gemini-3\.5-flash-lite/);
  assert.match(walk.alerts[0], /ほかに、まだ何も入っていない話が 1 話・4 ページ（約 \d+ 円）/);
  assert.match(walk.alerts[0], /上限 100 円/);
});

test('漫画の費用: 見込みが上限を超えるなら始めず、上げ方を案内する', () => {
  const walk = mangaCostWalk('1', 1);
  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 0);
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
  assert.match(lastAlert(walk.context), /上限（1 円）を超える/);
  assert.match(lastAlert(walk.context), /NOVEL_COST_LIMIT_YEN/);
});

test('漫画の費用: 単価の分からないモデルなら、始めない', () => {
  const walk = mangaCostWalk(null, 1);
  setWalkModel(walk, 'some-unknown-model');
  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 0);
  assert.match(lastAlert(walk.context), /単価/);
});

test('漫画の費用: 終わりまで進めば、実績が小説と同じファイルに残り、次の話の確認に出る', () => {
  const walk = mangaCostWalk(null, 2);
  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 9);
  assert.deepStrictEqual(mangaLedger(walk), { total: 18, since: 0 });
  walk.analyze('第1話', ['OK', 'CANCEL']);
  assert.match(lastAlert(walk.context), /これまでの実績 18\.0 円/);
});

test('漫画の費用: 実績が上限に達しそうなら次を送らずに止まり、自動で再開しない。続きは確かめ直して進む', () => {
  const walk = mangaCostWalk('100', 30);
  walk.analyze('第1話');

  // 30 円 × 3 回 = 90 円。次も 30 円なら 100 円を超える
  assert.strictEqual(walk.sent().length, 3);
  assert.strictEqual(walk.triggers.length, 0);
  assert.strictEqual(walk.run('getAnnotateProgress()').pageIndex, 3);
  assert.match(walk.run('getAnnotateProgress()').lastError, /費用の上限（100 円）/);
  assert.ok(walk.context.__toasts.some((t) => /費用の上限/.test(t)));

  walk.alerts.length = 0;
  walk.context.__alertAnswers.push('YES');
  walk.run('runAnnotation()');
  walk.drain();
  assert.match(walk.alerts[1], /残り 1 話・6 ページ（API の呼び出し 6 回）/);
  assert.strictEqual(walk.sent().length, 6, '確かめ直すと、上限はまた 0 円から数える');
  assert.strictEqual(mangaLedger(walk).total, 180);
});

test('漫画の費用: 続きの確認でキャンセルなら、送らずに進捗を残す', () => {
  const walk = mangaCostWalk('100', 30);
  walk.analyze('第1話');
  walk.context.__alertAnswers.push('YES', 'CANCEL');
  walk.run('runAnnotation()');
  assert.strictEqual(walk.sent().length, 3);
  assert.strictEqual(walk.run('getAnnotateProgress()').pageIndex, 3);
});

/** 続きの確認の画面の間に、別の実行（新しい分析）に替わったことにする。 */
function switchAnnotateRun(walk, since) {
  walk.run(`(function () {
    var next = getAnnotateProgress(); next.startedAt += 1000; saveAnnotateProgress_(next);
    scheduleAnnotateResume_(60);
    ${since === undefined ? '' : `var r = readNovelCost_('${WALK}'); r.since = ${since}; writeNovelCost_('${WALK}', r);`}
  })();`);
}

test('漫画の続き: 費用の確認の間に別の実行へ替わったら、キャンセルでも新しい予約を消さない（JUL-659 の B9）', () => {
  const walk = mangaCostWalk('100', 30);
  walk.analyze('第1話');
  walk.triggers.length = 0;
  walk.context.__alertAnswers.push('YES', () => { switchAnnotateRun(walk); return 'CANCEL'; });
  walk.run('runAnnotation()');
  assert.strictEqual(walk.triggers.length, 1, '新しい実行の予約が残る');
});

test('漫画の続き: 費用の確認の間に別の実行へ替わったら、上限と比べる額を 0 に戻さない（JUL-659 の B9）', () => {
  const walk = mangaCostWalk('100', 30);
  walk.analyze('第1話');
  walk.context.__alertAnswers.push('YES', () => { switchAnnotateRun(walk, 50); return 'OK'; });
  walk.run('runAnnotation()');
  assert.strictEqual(walk.run(`readNovelCost_('${WALK}').since`), 50, '別の実行の積み上げを残す');
});

test('漫画の続き: 費用の確認の間に別の実行へ替わったら、OK でも新しい予約を消さない', () => {
  const walk = mangaCostWalk('100', 30);
  walk.analyze('第1話');
  walk.triggers.length = 0;
  walk.context.__alertAnswers.push('YES', () => { switchAnnotateRun(walk); return 'OK'; });
  walk.run('runAnnotation()');
  assert.strictEqual(walk.triggers.length, 1, '新しい実行の予約が残る');
});

/** 検出を始めて、予約を流さずに止めておき、続きの確認の間に別の実行へ替わったことにする。 */
function detectSwitchCase(answer) {
  const walk = walkContext();
  walk.run(`startDetectionFromForm(${JSON.stringify({ work: WALK, volumes: '1巻,' + PDF_1, scanStructure: true })})`);
  walk.context.__alertAnswers.push(() => {
    walk.run('(function () { var p = getDetectProgress(); p.startedAt += 1000; saveDetectProgress_(p); })()');
    return answer;
  });
  walk.context.HtmlService = { createHtmlOutputFromFile: () => ({ setWidth() { return this; }, setHeight() { return this; }, getContent: () => '' }) };
  walk.run('runDetectionBatch()');
  return walk;
}

test('検出の続き: 確認の間に別の実行へ替わったら、「はい」でも新しい予約を消さない（JUL-659 の B9）', () => {
  assert.strictEqual(detectSwitchCase('YES').triggers.length, 1);
});

test('検出の続き: 確認の間に別の実行へ替わったら、「いいえ」でも新しい予約を消さない（JUL-659 の B9）', () => {
  assert.strictEqual(detectSwitchCase('NO').triggers.length, 1);
});

test('漫画の費用: 時間切れの自動の再開をまたいで足し、合わせて上限で止まる', () => {
  // 1 回 100 秒なので、1 実行（4.5 分）で 3 回まで。15 円 × 3 回では上限に届かない
  const walk = mangaCostWalk('100', 15);
  useFakeClock(walk.context, 100);
  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 6, '15 円 × 6 回 = 90 円');
  assert.strictEqual(walk.triggers.length, 0);
});

test('漫画の費用: エラーで中断した後に確かめ直して再開したら、上限は 0 円から数える', () => {
  const walk = mangaCostWalk('100', 15);
  let count = 0;
  walk.before = (endpoint) => (endpoint === '/annotate' && ++count > 4 ? 'だめ' : null);
  walk.analyze('第1話');
  assert.ok(mangaLedger(walk).since >= 60);
  walk.before = null;
  walk.context.__alertAnswers.push('YES');
  walk.run('runAnnotation()');
  walk.drain();
  assert.strictEqual(walk.run('getAnnotateProgress()'), null, '残り 5 ページ（75 円）は終わりまで進む');
});

test('漫画の費用: 使用量を返さない前の版の API では、見込みで数える', () => {
  const walk = mangaCostWalk(null, undefined);
  walk.analyze('第1話');
  const expected = 9 * walk.run("estimateAnnotatePagesYen([{}], '', '2026-12-26')");
  assert.ok(Math.abs(mangaLedger(walk).total - expected) < 1e-6);
});

test('漫画の費用: AI を呼ぶ前に断られた分（429）は数えず、応答の無い失敗（500）は見込みで数える', () => {
  [[429, false], [500, true]].forEach(([code, counted]) => {
    const walk = mangaCostWalk(null, 5);
    walk.context.UrlFetchApp.fetch = () => ({ getResponseCode: () => code, getContentText: () => 'だめ' });
    walk.analyze('第1話');
    const saved = walk.context.__driveFiles['分析の費用.json'];
    assert.strictEqual(Boolean(saved && JSON.parse(saved).total > 0), counted, String(code));
  });
});

test('漫画の費用: 応答を待つ間に中止しても、かかった分は残る', () => {
  const walk = mangaCostWalk(null, 5);
  walk.before = (endpoint) => { if (endpoint === '/annotate') walk.run('clearAnnotateProgress()'); };
  walk.analyze('第1話');
  assert.strictEqual(mangaLedger(walk).total, 5);
});

test('漫画の費用: 分析の途中で費用の記録を読めなければ、送らずに再試行へ回す', () => {
  const walk = mangaCostWalk(null, 5);
  walk.run('__read = readNovelCost_; __reads = 0;' +
    "readNovelCost_ = function (name) { __reads += 1; if (__reads === 3) throw new Error('Drive が読めません'); return __read(name); };");
  useFakeClock(walk.context, 100);
  walk.analyze('第1話');
  assert.strictEqual(walk.run('getAnnotateProgress()'), null, '再試行で終わりまで進む');
  assert.strictEqual(walk.sent().length, 9);
  assert.ok(walk.context.__toasts.some((t) => /Drive が読めません/.test(t)));
});

test('漫画の費用: 最初に送る前に中止され、上限にも達していたら、中止した進捗を復活させない', () => {
  const walk = mangaCostWalk('100', 5);
  walk.run(`warmUpApi_ = function () {
    clearAnnotateProgress();
    PropertiesService.getScriptProperties().setProperty('${COST_LIMIT_KEY}', '0');
  };`);
  walk.analyze('第1話');
  assert.strictEqual(walk.sent().length, 0);
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
});

// ---- 最初の 1 作品の通し（取り込む → 直す → 分析 → 一覧で見る → 書き出す） ----
//
// 段ごとの試験では、前の段が書いた値を次の段が読む所を確かめられない。1 作品を
// メニューの順に最後まで流し、段のあとごとに、行・ID・シーン番号・費用・作品の列を確かめる。
// 「一覧で見る」はビューワー・「データの状況を確認」・「AI と人の値を比べる」、「書き出す」は
// シートの「ファイル → ダウンロード → .csv」（専用のメニューは無い。README.md §5）。

/** 開いているシートを CSV でダウンロードしたときの中身を、見出し → 表示の文字 の行で返す。 */
function downloadedRows(sheet) {
  const text = (value) => (value === undefined || value === null ? ''
    : typeof value === 'boolean' ? String(value).toUpperCase() : String(value));
  return sheet.rows.filter((row) => row.some((value) => text(value) !== ''))
    .map((row) => Object.fromEntries(Array.from(sheet.rows[-1]).map((header, i) => [header, text(row[i])])));
}

/** 作品の費用の記録。 */
const costLedger = (context) =>
  withoutSavedAt(JSON.parse(Object.values(context.__files).find((f) => f.name === '分析の費用.json').content));

/** 重なりが無いことを確かめる。 */
function assertUnique(values, what) {
  assert.deepStrictEqual(values.filter((value, i) => values.indexOf(value) !== i), [], what + 'が重なっている');
}

/**
 * 読む順に並べたシーン番号が、1 から始まり、抜けも戻りも無いことを確かめる。
 * synopses は同じ並びのあらすじ（シーンごとに違う）。別のシーンが同じ番号に混ざれば分かる。
 */
function assertScenesInOrder(scenes, synopses, what) {
  scenes.forEach((scene, i) => assert.strictEqual(synopses[i], synopses[scenes.indexOf(scene)],
    what + 'で、別のシーンが同じ番号になっている: ' + scenes.join(',')));
  scenes.map(Number).forEach((scene, i) => {
    const previous = i === 0 ? 0 : Number(scenes[i - 1]);
    assert.ok(scene === previous + 1 || (i > 0 && scene === previous),
      what + 'のシーン番号が読む順になっていない: ' + scenes.join(','));
  });
}

/** 漫画の生きているコマを、ビューワーと同じ読む順で返す。 */
function livePanels(walk, title) {
  const col = walk.col;
  return walk.rows('1巻', title).filter((row) => row[col.DELETED - 1] !== true)
    .sort((a, b) => a[col.PAGE - 1] - b[col.PAGE - 1] || a[col.ORDER - 1] - b[col.ORDER - 1]);
}

/** /annotate に送ったページの番号（送った順）。 */
const sentPages = (walk) => walk.sent().flatMap((call) => call.body.pages.map((page) => page.page));

test('最初の 1 作品（漫画）: 取り込む → 直す → 分析 → 見る → 書き出す が、時間切れと失敗をまたいで通る', () => {
  const walk = walkContext({ realDrive: true });
  const { context, col, run } = walk;
  // 1 回の呼び出しに 100 秒かかり、数回ごとに時間切れになって自動で再開する
  useFakeClock(context, 100);
  run('DETECT_PAGES_PER_CALL = 2; ANNOTATE_PAGES_PER_CALL = 1;');

  // --- 取り込む。検出は 1 度失敗し、間をあけて自動で送り直す
  let detects = 0;
  walk.before = (endpoint) => (endpoint === '/detect' && (detects += 1) === 2 ? '時間切れ' : null);
  walk.detect('1巻,' + PDF_1);
  walk.before = null;

  assert.strictEqual(run('getDetectProgress()'), null, '取り込みが終わりまで進む');
  assert.strictEqual(walk.rows().length, 24, '8 ページ × 3 コマ');
  assertUnique(walk.values(walk.rows(), 'PANEL_ID'), 'panel_id ');
  assert.deepStrictEqual(walk.values(walk.rows(), 'KOMA'), range(1, 24));
  assert.ok(walk.values(walk.rows(), 'WORK').every((work) => work === WALK));
  const pcol = run('PAGES_COL');
  const pageSheet = context.__sheets['pages_' + WALK];
  const pages = pageSheet.rows.filter((row) => row[pcol.PAGE - 1]);
  assert.deepStrictEqual(pages.map((row) => row[pcol.PAGE - 1]), range(1, 9), 'ページの行は 1 ページに 1 つ');
  assert.ok(pages.slice(1).every((row) => row[pcol.IMAGE_FILE_ID - 1] && row[pcol.WORK - 1] === WALK));

  // --- 人が直す: p2 の 1 コマを消して 1 コマの枠を動かし、p3 の頭に漏れていた 2 コマを描き足す
  const [removed, moved] = walk.values(walk.rows().slice(0, 2), 'PANEL_ID');
  const detected = Object.fromEntries(walk.rows().map((row) => [row[col.PANEL_ID - 1], row[col.BBOX_AI - 1]]));
  walk.edit(2, (edits) => { edits[0].deleted = true; edits[1].bbox = [0.2, 0.2, 0.5, 0.5]; });
  walk.edit(3, (edits) => edits.unshift(
    { panelId: 'p003-new1', bbox: [0.5, 0.05, 0.2, 0.1], deleted: false },
    { panelId: 'p003-new2', bbox: [0.1, 0.05, 0.2, 0.1], deleted: false }));
  run(`charactersSheetFor_('${WALK}')`);
  const roster = context.__sheets['_characters_' + WALK];
  roster.rows.splice(0, roster.rows.length, ['斉藤', '研修医', '', '']);

  assert.strictEqual(walk.rows().length, 26, '消したコマの行も残る');
  assert.strictEqual(livePanels(walk).length, 25);
  assertUnique(walk.values(walk.rows(), 'PANEL_ID'), 'panel_id ');
  assert.deepStrictEqual(walk.values(livePanels(walk), 'KOMA'), range(1, 25), '読む順の通し番号');
  walk.rows().forEach((row) => assert.strictEqual(row[col.BBOX_AI - 1], detected[row[col.PANEL_ID - 1]] || ''));

  // --- AI 分析（1 回 2 円）。応答は、人が別名に書いた「研修医」で返す
  walk.yen = 2;
  const answer = walk.answers['/annotate'];
  walk.answers['/annotate'] = (body) => {
    const result = answer(body);
    result.characters = ['研修医', '院長'];
    result.panels.forEach((panel) => Object.assign(panel, {
      subject: '研修医', object: '院長', scene_characters: '研修医,院長', panel_characters: '研修医',
      scene_emotions: '研修医:驚く:院長', panel_emotions: '', confidence: 0.8
    }));
    return result;
  };
  let resumes = 0;
  const drain = walk.drain;
  walk.drain = () => { resumes += walk.triggers.length; drain(); };
  walk.analyze('第1話');
  // 第2話の 2 回目の応答は、受け取った後にシートへ書けない。自動の再開で、控えた応答から書く
  failOnCall(walk, 'writeAnnotations', 2);
  walk.analyze('第2話');

  assert.ok(resumes >= 2, 'どちらの話も時間切れをまたぐ');
  assert.strictEqual(run('getAnnotateProgress()'), null);
  assert.deepStrictEqual(sentPages(walk), range(2, 9), 'どのページも 1 度だけ送る');
  const sentPanels = walk.sent().flatMap((call) => call.body.pages.flatMap((page) => page.panels));
  assert.deepStrictEqual(sentPanels.map((panel) => panel.panel_id), walk.values(livePanels(walk), 'PANEL_ID'),
    '消したコマは送らず、描き足したコマも読む順に送る');
  assert.deepStrictEqual(sentPanels[0], { panel_id: moved, koma: 1, bbox: [0.2, 0.2, 0.5, 0.5] }, '直した枠を送る');

  assert.strictEqual(walk.rows().length, 26, '分析で行は増えない');
  assert.ok(livePanels(walk).every((row) => row[col.SUBJECT - 1] === '斉藤' && row[col.SCENE - 1] !== ''), '漏れるコマが無い');
  assert.ok(walk.rows().filter((row) => row[col.PANEL_ID - 1] === removed).every((row) => row[col.SCENE - 1] === ''));
  ['第1話', '第2話'].forEach((title) => assertScenesInOrder(
    walk.values(livePanels(walk, title), 'SCENE'), walk.values(livePanels(walk, title), 'SYNOPSIS'), title));
  // 上限と比べる額（since）は、次に始めるときの確認で 0 円に戻るので、ここでは見ない
  assert.strictEqual(costLedger(context).total, 16, '2 円 × 8 回。再開で二重に数えない');
  assert.deepStrictEqual(roster.rows.map((row) => row[0]), ['斉藤', '院長'], '別名を名簿に足さない');
  const logs = aiLogs(context, 'ai_panels_');
  assert.strictEqual(logs.length, 2, '話ごとに 1 ファイル（再開しても分かれない）');
  assert.strictEqual(logs.reduce((sum, log) => sum + log.records.length, 0), 25);

  // --- 一覧で見る: 人が 1 シーンの主語を直してそろえ、ビューワー・状況・比較で見る
  const second = livePanels(walk, '第1話').filter((row) => row[col.SCENE - 1] === 2);
  walk.rows().find((row) => second.includes(row))[col.SUBJECT - 1] = '院長';
  run('propagateSceneValues()');
  assert.ok(second.every((row) => row[col.SUBJECT - 1] === '院長'));
  assert.strictEqual(walk.values(walk.rows(), 'SUBJECT').filter((name) => name === '院長').length, second.length,
    'ほかの話の同じ番号のシーンは変えない');

  const bootstrap = norm(run('getViewerBootstrap(null)'));
  assert.deepStrictEqual(bootstrap.pages, range(2, 9).map((page) => ({ work: WALK, volume: '1巻', page })));
  const seen = bootstrap.pages.map((page) => norm(run(`getViewerData('${WALK}', '1巻', ${page.page})`)));
  assert.deepStrictEqual(seen.flatMap((data) => data.panels.map((panel) => panel.panelId)),
    walk.values(livePanels(walk), 'PANEL_ID'), 'ビューワーに、消したコマのほかが読む順に出る');
  assert.deepStrictEqual(seen[0].panels[0].bbox, [0.2, 0.2, 0.5, 0.5]);
  assert.match(run(`getPageImage('${WALK}', '1巻', 2)`), /^data:image\/jpeg/);

  run('showDataDiagnosis(); showDetectionStatus(); compareAiWithSheet();');
  const [diagnosis, status] = context.__alerts.slice(-2);
  assert.ok(diagnosis.includes(WALK + ' / 1巻: 26行 / 8ページ（p.2〜p.9） / 論理削除 1行 / 枠あり 26行'), diagnosis);
  assert.match(status, /自動再開の予約はありません/);
  const html = lastOf(context.__dialogs).html;
  assert.match(html, /突き合わせたコマ: 25（AI の記録だけにある 0・シートだけにある 0）/);
  assert.match(html, new RegExp('直された所: ' + second.length + ' 件'));

  // --- 書き出す
  const csv = downloadedRows(context.__sheets['panels_' + WALK]);
  assert.strictEqual(csv.length, 26);
  assertUnique(csv.map((row) => row.panel_id), 'panel_id ');
  assert.ok(csv.every((row) => row['作品'] === WALK && row['巻数'] === '1巻' && /^第[12]話$/.test(row['タイトル'])));
  assert.deepStrictEqual(csv.filter((row) => row.deleted === 'TRUE').map((row) => row.panel_id), [removed]);
  assert.ok(csv.filter((row) => row.deleted === 'FALSE').every((row) => row['シーン'] && row['主語'] && row['あらすじ']));
  assert.strictEqual(downloadedRows(context.__sheets['_ai_compare_' + WALK]).length, second.length);
});

test('漫画の分析: 止まっている間に、済んだページのコマを全部消しても、残りのページを飛ばさない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  useFakeClock(walk.context, 100);
  walk.run('ANNOTATE_PAGES_PER_CALL = 1;');
  walk.context.__promptAnswers.push('第1話');
  walk.run('runAnnotation()');
  const done = sentPages(walk);
  assert.ok(done.length > 0 && done.length < 4, '前提: 途中で止まる');

  walk.edit(2, (edits) => edits.forEach((edit) => { edit.deleted = true; }));
  walk.drain();

  assert.deepStrictEqual(sentPages(walk), range(2, 5));
  assert.ok(walk.values(livePanels(walk, '第1話'), 'SCENE').every((scene) => scene !== ''));
});

test('漫画の分析: 止まっている間に、前のページへコマを描き足しても、済んだページを送り直さない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.edit(2, (edits) => edits.forEach((edit) => { edit.deleted = true; }));
  useFakeClock(walk.context, 100);
  walk.run('ANNOTATE_PAGES_PER_CALL = 1;');
  walk.context.__promptAnswers.push('第1話');
  walk.run('runAnnotation()');

  walk.rows().find((row) => row[walk.col.PAGE - 1] === 2)[walk.col.DELETED - 1] = false;
  walk.run('clearViewerCache()');
  walk.drain();

  assert.deepStrictEqual(sentPages(walk), range(3, 5), '費用が二重にかからない');
});

/** 名前の関数を、times 回目の呼び出しだけ失敗させる（times が 0 なら毎回）。restore で元に戻す。 */
function failOnCall(walk, name, times) {
  walk.run(`__original = ${name}; __count = 0;
    ${name} = function () {
      __count += 1;
      if (${times} === 0 || __count === ${times}) throw new Error('シートに書けません');
      return __original.apply(null, arguments);
    };`);
  return { restore: () => walk.run(`${name} = __original;`) };
}

/** 第1話（p2〜p5）を 1 ページずつ・1 回 2 円で送る状態を作る。 */
function pendingWalk() {
  const walk = walkContext({ realDrive: true });
  walk.detect('1巻,' + PDF_1);
  walk.run('ANNOTATE_PAGES_PER_CALL = 1;');
  walk.yen = 2;
  const answer = walk.answers['/annotate'];
  walk.answers['/annotate'] = (body) =>
    Object.assign(answer(body), { characters: ['人物' + body.pages[0].page] });
  return walk;
}

/** 控えの中身。まだ置いていなければ null。 */
const pendingFile = (walk) => {
  const file = Object.values(walk.context.__files).find((f) => f.name === '分析の書き込み待ち.json');
  return file ? JSON.parse(file.content) : null;
};

test('漫画の分析: 応答を受け取った後の書き込みに失敗しても、次の実行は控えた応答を書き、同じページを送らない', () => {
  // コマへの書き込み・名簿への追加のどちらで、どのページで失敗しても同じ
  ['writeAnnotations', 'appendCharacters_'].forEach((name) => [1, 2, 4].forEach((times) => {
    const walk = pendingWalk();
    failOnCall(walk, name, times);
    walk.analyze('第1話');

    const where = name + ' の ' + times + ' 回目';
    assert.strictEqual(walk.run('getAnnotateProgress()'), null, where + ': 終わりまで進む');
    assert.deepStrictEqual(sentPages(walk), range(2, 5), where);
    assert.strictEqual(costLedger(walk.context).total, 8, where + ': 費用は 1 ページに 1 回分');
    const rows = walk.rows('1巻', '第1話');
    assert.deepStrictEqual(walk.values(rows, 'SCENE'), [1, 1, 2, 3, 3, 4, 5, 5, 6, 7, 7, 8], where);
    assert.ok(walk.values(rows, 'SUBJECT').every((value) => value !== ''), where);
    assert.deepStrictEqual(walk.context.__sheets['_characters_' + WALK].rows.map((row) => row[0]),
      ['人物2', '人物3', '人物4', '人物5'], where);
    const ids = aiLogs(walk.context, 'ai_panels_').flatMap((log) => log.records.map((record) => record.id));
    assert.deepStrictEqual(ids, walk.values(rows, 'PANEL_ID'), where + ': AI の記録は 1 コマに 1 つ');
    assert.deepStrictEqual(pendingFile(walk), {}, where + ': 使った控えは消す');
  }));
});

test('漫画の分析: 書けないまま中断しても送るのは 1 度だけで、「はい」で続ければ控えた応答から書く', () => {
  const walk = pendingWalk();
  const failure = failOnCall(walk, 'writeAnnotations', 0);
  walk.analyze('第1話');
  assert.deepStrictEqual(sentPages(walk), [2], '再試行で送り直さない');
  assert.strictEqual(walk.triggers.length, 0, '前提: 連続の失敗で中断している');

  failure.restore();
  walk.context.__alertAnswers.push('YES');
  walk.run('runAnnotation()');
  walk.drain();
  assert.deepStrictEqual(sentPages(walk), range(2, 5));
  assert.strictEqual(costLedger(walk.context).total, 8);
});

test('漫画の分析: 控えは、選び直して始めた別の分析では使わない', () => {
  const walk = pendingWalk();
  const failure = failOnCall(walk, 'writeAnnotations', 0);
  walk.analyze('第1話');
  assert.ok(pendingFile(walk).result, '前提: 控えがある');
  failure.restore();

  walk.context.__alertAnswers.length = 0;
  walk.analyze('第2話', ['NO']);

  assert.deepStrictEqual(sentPages(walk), [2, 6, 7, 8, 9]);
  assert.ok(walk.values(walk.rows('1巻', '第1話'), 'SUBJECT').every((value) => value === ''), '第1話には書かない');
  const rows = walk.rows('1巻', '第2話');
  assertScenesInOrder(walk.values(rows, 'SCENE'), walk.values(rows, 'SYNOPSIS'), '第2話');
  assert.deepStrictEqual(pendingFile(walk), {}, '使わない控えも消す');
});

test('漫画の分析: 同じミリ秒に選び直して始めた別の話でも、控えを使わない', () => {
  const walk = pendingWalk();
  walk.run('Date.now = function () { return 1767000000000; };');
  const failure = failOnCall(walk, 'writeAnnotations', 0);
  walk.analyze('第1話');
  failure.restore();

  walk.context.__alertAnswers.length = 0;
  walk.analyze('第2話', ['NO']);

  assert.ok(walk.values(walk.rows('1巻', '第1話'), 'SUBJECT').every((value) => value === ''), '第1話には書かない');
});

test('漫画の分析: 控えた応答を書く前に人が消したコマには、書かない', () => {
  const walk = pendingWalk();
  const failure = failOnCall(walk, 'writeAnnotations', 0);
  walk.analyze('第1話');
  failure.restore();
  walk.edit(2, (edits) => { edits[0].deleted = true; });

  walk.context.__alertAnswers.push('YES');
  walk.run('runAnnotation()');
  walk.drain();

  const [removed, ...rest] = walk.rows('1巻', '第1話');
  assert.deepStrictEqual([removed[walk.col.SCENE - 1], removed[walk.col.SUBJECT - 1]], ['', '']);
  assert.ok(walk.values(rest, 'SUBJECT').every((value) => value !== ''));
  assert.deepStrictEqual(sentPages(walk), range(2, 5));
});

test('漫画の分析: 控えた応答を書いた後、控えを消せなくても、2 度は書かず、続きから進む', () => {
  const walk = pendingWalk();
  failOnCall(walk, 'writeAnnotations', 2);
  walk.run(`__clears = 0; __write = writeNovelJsonFile_;
    writeNovelJsonFile_ = function (folder, name, doc) {
      if (name === '分析の書き込み待ち.json' && !doc.result && (__clears += 1) === 1) throw new Error('Drive に書けません');
      return __write(folder, name, doc);
    };`);
  walk.analyze('第1話');
  assert.deepStrictEqual(sentPages(walk), range(2, 5));
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
  assert.strictEqual(aiLogs(walk.context, 'ai_panels_')[0].records.length, 12);
  assert.deepStrictEqual(pendingFile(walk), {});
});

/** 小説の 2 巻。どちらの巻にも同じ文（同じ paragraph_id）の段落がある。1 章に 4 段落。 */
function twoVolumeIngest(payload) {
  const volume = payload.filename.replace(/\.\w+$/, '');
  const chapters = ['一', '二'].map((title) => ({
    title,
    paragraphs: [1, 2, 3, 4].map((number) => {
      const same = title === '一' && number === 2;
      return {
        paragraph_id: same ? 'same' : [volume, title, number].join('-'), number,
        text: same ? '「はい」' : volume + 'の' + title + 'の段落' + number + '。後ろの文。',
        kind: same ? '会話' : '地の文', rubies: [], break_before: false
      };
    })
  }));
  return { title: volume, author: '作者', colophon: '', paragraph_count: 8, chapters };
}

/** 小説の生きている段落の行を、シートの順で返す。 */
function liveParagraphs(context) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  return context.__novelSheet().rows
    .filter((row) => row[col.PARAGRAPH_ID - 1] && row[col.DELETED - 1] !== true);
}

/** 巻と章ごとに、シーン番号が読む順かを確かめる。 */
function assertNovelScenes(context) {
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const chapters = {};
  liveParagraphs(context).forEach((row) => {
    const key = row[col.VOLUME - 1] + ' ' + row[col.TITLE - 1];
    (chapters[key] = chapters[key] || []).push(row);
  });
  Object.entries(chapters).forEach(([key, rows]) => assertScenesInOrder(
    rows.map((row) => row[col.SCENE - 1]), rows.map((row) => row[col.SYNOPSIS - 1]), key));
}

test('最初の 1 作品（小説）: 取り込む → 本文を直す → 分析 → 見る → 書き出す が、時間切れをまたいで通る', () => {
  const context = novelContext({ files: [
    { id: 'txt-1', name: '上.txt', content: '' }, { id: 'epub-1', name: '下.epub', content: '' }
  ] });
  context.__ingestFor = twoVolumeIngest;
  const run = (code) => vm.runInContext(code, context);
  const col = run('PARAGRAPHS_COL');
  const ids = () => liveParagraphs(context).map((row) => row[col.PARAGRAPH_ID - 1]);
  const save = (request) => norm(run(`saveNovelEdits(${JSON.stringify(NOVEL)}, ${JSON.stringify(
    { ops: [], changes: [], ...request })})`));

  // --- 取り込む（2 巻）
  ['1', '2'].forEach((number) => {
    context.__promptAnswers.push(number);
    run('ingestNovel()');
    assert.match(lastAlert(context), /^取り込みました/);
  });
  assert.strictEqual(ids().length, 16);
  assertUnique(ids(), 'paragraph_id ');
  assert.ok(liveParagraphs(context).every((row) => row[col.WORK - 1] === NOVEL));

  // --- 本文を直す: 上巻の一で、書き換え・分ける・つなぐ。その後の取り込み直しで行は増えない
  const textOf = (id) => norm(run("getNovelViewerData('上', '一')")).rows.find((row) => row.paragraph_id === id).text;
  save({ volume: '上', title: '一', revision: 0, ops: [
    { op: 'text', id: '上-一-1', text: '直した本文。' },
    { op: 'split', id: '上-一-3', at: textOf('上-一-3').indexOf('後ろ'), newId: '上-一-3-s1' },
    { op: 'merge', id: '上-一-4', into: '上-一-3-s1' }
  ] });
  assert.strictEqual(ids().length, 16, '1 つ分けて 1 つつないだ');
  context.__promptAnswers.push('1');
  run('ingestNovel()');
  assert.match(lastAlert(context), /前回と同じです/);
  assert.strictEqual(ids().length, 16);
  assertUnique(ids(), 'paragraph_id ');

  // --- AI 分析。1 回 100 秒・3 円。1 回に 2 段落ほどを送り、時間切れで何度か止まる。
  //     上巻の一の段落 2 は、1 度目はシーンが付かずに返り、後ろの段落より後に送り直される
  run('TEXT_CHUNK_CHARS = 30;');
  const skipped = 'same';
  let answered = false;
  useFakeClock(context, 100, (url, payload, count) => {
    if (!url.endsWith('/annotate-text')) return null;
    const body = Object.assign(fakeAnnotateText(payload), { usage: { cost_usd: 3 / 160 } });
    body.paragraphs.forEach((p) => {
      p.summary = count + ' 回目の応答のシーン ' + p.scene;
      if (p.paragraph_id !== skipped || answered) return;
      p.scene = null;
      answered = true;
    });
    return body;
  });
  const runs = analyzeToEnd(context, 20);
  assert.ok(runs > 1, '前提: 時間切れをまたぐ');
  if (sceneOf(context, skipped) === '') run('runTextAnnotation()');

  const sent = sentParagraphs(context);
  assert.deepStrictEqual(sent.filter((id, i) => sent.indexOf(id) !== i), [skipped], '送り直すのは、シーンの付かなかった段落だけ');
  assert.deepStrictEqual([...new Set(sent)].sort(), ids().sort(), '漏れる段落が無い');
  assert.strictEqual(liveParagraphs(context).length, 16);
  assert.ok(liveParagraphs(context).every((row) => row[col.SCENE - 1] !== '' && row[col.MID_CAT - 1] === '衝突'));
  assertNovelScenes(context);
  const calls = context.__calls.filter((call) => call.url.endsWith('/annotate-text'));
  assert.strictEqual(calls[0].payload.paragraphs[0].text, '直した本文。', '直した本文を送る');
  assert.deepStrictEqual(costLedger(context), { total: calls.length * 3, since: 0 });
  const records = aiLogs(context, 'ai_paragraphs_').flatMap((log) => log.records.map((record) => record.id));
  assert.deepStrictEqual(records.sort(), ids().sort(), 'AI の記録は 1 段落に 1 つ');

  // --- 一覧で見る: 1 段落を直し、ビューワー・状況・比較で見る
  const chapters = norm(run("getNovelViewerData('', '')")).chapters;
  assert.deepStrictEqual(chapters.map((c) => c.volume + c.title), ['上一', '上二', '下一', '下二']);
  save({ volume: '下', title: '二', revision: 0,
    changes: [{ paragraph_id: '下-二-1', values: { midCat: '人の値' } }] });
  const seen = chapters.flatMap((c) =>
    norm(run(`getNovelViewerData(${JSON.stringify(c.volume)}, ${JSON.stringify(c.title)})`)).rows);
  assert.deepStrictEqual(seen.map((row) => row.paragraph_id), ids(), 'ビューワーに全部の段落が 1 度ずつ出る');
  assert.strictEqual(seen[0].text, '直した本文。');
  run('showDataDiagnosis(); compareAiWithSheet();');
  assert.match(lastAlert(context), /上: 8段落 \/ 分析済み 8 \/ 論理削除 1\n[\s\S]*下: 8段落 \/ 分析済み 8\n/);
  const html = lastOf(context.__dialogs).html;
  assert.match(html, /突き合わせた段落: 16（AI の記録だけにある 0・シートだけにある 0）/);
  assert.match(html, /直された所: 1 件/);

  // --- 書き出す
  const csv = downloadedRows(context.__novelSheet());
  assert.strictEqual(csv.length, 17, '生きている 16 段落と、つないだ 1 行');
  assertUnique(csv.map((row) => row.paragraph_id), 'paragraph_id ');
  assert.ok(csv.every((row) => row['作品'] === NOVEL && /^[上下]$/.test(row['巻数']) && /^[一二]$/.test(row['タイトル'])));
  assert.deepStrictEqual(csv.filter((row) => row.deleted === 'TRUE').map((row) => row.paragraph_id), ['上-一-4']);
  assert.strictEqual(csv.find((row) => row.paragraph_id === '下-二-1')['中カテゴリ'], '人の値');
  assert.strictEqual(downloadedRows(context.__sheets['_ai_compare_' + NOVEL]).length, 1);
});

test('小説の分析: 章の途中の段落だけを送り直しても、後ろのシーンと同じ番号にならない', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const [ta, tb, tc, td] = context.__novelSheet().rows;
  // 前の分析で ta=1・tc=2。tb はシーンが付かずに残っている
  [[ta, 1, '前'], [tc, 2, '後'], [td, 1, '次の章']].forEach(([row, scene, synopsis]) => {
    row[col.SCENE - 1] = scene;
    row[col.SYNOPSIS - 1] = synopsis;
  });

  vm.runInContext('runTextAnnotation()', context);

  assert.deepStrictEqual(sentParagraphs(context), ['tb']);
  assert.deepStrictEqual([ta, tb, tc, td].map((row) => row[col.SCENE - 1]), [1, 2, 3, 1]);
  // 同じ番号だと、伝播で別のシーンの値に上書きされる
  vm.runInContext('propagateSceneValues()', context);
  assert.deepStrictEqual([ta, tb, tc, td].map((row) => row[col.SYNOPSIS - 1]), ['前', 'S2のあらすじ', '後', '次の章']);
});


// ---- 承認者の手順を減らす（12/26）----

/** DriveApp.getFileById に makeCopy を足し、作った控えを記録する。 */
function recordCopies(context) {
  const copies = [];
  const original = context.DriveApp.getFileById;
  context.DriveApp.getFileById = (id) => Object.assign({}, original(id), {
    makeCopy: (name) => {
      copies.push({ id, name });
      return { getUrl: () => 'https://docs.google.com/spreadsheets/d/copy-1/edit' };
    }
  });
  return copies;
}

test('手順を減らす: 移行が要るときは、移行の前にスプレッドシートの控えを自動で作る', () => {
  const context = contextWithLegacyPanels();
  const copies = recordCopies(context);

  vm.runInContext('setupSheets()', context);

  assert.strictEqual(copies.length, 1, '控えを 1 つ作る');
  assert.strictEqual(copies[0].id, 'spreadsheet-1');
  assert.match(copies[0].name, /移行前の控え/);
  const done = context.__alerts[context.__alerts.length - 1];
  assert.match(done, /移行前の控え/, '完了の画面で控えを作ったことを知らせる');
});

test('手順を減らす: 移行が要らないときは、控えを作らない', () => {
  const context = defaultContext();
  const copies = recordCopies(context);

  vm.runInContext('setupSheets()', context);

  assert.strictEqual(copies.length, 0);
});

test('手順を減らす: 控えを作れなければ、移行せずに止める', () => {
  const context = contextWithLegacyPanels();
  const original = context.DriveApp.getFileById;
  context.DriveApp.getFileById = (id) => Object.assign({}, original(id), {
    makeCopy: () => { throw new Error('容量が足りません'); }
  });

  vm.runInContext('setupSheets()', context);

  assert.ok(context.__sheets.panels, '旧い panels は残る（移行していない）');
  assert.match(context.__alerts[context.__alerts.length - 1], /控え/);
});

test('手順を減らす: セットアップの完了の画面に、承認者の確認の「次に押すもの」を出す', () => {
  const context = contextWithLegacyPanels();
  recordCopies(context);

  vm.runInContext('setupSheets()', context);

  const done = context.__alerts[context.__alerts.length - 1];
  assert.match(done, /次に押すもの|ここで終わり/);
});

test('手順を減らす: 小説を取り込み終えたら、続けて分析するかを聞き、「はい」で分析する', () => {
  const context = novelContext();
  // 取り込みの完了（はい）→ 費用の見込み（OK）→ 分析の完了（いいえ）
  context.__alertAnswers.push('YES', 'OK', 'NO');

  vm.runInContext('ingestNovel()', context);

  assert.ok(context.__alerts.some((a) => /続けて AI で分析しますか/.test(a)));
  assert.ok(context.__calls.some((c) => c.url.endsWith('/annotate-text')), '分析を送った');
  assert.ok(context.__alerts.some((a) => a.includes('分析しました')));
});

test('手順を減らす: 続けて分析するかに「いいえ」なら、分析しない', () => {
  const context = novelContext();
  context.__alertAnswers.push('NO');

  vm.runInContext('ingestNovel()', context);

  assert.ok(context.__alerts.some((a) => /続けて AI で分析しますか/.test(a)));
  assert.ok(!context.__calls.some((c) => c.url.endsWith('/annotate-text')));
});

test('手順を減らす: 取り込みに時間がかかったときは、続けて分析せず、メニューを案内する', () => {
  const context = novelContext();
  vm.runInContext('NOVEL_CHAIN_MAX_MS = -1;', context);

  vm.runInContext('ingestNovel()', context);

  assert.ok(!context.__alerts.some((a) => /続けて AI で分析しますか/.test(a)));
  assert.match(context.__alerts[context.__alerts.length - 1], /AIで物語構造を分析（小説）/);
});

test('手順を減らす: 続けて分析するときの時間の上限は、取り込みを始めた時から数える', () => {
  const context = novelContext();
  // 分析の上限を 0 にすると、取り込みから数えても分析から数えても 1 回も送らない。
  // 取り込みから数えることは、上限を取り込みの時間より短くして確かめる
  let now = 1000000;
  vm.runInContext('Date.now = function () { return __now(); };', Object.assign(context, { __now: () => now }));
  const ingestNow = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = (url, options) => {
    // 取り込みの API に 2 分かかったことにする
    if (String(url).endsWith('/novel/ingest')) now += 2 * 60 * 1000;
    return ingestNow(url, options);
  };
  vm.runInContext('NOVEL_CHAIN_MAX_MS = 10 * 60 * 1000; TEXT_ANNOTATE_DEADLINE_MS = 60 * 1000;', context);
  context.__alertAnswers.push('YES', 'OK', 'NO');

  vm.runInContext('ingestNovel()', context);

  assert.ok(!context.__calls.some((c) => c.url.endsWith('/annotate-text')),
    '取り込みに 2 分かかったので、上限 1 分の分析は 1 回も送らない');
  assert.ok(context.__alerts.some((a) => a.includes('時間切れで一時停止しました')));
});

test('手順を減らす: 小説の分析を終えたら、段落のビューワーを開くかを聞き、「はい」で開く', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);
  const viewers = [];
  vm.runInContext('openNovelViewer = function () { __viewers.push(1); };', Object.assign(context, { __viewers: viewers }));
  context.__alertAnswers.push('OK', 'YES');

  vm.runInContext('runTextAnnotation()', context);

  assert.ok(context.__alerts.some((a) => /段落のビューワーを開きますか/.test(a)));
  assert.strictEqual(viewers.length, 1);
});


// ---- 手順書（docs/APPROVER_TODO.md の 1〜5）のとおりに押す通し（12/26）----
//
// 初めて使う人が、手順書と画面の文だけで進められるかを見る。WALKTHROUGH=1 で画面の文をすべて出す。

test('手順書の通し: 1〜5 を書いてあるとおりに押すと、小説の分析の結果をビューワーで見るまで進む', () => {
  const context = contextWithLegacyPanels();
  recordCopies(context);
  const screens = [];
  let read = 0;
  const seen = () => {
    context.__alerts.slice(read).forEach((text) => screens.push(text));
    read = context.__alerts.length;
  };

  // 1. ★ 最初にこれを押す
  const top = topMenuItems(context);
  assert.match(top[0].label, /★ 最初にこれを押す/);
  vm.runInContext(top[0].handler + '()', context);
  seen();
  const done = screens[screens.length - 1];
  assert.match(done, /移行前の控え/);
  assert.match(done, /次に押すもの: works シートの .* の行に「著作者名」「出典URL」を書く（手順 2）/);

  // 2. 完了の画面の「次に押すもの」をして、承認者の確認で「ここで終わり」を見る
  // （API の設定は済んでいるものとする。確認は鍵を、AI を呼ばない要求で確かめる）
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('API_URL', 'https://api.example');" +
    "PropertiesService.getScriptProperties().setProperty('API_KEY', 'k');", context);
  context.UrlFetchApp = { fetch: () => ({ getResponseCode: () => 400, getContentText: () => '{}' }) };
  const worksCol = vm.runInContext('WORKS_COL', context);
  context.__sheets.works.rows.forEach((row) => {
    row[worksCol.AUTHOR - 1] = '著者';
    row[worksCol.SOURCE_URL - 1] = 'https://example.org/source';
  });
  vm.runInContext('checkForApprover()', context);
  const check = context.__dialogs[context.__dialogs.length - 1].html;
  screens.push(check.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
  assert.match(check, /ここで終わり/);

  // 4. 小説を 1 冊入れる（3 は頒布用での繰り返しなので、ここでは飛ばす）
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ', ''], [['甲', '衝突', '口論', '']]);
  vm.runInContext("ensureWorkFolders_ = function () { return { sourceFolderId: 'novel-src', pagesFolderId: 'p' }; };" +
    "shareFolderWithApi_ = function () { return 'api@example'; };", context);
  context.__promptAnswers.push(NOVEL);
  vm.runInContext('addNovelWork()', context);
  seen();
  assert.match(screens[screens.length - 1], /drive\.google\.com\/drive\/folders\/novel-src/);
  installFakeDrive(context, { 'txt-1': { id: 'txt-1', name: 'hashire_merosu.txt', content: '本文' } });
  const calls = [];
  context.UrlFetchApp = {
    fetch: (url, params) => {
      const payload = params && params.payload ? JSON.parse(params.payload) : null;
      calls.push({ url, payload });
      const body = url.endsWith('/novel/ingest') ? ingestResponse()
        : url.endsWith('/annotate-text') ? fakeAnnotateText(payload) : {};
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) };
    }
  };
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('API_URL', 'https://api.example');" +
    "PropertiesService.getScriptProperties().setProperty('API_KEY', 'k');", context);

  // 5. 取り込む →「はい」→ 見込みで「OK」→「はい」
  const viewers = [];
  vm.runInContext('openNovelViewer = function () { __viewers.push(1); };', Object.assign(context, { __viewers: viewers }));
  context.__alertAnswers.push('YES', 'OK', 'YES');
  vm.runInContext('ingestNovel()', context);
  seen();

  assert.ok(calls.some((c) => c.url.endsWith('/annotate-text')), '分析まで進んだ');
  assert.strictEqual(viewers.length, 1, 'ビューワーが開いた');
  if (process.env.WALKTHROUGH) {
    screens.forEach((text, index) => console.log('\n----- 画面 ' + (index + 1) + ' -----\n' + text));
  }
});


test('手順書の通し（画像、docs/TRY_ONE_BOOK.md の 3〜5）: 起こす前の見込み → 続けて分析 → 見込み → ビューワーまで進む', () => {
  const context = novelContext({ files: [1, 2].map((n) => ({ id: 'img-' + n, name: 'p00' + n + '.png', content: '' })) });
  context.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription',
    usage: { cost_usd: 0.002 },
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'w-' + payload.drive_file_id, number: 1,
      text: payload.filename + 'の本文。', kind: '地の文', rubies: [], break_before: false }] }]
  });
  const viewers = [];
  vm.runInContext('openNovelViewer = function () { __viewers.push(1); };', Object.assign(context, { __viewers: viewers }));
  // 手順 3 の見込みで「OK」→ 手順 4 の「続けて分析しますか」で「はい」→ 分析の見込みで「OK」→ 手順 5 で「はい」
  context.__alertAnswers.push('OK', 'YES', 'OK', 'YES');

  vm.runInContext('ingestNovel()', context);

  const screens = context.__alerts;
  assert.match(screens[0], /残り 2 ページを AI で文字に起こします/);
  assert.match(screens[0], /費用の見込み 約 1 円（gemini-3\.5-flash-lite/);
  assert.match(screens[1], /続けて AI で分析しますか/);
  assert.match(screens[2], /費用の見込み/);
  assert.ok(context.__calls.some((c) => c.url.endsWith('/annotate-text')), '分析まで進んだ');
  assert.strictEqual(viewers.length, 1, 'ビューワーが開いた');
  if (process.env.WALKTHROUGH) {
    screens.forEach((text, index) => console.log('\n----- 画像の画面 ' + (index + 1) + ' -----\n' + text));
  }
});

test('初めて使う人の目で: API の鍵が違うと、取り込みの失敗の文に API_KEY を直すことが出る', () => {
  const context = novelContext();
  context.UrlFetchApp = { fetch: () => ({ getResponseCode: () => 401, getContentText: () => '{"detail":"invalid key"}' }) };

  assert.throws(() => vm.runInContext('ingestNovel()', context), /API_KEY/);
});

test('初めて使う人の目で: セットアップの完了の画面は、語彙が入っていれば古い 4 つの手順を出さず、最後の行が次に押すもの', () => {
  const context = contextWithLegacyPanels();
  recordCopies(context);
  context.__sheets._categories = makeSheetWithHeaders('_categories',
    ['領域', '中カテゴリ', '小カテゴリ', ''], [['甲', '衝突', '口論', '']]);

  vm.runInContext('setupSheets()', context);

  const done = context.__alerts[context.__alerts.length - 1];
  assert.doesNotMatch(done, /コマ検出を実行/);
  const lines = done.split('\n').filter((line) => line.trim() !== '' && line !== 'OK');
  assert.match(lines[lines.length - 1], /次に押すもの|ここで終わり/);
});

test('初めて使う人の目で: 語彙が空なら、セットアップの完了の画面で _categories に貼ることを案内する', () => {
  const context = contextWithLegacyPanels();
  recordCopies(context);
  context.__sheets._categories = makeSheetWithHeaders('_categories', ['領域', '中カテゴリ', '小カテゴリ', ''], []);

  vm.runInContext('setupSheets()', context);

  assert.match(context.__alerts[context.__alerts.length - 1], /_categories/);
});

test('初めて使う人の目で: 小説の費用の見込みの画面に、かかる時間の見込みも出す', () => {
  const context = novelContext();
  vm.runInContext('ingestNovel()', context);

  vm.runInContext('runTextAnnotation()', context);

  assert.ok(context.__alerts.some((a) => /費用の見込み/.test(a) && /時間の見込み 約 \d+ 秒/.test(a)));
});

test('小説の分析: 結果の列は隣り合う所をまとめて書き、備考の列には書かない（書き込みの回数を減らす）', () => {
  const context = novelContext();
  const n = 300;
  const paras = Array.from({ length: n }, (_, i) => ({ paragraph_id: 'w' + i, number: i + 1,
    text: '本文の段落です。'.repeat(8), kind: i % 3 ? '地の文' : '会話', rubies: [], break_before: false }));
  context.__ingestFor = () => ({ title: '長い', author: '', colophon: '', paragraph_count: n, chapters: [{ title: '', paragraphs: paras }] });
  context.__alertAnswers.push('NO');
  vm.runInContext('ingestNovel()', context);
  const name = Object.keys(context.__sheets).find((key) => key.startsWith('paragraphs_'));
  const sheet = context.__sheets[name];
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  sheet.rows.forEach((row, index) => { row[col.NOTE - 1] = '分析者のメモ ' + index; });
  const writes = [];
  const original = sheet.getRange.bind(sheet);
  sheet.getRange = (row, column, rows, columns) => {
    const range = original(row, column, rows, columns);
    const set = range.setValues.bind(range);
    range.setValues = (values) => { writes.push({ column, columns: columns || 1 }); return set(values); };
    return range;
  };
  context.__alertAnswers.length = 0;
  context.__alertAnswers.push('OK', 'NO', 'NO', 'NO');

  vm.runInContext('runTextAnnotation()', context);

  const calls = context.__calls.filter((c) => c.url.endsWith('/annotate-text')).length;
  assert.ok(calls >= 3, '前提: 何回かに分けて送った ' + calls);
  assert.ok(writes.length <= calls * 6, '1 回の応答あたりの書き込みは 6 回まで: ' + writes.length + ' / ' + calls);
  assert.ok(writes.every((w) => col.NOTE < w.column || w.column + w.columns - 1 < col.NOTE), '備考の列を含む範囲に書かない');
  assert.ok(sheet.rows.every((row, index) => row[col.NOTE - 1] === '分析者のメモ ' + index), '備考は元のまま');
  assert.ok(sheet.rows.every((row) => String(row[col.SCENE - 1]) !== ''), 'シーンは書けている');
});

test('小説の分析: 応答のたびに、作品の一覧・別名・段落のシートを読み直しすぎない（読み込みを減らす）', () => {
  const context = novelContext();
  const n = 300;
  const paras = Array.from({ length: n }, (_, i) => ({ paragraph_id: 'r' + i, number: i + 1,
    text: '本文の段落です。'.repeat(8), kind: i % 3 ? '地の文' : '会話', rubies: [], break_before: false }));
  context.__ingestFor = () => ({ title: '長い', author: '', colophon: '', paragraph_count: n, chapters: [{ title: '', paragraphs: paras }] });
  context.__alertAnswers.push('NO');
  vm.runInContext('ingestNovel()', context);
  const reads = {};
  Object.keys(context.__sheets).forEach((name) => {
    const sheet = context.__sheets[name];
    const original = sheet.getRange.bind(sheet);
    sheet.getRange = (row, column, rows, columns) => {
      const range = original(row, column, rows, columns);
      const get = range.getValues.bind(range);
      range.getValues = () => { const key = name.replace(/_[^_]*$/, '') + ((rows || 1) > 1 ? '*' : ''); reads[key] = (reads[key] || 0) + 1; return get(); };
      return range;
    };
  });
  context.__alertAnswers.length = 0;
  context.__alertAnswers.push('OK', 'NO', 'NO', 'NO');

  vm.runInContext('runTextAnnotation()', context);

  const calls = context.__calls.filter((c) => c.url.endsWith('/annotate-text')).length;
  assert.ok(calls >= 3, '前提: 何回かに分けて送った ' + calls);
  assert.ok((reads['works*'] || 0) <= 4, '作品の一覧は実行の初めだけ読む: ' + JSON.stringify(reads));
  assert.ok((reads['_characters*'] || 0) <= 2, '別名は 1 回の実行で 1 度だけ読む: ' + JSON.stringify(reads));
  assert.ok((reads['paragraphs*'] || 0) <= calls + 4, '段落のシート全体は、応答あたり 1 度まで: ' + JSON.stringify(reads));
});

// ---- 小説の分析の自動の再開（12/27） ----

const novelResumes = (context) => context.__triggers.filter((t) => t.getHandlerFunction() === 'resumeTextAnnotation');

test('小説の分析の再開: 時間切れで止まったら、続きを自動で進める予約をし、画面にそう出す', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);

  vm.runInContext('runTextAnnotation()', context);

  assert.match(lastAlert(context), /時間切れで一時停止/);
  assert.match(lastAlert(context), /自動で/);
  assert.strictEqual(novelResumes(context).length, 1, '予約は 1 つ');
});

test('小説の分析の再開: 予約から、画面を出さずに続きを進め、終わったら予約を残さない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  const alerts = context.__alerts.length;
  // トリガーからの実行では画面を使えない
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };

  for (let i = 0; i < 60 && novelResumes(context).length > 0; i++) vm.runInContext('resumeTextAnnotation()', context);

  assert.strictEqual(novelResumes(context).length, 0, '終わったら予約は無い');
  assert.strictEqual(context.__alerts.length, alerts, '画面は出さない');
  assert.deepStrictEqual(sentParagraphs(context), paragraphIds(context), '重なりも抜けも無い');
  assert.strictEqual(context.__calls.length, 300);
});

test('小説の分析の再開: 予約の後に人がメニューから続けても、2 度は送らず、予約は 1 つのまま', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);

  vm.runInContext('runTextAnnotation()', context);

  assert.ok(novelResumes(context).length <= 1);
  const sent = sentParagraphs(context);
  assert.strictEqual(new Set(sent).size, sent.length, '同じ段落を 2 度送らない');
});

test('小説の分析の再開: 「実行中の処理を中止」で、予約も消す', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  context.__alertAnswers.push('OK');

  vm.runInContext('cancelAllProcesses()', context);

  assert.strictEqual(novelResumes(context).length, 0);
  const calls = context.__calls.length;
  vm.runInContext('resumeTextAnnotation()', context);
  assert.strictEqual(context.__calls.length, calls, '消した後に予約が動いても送らない');
});

test('小説の分析の再開: 費用の上限で止まったら、予約しない（人が見込みを確かめ直してから続ける）', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('NOVEL_COST_LIMIT_YEN', '0.5');", context);
  context.__alertAnswers.push('OK');

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(novelResumes(context).length, 0, lastAlert(context));
});

test('小説の分析の再開: 自動の続きの途中で費用の上限に達したら、次の予約をしない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(novelResumes(context).length, 1, '前提: 時間切れで予約がある');
  // 上限の判定を「次で超える」にする（見込みどおりなら始められ、途中で実績が増えた場面）
  vm.runInContext(`__open = openCostMeter_; openCostMeter_ = function () {
    var meter = __open.apply(null, arguments); meter.exceeds = function () { return true; }; return meter; };`, context);
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };
  const calls = context.__calls.length;

  vm.runInContext('resumeTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, calls, '上限なので送らない');
  assert.strictEqual(novelResumes(context).length, 0, '予約を残さない');
  assert.strictEqual(vm.runInContext('hasNovelResume_()', context), false);
});

test('小説の分析の再開: 自動の続きで API が失敗したら、予約を残さず、失敗をトリガーに返す', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };
  context.UrlFetchApp.fetch = () => ({ getResponseCode: () => 503, getContentText: () => '{"detail":"down"}' });

  assert.throws(() => vm.runInContext('resumeTextAnnotation()', context));

  assert.strictEqual(novelResumes(context).length, 0, '失敗で送り続けない');
  assert.strictEqual(vm.runInContext('currentNovelRun_()', context), null, '実行中の印も残さない');
});

// ---- 小説の取り込みの自動の再開（12/27） ----

const ingestResumes = (context) => context.__triggers.filter((t) => t.getHandlerFunction() === 'resumeNovelIngest');

function resumeImagesContext(count) {
  const context = novelContext({ files: range(1, count).map((n) => ({ id: 'img-' + n, name: 'p' + String(n).padStart(3, '0') + '.png', content: '' })) });
  context.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription',
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'i-' + payload.drive_file_id, number: 1,
      text: payload.filename + 'の本文。', kind: '地の文', rubies: [], break_before: false }] }]
  });
  return context;
}

const ingestedImages = (context) => context.__calls.filter((c) => c.url.endsWith('/novel/ingest')).map((c) => c.payload.drive_file_id);

test('小説の取り込みの再開: 画像の取り込みが時間切れで止まったら、続きを自動で進める予約をし、画面にそう出す', () => {
  const context = resumeImagesContext(30);
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');

  vm.runInContext('ingestNovel()', context);

  assert.match(lastAlert(context), /時間切れで一時停止/);
  assert.match(lastAlert(context), /自動で/);
  assert.strictEqual(ingestResumes(context).length, 1);
  assert.ok(ingestedImages(context).length < 30, '前提: 途中で止まった');
});

test('小説の取り込みの再開: 予約から、画面を出さずに残りを取り込み、終わったら予約を残さない', () => {
  const context = resumeImagesContext(30);
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', context);
  const alerts = context.__alerts.length;
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };

  for (let i = 0; i < 20 && ingestResumes(context).length > 0; i++) vm.runInContext('resumeNovelIngest()', context);

  assert.strictEqual(ingestResumes(context).length, 0, '終わったら予約は無い');
  assert.strictEqual(context.__alerts.length, alerts, '画面は出さない');
  const sent = ingestedImages(context);
  assert.deepStrictEqual(sent, range(1, 30).map((n) => 'img-' + n), '1 枚ずつ、重なりも抜けも無い');
  assert.strictEqual(context.__novelSheet().rows.length, 30, '段落の行ができた');
  assert.ok(!context.__calls.some((c) => c.url.endsWith('/annotate-text')), '分析は自動では始めない（費用の確認が要る）');
  assert.strictEqual(vm.runInContext("PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY)", context), null);
});

test('小説の取り込みの再開: 「実行中の処理を中止」で、予約も消す', () => {
  const context = resumeImagesContext(30);
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', context);
  context.__alertAnswers.push('OK');

  vm.runInContext('cancelAllProcesses()', context);

  assert.strictEqual(ingestResumes(context).length, 0);
  const calls = context.__calls.length;
  vm.runInContext('resumeNovelIngest()', context);
  assert.strictEqual(context.__calls.length, calls, '消した後に予約が動いても送らない');
});

test('小説の取り込みの再開: 自動の続きの途中で費用の上限に達したら、次の予約をしない', () => {
  const context = resumeImagesContext(30);
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', context);
  vm.runInContext(`__openT = openTranscriptionMeter_; openTranscriptionMeter_ = function () {
    var meter = __openT.apply(null, arguments); meter.exceeds = function () { return true; }; return meter; };`, context);
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };
  const calls = context.__calls.length;

  vm.runInContext('resumeNovelIngest()', context);

  assert.strictEqual(context.__calls.length, calls, '上限なので送らない');
  assert.strictEqual(ingestResumes(context).length, 0, '予約を残さない');
});

// ---- 処理の状況に、小説の自動の続きの結果を出す（12/27） ----

const statusText = (context) => {
  context.SpreadsheetApp.getUi = context.__realGetUi || context.SpreadsheetApp.getUi;
  vm.runInContext('showDetectionStatus()', context);
  return lastAlert(context);
};

test('処理の状況: 自動の続きで取り込みが終わったら、「処理の状況を確認」でそれが分かる', () => {
  const context = resumeImagesContext(30);
  context.__realGetUi = context.SpreadsheetApp.getUi;
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', context);
  assert.match(statusText(context), /小説[\s\S]*取り込み[\s\S]*時間切れ/, '途中: 時間切れと続きの予約');
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };
  for (let i = 0; i < 20 && ingestResumes(context).length > 0; i++) vm.runInContext('resumeNovelIngest()', context);

  const text = statusText(context);
  assert.match(text, /■ 小説/);
  assert.match(text, /取り込みました/);
  assert.match(text, /段落 30/);
  assert.match(text, /AIで物語構造を分析（小説）/, '次に押すものを出す');
});

test('処理の状況: 自動の続きが失敗したら、その理由が分かる', () => {
  const context = longNovelContext();
  context.__realGetUi = context.SpreadsheetApp.getUi;
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };
  context.UrlFetchApp.fetch = () => ({ getResponseCode: () => 503, getContentText: () => '{"detail":"down"}' });
  assert.throws(() => vm.runInContext('resumeTextAnnotation()', context));

  const text = statusText(context);
  assert.match(text, /分析/);
  assert.match(text, /失敗/);
  assert.match(text, /503/);
});

test('処理の状況: 小説を何もしていなければ、小説の行は「ありません」', () => {
  const context = novelContext();
  assert.match(statusText(context), /■ 小説\n(進行中の処理|記録)はありません/);
});

// ---- 自動の続きのレビューの指摘（12/27） ----

const noUi = (context) => { context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); }; };
const keyOf = (context, key) => vm.runInContext('PropertiesService.getDocumentProperties().getProperty(' + key + ')', context);

test('自動の続きの直し 1: 自動の続きが実行を始める直前に中止されたら、送らず、予約も作り直さない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  // 予約を読んでから実行の印を付けるまでの間に、中止の画面の OK が押された場面
  vm.runInContext('__begin = beginNovelRun_; beginNovelRun_ = function (label) { clearAllNovelResumes_(); return __begin(label); };', context);
  noUi(context);
  const calls = context.__calls.length;

  vm.runInContext('resumeTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, calls, '送らない');
  assert.strictEqual(novelResumes(context).length, 0, '予約を作り直さない');
  assert.strictEqual(vm.runInContext('currentNovelRun_()', context), null);
});

test('自動の続きの直し 1: 中止の画面を開いている間に自動の続きが始まっていたら、その実行にも中止を伝える', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  // 画面を開いている間に、自動の続きが実行の印を付けた
  context.__alertAnswers.push(() => {
    vm.runInContext("PropertiesService.getDocumentProperties().setProperty(NOVEL_RUN_KEY, JSON.stringify({ label: '分析', startedAt: Date.now() }));", context);
    return 'OK';
  });

  vm.runInContext('cancelAllProcesses()', context);

  assert.strictEqual(vm.runInContext('isNovelCancelRequested_()', context), true, '実行中の処理に中止の印を付ける');
});

test('自動の続きの直し 2: 確認の画面を開いている間に自動の続きが進んでも、済んだ画像を送り直さない', () => {
  const context = resumeImagesContext(30);
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', context);
  // 人が「小説を取り込む」→「続きがあります」→「はい」→ 費用の確認を開いている間に、自動の続きが進む
  context.__alertAnswers.push('YES', () => {
    const ui = context.SpreadsheetApp.getUi;
    noUi(context);
    vm.runInContext('resumeNovelIngest()', context);
    context.SpreadsheetApp.getUi = ui;
    return 'OK';
  });

  vm.runInContext('ingestNovel()', context);
  for (let i = 0; i < 20 && ingestResumes(context).length > 0; i++) { noUi(context); vm.runInContext('resumeNovelIngest()', context); }

  const sent = ingestedImages(context);
  assert.strictEqual(new Set(sent).size, sent.length, '同じ画像を 2 度送らない: ' + sent.length);
  assert.strictEqual(sent.length, 30);
});

test('自動の続きの直し 3: 人の実行が失敗で終わったら、前の予約を残さない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  context.UrlFetchApp.fetch = () => ({ getResponseCode: () => 503, getContentText: () => '{"detail":"down"}' });
  context.__alertAnswers.push('OK');

  assert.throws(() => vm.runInContext('runTextAnnotation()', context));

  assert.strictEqual(novelResumes(context).length, 0, '失敗で送り続けない');
  assert.strictEqual(keyOf(context, 'NOVEL_RESUME_KEY'), null);
});

test('自動の続きの直し 4: 費用の確認で「始めない」と答えたら、予約も消す', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  context.__alertAnswers.push('CANCEL');

  vm.runInContext('runTextAnnotation()', context);

  assert.strictEqual(novelResumes(context).length, 0, '人が始めないと答えたら、自動でも始めない');
});

test('自動の続きの直し 4: 取り込みの費用の確認で「始めない」と答えたら、予約も消す', () => {
  const context = resumeImagesContext(30);
  useFakeClock(context, 25);
  context.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', context);
  context.__alertAnswers.push('YES', 'CANCEL');

  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(ingestResumes(context).length, 0);
});

test('自動の続きの直し 5: 自動の続きで 1 つもシーンが付かなければ、次の予約をしない（送り直しを繰り返さない）', () => {
  const context = longNovelContext();
  useFakeClock(context, 25, (url, payload) => url.endsWith('/annotate-text')
    ? { scenes: [], paragraphs: [], characters: [], scene_count: 0, model: 'gemini-3.5-flash-lite' } : null);
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(novelResumes(context).length, 1, '前提: 人の実行では時間切れで予約する');
  noUi(context);

  vm.runInContext('resumeTextAnnotation()', context);

  assert.strictEqual(novelResumes(context).length, 0, '進まないのに送り続けない');
  assert.match(vm.runInContext('novelStatusText_()', context), /シーンが付かなかった|進みません/);
});

test('自動の続きの直し 6: 予約のトリガーを作れなければ、「続きは自動で進みます」とは出さない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  context.ScriptApp.newTrigger = () => ({ timeBased() { return this; }, after() { return this; }, create() { throw new Error('トリガーの数の上限'); } });

  try { vm.runInContext('runTextAnnotation()', context); } catch (ignored) { /* 作れなかったことは伝わればよい */ }

  assert.strictEqual(keyOf(context, 'NOVEL_RESUME_KEY'), null, '予約の記録だけが残らない');
  assert.doesNotMatch(vm.runInContext('novelStatusText_()', context), /続きは自動で進みます/);
});

test('自動の続きの直し 9: 予約の後に works のモデルを単価の分からない物に変えたら、自動の続きは送らない', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  const worksCol = vm.runInContext('WORKS_COL', context);
  context.__sheets.works.rows.forEach((row) => { row[worksCol.MODEL - 1] = 'no-such-model'; });
  noUi(context);
  const calls = context.__calls.length;

  vm.runInContext('resumeTextAnnotation()', context);

  assert.strictEqual(context.__calls.length, calls);
  assert.strictEqual(novelResumes(context).length, 0);
});

test('自動の続きの直し: 頒布用に初期化すると、自動の続きの予約と最後の結果も消す', () => {
  const src = vm.runInContext('typeof prepareForDistribution', defaultContext());
  assert.strictEqual(src, 'function');
  const body = require('fs').readFileSync(require('path').join(__dirname, '..', 'Distribute.gs'), 'utf8');
  assert.match(body, /clearAllNovelResumes_\(\)/);
  assert.match(body, /NOVEL_LAST_RESULT_KEY/);
});

// ---- 2 回目のレビューの指摘（12/27） ----

const costRecord = (context) => {
  const file = Object.values(context.__files).find((f) => f.name === '分析の費用.json');
  return file ? JSON.parse(file.content) : null;
};

test('費用の上限: 文字起こしが終わっても、分析の途中の積み上げ（上限と比べる額）は 0 に戻さない', () => {
  const context = resumeImagesContext(2);
  // 分析が途中で止まり、上限と比べる額が 90 円残っている
  vm.runInContext("writeNovelCost_(activeNovelWork_().name, { total: 90, since: 90 });", context);
  context.__alertAnswers.push('OK');

  vm.runInContext('ingestNovel()', context);

  const record = costRecord(context);
  assert.ok(Math.abs(record.since - 90) < 1e-6, '分析の積み上げは 90 円のまま: ' + JSON.stringify(record));
  assert.ok(record.total > 90, '実績の合計には文字起こしも足す');
});

test('費用の上限: 分析の途中の積み上げが残っていても、文字起こしの上限の判定には混ぜない', () => {
  const context = resumeImagesContext(2);
  vm.runInContext("writeNovelCost_(activeNovelWork_().name, { total: 99.9, since: 99.9 });", context);
  context.__alertAnswers.push('OK');

  vm.runInContext('ingestNovel()', context);

  assert.strictEqual(ingestedImages(context).length, 2, '文字起こしは自分の分だけで上限と比べる: ' + lastAlert(context));
});

test('小説の分析: 実行の途中で人が直した値を、次の応答の書き込みで古い値に戻さない', () => {
  const context = longNovelContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  let firstId = null;
  useFakeClock(context, 1, (url, payload, count) => {
    if (!url.endsWith('/annotate-text')) return null;
    if (firstId === null) { firstId = payload.paragraphs[0].paragraph_id; return null; }
    // 2 回目の応答を待つ間に、人が 1 回目に分析された段落の主語と備考を直す
    const row = context.__novelSheet().rows.find((r) => r[col.PARAGRAPH_ID - 1] === firstId);
    row[col.SUBJECT - 1] = '人が直した主語';
    row[col.NOTE - 1] = '人のメモ';
    return null;
  });
  vm.runInContext('TEXT_ANNOTATE_DEADLINE_MS = 60 * 1000;', context);

  vm.runInContext('runTextAnnotation()', context);

  const row = context.__novelSheet().rows.find((r) => r[col.PARAGRAPH_ID - 1] === firstId);
  assert.ok(context.__calls.filter((c) => c.url.endsWith('/annotate-text')).length >= 3, '前提: 何回か送った');
  assert.strictEqual(row[col.SUBJECT - 1], '人が直した主語');
  assert.strictEqual(row[col.NOTE - 1], '人のメモ');
});

test('文字起こしの費用: 実績が見込みより高かった比（見開きなど）を記録し、次の実行の最初の 1 枚から使う', () => {
  // 1 枚の見込み 0.28 円に対し、実績 0.64 円（0.004 ドル × 160）。見開きを 2 ページに分けて起こした場合
  const first = novelContext({ files: [{ id: 'img-1', name: 'p001.png', content: '' }] });
  first.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription', usage: { cost_usd: 0.004 },
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'r-' + payload.drive_file_id, number: 1, text: 'x', kind: '地の文', rubies: [], break_before: false }] }]
  });
  vm.runInContext('ingestNovel()', first);
  const record = JSON.parse(Object.values(first.__files).find((f) => f.name === '分析の費用.json').content);
  assert.ok(record.transcribeRatio > 2.2 && record.transcribeRatio < 2.4, JSON.stringify(record));

  // 次の実行: 上限 0.5 円。見込みだけなら 0.28 円で送るが、比 2.3 倍の 0.64 円なので送らない
  const next = novelContext({ files: [
    { id: 'img-2', name: 'p002.png', content: '' },
    { id: 'cost-1', name: '分析の費用.json', content: JSON.stringify(record) }
  ] });
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('NOVEL_COST_LIMIT_YEN', '0.5')", next);
  next.__alertAnswers.push('OK');
  vm.runInContext('ingestNovel()', next);
  assert.strictEqual(next.__calls.filter((c) => c.url.endsWith('/novel/ingest')).length, 0, next.__alerts.join('\n---\n'));
});

test('文字起こしの費用: 始める前の確認で、見開きの画像は 2 ページ分かかることを知らせる', () => {
  const source = vm.runInContext('confirmTranscriptionCost_.toString()', novelContext({ files: [] }));
  assert.ok(/見開き/.test(source), '確認の文に見開きの注意がある');
});

// ---- 3 回目のレビューの指摘: 分析と保存がぶつかる（12/27） ----

test('分析と保存: 分析は結果をシートに書く間、保存と同じロックを取る', () => {
  const context = longNovelContext();
  const sheet = context.__novelSheet();
  const original = sheet.getRange.bind(sheet);
  let held = 0;
  context.LockService.getDocumentLock = () => ({
    tryLock: () => { held += 1; return true; },
    releaseLock: () => { held -= 1; }
  });
  let writesWithoutLock = 0;
  sheet.getRange = (...args) => {
    const range = original(...args);
    const setValues = range.setValues && range.setValues.bind(range);
    if (setValues) range.setValues = (values) => { if (held === 0) writesWithoutLock += 1; return setValues(values); };
    return range;
  };

  vm.runInContext('runTextAnnotation()', context);

  assert.ok(context.__calls.some((c) => c.url.endsWith('/annotate-text')), '前提: 分析した');
  assert.strictEqual(writesWithoutLock, 0, '段落のシートに、ロックなしで書いた回数');
});

test('分析と保存: 論理削除した段落（つないで消えた側など）には、分析の値を書かない', () => {
  const context = longNovelContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  let target = null;
  useFakeClock(context, 1, (url, payload) => {
    if (!url.endsWith('/annotate-text') || target) return null;
    // 送った後、応答が返るまでの間に、人が段落をつないで、その段落が論理削除になる
    target = payload.paragraphs[0].paragraph_id;
    context.__novelSheet().rows.find((r) => r[col.PARAGRAPH_ID - 1] === target)[col.DELETED - 1] = true;
    return null;
  });

  vm.runInContext('runTextAnnotation()', context);

  const row = context.__novelSheet().rows.find((r) => r[col.PARAGRAPH_ID - 1] === target);
  assert.strictEqual(String(row[col.SCENE - 1]), '', '消えた段落にシーンを書かない');
  assert.strictEqual(String(row[col.SUBJECT - 1]), '', '消えた段落に主語を書かない');
});

test('分析と保存: 分析の実行中は、本文の直しを保存しない（直す前の本文の結果が、印なしで残るため）', () => {
  const context = viewerContext();
  vm.runInContext("beginNovelRun_('分析')", context);
  assert.throws(() => saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] }), /分析の実行中/);
  assert.strictEqual(novelJson(context, '.edited.json'), null, '本文は書かない');
});

test('分析と保存: 分析の実行中は、巻を元に戻さない（JUL-659 の B8）', () => {
  const context = viewerContext();
  const { revision } = saveEdits(context, { ops: [{ op: 'merge', id: 'tb', into: 'ta' }] });
  const before = JSON.stringify(novelJson(context, '.edited.json'));
  vm.runInContext("beginNovelRun_('分析')", context);
  assert.throws(() => vm.runInContext(`restoreNovelVolume(${JSON.stringify(NOVEL)}, '${NOVEL_VOLUME}', ${revision})`, context), /分析の実行中/);
  assert.strictEqual(JSON.stringify(novelJson(context, '.edited.json')), before, '本文は書かない');
});

test('分析と保存: 分析の実行中は、シーン番号の直しを保存しない。主語などの直しは保存できる', () => {
  const context = viewerContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const analyzed = context.__novelSheet().rows.find((r) => r[col.PARAGRAPH_ID - 1] && String(r[col.SCENE - 1]) !== '');
  const id = analyzed[col.PARAGRAPH_ID - 1];
  vm.runInContext("beginNovelRun_('分析')", context);

  assert.throws(() => saveEdits(context, { changes: [{ paragraph_id: id, values: { scene: 99 } }] }), /分析の実行中/);
  saveEdits(context, { changes: [{ paragraph_id: id, values: { subject: '人の直し' } }] });
  assert.strictEqual(novelRow(context, id)[col.SUBJECT - 1], '人の直し');
  assert.notStrictEqual(novelRow(context, id)[col.SCENE - 1], 99);
});

test('費用の記録: 一部の呼び出しで使用量が取れなければ、その割合だけ見込みで足す', () => {
  // 画像 1 枚の見込み 0.28 円（5 ページで 1.4 円）。2 回のうち 1 回だけ使用量があり 0.16 円（0.001 ドル）
  const context = novelContext({ files: [{ id: 'img-1', name: 'p001.png', content: '' }] });
  context.__ingestFor = (payload) => ({
    title: payload.filename, author: '', colophon: '', paragraph_count: 1, method: 'transcription',
    usage: { cost_usd: 0.001, calls: 2, missing_calls: 1 },
    chapters: [{ title: '', paragraphs: [{ paragraph_id: 'm-' + payload.drive_file_id, number: 1, text: 'x', kind: '地の文', rubies: [], break_before: false }] }]
  });
  vm.runInContext('ingestNovel()', context);
  const record = JSON.parse(Object.values(context.__files).find((f) => f.name === '分析の費用.json').content);
  // 0.16 円 ＋ 見込み 0.28 円の半分 0.14 円 = 0.30 円
  assert.ok(Math.abs(record.total - 0.30) < 1e-6, JSON.stringify(record));
});

test('本文の直し: 「分析はこのままでよい」は、画面で見ていた段落の印だけを外す（開いた後に別の人が付けた印は残す）', () => {
  const context = viewerContext();
  saveEdits(context, { ops: [{ op: 'text', id: 'ta', text: '直した。' }] });
  // 画面を開いた後に、別の人が同じ章の tc を直した
  saveEdits(context, { ops: [{ op: 'text', id: 'tc', text: '別の人の直し。' }] });
  saveEdits(context, { title: '試しの話', dismissStale: true, dismissStaleIds: ['ta'] });
  const marks = editMarks(context);
  assert.ok(!/要再分析/.test(marks.ta), '画面で見ていた ta は外す: ' + marks.ta);
  assert.ok(/要再分析/.test(marks.tc), '開いた後に付いた tc は残す: ' + marks.tc);
});

test('本文の直し: 画面は「分析はこのままでよい」のとき、見ていた段落の ID を送る', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'novelviewer.html'), 'utf8');
  assert.ok(/dismissStaleIds/.test(html), '保存の要求に dismissStaleIds がある');
});

// ---- 4 回目のレビューの指摘: 漫画の分析の自動の再開（1/1） ----

/** 第1話（9 ページ、1 ページずつ送る）を、1 回 100 秒の時計で始め、時間切れの予約を残して止める。 */
function mangaTimedOutWalk() {
  const walk = mangaCostWalk(null, 1);
  useFakeClock(walk.context, 100);
  walk.context.__promptAnswers.push('第1話');
  walk.context.__alertAnswers.push('OK');
  walk.run('runAnnotation()');
  walk.context.__alertAnswers.length = 0;
  assert.ok(walk.sent().length >= 1 && walk.sent().length < 9, '前提: 時間切れで途中まで送って止まった');
  walk.firstRun = walk.sent().length;
  assert.strictEqual(walk.triggers.length, 1, '前提: 自動の再開を予約した');
  return walk;
}

const annotatedPageSets = (walk) => walk.sent().map((call) => call.body.pages.map((p) => p.page).join(','));

test('漫画の自動の再開の直し 1: 続きの確認の画面を開いている間に自動の再開が進んでも、済んだページを送り直さない', () => {
  const walk = mangaTimedOutWalk();
  walk.context.__alertAnswers.push(() => { walk.drain(); return 'YES'; }, 'OK', 'OK');

  walk.run('runAnnotation()');
  walk.drain();

  const pages = annotatedPageSets(walk);
  assert.strictEqual(new Set(pages).size, pages.length, '同じページを 2 回送った: ' + pages.join(' / '));
  assert.strictEqual(pages.length, 9);
});

test('漫画の自動の再開の直し 2: 人の実行の間に予約の時刻が来ても、同じページを 2 本で送らない', () => {
  const walk = mangaTimedOutWalk();
  let resumed = false;
  walk.before = (endpoint) => {
    if (endpoint === '/annotate' && !resumed) { resumed = true; walk.run('resumeAnnotation()'); }
    return null;
  };
  walk.context.__alertAnswers.push('YES', 'OK');

  walk.run('runAnnotation()');
  walk.before = null;
  walk.drain();

  const pages = annotatedPageSets(walk);
  assert.strictEqual(new Set(pages).size, pages.length, '同じページを 2 回送った: ' + pages.join(' / '));
});

test('漫画の自動の再開の直し 3: 結果を書いている間に中止されたら、記録を書き戻さず、次を送らない', () => {
  const walk = mangaCostWalk(null, 1);
  walk.run(`var __write = writeAnnotations;
    writeAnnotations = function (panels, work) {
      clearAnnotateProgress(); removeAnnotateTriggers_();  // 書いている間に「実行中の処理を中止」
      writeAnnotations = __write;
      return __write(panels, work);
    };`);
  walk.analyze('第1話', ['OK']);

  assert.strictEqual(walk.sent().length, 1, '中止の後に送った');
  assert.strictEqual(walk.run('getAnnotateProgress()'), null, '中止した記録が生き返った');
  assert.strictEqual(walk.triggers.length, 0);
});

test('漫画の自動の再開の直し 4: 続きの確認・費用の確認で始めないと答えたら、自動の再開の予約を消す', () => {
  [['CANCEL'], ['YES', 'CANCEL']].forEach((answers) => {
    const walk = mangaTimedOutWalk();
    walk.context.__alertAnswers.push(...answers);
    walk.run('runAnnotation()');
    assert.strictEqual(walk.triggers.length, 0, answers.join('→') + ' の後に予約が残った');
    assert.strictEqual(walk.run('getAnnotateProgress()').pageIndex, walk.firstRun, '進捗は残す');
  });
});

// ---- 4 回目のレビューの指摘: コマ検出の自動の再開（1/1） ----

/** 1 巻の検出を、1 回 60 秒の時計で始めて時間切れまで進め、予約を残して止める。 */
function detectTimedOutWalk() {
  const walk = walkContext();
  useFakeClock(walk.context, 60);
  walk.run('STRUCTURE_PAGES_PER_REQUEST = 1;');
  walk.run(`startDetectionFromForm(${JSON.stringify({ work: WALK, volumes: '1巻,' + PDF_1, scanStructure: true })})`);
  walk.run(walk.triggers.shift().getHandlerFunction() + '()');
  assert.strictEqual(walk.triggers.length, 1, '前提: 時間切れで自動の再開を予約した');
  assert.ok(walk.run('getDetectProgress()'), '前提: 途中の記録がある');
  walk.context.__alerts.length = 0;
  return walk;
}

const detectRequests = (walk) => walk.calls.filter((c) => c.endpoint === '/detect' || c.endpoint === '/extract-structure')
  .map((c) => c.endpoint + ':' + JSON.stringify(c.body.page_range));

test('コマ検出の自動の再開の直し 1: 続きの確認の画面を開いている間に自動の再開が進んでも、同じページを送り直さない', () => {
  const walk = detectTimedOutWalk();
  walk.context.__alertAnswers.push(() => { walk.drain(); return 'YES'; });

  walk.run('runDetectionBatch()');
  walk.drain();

  const sent = detectRequests(walk);
  assert.strictEqual(new Set(sent).size, sent.length, '同じページを 2 回送った: ' + sent.join(' / '));
});

test('コマ検出の自動の再開の直し 2: 人の実行の間に予約の時刻が来ても、同じページを 2 本で送らない', () => {
  const walk = detectTimedOutWalk();
  let resumed = false;
  walk.before = (endpoint) => {
    if ((endpoint === '/detect' || endpoint === '/extract-structure') && !resumed) {
      resumed = true;
      walk.run('resumeDetection()');
    }
    return null;
  };
  walk.context.__alertAnswers.push('YES');

  walk.run('runDetectionBatch()');
  walk.before = null;
  walk.drain();

  const sent = detectRequests(walk);
  assert.strictEqual(new Set(sent).size, sent.length, '同じページを 2 回送った: ' + sent.join(' / '));
});

test('コマ検出の自動の再開の直し 3: 続きの確認でキャンセルと答えたら、自動の再開の予約を消す', () => {
  const walk = detectTimedOutWalk();
  walk.context.__alertAnswers.push('CANCEL');
  walk.run('runDetectionBatch()');
  assert.strictEqual(walk.triggers.length, 0);
  assert.ok(walk.run('getDetectProgress()'), '進捗は残す');
});

// ---- 4 回目のレビューの指摘: 「データを整える」と分析がぶつかる（1/1） ----

test('整える: 確認の画面を開いている間に分析が書いた値を、古い値で戻さない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    makePanelRow(context, 5, 2, 'p005-a'),
    makePanelRow(context, 4, 3, 'p004-dup')
  ]);
  context.__alertAnswers.push(() => {
    // 画面の間に、自動の再開の分析が p005-a に主語とシーンを書いた
    const row = context.__sheet('panels').rows.find((r) => r[col.PANEL_ID - 1] === 'p005-a');
    row[col.SUBJECT - 1] = '太郎';
    row[col.SCENE - 1] = 3;
    return 'OK';
  });

  vm.runInContext('tidyData()', context);

  const row = context.__sheet('panels').rows.find((r) => r[col.PANEL_ID - 1] === 'p005-a');
  assert.strictEqual(row[col.SUBJECT - 1], '太郎');
  assert.strictEqual(row[col.SCENE - 1], 3);
  assert.deepStrictEqual(context.__sheet('panels').rows.map((r) => r[col.PANEL_ID - 1]), ['p004-a', 'p005-a']);
});

test('整える: コマ検出・分析の途中（自動の再開の待ちを含む）は、整えずに案内する', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'),
    makePanelRow(context, 4, 3, 'p004-dup')
  ]);
  vm.runInContext(`saveAnnotateProgress_({ work: '${WORK}', title: '第1話', volume: '', pageIndex: 1, startedAt: 1 })`, context);

  vm.runInContext('tidyData()', context);

  assert.strictEqual(context.__sheet('panels').rows.length, 2, '整えていない');
  assert.match(lastAlert(context), /途中/);
});

test('漫画の書き込み: 分析の結果・シーンの割り当ての保存・番号の振り直しは、同じロックの中で読んで書く', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  let held = 0;
  let writesWithoutLock = 0;
  walk.context.LockService = { getDocumentLock: () => ({
    tryLock: () => { held += 1; return true; },
    releaseLock: () => { held -= 1; }
  }) };
  const sheet = walk.context.__sheets['panels_' + WALK];
  const original = sheet.getRange.bind(sheet);
  sheet.getRange = (...args) => {
    const range = original(...args);
    const setValues = range.setValues && range.setValues.bind(range);
    if (setValues) range.setValues = (values) => { if (held === 0) writesWithoutLock += 1; return setValues(values); };
    return range;
  };

  walk.analyze('第1話', ['OK']);
  const id = walk.rows('1巻', '第1話')[0][walk.col.PANEL_ID - 1];
  const page = walk.rows('1巻', '第1話')[0][walk.col.PAGE - 1];
  walk.run(`saveScenes('${WALK}', '1巻', ${page}, ${JSON.stringify({ [id]: 7 })})`);
  walk.run(`renumberScenes('${WALK}')`);

  assert.ok(walk.sent().length > 0, '前提: 分析した');
  assert.strictEqual(writesWithoutLock, 0, 'コマのシートに、ロックなしで書いた回数');
});

// ---- 5 回目のレビューの指摘（1/1） ----

test('シーン番号の振り直し: 分析の完了でロックを取れなくても、記録を残して再試行し、最後は振り直して終える', () => {
  const walk = mangaCostWalk(null, 1);
  walk.run(`var __renumber = renumberScenes; var __renumbered = 0;
    renumberScenes = function (work, previous) {
      __renumbered += 1;
      if (__renumbered === 1) throw new Error('ほかの人が保存しています。少し待ってから、もう一度保存してください');
      return __renumber(work, previous);
    };`);

  try { walk.analyze('第1話', ['OK']); } catch (error) { /* 前の版は例外で止まる */ }
  walk.drain();

  assert.strictEqual(walk.run('__renumbered'), 2, '振り直しをもう一度試した');
  assert.strictEqual(walk.run('getAnnotateProgress()'), null, '最後は終えた');
});

test('シーン番号の振り直し: 失敗が続けば、上限の回数で中断する（JUL-659 の B10）', () => {
  const walk = mangaCostWalk(null, 1);
  walk.run(`var __renumbered = 0;
    renumberScenes = function () { __renumbered += 1; throw new Error('振り直せません'); };`);
  try { walk.analyze('第1話', ['OK']); } catch (error) { /* 前の版は例外で止まる */ }
  walk.drain();
  const limit = walk.run('(function () { for (var n = 1; n < 100; n++) if (shouldAbortBatch(n)) return n; return 100; })()');
  assert.strictEqual(walk.run('__renumbered'), limit, '上限の回数だけ試す');
  assert.strictEqual(walk.triggers.length, 0, 'それ以上は予約しない');
  assert.ok(walk.run('getAnnotateProgress()'), '記録は残す（続きから振り直せる）');
});

test('話の付け替え: 題の書き込みと番号の振り直しを、同じロックの中で行う（振り直しだけ失敗して、付け替える前の題を失わない）', () => {
  const source = vm.runInContext("applyChapterTitlesToPanels_.toString() + (typeof applyChapterTitlesToPanelsUnlocked_ === 'function' ? applyChapterTitlesToPanelsUnlocked_.toString() : '')", defaultContext());
  assert.match(source, /withNovelEditLock_/);
  assert.match(source, /renumberScenesUnlocked_/);
});

test('列まるごと書く処理: コマの編集の保存・読み順の保存・シーン値の伝播・伝播の書き戻しも、同じロックの中で書く', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  walk.analyze('第1話', ['OK']);
  let held = 0;
  let writesWithoutLock = 0;
  walk.context.LockService = { getDocumentLock: () => ({
    tryLock: () => { held += 1; return true; },
    releaseLock: () => { held -= 1; }
  }) };
  const sheet = walk.context.__sheets['panels_' + WALK];
  const original = sheet.getRange.bind(sheet);
  sheet.getRange = (...args) => {
    const range = original(...args);
    const setValues = range.setValues && range.setValues.bind(range);
    if (setValues) range.setValues = (values) => { if (held === 0) writesWithoutLock += 1; return setValues(values); };
    return range;
  };
  const rows = walk.rows('1巻', '第1話');
  const page = rows[0][walk.col.PAGE - 1];
  const onPage = rows.filter((row) => row[walk.col.PAGE - 1] === page);

  walk.edit(page, (edits) => { edits[0].bbox = [0.2, 0.2, 0.3, 0.3]; });
  const order = Object.fromEntries(onPage.map((row, i) => [row[walk.col.PANEL_ID - 1], onPage.length - i]));
  walk.run(`saveOrder('${WALK}', '1巻', ${page}, ${JSON.stringify(order)})`);
  walk.run('propagateSceneValues()');

  assert.strictEqual(writesWithoutLock, 0, 'コマのシートに、ロックなしで書いた回数');
  const restore = walk.run('writeRestore_.toString() + (typeof writeRestoreUnlocked_ === "function" ? writeRestoreUnlocked_.toString() : "")');
  assert.match(restore, /withNovelEditLock_/, '伝播の書き戻しもロックの中');
});

test('小説の分析の書き込み: シーンの列は、ほかの列を書き終えてから、単独で最後に書く（JUL-659 の B1）', () => {
  const context = defaultContext();
  const col = vm.runInContext('PARAGRAPHS_COL', context);
  const width = vm.runInContext('PARAGRAPHS_HEADERS.length', context);
  const row = new Array(width).fill('');
  row[col.PARAGRAPH_ID - 1] = 'pa';
  const mine = row.slice();
  mine[col.SUBJECT - 1] = '甲'; mine[col.SCENE - 1] = 1;
  const writes = [];
  const sheet = {
    getLastRow: () => 2,
    getRange: (r, c, n, m) => ({
      getValues: () => [row.slice(c - 1, c - 1 + m)],
      setValues: () => { writes.push({ start: c, count: m }); }
    })
  };
  context.__sheetStub = sheet; context.__rows = [mine];
  vm.runInContext('writeTextAnnotationColumns_(__sheetStub, __rows, null)', context);

  const last = writes[writes.length - 1];
  assert.deepStrictEqual(last, { start: col.SCENE, count: 1 }, 'シーンだけを最後に書く');
  assert.ok(writes.slice(0, -1).every((w) => col.SCENE < w.start || col.SCENE >= w.start + w.count), 'ほかの書き込みにシーンを含めない');
});

test('人手修正を破棄: 確認の画面の間に行が消えても、読み直した位置で消し、別のコマの行を消さない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const manual = makePanelRow(context, 5, 2, 'p005-manual');
  manual[col.BBOX_AI - 1] = '';
  replaceRows(context.__sheet('panels'), [
    makePanelRow(context, 4, 1, 'p004-a'), manual, makePanelRow(context, 6, 3, 'p006-a')
  ]);
  context.__alertAnswers.push(() => {
    context.__sheet('panels').rows.splice(0, 1);  // 画面の間に、別の処理が 1 行目を消した
    return 'OK';
  });

  vm.runInContext('revertManualBboxes()', context);

  // 行は物理削除せず、人手追加のコマだけを論理削除にする（CLAUDE.md の論理削除）
  const rows = context.__sheet('panels').rows;
  assert.deepStrictEqual(rows.map((r) => r[col.PANEL_ID - 1]), ['p005-manual', 'p006-a']);
  assert.deepStrictEqual(rows.map((r) => r[col.DELETED - 1]), [true, false]);
});

test('人手修正を破棄: 確認の画面の後に足された人手のコマは、消さずにそのまま残す', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const manual = makePanelRow(context, 5, 2, 'p005-manual');
  manual[col.BBOX_AI - 1] = '';
  replaceRows(context.__sheet('panels'), [makePanelRow(context, 4, 1, 'p004-a'), manual]);
  context.__alertAnswers.push(() => {
    const added = makePanelRow(context, 6, 3, 'p006-late');  // 画面の間に、別の人が手でコマを足した
    added[col.BBOX_AI - 1] = '';
    added[col.NOTE - 1] = '人の備考';
    context.__sheet('panels').rows.push(added);
    return 'OK';
  });

  vm.runInContext('revertManualBboxes()', context);

  const rows = context.__sheet('panels').rows;
  const late = rows.find((r) => r[col.PANEL_ID - 1] === 'p006-late');
  assert.ok(late, '後から足したコマの行は残る');
  assert.notStrictEqual(late[col.DELETED - 1], true, '論理削除もしない');
  assert.strictEqual(late[col.NOTE - 1], '人の備考');
  assert.strictEqual(rows.find((r) => r[col.PANEL_ID - 1] === 'p005-manual')[col.DELETED - 1], true);
});

test('人手修正を破棄: 確認の間に自動検出のコマの枠や論理削除が変わったら、戻さずに止める', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const manual = makePanelRow(context, 5, 2, 'p005-manual');
  manual[col.BBOX_AI - 1] = '';
  replaceRows(context.__sheet('panels'), [makePanelRow(context, 4, 1, 'p004-a'), manual]);
  context.__alertAnswers.push(() => {
    const auto = context.__sheet('panels').rows[0];
    auto[col.BBOX_FINAL - 1] = '[0.1,0.1,0.2,0.2]';  // 画面の間に、別の人が自動検出のコマの枠を直した
    return 'OK';
  });

  vm.runInContext('revertManualBboxes()', context);

  const rows = context.__sheet('panels').rows;
  assert.strictEqual(rows[0][col.BBOX_FINAL - 1], '[0.1,0.1,0.2,0.2]', '直した枠を戻さない');
  assert.notStrictEqual(rows[1][col.DELETED - 1], true, '何も書かない');
  assert.match(lastAlert(context), /変わりました/);
});

test('人手修正を破棄: 確認の後に新しく検出された自動のコマの枠と論理削除は、戻さない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const manual = makePanelRow(context, 5, 2, 'p005-manual');
  manual[col.BBOX_AI - 1] = '';
  replaceRows(context.__sheet('panels'), [makePanelRow(context, 4, 1, 'p004-a'), manual]);
  context.__alertAnswers.push(() => {
    const fresh = makePanelRow(context, 6, 3, 'p006-new');  // 画面の間に検出され、人が枠を直して消した
    fresh[col.BBOX_FINAL - 1] = '[0.5,0.5,0.1,0.1]';
    fresh[col.DELETED - 1] = true;
    context.__sheet('panels').rows.push(fresh);
    return 'OK';
  });

  vm.runInContext('revertManualBboxes()', context);

  const fresh = context.__sheet('panels').rows.find((r) => r[col.PANEL_ID - 1] === 'p006-new');
  assert.strictEqual(fresh[col.BBOX_FINAL - 1], '[0.5,0.5,0.1,0.1]');
  assert.strictEqual(fresh[col.DELETED - 1], true);
});

test('人手修正を破棄: 論理削除した人手のコマの枠と印は、次の件数に数えない', () => {
  const context = defaultContext();
  const col = vm.runInContext('PANELS_COL', context);
  const manual = makePanelRow(context, 5, 2, 'p005-manual');
  manual[col.BBOX_AI - 1] = '';
  manual[col.BBOX_FINAL - 1] = '[0.3,0.3,0.2,0.2]';
  manual[col.DELETED - 1] = true;
  replaceRows(context.__sheet('panels'), [makePanelRow(context, 4, 1, 'p004-a'), manual]);

  vm.runInContext('revertManualBboxes()', context);

  assert.match(lastAlert(context), /人手修正はありません/);
});

test('検出のやり直し（置き換え）: AI分析の途中（自動の再開の待ちを含む）は、その巻の行を消さずに止める', () => {
  const walk = mangaTimedOutWalk();
  const before = walk.sheetRows().length;
  assert.throws(() => walk.run(`startDetectionFromForm(${JSON.stringify({
    work: WALK, volumes: '1巻,' + PDF_1, scanStructure: true, replaceExisting: true })})`), /分析の途中/);
  assert.strictEqual(walk.sheetRows().length, before, '行を消していない');
});

test('頒布用に初期化: works から登録の外れた作品の、配らないシート（段落・正解・比較）も消す', () => {
  ['YES', 'NO'].forEach((button) => {
    const context = defaultContext();
    vm.runInContext('removeResumeTriggers_ = function () {};', context);
    ['paragraphs_消した作品', '_gold_消した作品', '_ai_compare_消した作品'].forEach((name) => {
      context.SpreadsheetApp.getActiveSpreadsheet().insertSheet(name);
    });
    context.__alertAnswers.push(button);
    vm.runInContext('prepareForDistribution()', context);
    const left = context.SpreadsheetApp.getActiveSpreadsheet().getSheets().map((s) => s.getName())
      .filter((name) => /消した作品/.test(name));
    assert.deepStrictEqual(left, [], button + ' で残った: ' + left.join('、'));
  });
});

test('データを全消去: 処理の実行中は消さずに案内する', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const before = walk.sheetRows().length;
  walk.run("beginNovelRun_('漫画の分析')");
  walk.context.__alertAnswers.push('OK');

  walk.run('resetAllData()');

  assert.strictEqual(walk.sheetRows().length, before, '行を消していない');
  assert.match(lastAlert(walk.context), /実行中/);
});

test('データを全消去: 自動の再開を待っている処理は、行を消す前に止める（消した後に行を足さない）', () => {
  const walk = mangaTimedOutWalk();
  walk.context.__alertAnswers.push('OK');

  walk.run('resetAllData()');

  assert.strictEqual(walk.triggers.length, 0, '自動の再開の予約が残った');
  assert.strictEqual(walk.run('getAnnotateProgress()'), null);
  assert.ok(walk.rows().length === 0, 'コマの行が残った');
});

test('構造の読み取り: 読み取りの途中に分析者が確認済にした話構成は、完了のときに上書きしない', () => {
  const walk = walkContext();
  walk.detect('1巻,' + PDF_1);
  const C = walk.run('CHAPTERS_COL');
  const chapterRows = () => walk.context.__sheets['chapters_' + WALK].rows
    .filter((row) => String(row[C.VOLUME - 1]) === '1巻');
  assert.ok(chapterRows().length > 0, '前提: 話構成がある');
  let touched = false;
  walk.before = (endpoint) => {
    if (endpoint === '/extract-structure' && !touched) {
      touched = true;
      // 読み取りの途中で、分析者が 1 話目の題を直して確認済にした
      chapterRows()[0][C.TITLE - 1] = '人が直した題';
      chapterRows().forEach((row) => { row[C.CHECKED - 1] = true; });
    }
    return null;
  };

  walk.detect('1巻,' + PDF_1);  // 置き換えなし（置き換えは、確認済でない話構成を先に消す）

  assert.ok(touched, '前提: 構造を読み直した');
  assert.strictEqual(chapterRows()[0][C.TITLE - 1], '人が直した題');
  assert.ok(chapterRows().every((row) => row[C.CHECKED - 1] === true), '確認済が外れた');
});

test('AI と人の比較: 作品の登録日より前の AI の記録だけなら、前の作品の記録として比べず、そう知らせる', () => {
  const context = correctedNovelContext();
  const col = vm.runInContext('WORKS_COL', context);
  context.__sheets.works.rows.find((row) => row[col.NAME - 1] === NOVEL)[col.ADDED_AT - 1] = '2099-01-01';

  vm.runInContext('compareAiWithSheet()', context);

  assert.match(lastOf(context.__alerts), /登録日より前/);
});

test('小説の自動の続き: 別の作品の続きの予約が後から入っても、先の作品の続きを消さず、順に進める', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(novelResumes(context).length, 1, '前提: 時間切れで予約がある');
  // 別の作品も時間切れで予約した（登録から外した作品なので、その番では何もせずに並びから外れる）
  vm.runInContext("scheduleNovelResume_('別の作品')", context);
  context.SpreadsheetApp.getUi = () => { throw new Error('トリガーからは画面を出せない'); };

  for (let i = 0; i < 80 && novelResumes(context).length > 0; i++) vm.runInContext('resumeTextAnnotation()', context);

  assert.deepStrictEqual(sentParagraphs(context), paragraphIds(context), '先の作品の続きが最後まで進んだ');
  assert.strictEqual(vm.runInContext('hasNovelResume_()', context), false, '終わったら予約は無い');
});

test('小説の自動の続き: 別の作品を手で始めて予約を消しても、待っている作品の続きは残す', () => {
  const context = longNovelContext();
  useFakeClock(context, 25);
  vm.runInContext('runTextAnnotation()', context);
  assert.strictEqual(novelResumes(context).length, 1, '前提: 時間切れで予約がある');

  vm.runInContext("clearNovelResume_('別の作品')", context);
  vm.runInContext("clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, '別の作品')", context);

  assert.strictEqual(novelResumes(context).length, 1, '予約が残る');
  assert.deepStrictEqual(Array.from(vm.runInContext('novelResumeQueue_(NOVEL_RESUME_KEY)', context)), [NOVEL]);
});

test('小説の取り込みの続き: 確認の間に自動の再開が進んでも、「いいえ」で古い本文に戻さない（JUL-659 の B2）', () => {
  const context = defaultContext();
  const files = {};
  const folder = {
    getFilesByName: (name) => {
      let done = !(name in files);
      return { hasNext: () => !done, next: () => { done = true; return {
        getBlob: () => ({ getDataAsString: () => files[name] }), setContent: (c) => { files[name] = c; } }; } };
    },
    createFile: (name, content) => { files[name] = content; }
  };
  const units = [1, 2, 3, 4, 5].map((n) => ({ drive_file_id: 'f', filename: 'a.pdf', page_range: [n, n] }));
  files['第1巻.paragraphs.json'] = JSON.stringify({ chapters: [{ paragraphs: ['一', '二'] }], ingest: { units, done: 2 } });
  vm.runInContext('PropertiesService.getDocumentProperties().setProperty(NOVEL_INGEST_PROGRESS_KEY, ' +
    JSON.stringify(JSON.stringify({ work: WORK, kind: 'pdf', volume: '第1巻', units, next: 2 })) + ')', context);
  const ui = {
    Button: { YES: 'YES', NO: 'NO', CANCEL: 'CANCEL' }, ButtonSet: { YES_NO_CANCEL: 'YNC' },
    alert: () => {
      // 確認の画面の間に、自動の再開が 4 回目まで進めて本文を保存した
      files['第1巻.paragraphs.json'] = JSON.stringify({ chapters: [{ paragraphs: ['一', '二', '三', '四'] }], ingest: { units, done: 4 } });
      return 'NO';
    }
  };
  context.__ui = ui; context.__folder = folder;

  vm.runInContext('resumableNovelIngest_(__ui, __folder, ' + JSON.stringify(WORK) + ')', context);

  const saved = JSON.parse(files['第1巻.paragraphs.json']);
  assert.deepStrictEqual(saved.chapters[0].paragraphs, ['一', '二', '三', '四'], '進んだ分の本文を消さない');
  assert.ok(!saved.ingest, '続きの記録は外す');
});

/** 取り込みの続きの確認を、偽のフォルダと画面で試す。onAlert は確認の画面の間に起きることを書く。 */
function ingestDiscardCase(onAlert) {
  const context = defaultContext();
  const files = {};
  const folder = {
    getFilesByName: (name) => {
      let done = !(name in files);
      return { hasNext: () => !done, next: () => { done = true; return {
        getBlob: () => ({ getDataAsString: () => files[name] }), setContent: (c) => { files[name] = c; } }; } };
    },
    createFile: (name, content) => { files[name] = content; }
  };
  const units = [1, 2, 3, 4, 5].map((n) => ({ drive_file_id: 'f', filename: 'a.pdf', page_range: [n, n] }));
  files['第1巻.paragraphs.json'] = JSON.stringify({ chapters: [{ paragraphs: ['一', '二'] }], ingest: { units, done: 2 } });
  const setProgress = (value) => vm.runInContext('PropertiesService.getDocumentProperties().setProperty(NOVEL_INGEST_PROGRESS_KEY, ' +
    JSON.stringify(JSON.stringify(value)) + ')', context);
  setProgress({ work: WORK, kind: 'pdf', volume: '第1巻', units, next: 2 });
  context.__ui = { Button: { YES: 'YES', NO: 'NO', CANCEL: 'CANCEL' }, ButtonSet: { YES_NO_CANCEL: 'YNC', OK: 'OK' },
    alert: (title) => { if (title === '取り込みの続きがあります') { onAlert({ context, files, setProgress }); return 'NO'; } return 'OK'; } };
  context.__folder = folder;
  vm.runInContext('SpreadsheetApp.getUi = function () { return __ui; };', context);
  const result = vm.runInContext('resumableNovelIngest_(__ui, __folder, ' + JSON.stringify(WORK) + ')', context);
  const progress = vm.runInContext('PropertiesService.getDocumentProperties().getProperty(NOVEL_INGEST_PROGRESS_KEY)', context);
  return { result, files, progress: progress ? JSON.parse(progress) : null, context };
}

test('小説の取り込みの続き: 確認の間に自動の取り込みが動いていれば、「いいえ」でも破棄しない（JUL-659 の B2）', () => {
  const out = ingestDiscardCase(({ context }) => {
    vm.runInContext("PropertiesService.getDocumentProperties().setProperty(NOVEL_RUN_KEY, JSON.stringify({ label: '取り込み', startedAt: Date.now() }))", context);
  });
  assert.ok(JSON.parse(out.files['第1巻.paragraphs.json']).ingest, '続きの記録を残す');
  assert.ok(out.progress, '進み具合の記録を残す');
  assert.ok(vm.runInContext('currentNovelRun_()', out.context), '動いている処理の印を消さない');
});

test('小説の取り込みの続き: 確認の間に進み具合の記録が別の作品に替わっていれば、その記録は消さない', () => {
  const out = ingestDiscardCase(({ setProgress }) => {
    setProgress({ work: '別の作品', kind: 'pdf', volume: '第3巻', units: [], next: 1 });
  });
  assert.strictEqual(out.progress && out.progress.work, '別の作品');
  assert.ok(!JSON.parse(out.files['第1巻.paragraphs.json']).ingest, '自分の巻の続きの記録は外す');
});

test('小説の取り込みの続き: 確認の間に同じ作品の別の巻の続きが待ちになっていれば、その予約は消さない', () => {
  const out = ingestDiscardCase(({ context, setProgress }) => {
    setProgress({ work: WORK, kind: 'pdf', volume: '第2巻', units: [], next: 1 });
    vm.runInContext('scheduleNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, ' + JSON.stringify(WORK) + ')', context);
  });
  assert.strictEqual(out.progress && out.progress.volume, '第2巻');
  assert.ok(vm.runInContext('novelResumeQueue_(NOVEL_INGEST_RESUME_KEY)', out.context).indexOf(WORK) >= 0, '第2巻の予約を残す');
});

test('小説の自動の続き: 取り込みの続きも作品ごとに覚え、1 つを消しても、ほかの作品の予約は残す', () => {
  const context = longNovelContext();
  vm.runInContext(`scheduleNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, '甲');
    scheduleNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, '乙');
    clearNovelTrigger_(NOVEL_INGEST_RESUME_FUNCTION, NOVEL_INGEST_RESUME_KEY, '甲');`, context);

  assert.deepStrictEqual(Array.from(vm.runInContext('novelResumeQueue_(NOVEL_INGEST_RESUME_KEY)', context)), ['乙']);
  assert.strictEqual(context.__triggers.filter((t) => t.getHandlerFunction() === 'resumeNovelIngest').length, 1);
  // 前の版が残した、作品名だけの記録も読める
  vm.runInContext("PropertiesService.getDocumentProperties().setProperty(NOVEL_RESUME_KEY, '丙')", context);
  assert.deepStrictEqual(Array.from(vm.runInContext('novelResumeQueue_(NOVEL_RESUME_KEY)', context)), ['丙']);
});

test('背景史の語彙: 初期セットアップで語彙のシートを見出しつきで作り、入れた語は何度流しても残す', () => {
  const context = defaultContext();
  vm.runInContext('setupSheets()', context);
  const sheet = context.__sheets._background_categories;
  assert.ok(sheet, '語彙のシートがある');
  // 偽のシートは見出しの行を常にあるものとして数えるので、見出しの中身はここでは見ない（_emotions と同じ作り）
  sheet.rows[0] = ['物語内容', '架空の大', '架空の小', '', '', ''];

  vm.runInContext('setupSheets()', context);

  assert.deepStrictEqual(sheet.rows[0].slice(0, 3), ['物語内容', '架空の大', '架空の小']);
});

// ---- 背景史の分析のシート（JUL-650 の②） ----

const BG_KINDS = ['_bg_links', '_bg_chains', '_bg_stories', '_bg_scenes'];

test('背景史のシート: 作品ごとに 4 種類を、見出しつきで作る（作品・確認済・deleted・ID の列がある）', () => {
  const context = defaultContext();
  BG_KINDS.forEach((kind) => {
    vm.runInContext('backgroundSheetFor_(' + JSON.stringify(kind) + ', ' + JSON.stringify(WORK) + ')', context);
    const sheet = context.__sheets[kind + '_' + WORK];
    assert.ok(sheet, kind + ' のシートがある');
    // 偽のシートは新しいシートの幅の分だけ空の欄を持つので、右の空を除いて比べる
    const headers = Array.from(sheet.rows[-1]).filter((h) => h !== '');
    ['作品', 'deleted'].forEach((name) => assert.ok(headers.includes(name), kind + ' に ' + name));
    assert.deepStrictEqual(headers, Array.from(vm.runInContext('BACKGROUND_SHEET_HEADERS[' + JSON.stringify(kind) + ']', context)));
  });
  ['_bg_links', '_bg_stories', '_bg_scenes'].forEach((kind) => {
    const headers = vm.runInContext('BACKGROUND_SHEET_HEADERS[' + JSON.stringify(kind) + ']', context);
    assert.ok(headers.includes('確認済'), kind + ' に確認済');
  });
  assert.throws(() => vm.runInContext("backgroundSheetFor_('panels', " + JSON.stringify(WORK) + ')', context), /背景史/);
});

test('背景史のシート: 2 度目は作り直さず、同じシートを返す（入れた行は残る）', () => {
  const context = defaultContext();
  vm.runInContext("backgroundSheetFor_('_bg_chains', " + JSON.stringify(WORK) + ')', context);
  context.__sheets['_bg_chains_' + WORK].rows[0] = ['c1', '甲', '架空の連鎖', '', '', 'FALSE', WORK];
  vm.runInContext("backgroundSheetFor_('_bg_chains', " + JSON.stringify(WORK) + ')', context);
  assert.strictEqual(context.__sheets['_bg_chains_' + WORK].rows[0][0], 'c1');
});

test('頒布用に初期化: データを渡すときも、背景史の分析のシートは配らない（語彙のシートは残す）', () => {
  const context = defaultContext();
  vm.runInContext('setupSheets()', context);
  BG_KINDS.forEach((kind) => vm.runInContext('backgroundSheetFor_(' + JSON.stringify(kind) + ', ' + JSON.stringify(WORK) + ')', context));
  vm.runInContext('removeResumeTriggers_ = function () {};', context);
  context.__alertAnswers.push('YES');

  vm.runInContext('prepareForDistribution()', context);

  BG_KINDS.forEach((kind) => assert.ok(!context.__sheets[kind + '_' + WORK], kind + ' は消える'));
  assert.ok(context.__sheets._background_categories, '語彙のシートは残る');
});

// ---- 背景史の従来データの取り込み（JUL-650 の③）。値はすべて架空 ----

const tsv = (rows) => rows.map((row) => row.join('\t')).join('\n') + '\n';
const BG_SOURCE_LINK_HEADERS = ['作品', '連鎖ID', '背景史主体', '連鎖名', 'シーン', '背景史ID', '関連描写ID', '追加ID',
  '中カテゴリ', '小カテゴリ', '物語内容大', '物語内容小', '描写手法大', '描写手法小', '機能大', '機能小', '受容大', '受容小', '描写の文章'];
const bgSourceLink = (work, chain, scene) => [work, chain, '甲', '架空の連鎖', scene, '', '', '', '導入', '日常',
  '甲の出来事', '甲の一', '', '', '', '', '', '', ''];

/** マイドライブ直下に「背景史_従来データ」フォルダと、正規化済みの TSV 4 つを置く。控えの作成も記録する。 */
function backgroundImportContext(works) {
  const context = defaultContext();
  const files = {
    '背景史連鎖.tsv': tsv([BG_SOURCE_LINK_HEADERS, ...works.flatMap((w) => [bgSourceLink(w, 'c1', 3), bgSourceLink(w, 'c1', 3), bgSourceLink(w, 'c1', 4)])]),
    '連鎖一覧.tsv': tsv([['作品', '連鎖ID', '背景史主体', '連鎖名', '類型', 'シーン数'], ...works.map((w) => [w, 'c1', '甲', '架空の連鎖', '解消', 3])]),
    '背景史物語.tsv': tsv([['作品', '登場人物', '背景史シーン', '文章', '出典', '主語', '中カテゴリ', '小カテゴリ', '目的語', 'シーンの登場人物', '備考', '第二分析の値'],
      ...works.map((w) => [w, '甲', 1, '架空の文章', '1:第1話:3', '甲', '導入', '日常', '', '甲', '', ''])]),
    '本編シーン.tsv': tsv([['作品', '巻数', 'タイトル', 'シーン', '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考', '全編シーン'],
      ...works.flatMap((w) => [[w, 1, '第1話', 1, '甲', '導入', '日常', '', '', 1], [w, 1, '第1話', 2, '甲', '導入', '日常', '', '', 2]])])
  };
  const folder = {
    getFilesByName: (name) => {
      let done = !(name in files);
      return { hasNext: () => !done, next: () => { done = true; return { getBlob: () => ({ getDataAsString: () => files[name] }) }; } };
    }
  };
  context.__bgFiles = files;
  const copies = [];
  context.__copies = copies;
  const drive = context.DriveApp;
  context.DriveApp = Object.assign({}, drive, {
    getRootFolder: () => ({
      getFoldersByName: (name) => {
        let done = name !== '背景史_従来データ' || context.__noBgFolder;
        return { hasNext: () => !done, next: () => { done = true; return folder; } };
      }
    }),
    getFileById: (id) => ({ makeCopy: (name) => { copies.push(name); return { getUrl: () => 'https://example/copy' }; } })
  });
  return context;
}

const bgSheetRows = (context, kind, work) => {
  const sheet = context.__sheets[kind + '_' + work];
  return sheet ? sheet.rows.filter((row) => row && row.some((v) => v !== '' && v !== undefined)) : [];
};

test('背景史の取り込み: 登録済みの作品に 4 種類を取り込み、控えを先に取り、件数の照合を見せる', () => {
  const context = backgroundImportContext([WORK]);
  context.__alertAnswers.push('OK');

  vm.runInContext('importLegacyBackground()', context);

  assert.strictEqual(context.__copies.length, 1, '書く前に控えを取る');
  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 3);
  assert.strictEqual(bgSheetRows(context, '_bg_chains', WORK).length, 1);
  assert.strictEqual(bgSheetRows(context, '_bg_stories', WORK).length, 1);
  assert.strictEqual(bgSheetRows(context, '_bg_scenes', WORK).length, 2);
  assert.match(lastAlert(context), /件数はすべて一致/);
});

test('背景史の取り込み: 2 度流しても行は増えない', () => {
  const context = backgroundImportContext([WORK]);
  context.__alertAnswers.push('OK', 'OK');

  vm.runInContext('importLegacyBackground()', context);
  vm.runInContext('importLegacyBackground()', context);

  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 3);
  assert.strictEqual(bgSheetRows(context, '_bg_scenes', WORK).length, 2);
  assert.match(lastAlert(context), /件数はすべて一致/);
});

test('背景史の取り込み: 取り消しなら、控えも取らず何も書かない', () => {
  const context = backgroundImportContext([WORK]);
  context.__alertAnswers.push('CANCEL');

  vm.runInContext('importLegacyBackground()', context);

  assert.strictEqual(context.__copies.length, 0);
  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 0);
});

test('背景史の取り込み: 未登録の作品は名前を示して聞き、「いいえ」ならその作品を飛ばす（黙って登録しない）', () => {
  const context = backgroundImportContext([WORK, '未登録の作品']);
  context.__alertAnswers.push('NO');

  vm.runInContext('importLegacyBackground()', context);

  assert.match(context.__alerts[0], /未登録の作品/);
  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 3);
  assert.ok(!context.__sheets['_bg_links_未登録の作品'], '未登録の作品のシートは作らない');
  assert.strictEqual(vm.runInContext("findWork_('未登録の作品')", context), null);
});

test('背景史の取り込み: 「はい」なら未登録の作品を登録してから取り込み、作業対象の作品は変えない', () => {
  const context = backgroundImportContext([WORK, '未登録の作品']);
  const registered = [];
  vm.runInContext(`registerWork_ = function (name, kind) {
    __registered.push(name);
    var sheet = ensureWorksSheet_();
    var values = new Array(WORKS_HEADERS.length).fill('');
    values[WORKS_COL.NAME - 1] = name; values[WORKS_COL.SUFFIX - 1] = name;
    sheet.getRange(firstEmptyWorkRow_(sheet), 1, 1, WORKS_HEADERS.length).setValues([values]);
    setActiveWork(name); resetWorkSuffixCache_();
  };`, Object.assign(context, { __registered: registered }));
  const active = vm.runInContext('getActiveWork()', context);
  context.__alertAnswers.push('YES');

  vm.runInContext('importLegacyBackground()', context);

  assert.deepStrictEqual(registered, ['未登録の作品']);
  assert.strictEqual(bgSheetRows(context, '_bg_links', '未登録の作品').length, 3);
  assert.strictEqual(vm.runInContext('getActiveWork()', context), active, '作業対象の作品は戻す');
});

test('背景史の取り込み: フォルダか TSV が無ければ、置き場所と名前を示して止める（控えも取らない）', () => {
  const context = backgroundImportContext([WORK]);
  context.__noBgFolder = true;
  vm.runInContext('importLegacyBackground()', context);
  assert.match(lastAlert(context), /背景史_従来データ/);

  const other = backgroundImportContext([WORK]);
  delete other.__bgFiles['本編シーン.tsv'];
  vm.runInContext('importLegacyBackground()', other);
  assert.match(lastAlert(other), /本編シーン\.tsv/);
  assert.strictEqual(other.__copies.length, 0);
});

test('背景史の取り込み: 読めない行が 1 つでもあれば、控えも取らず何も書かずに、理由を示して止める', () => {
  const context = backgroundImportContext([WORK]);
  context.__bgFiles['本編シーン.tsv'] += ['', 1, '第1話', 3, '甲', '導入', '日常', '', '', 3].join('\t') + '\n';
  context.__alertAnswers.push('OK');

  vm.runInContext('importLegacyBackground()', context);

  assert.strictEqual(context.__copies.length, 0);
  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 0);
  assert.match(lastAlert(context), /作品が空/);
});

test('背景史の取り込み: シートの見出しの並びが違えば、何も書かずに止める', () => {
  const context = backgroundImportContext([WORK]);
  const sheet = vm.runInContext('backgroundSheetFor_(\'_bg_links\', ' + JSON.stringify(WORK) + ')', context);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const a = headers.indexOf('確認済'); const b = headers.indexOf('deleted');
  [headers[a], headers[b]] = [headers[b], headers[a]];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  context.__alertAnswers.push('OK');

  assert.throws(() => vm.runInContext('importLegacyBackground()', context), /見出し/);
  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 0);
});

test('背景史の取り込み: 作品の登録に失敗したら、何も取り込まず、作業対象の作品を元に戻す', () => {
  const context = backgroundImportContext([WORK, '未登録の作品']);
  vm.runInContext("registerWork_ = function (name) { throw new Error('登録できません'); };", context);
  const active = vm.runInContext('getActiveWork()', context);
  context.__alertAnswers.push('YES');

  assert.throws(() => vm.runInContext('importLegacyBackground()', context), /登録できません/);
  assert.strictEqual(vm.runInContext('getActiveWork()', context), active);
  assert.strictEqual(bgSheetRows(context, '_bg_links', WORK).length, 0);
});

test('背景史の取り込み: 見出しの行が空で、データのあるシートには見出しを書かずに止める', () => {
  const context = backgroundImportContext([WORK]);
  const sheet = vm.runInContext('backgroundSheetFor_(\'_bg_links\', ' + JSON.stringify(WORK) + ')', context);
  const width = sheet.getLastColumn();
  sheet.getRange(2, 1, 1, width).setValues([new Array(width).fill('').map((v, i) => (i === 1 ? '人が書いた値' : ''))]);
  sheet.getRange(1, 1, 1, width).setValues([new Array(width).fill('')]);
  context.__alertAnswers.push('OK');

  assert.throws(() => vm.runInContext('importLegacyBackground()', context), /見出し/);
  assert.deepStrictEqual(sheet.getRange(1, 1, 1, width).getValues()[0].filter((v) => v !== ''), [], '見出しを書かない');
  assert.strictEqual(sheet.getRange(2, 2).getValue(), '人が書いた値');
});

test('背景史の取り込み: 登録済みの作品のシートの見出しが違えば、未登録の作品を登録する前に止める', () => {
  const context = backgroundImportContext([WORK, '未登録の作品']);
  const registered = [];
  vm.runInContext('registerWork_ = function (name) { __registered.push(name); };', Object.assign(context, { __registered: registered }));
  const sheet = vm.runInContext('backgroundSheetFor_(\'_bg_links\', ' + JSON.stringify(WORK) + ')', context);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const a = headers.indexOf('確認済'); const b = headers.indexOf('deleted');
  [headers[a], headers[b]] = [headers[b], headers[a]];
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  context.__alertAnswers.push('YES');

  assert.throws(() => vm.runInContext('importLegacyBackground()', context), /見出し/);
  assert.deepStrictEqual(registered, []);
});

test('背景史の取り込み: 登録済みの作品のシートで鍵がぶつかれば、未登録の作品を登録する前に止める', () => {
  const context = backgroundImportContext([WORK, '未登録の作品']);
  const registered = [];
  vm.runInContext('registerWork_ = function (name) { __registered.push(name); };', Object.assign(context, { __registered: registered }));
  const sheet = vm.runInContext('backgroundSheetFor_(\'_bg_links\', ' + JSON.stringify(WORK) + ')', context);
  const headers = vm.runInContext('BACKGROUND_SHEET_HEADERS._bg_links', context);
  const row = (id) => headers.map((h) => (h === 'link_id' ? id : h === '作品' ? WORK : ''));
  sheet.getRange(2, 1, 2, headers.length).setValues([row(WORK + '|c1|03#1'), row(WORK + '|c1|3#1')]);
  context.__alertAnswers.push('YES');

  assert.throws(() => vm.runInContext('importLegacyBackground()', context), /link_id/);
  assert.deepStrictEqual(registered, []);
});

test('背景史の取り込み: メニューの「背景史」にある', () => {
  const context = defaultContext();
  topMenuItems(context);
  const menu = context.__allMenus.find((m) => m.title === '背景史');
  assert.ok(menu && menu.items.some((item) => item.handler === 'importLegacyBackground'));
});

// ---- 背景史の検査（JUL-650 の④）。語はすべて架空 ----

/** 語彙と、1 作品分の背景史のシートを用意する（値は語彙どおり）。 */
function backgroundCheckContext() {
  const context = defaultContext();
  context.__sheets._categories = makeSheetWithHeaders('_categories', ['領域', '中カテゴリ', '小カテゴリ', ''],
    [['甲', '導入', '日常の描写', '目標の提示']]);
  context.__sheets._background_categories = makeSheetWithHeaders('_background_categories',
    ['要素', '大カテゴリ', '小カテゴリ', '説明', '典型例', '境界例'],
    [['物語内容', '甲の出来事', '甲の一', '', '', ''], ['機能', '丁の働き', '', '', '', '']]);
  const put = (kind, values) => {
    vm.runInContext('backgroundSheetFor_(' + JSON.stringify(kind) + ', ' + JSON.stringify(WORK) + ')', context);
    const headers = vm.runInContext('BACKGROUND_SHEET_HEADERS[' + JSON.stringify(kind) + ']', context);
    context.__sheets[kind + '_' + WORK].rows.splice(0, Infinity,
      ...values.map((v) => headers.map((h) => (v[h] === undefined ? '' : v[h]))));
  };
  put('_bg_chains', [{ '連鎖ID': 'c1', '背景史主体': '甲', deleted: false, '作品': WORK }]);
  put('_bg_scenes', [{ '全編シーン': 1, '中カテゴリ': '導入', '小カテゴリ': '日常の描写', scene_id: 'S1', deleted: false, '作品': WORK }]);
  put('_bg_links', [{ link_id: 'L1', '連鎖ID': 'c1', '背景史主体': '甲', 'シーン': 1, '中カテゴリ': '導入', '小カテゴリ': '目標提示',
    '物語内容大': '甲の出来事', '物語内容小': '甲の一', deleted: false, '作品': WORK }]);
  context.__put = put;
  return context;
}

test('背景史の検査: 作業対象の作品を検査し、見つけた所を候補つきで一覧のシートに書く（元のシートは変えない）', () => {
  const context = backgroundCheckContext();
  const before = JSON.stringify(context.__sheets['_bg_links_' + WORK].rows);

  vm.runInContext('checkBackground()', context);

  const list = context.__sheets['_bg_check_' + WORK].rows.filter((row) => row.some((v) => v !== ''));
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual(list[0].slice(0, 6), ['_bg_links', 'L1', '小カテゴリ', '目標提示', '物語の語彙に無い小カテゴリ', '目標の提示']);
  assert.strictEqual(JSON.stringify(context.__sheets['_bg_links_' + WORK].rows), before);
  assert.match(lastAlert(context), /1 件/);
});

test('背景史の検査: 何度流しても一覧は作り直す（前の結果を残さない）。問題が無ければそう出す', () => {
  const context = backgroundCheckContext();
  vm.runInContext('checkBackground()', context);
  context.__sheets['_bg_links_' + WORK].rows[0][vm.runInContext("BACKGROUND_SHEET_HEADERS._bg_links.indexOf('小カテゴリ')", context)] = '目標の提示';

  vm.runInContext('checkBackground()', context);

  const list = context.__sheets['_bg_check_' + WORK].rows.filter((row) => row.some((v) => v !== ''));
  assert.strictEqual(list.length, 0);
  assert.match(lastAlert(context), /見つかりませんでした/);
});

test('背景史の検査: 語彙のシートの読めない行も、一覧に出す', () => {
  const context = backgroundCheckContext();
  context.__sheets._background_categories.rows.push(['知らない要素', '甲', '', '', '', '']);

  vm.runInContext('checkBackground()', context);

  const list = context.__sheets['_bg_check_' + WORK].rows.filter((row) => row.some((v) => v !== ''));
  assert.ok(list.some((row) => row[0] === '_background_categories' && /要素/.test(row[4])), JSON.stringify(list));
});

test('背景史の検査: メニューの「背景史」にあり、頒布では一覧のシートも配らない', () => {
  const context = defaultContext();
  topMenuItems(context);
  assert.ok(context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'checkBackground'));
  assert.ok(vm.runInContext("BACKGROUND_SHEET_KINDS.indexOf('_bg_check') < 0 && WORK_SHEET_KINDS.indexOf('_bg_check') >= 0", context));
  vm.runInContext("workSheetFor_('_bg_check', " + JSON.stringify(WORK) + ')', context);
  vm.runInContext('removeResumeTriggers_ = function () {};', context);
  context.__alertAnswers.push('YES');
  vm.runInContext('prepareForDistribution()', context);
  assert.ok(!context.__sheets['_bg_check_' + WORK]);
});

// ---- 背景史の BHG への書き出し（JUL-650 の④）。値はすべて架空 ----

/** 検査の用意に、マイドライブ直下の書き出し先を足す。 */
function backgroundExportContext(options) {
  const context = backgroundCheckContext();
  const opts = options || {};
  const files = {};
  const folders = {};
  if (opts.existingFolder) folders['物語構造分析_BHG連携'] = files;
  if (opts.existingFile) files[WORK + '.json'] = '{"old":true}';
  const folderObject = (own) => ({
    getFilesByName: (name) => {
      let done = !(name in own);
      return { hasNext: () => !done, next: () => { done = true; return { setContent: (c) => { own[name] = c; } }; } };
    },
    createFile: (name, content) => { own[name] = content; return {}; }
  });
  context.DriveApp = Object.assign({}, context.DriveApp, {
    getRootFolder: () => ({
      getFoldersByName: (name) => {
        let done = !(name in folders);
        return { hasNext: () => !done, next: () => { done = true; return folderObject(folders[name]); } };
      }
    }),
    createFolder: (name) => { folders[name] = files; return folderObject(files); }
  });
  context.__exportFiles = files;
  context.__exportFolders = folders;
  // 試験の語彙は架空の数語なので、大カテゴリの数の確かめは、その数に合わせる（本物は 31 語）
  vm.runInContext('BACKGROUND_MAJOR_COUNT = backgroundVocabularyMajors(readBackgroundVocabularySheet_()).length;', context);
  // 書き出しは BHG の語彙どおりの値で確かめる
  context.__sheets['_bg_links_' + WORK].rows[0][vm.runInContext("BACKGROUND_SHEET_HEADERS._bg_links.indexOf('小カテゴリ')", context)] = '目標の提示';
  return context;
}

test('背景史の書き出し: 書き出し先のフォルダを作り、「<作品名>.json」に BHG の形で書く', () => {
  const context = backgroundExportContext();

  vm.runInContext('exportBackgroundToBhg()', context);

  assert.ok(context.__exportFolders['物語構造分析_BHG連携'], 'フォルダを作る');
  const doc = JSON.parse(context.__exportFiles[WORK + '.json']);
  assert.strictEqual(doc.schema_version, 1);
  assert.strictEqual(doc.work, WORK);
  assert.deepStrictEqual(doc.scenes.map((s) => s.no), [1]);
  assert.deepStrictEqual(doc.chains.map((c) => [c.id, c.scenes.length]), [['c1', 1]]);
  assert.match(lastAlert(context), /書き出しました/);
});

test('背景史の書き出し: 同じ名前のファイルは増やさず、中身を更新する', () => {
  const context = backgroundExportContext({ existingFolder: true, existingFile: true });

  vm.runInContext('exportBackgroundToBhg()', context);

  assert.deepStrictEqual(Object.keys(context.__exportFiles), [WORK + '.json']);
  assert.strictEqual(JSON.parse(context.__exportFiles[WORK + '.json']).work, WORK);
});

test('背景史の書き出し: BHG が見送る形なら書かず、理由を示す（前のファイルは残す）', () => {
  const context = backgroundExportContext({ existingFolder: true, existingFile: true });
  context.__sheets['_bg_links_' + WORK].rows[0][vm.runInContext("BACKGROUND_SHEET_HEADERS._bg_links.indexOf('シーン')", context)] = 7;

  vm.runInContext('exportBackgroundToBhg()', context);

  assert.strictEqual(context.__exportFiles[WORK + '.json'], '{"old":true}');
  assert.match(lastAlert(context), /本編シーンに無い/);
});

test('背景史の書き出し: 小カテゴリが空のシーンがあれば、書き出したうえで数を知らせる', () => {
  const context = backgroundExportContext();
  context.__sheets['_bg_scenes_' + WORK].rows[0][vm.runInContext("BACKGROUND_SHEET_HEADERS._bg_scenes.indexOf('小カテゴリ')", context)] = '';

  vm.runInContext('exportBackgroundToBhg()', context);

  assert.ok(context.__exportFiles[WORK + '.json']);
  assert.match(lastAlert(context), /小カテゴリが空.*1/);
});

test('背景史の書き出し: 語彙のシートの大カテゴリが BHG と同じ数でなければ、書き出さずにそう示す', () => {
  const context = backgroundExportContext();
  vm.runInContext('BACKGROUND_MAJOR_COUNT = 31;', context);
  vm.runInContext('exportBackgroundToBhg()', context);
  assert.ok(!context.__exportFiles[WORK + '.json']);
  assert.match(lastAlert(context), /31 語/);
});

test('背景史の書き出し: 本編シーンの無い作品は、書き出さずにそう示す。メニューの「背景史」にある', () => {
  const context = backgroundExportContext();
  context.__sheets['_bg_scenes_' + WORK].rows.splice(0, Infinity);
  vm.runInContext('exportBackgroundToBhg()', context);
  assert.deepStrictEqual(Object.keys(context.__exportFiles), []);
  assert.match(lastAlert(context), /本編シーン/);
  topMenuItems(context);
  assert.ok(context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'exportBackgroundToBhg'));
});

test('背景史の検査: 画面の題に作品名を出す', () => {
  const context = backgroundCheckContext();
  vm.runInContext('checkBackground()', context);
  assert.ok(lastAlert(context).startsWith('背景史の検査（' + WORK + '）'), lastAlert(context));
});

// ---- 背景史の AI 下書き（JUL-650）。AI は偽物で、語はすべて架空 ----

function backgroundAiContext(answer) {
  const context = backgroundCheckContext();
  context.__put('_bg_scenes', [1, 2, 3].map((no) => ({ '全編シーン': no, '巻数': '1巻', 'タイトル': '第1話', '主語': '甲',
    '中カテゴリ': '導入', '小カテゴリ': '日常の描写', scene_id: 'S' + no, deleted: false, '作品': WORK })));
  context.__put('_bg_stories', [{ '登場人物': '甲', '背景史シーン': '1-1', '文章': '架空の過去', story_id: 'T1', deleted: false, '作品': WORK }]);
  const calls = [];
  context.__bgCalls = calls;
  context.UrlFetchApp = {
    fetch: (url, params) => {
      const body = JSON.parse(params.payload);
      calls.push({ endpoint: url.replace('http://fake', ''), body });
      const reply = answer ? answer(body) : {
        model: 'm', usage: { input_tokens: 1000, output_tokens: 100, cost_usd: 0.01 },
        scenes: body.scenes.filter((s) => s.target).map((s) => (s.no === 2
          ? { no: 2, none: false, links: [{ chain_id: 'c1', new_chain_subject: '', new_chain_name: '',
            content: { majors: ['甲の出来事'], minors: ['甲の一'] }, method: { majors: [], minors: [] },
            function: { majors: [], minors: [] }, acceptance: { majors: [], minors: [] },
            reason: '架空の理由', confidence: 0.7, review: [] }] }
          : { no: s.no, none: true, links: [] }))
      };
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(reply) };
    }
  };
  vm.runInContext(`PropertiesService.getScriptProperties().setProperty('API_URL', 'http://fake');
    PropertiesService.getScriptProperties().setProperty('API_KEY', 'k');
    setActiveWork(${JSON.stringify(WORK)});`, context);
  return context;
}
const bgAiLedger = (context) => JSON.parse(vm.runInContext('PropertiesService.getDocumentProperties().getProperty(BACKGROUND_AI_COST_KEY) || "null"', context));

test('背景史の AI 下書き: 見込み額を出して聞き、「いいえ」なら AI を呼ばず、シートも費用の記録も変えない', () => {
  const context = backgroundAiContext();
  const before = JSON.stringify(context.__sheets['_bg_links_' + WORK].rows);
  context.__alertAnswers.push('NO');
  vm.runInContext('draftBackgroundWithAi()', context);
  assert.match(context.__alerts[0], /円/);
  assert.match(context.__alerts[0], /2 シーン/, '人の行のあるシーン 1 は当てない');
  assert.match(context.__alerts[0], /必ず人が確かめて/, '精度が目安に届くまでは、注意を出してから聞く');
  assert.strictEqual(context.__bgCalls.length, 0);
  assert.strictEqual(JSON.stringify(context.__sheets['_bg_links_' + WORK].rows), before);
  assert.strictEqual(bgAiLedger(context), null);
  assert.ok(!context.__sheets['_bg_ai_' + WORK]);
});

test('背景史の AI 下書き: 画面に精度の注意を出し、ほかの行を保存しても下書きは確認済にならず、人が直して保存したときだけ確認済になる', () => {
  const context = backgroundAiContext();
  context.__alertAnswers.push('YES');
  vm.runInContext('draftBackgroundWithAi()', context);
  const data = JSON.parse(JSON.stringify(vm.runInContext('getBackgroundEditorData()', context)));
  assert.ok(data.aiStatus.some((line) => /必ず人が確かめて/.test(line)), '精度の注意を出す');
  const draftRow = () => bgLive(context, '_bg_links').find((row) => row[bgLinkCol(context, 'link_id')] === 'ai:2:c1');
  const elements = { content: { majors: ['甲の出来事'], minors: [] }, method: { majors: [], minors: [] },
    function: { majors: [], minors: [] }, acceptance: { majors: [], minors: [] } };
  const save = (edits) => vm.runInContext('saveBackgroundEdits(' + JSON.stringify(WORK) + ', ' +
    JSON.stringify({ edits, newChains: [] }) + ')', context);

  save([{ link_id: 'L1', chainId: 'c1', scene: 1, elements }]);
  assert.strictEqual(draftRow()[bgLinkCol(context, '確認済')], false, 'ほかの行の保存では、下書きは確認済にならない');
  save([{ link_id: 'ai:2:c1', chainId: 'c1', scene: 2, elements }]);
  assert.strictEqual(draftRow()[bgLinkCol(context, '確認済')], true, '人が直して保存すれば確認済');
});

test('背景史の AI 下書き: 「はい」なら、当てるシーンを送り、下書きと記録を書き、使った額を記録する（人の行は変えない）', () => {
  const context = backgroundAiContext();
  const human = JSON.stringify(context.__sheets['_bg_links_' + WORK].rows[0]);
  context.__alertAnswers.push('YES');
  vm.runInContext('draftBackgroundWithAi()', context);
  assert.strictEqual(context.__bgCalls.length, 1);
  const call = context.__bgCalls[0];
  assert.strictEqual(call.endpoint, '/annotate-background');
  assert.deepStrictEqual(call.body.scenes.filter((s) => s.target).map((s) => s.no), [2, 3]);
  assert.deepStrictEqual(call.body.stories, [{ character: '甲', scene: '1-1', text: '架空の過去' }]);
  assert.strictEqual(call.body.max_output_tokens, 600, '当てる 2 シーン × 300（出力の上限を送る）');
  const sentBytes = Buffer.byteLength(JSON.stringify(Object.assign({}, call.body, { max_input_tokens: undefined })), 'utf8');
  assert.ok(call.body.max_input_tokens >= sentBytes, '入力の上限は、送る内容のバイト数以上');
  assert.deepStrictEqual(call.body.chains.map((c) => c.id), ['c1'], '当てるシーンの外（シーン 1）に行のある連鎖');
  assert.strictEqual(call.body.work, WORK);
  assert.strictEqual(call.body.model, 'gemini-3.5-flash-lite', '作品のモデルが空でも、見込みに使ったモデルを送る');

  const links = bgLive(context, '_bg_links');
  assert.strictEqual(JSON.stringify(links[0]), human, '人の行は変えない');
  assert.strictEqual(links.length, 2);
  const draft = links[1];
  assert.strictEqual(draft[bgLinkCol(context, 'link_id')], 'ai:2:c1');
  assert.strictEqual(draft[bgLinkCol(context, '確認済')], false);
  assert.strictEqual(draft[bgLinkCol(context, '物語内容大')], '甲の出来事');

  const log = context.__sheets['_bg_ai_' + WORK].rows.filter((row) => row.some((v) => v !== ''));
  assert.deepStrictEqual(log.map((row) => [row[0], row[1]]), [[2, '当たる'], [3, '無し']]);
  const ledger = bgAiLedger(context);
  assert.strictEqual(Math.round(ledger.monthYen * 10) / 10, 1.6, 'cost_usd 0.01 ドル = 1.6 円');
  assert.strictEqual(ledger.dayCalls, 1);
  assert.match(lastAlert(context), /下書き/);
});

test('背景史の AI 下書き: 見込みが上限を超えるなら、聞かずに理由を示して止め、AI を呼ばない', () => {
  const context = backgroundAiContext();
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('BACKGROUND_AI_LIMIT_PER_RUN', '0.0001')", context);
  vm.runInContext('draftBackgroundWithAi()', context);
  assert.strictEqual(context.__bgCalls.length, 0);
  assert.strictEqual(context.__alerts.length, 1);
  assert.match(context.__alerts[0], /1 回の上限/);
});

test('背景史の AI 下書き: 月の合計は前の実行の分も数え、超えるなら止める（OK を押しても 0 に戻らない）', () => {
  const context = backgroundAiContext();
  const month = new Date().toISOString().slice(0, 7);
  vm.runInContext(`PropertiesService.getDocumentProperties().setProperty(BACKGROUND_AI_COST_KEY,
    JSON.stringify({ month: '${month}', monthYen: 299.99, day: '', dayCalls: 0, evalYen: 0, totalYen: 299.99 }))`, context);
  vm.runInContext('draftBackgroundWithAi()', context);
  assert.strictEqual(context.__bgCalls.length, 0);
  assert.match(context.__alerts[0], /この月の合計/);
});

test('背景史の AI 下書き: 2 度目は、記録のあるシーンを当てず、AI を呼ばない（行は重ならない）', () => {
  const context = backgroundAiContext();
  context.__alertAnswers.push('YES');
  vm.runInContext('draftBackgroundWithAi()', context);
  const rows = JSON.stringify(bgLive(context, '_bg_links'));
  vm.runInContext('draftBackgroundWithAi()', context);
  assert.strictEqual(context.__bgCalls.length, 1);
  assert.strictEqual(JSON.stringify(bgLive(context, '_bg_links')), rows);
  assert.match(lastAlert(context), /当てるシーンがありません/);
});

test('背景史の AI 下書き: 答えを書く前に費用を記録する（書けなくても、使った額は残る）', () => {
  const context = backgroundAiContext((body) => ({ model: 'm', usage: { cost_usd: 0.01 }, scenes: 'こわれた答え' }));
  context.__alertAnswers.push('YES');
  assert.throws(() => vm.runInContext('draftBackgroundWithAi()', context));
  assert.strictEqual(Math.round(bgAiLedger(context).monthYen * 10) / 10, 1.6);
});

test('背景史の AI 下書き: 呼び出しが失敗しても、見込みの額を使ったものとして記録する（少なく数えない）', () => {
  const context = backgroundAiContext();
  context.UrlFetchApp = { fetch: () => ({ getResponseCode: () => 504, getContentText: () => 'timeout' }) };
  context.__alertAnswers.push('YES');
  assert.throws(() => vm.runInContext('draftBackgroundWithAi()', context));
  const ledger = bgAiLedger(context);
  assert.ok(ledger && ledger.monthYen > 0, '見込みの額を記録する');
  assert.strictEqual(ledger.dayCalls, 1);
});

test('背景史の AI 下書き: 呼ぶ前に見込みの額で枠を押さえ、呼んだ後で実績に合わせる（同時に動く実行が枠を超えない）', () => {
  let during = null;
  const context = backgroundAiContext((body) => {
    during = bgAiLedger(context);
    return { model: 'm', usage: { cost_usd: 0.01 }, scenes: body.scenes.filter((s) => s.target).map((s) => ({ no: s.no, none: true, links: [] })) };
  });
  context.__alertAnswers.push('YES');
  vm.runInContext('draftBackgroundWithAi()', context);
  assert.ok(during && during.monthYen > 0 && during.dayCalls === 1, '呼んでいる間に、見込みの額と回数を押さえている');
  const after = bgAiLedger(context);
  assert.strictEqual(Math.round(after.monthYen * 10) / 10, 1.6, '呼んだ後は実績の額');
  assert.strictEqual(after.dayCalls, 1, '回数は 2 度数えない');
});

test('背景史の AI 下書き: 呼んだ後の記録でロックが取れなくても、実績との差を控えに残し、次に合わせて数える', () => {
  let calls = 0;
  const context = backgroundAiContext((body) => ({ model: 'm', usage: { cost_usd: 0.05 },
    scenes: body.scenes.filter((s) => s.target).map((s) => ({ no: s.no, none: true, links: [] })) }));
  const original = context.LockService.getDocumentLock;
  context.__lockFail = false;
  context.LockService.getDocumentLock = () => {
    const lock = original();
    return { tryLock: () => !context.__lockFail && lock.tryLock(), releaseLock: () => lock.releaseLock() };
  };
  const fetch = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = (url, params) => { calls += 1; context.__lockFail = true; return fetch(url, params); };
  context.__alertAnswers.push('YES');
  try { vm.runInContext('draftBackgroundWithAi()', context); } catch (e) { /* 下書きの書き込みもロックで止まる */ }
  context.__lockFail = false;
  assert.strictEqual(calls, 1);
  const ledger = JSON.parse(JSON.stringify(vm.runInContext('readBackgroundAiLedger_()', context)));
  assert.strictEqual(Math.round(ledger.monthYen * 10) / 10, 8, '0.05 ドル = 8 円。控えの差も数える');
});

test('背景史の AI 下書き: 古い日付で枠を押さえても、新しい月の合計と回数で上限を確かめる（期間を戻さない）', () => {
  const context = backgroundAiContext();
  vm.runInContext(`PropertiesService.getDocumentProperties().setProperty(BACKGROUND_AI_COST_KEY,
    JSON.stringify({ month: '2027-02', monthYen: 299, day: '2027-02-01', dayCalls: 499, evalYen: 0, totalYen: 299 }))`, context);
  const verdict = JSON.parse(JSON.stringify(vm.runInContext(
    "reserveBackgroundAiCost_(2, backgroundCostLimits({}), false, '2027-01-31', 0)", context)));
  assert.strictEqual(verdict.ok, false, '2 月の 299 円 + 2 円は上限を超える');
  assert.strictEqual(bgAiLedger(context).monthYen, 299, '記録は変えない');
});

test('背景史の画面: 開くときに AI の費用と精度の状況も渡す', () => {
  const context = backgroundAiContext();
  vm.runInContext(`PropertiesService.getDocumentProperties().setProperty(BACKGROUND_AI_COST_KEY,
    JSON.stringify({ month: novelCostDay_().slice(0, 7), monthYen: 5, day: novelCostDay_(), dayCalls: 2, evalYen: 0, totalYen: 5 }))`, context);
  const data = JSON.parse(JSON.stringify(vm.runInContext('getBackgroundEditorData()', context)));
  assert.strictEqual(data.aiStatus.length, 3, '費用・精度と、目安に届くまでの注意');
  assert.match(data.aiStatus[0], /今月 5 \/ 300 円・今日 2 \/ 500 回/);
  assert.strictEqual(data.aiStatus[1], 'AI の精度: まだ測っていません');
  assert.match(data.aiStatus[2], /必ず人が確かめて/);
});

test('背景史の AI 下書き: 承認の後に上限を下げたら、新しい上限で確かめる', () => {
  const context = backgroundAiContext();
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('BACKGROUND_AI_LIMIT_DAILY_CALLS', '0')", context);
  const verdict = JSON.parse(JSON.stringify(vm.runInContext(
    "reserveBackgroundAiCost_(1, backgroundCostLimits({}), false, '2027-01-01', 0)", context)));
  assert.strictEqual(verdict.ok, false, '今の設定では 1 日 0 回');
  assert.strictEqual(bgAiLedger(context), null, '押さえない');
});

test('背景史の AI 下書き: 日付はロックを取った後で読み直す（待つ間に月が替わっても、新しい月で数える）', () => {
  const context = backgroundAiContext();
  vm.runInContext(`PropertiesService.getDocumentProperties().setProperty(BACKGROUND_AI_COST_KEY,
    JSON.stringify({ month: '2027-01', monthYen: 0, day: '2027-01-31', dayCalls: 0, evalYen: 0, totalYen: 0 }));
    novelCostDay_ = function () { return '2027-02-01'; };`, context);
  const verdict = JSON.parse(JSON.stringify(vm.runInContext(
    "reserveBackgroundAiCost_(2, backgroundCostLimits({}), false, '2027-01-31', 0)", context)));
  assert.strictEqual(verdict.day, '2027-02-01');
  const ledger = bgAiLedger(context);
  assert.deepStrictEqual([ledger.month, ledger.monthYen, ledger.dayCalls], ['2027-02', 2, 1]);
});

test('背景史の AI 下書き: 押さえる日の単価で見込みを出し直し、承認した額を超えるなら呼ばない', () => {
  const context = backgroundAiContext();
  const verdict = JSON.parse(JSON.stringify(vm.runInContext(
    "reserveBackgroundAiCost_(1, backgroundCostLimits({}), false, '2027-01-01', 0, function () { return 2; })", context)));
  assert.strictEqual(verdict.ok, false);
  assert.match(verdict.reasons.join(''), /単価/);
  assert.strictEqual(bgAiLedger(context), null, '押さえない');
});

test('背景史の AI 下書き: 控えは、読んだものだけを消し、数えたものは二度数えない', () => {
  const context = backgroundAiContext();
  const props = "PropertiesService.getDocumentProperties()";
  vm.runInContext(`${props}.setProperty(BACKGROUND_AI_COST_PENDING_PREFIX + 'a', JSON.stringify({ yen: 5, evaluation: false, day: '2027-01-01' }))`, context);
  // 記録を読んだ後に、ほかの処理が控えを書く
  vm.runInContext(`updateBackgroundAiLedger_(function (record) {
    ${props}.setProperty(BACKGROUND_AI_COST_PENDING_PREFIX + 'b', JSON.stringify({ yen: 7, evaluation: false, day: '2027-01-01' }));
    return backgroundCostAfter(record, { yen: 0, calls: 0, evaluation: false }, '2027-01-01');
  })`, context);
  assert.ok(vm.runInContext(`${props}.getProperty(BACKGROUND_AI_COST_PENDING_PREFIX + 'b')`, context), '読んでいない控えは消さない');
  assert.strictEqual(bgAiLedger(context).totalYen, 5);
  assert.strictEqual(JSON.parse(JSON.stringify(vm.runInContext('readBackgroundAiLedger_()', context))).totalYen, 12);
  // 保存の後・消す前に止まった: 控え a が残っていても、二度は数えない
  vm.runInContext(`${props}.setProperty(BACKGROUND_AI_COST_PENDING_PREFIX + 'a', JSON.stringify({ yen: 5, evaluation: false, day: '2027-01-01' }))`, context);
  assert.strictEqual(JSON.parse(JSON.stringify(vm.runInContext('readBackgroundAiLedger_()', context))).totalYen, 12);
  // 次に記録を書くとき、数え終えた控えも消す（残り続けない）
  vm.runInContext("updateBackgroundAiLedger_(function (record) { return backgroundCostAfter(record, { yen: 0, calls: 0, evaluation: false }, '2027-01-01'); })", context);
  assert.strictEqual(vm.runInContext(`${props}.getProperty(BACKGROUND_AI_COST_PENDING_PREFIX + 'a')`, context), null);
  assert.strictEqual(bgAiLedger(context).totalYen, 12);
});

test('背景史の AI 下書き: メニューの「背景史」にあり、頒布用に初期化すると記録のシートも配らない', () => {
  const context = backgroundAiContext();
  topMenuItems(context);
  assert.ok(context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'draftBackgroundWithAi'));
  vm.runInContext("workSheetFor_('_bg_ai', " + JSON.stringify(WORK) + ')', context);
  assert.ok(context.__sheets['_bg_ai_' + WORK]);
  vm.runInContext('setupSheets(); removeResumeTriggers_ = function () {};', context);
  context.__alertAnswers.push('YES');
  vm.runInContext('prepareForDistribution()', context);
  assert.ok(!context.__sheets['_bg_ai_' + WORK]);
});

// ---- 背景史の AI の精度を測る（JUL-650）。AI は偽物で、語はすべて架空 ----

const BG_EVAL_OTHER = 'あの架空の作品';
function backgroundEvalContext() {
  const context = backgroundAiContext();
  vm.runInContext(`ensureWorkFolders_ = function () { return { sourceFolderId: 's', pagesFolderId: 'p' }; };
    registerWork_(${JSON.stringify(BG_EVAL_OTHER)}, ''); resetWorkSuffixCache_();`, context);
  const putFor = (work, kind, values) => {
    vm.runInContext('backgroundSheetFor_(' + JSON.stringify(kind) + ', ' + JSON.stringify(work) + ')', context);
    const sheet = vm.runInContext('existingWorkSheet_(' + JSON.stringify(kind) + ', ' + JSON.stringify(work) + ')', context);
    const headers = vm.runInContext('BACKGROUND_SHEET_HEADERS[' + JSON.stringify(kind) + ']', context);
    sheet.rows.splice(0, Infinity, ...values.map((v) => headers.map((h) => (v[h] === undefined ? '' : v[h]))));
  };
  putFor(BG_EVAL_OTHER, '_bg_scenes', [1, 2, 3, 4].map((no) => ({ '全編シーン': no, '主語': '乙', '中カテゴリ': '導入',
    '小カテゴリ': '日常の描写', scene_id: 'X' + no, deleted: false, '作品': BG_EVAL_OTHER })));
  putFor(BG_EVAL_OTHER, '_bg_chains', [{ '連鎖ID': 'x1', '背景史主体': '乙', deleted: false, '作品': BG_EVAL_OTHER }]);
  putFor(BG_EVAL_OTHER, '_bg_links', [{ link_id: 'XL1', '連鎖ID': 'x1', '背景史主体': '乙', 'シーン': 2, '物語内容大': '甲の出来事',
    '物語内容小': '甲の一', '確認済': true, deleted: false, '作品': BG_EVAL_OTHER }]);
  context.__putFor = putFor;
  return context;
}
const bgEvalSaved = (context) => JSON.parse(vm.runInContext('PropertiesService.getDocumentProperties().getProperty(BACKGROUND_AI_EVAL_KEY) || "null"', context));

test('背景史の AI の精度: 当てるシーンの数は、答え合わせの作品すべてで合計する（作品ごとではない）', () => {
  const context = backgroundEvalContext();
  const THIRD = 'ん架空の作品';
  vm.runInContext(`registerWork_(${JSON.stringify(THIRD)}, ''); resetWorkSuffixCache_();`, context);
  context.__putFor(THIRD, '_bg_scenes', [1, 2, 3].map((no) => ({ '全編シーン': no, '主語': '丙', '中カテゴリ': '導入',
    '小カテゴリ': '日常の描写', scene_id: 'Z' + no, deleted: false, '作品': THIRD })));
  context.__putFor(THIRD, '_bg_chains', [{ '連鎖ID': 'z1', '背景史主体': '丙', deleted: false, '作品': THIRD }]);
  context.__putFor(THIRD, '_bg_links', [{ link_id: 'ZL1', '連鎖ID': 'z1', '背景史主体': '丙', 'シーン': 1, '物語内容大': '甲の出来事',
    '物語内容小': '甲の一', '確認済': true, deleted: false, '作品': THIRD }]);
  vm.runInContext('BACKGROUND_AI_EVAL_SCENES = 2;', context);
  context.__alertAnswers.push('YES');
  vm.runInContext('measureBackgroundAiAccuracy()', context);
  const targets = context.__bgCalls.flatMap((call) => call.body.scenes.filter((s) => s.target).map((s) => call.body.work + ':' + s.no));
  assert.strictEqual(targets.length, 2, '合計 2 シーン');
  assert.deepStrictEqual([...new Set(targets.map((t) => t.split(':')[0]))].sort(), [WORK, THIRD].sort(), '答え合わせの作品に分ける');
});

test('背景史の AI の精度: 見本の作品と答え合わせの作品を分けて AI を呼び、シートは変えず、結果を残す', () => {
  const context = backgroundEvalContext();
  const before = JSON.stringify([context.__sheets['_bg_links_' + WORK].rows, context.__sheets['_bg_links_' + BG_EVAL_OTHER].rows]);
  context.__alertAnswers.push('YES');
  vm.runInContext('measureBackgroundAiAccuracy()', context);

  // 名前の順で先の作品（あの架空の作品）が見本、もう 1 つが答え合わせ
  assert.ok(context.__bgCalls.length >= 1);
  context.__bgCalls.forEach((call) => {
    assert.strictEqual(call.body.work, WORK, '当てるのは答え合わせの作品だけ');
    assert.strictEqual(call.body.model, 'gemini-3.5-flash-lite', '見込みに使ったモデルを送る');
    assert.strictEqual(call.body.max_output_tokens, call.body.scenes.filter((s) => s.target).length * 300, '出力の上限を送る');
    assert.ok(call.body.max_input_tokens >= Buffer.byteLength(JSON.stringify(call.body), 'utf8') - 30, '入力の上限を送る');
    assert.ok(call.body.examples.every((e) => e.links.every((l) => l.chain === 'x1')), '見本は見本の作品の行だけ');
  });
  const targets = context.__bgCalls.flatMap((call) => call.body.scenes.filter((s) => s.target).map((s) => s.no));
  assert.deepStrictEqual(targets, [1, 2, 3], '答え合わせでは、人の行のあるシーンも当てる');
  assert.ok(context.__bgCalls.every((call) => !call.body.chains.some((c) => c.id === 'c1')), '当てるシーンにしか無い連鎖は渡さない');
  assert.strictEqual(JSON.stringify([context.__sheets['_bg_links_' + WORK].rows, context.__sheets['_bg_links_' + BG_EVAL_OTHER].rows]), before);
  assert.ok(!context.__sheets['_bg_ai_' + WORK], '精度を測るときは記録も書かない');

  const ledger = bgAiLedger(context);
  assert.ok(ledger.evalYen > 0 && ledger.evalYen === ledger.monthYen, '開発と精度の確認の額として数える');
  const saved = bgEvalSaved(context);
  assert.deepStrictEqual([saved.examples, saved.tests], [[BG_EVAL_OTHER], [WORK]]);
  assert.strictEqual(saved.a.answered, 3);
  assert.match(lastAlert(context), /A（無しの見分けを含む）/);
});

test('背景史の AI の精度: 実績が見込みを超えたら、次の回の前に上限を確かめ直して止め、そこまでの答えで報告する', () => {
  const context = backgroundEvalContext();
  vm.runInContext('BACKGROUND_AI_BATCH_SIZE = 1;', context);
  const fetch = context.UrlFetchApp.fetch;
  context.UrlFetchApp.fetch = (url, params) => {
    const reply = JSON.parse(fetch(url, params).getContentText());
    reply.usage = { cost_usd: 1 };  // 160 円。開発と精度の確認の上限（100 円）を 1 回で超える
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify(reply) };
  };
  context.__alertAnswers.push('YES');
  vm.runInContext('measureBackgroundAiAccuracy()', context);
  assert.strictEqual(context.__bgCalls.length, 1, '2 回目は呼ばない');
  assert.match(lastAlert(context), /開発と精度の確認/);
  assert.strictEqual(bgEvalSaved(context).a.answered, 1, 'そこまでの答えで数える');
});

test('背景史の AI の精度: 背景史のある作品が 2 つ無ければ、測らずに理由を示す', () => {
  const context = backgroundAiContext();
  vm.runInContext('measureBackgroundAiAccuracy()', context);
  assert.strictEqual(context.__bgCalls.length, 0);
  assert.match(lastAlert(context), /2 つ/);
});

test('背景史の AI の精度: 開発と精度の確認の合計の上限を超えるなら、聞かずに止める', () => {
  const context = backgroundEvalContext();
  vm.runInContext("PropertiesService.getScriptProperties().setProperty('BACKGROUND_AI_LIMIT_EVAL_TOTAL', '0')", context);
  vm.runInContext('measureBackgroundAiAccuracy()', context);
  assert.strictEqual(context.__bgCalls.length, 0);
  assert.strictEqual(context.__alerts.length, 1);
  assert.match(context.__alerts[0], /開発と精度の確認/);
});

test('背景史の AI の精度: 「いいえ」なら AI を呼ばない。メニューの「背景史」にある', () => {
  const context = backgroundEvalContext();
  context.__alertAnswers.push('NO');
  vm.runInContext('measureBackgroundAiAccuracy()', context);
  assert.strictEqual(context.__bgCalls.length, 0);
  assert.strictEqual(bgAiLedger(context), null);
  topMenuItems(context);
  assert.ok(context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'measureBackgroundAiAccuracy'));
});

// ---- 背景史を付ける画面（JUL-650 の⑤）。語はすべて架空 ----

function backgroundEditorContext() {
  const context = backgroundCheckContext();
  let n = 0;
  context.Utilities.getUuid = () => 'uuid-' + (n += 1);
  return context;
}
const bgLinkCol = (context, name) => vm.runInContext('BACKGROUND_SHEET_HEADERS._bg_links.indexOf(' + JSON.stringify(name) + ')', context);
const bgLive = (context, kind) => context.__sheets[kind + '_' + WORK].rows.filter((row) => row.some((v) => v !== ''));

test('背景史の画面: 開くと、作業対象の作品の語彙・本編シーン・連鎖・背景史を 1 度で渡す（消した行は渡さない）', () => {
  const context = backgroundEditorContext();
  context.__put('_bg_links', [
    { link_id: 'L1', '連鎖ID': 'c1', '背景史主体': '甲', 'シーン': 1, '物語内容大': '甲の出来事', deleted: false, '作品': WORK },
    { link_id: 'L2', '連鎖ID': 'c1', '背景史主体': '甲', 'シーン': 1, deleted: true, '作品': WORK }]);

  const data = JSON.parse(JSON.stringify(vm.runInContext('getBackgroundEditorData()', context)));

  assert.strictEqual(data.work, WORK);
  assert.deepStrictEqual(data.vocab.elements.content.majors, ['甲の出来事']);
  assert.deepStrictEqual(data.scenes.map((s) => [s.no, s.mid, s.sub]), [[1, '導入', '日常の描写']]);
  assert.deepStrictEqual(data.chains.map((c) => [c.id, c.subject]), [['c1', '甲']]);
  assert.deepStrictEqual(data.links.map((l) => l.link_id), ['L1']);
});

test('背景史の画面: 保存で、新しい背景史と新しい連鎖を足し、今ある行は付けた項目だけを変える', () => {
  const context = backgroundEditorContext();
  const payload = {
    newChains: [{ tempId: 't1', subject: '乙', name: '新しい連鎖' }],
    edits: [
      { link_id: '', chainId: 't1', scene: 1, elements: { content: { majors: ['甲の出来事'], minors: ['甲の一'] },
        method: { majors: [], minors: [] }, function: { majors: ['丁の働き'], minors: [] }, acceptance: { majors: [], minors: [] } } },
      { link_id: 'L1', chainId: 'c1', scene: 1, elements: { content: { majors: ['甲の出来事'], minors: [] },
        method: { majors: [], minors: [] }, function: { majors: [], minors: [] }, acceptance: { majors: [], minors: [] } } }]
  };

  const result = vm.runInContext('saveBackgroundEdits(' + JSON.stringify(WORK) + ', ' + JSON.stringify(payload) + ')', context);

  assert.deepStrictEqual(JSON.parse(JSON.stringify(result)), { updated: 1, added: 1, chains: 1 });
  const links = bgLive(context, '_bg_links');
  assert.strictEqual(links.length, 2);
  assert.strictEqual(links[0][bgLinkCol(context, '物語内容小')], '', '今ある行の小は外した');
  assert.strictEqual(links[1][bgLinkCol(context, 'link_id')], 'manual-uuid-2');
  assert.strictEqual(links[1][bgLinkCol(context, '連鎖ID')], 'manual-uuid-1');
  assert.strictEqual(bgLive(context, '_bg_chains').length, 2);
  // 保存した作品は、検査を通る（画面から 1 件付けて、検査を通ることの確かめ）
  vm.runInContext('checkBackground()', context);
  const issues = bgLive(context, '_bg_check').filter((row) => row[1] === 'manual-uuid-2');
  assert.deepStrictEqual(issues, []);
});

test('背景史の画面: 誤りがあれば何も書かず、理由を返す。開いたときと作品が違えば書かない', () => {
  const context = backgroundEditorContext();
  const before = JSON.stringify(context.__sheets['_bg_links_' + WORK].rows);
  const bad = { newChains: [], edits: [{ link_id: '', chainId: 'c1', scene: 1, elements: { content: { majors: ['誤字の大'], minors: [] },
    method: { majors: [], minors: [] }, function: { majors: [], minors: [] }, acceptance: { majors: [], minors: [] } } }] };
  assert.throws(() => vm.runInContext('saveBackgroundEdits(' + JSON.stringify(WORK) + ', ' + JSON.stringify(bad) + ')', context), /語彙に無い/);
  assert.throws(() => vm.runInContext("saveBackgroundEdits('別の作品', " + JSON.stringify({ edits: [], newChains: [] }) + ')', context), /開き直/);
  assert.strictEqual(JSON.stringify(context.__sheets['_bg_links_' + WORK].rows), before);
});

test('背景史の画面: メニューの「背景史」にある。開くと画面を出す', () => {
  const context = backgroundEditorContext();
  topMenuItems(context);
  assert.ok(context.__allMenus.find((m) => m.title === '背景史').items.some((i) => i.handler === 'openBackgroundEditor'));
  vm.runInContext('openBackgroundEditor()', context);
  assert.ok(context.__dialogs.some((d) => /背景史/.test(d.title)), JSON.stringify(context.__dialogs.map((d) => d.title)));
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log('  ✓ ' + name);
  } catch (error) {
    failed += 1;
    console.error('  ✗ ' + name);
    console.error('    ' + error.message);
  }
}
console.log(failed === 0
  ? `\n${tests.length} tests passed`
  : `\n${failed}/${tests.length} tests FAILED`);
process.exit(failed === 0 ? 0 : 1);
