/**
 * メニュー「評価セット → 正解の入力シートを作る」。
 *
 * 分析者が AI の結果を見ずに正解を付けるための、空欄のシートを作る。
 * 場面（シーン）の一覧だけを並べ、主語〜目的語は空欄、中・小カテゴリは
 * `_categories` の語の選択肢つきにする。作るのは作業対象の作品の
 * `_gold_<作品>` シートで、話ごとに行を足す（docs/EVALUATION.md）。
 *
 * 書き出した CSV は、scripts/check_gold.py と scripts/eval_annotation.py が
 * そのまま読む（panel_ids 列から、コマごとの行に広げる）。
 */
function createGoldEntrySheet() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var work = getActiveWork();
  if (!work) {
    ui.alert('分析対象がありません', '先に「コマ注釈 → 分析対象 → 追加」で作品を登録してください。',
      ui.ButtonSet.OK);
    return;
  }

  var panels = readGoldSourcePanels_(work);
  var titles = goldEntryTitles(panels);
  if (titles.length === 0) {
    ui.alert(
      'シーンの区切りがありません',
      '「' + work + '」には、シーン番号の付いたコマがありません。\n\n' +
      '正解の入力シートは、シーンごとに1行を作ります。先にビューワーの「シーン」で\n' +
      'コマを区切ってから、もう一度実行してください。',
      ui.ButtonSet.OK
    );
    return;
  }

  var response = ui.prompt(
    '正解の入力シートを作る',
    '作品: ' + work + '\n正解を付ける話の番号を入力してください。\n\n' +
    titles.map(function (entry, index) {
      return (index + 1) + '. ' + entry.volume + ' ' + entry.title + '（' + entry.scenes + ' シーン）';
    }).join('\n') +
    '\n\nAI 分析をまだ実行していない話を選ぶと、AI の結果に引きずられずに済みます。',
    ui.ButtonSet.OK_CANCEL
  );
  if (response.getSelectedButton() !== ui.Button.OK) return;
  var chosen = titles[Number(response.getResponseText().trim()) - 1];
  if (!chosen) {
    ui.alert('番号が違います', '一覧の番号（1〜' + titles.length + '）を入力してください。',
      ui.ButtonSet.OK);
    return;
  }

  var result = appendGoldEntryRows_(work, chosen.volume, chosen.title, panels);
  ui.alert('正解の入力シートを作りました', result.message, ui.ButtonSet.OK);
}

/**
 * 作業対象の作品の panels から、正解の入力シートに使う項目だけを読む。
 *
 * AI や人が入力した値（主語〜目的語）は読まない。入力シートに写さないため。
 *
 * @param {string} work 作品名
 * @return {Array<Object>} コマ `{volume, title, scene, page, koma, panelId, deleted, filled}`
 * @private
 */
function readGoldSourcePanels_(work) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, PANELS_COLUMN_COUNT).getValues();
  return values.map(function (row) {
    return {
      volume: String(row[PANELS_COL.VOLUME - 1] || ''),
      title: String(row[PANELS_COL.TITLE - 1] || ''),
      scene: row[PANELS_COL.SCENE - 1],
      page: row[PANELS_COL.PAGE - 1],
      koma: row[PANELS_COL.KOMA - 1],
      panelId: String(row[PANELS_COL.PANEL_ID - 1] || ''),
      deleted: row[PANELS_COL.DELETED - 1],
      // 入力済みかどうかだけを見る（値そのものは使わない）
      filled: String(row[PANELS_COL.MID_CAT - 1] || '') !== ''
    };
  });
}

/**
 * 1つの話の行を `_gold_<作品>` シートに足し、入力欄を整える。
 *
 * 同じ話の行が既にあるときは足さない（分析者の入力を二重にしない）。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻
 * @param {string} title 話のタイトル
 * @param {Array<Object>} panels readGoldSourcePanels_ の結果
 * @return {{added: number, message: string}} 足した行数と、画面に出す文
 * @private
 */
function appendGoldEntryRows_(work, volume, title, panels) {
  var sheet = workSheetFor_('_gold', work);
  var already = goldRowsExist_(sheet, volume, title);
  if (already) {
    return {
      added: 0,
      message: '「' + volume + ' ' + title + '」の行は、シート「' + sheet.getName() +
        '」に既にあります。入力済みの正解を守るため、足していません。'
    };
  }

  var rows = buildGoldEntryRows(panels, work, volume, title);
  var start = Math.max(sheet.getLastRow(), 1) + 1;
  sheet.getRange(start, 1, rows.length, GOLD_HEADERS.length).setValues(rows);
  applyGoldInputRules_(sheet, start, rows.length);

  var filled = panels.some(function (panel) {
    return panel.filled && panel.volume === volume && panel.title === title;
  });
  var message =
    'シート「' + sheet.getName() + '」に「' + volume + ' ' + title + '」の ' +
    rows.length + ' シーンを足しました。\n\n' +
    '1. シーンごとに、主語・中カテゴリ・小カテゴリ・目的語を入れ、確かめた行の「確認済」に\n' +
    '   チェックを入れます（迷った行はチェックせず、備考に理由を書く）。\n' +
    '   コマは「ページ」「コマ」の列の番号で、ビューワーで確かめられます。\n' +
    '2. 終わったら、このシートを開いた状態で「ファイル → ダウンロード → カンマ区切り形式（.csv）」。\n' +
    '3. 書き出した CSV を PMO に渡します（検査と評価は PMO が行います）。';
  if (filled) {
    message += '\n\n※ この話の panels には、AI か人の入力が既にあります。入力シートには写して\n' +
      '  いませんが、見てから付けた正解は一致率が高めに出ます。';
  }
  return { added: rows.length, message: message };
}

/**
 * シートに同じ話（巻・タイトル）の行があるか。
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 正解の入力シート
 * @param {string} volume 巻
 * @param {string} title 話のタイトル
 * @return {boolean} あれば true
 * @private
 */
function goldRowsExist_(sheet, volume, title) {
  if (sheet.getLastRow() < 2) return false;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
  return values.some(function (row) {
    return String(row[0]) === String(volume) && String(row[1]) === String(title);
  });
}

/**
 * 入力欄を整える: 中・小カテゴリは `_categories` の語の選択肢、確認済はチェックボックス。
 *
 * 小カテゴリの選択肢は全ての中カテゴリの語をまとめたもの（スプレッドシートの
 * 入力規則では、行ごとに選択肢を変えられない）。中と小の組み合わせの違いは、
 * 書き出した後に check_gold.py が見つける。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet 正解の入力シート
 * @param {number} start 最初の行
 * @param {number} count 行数
 * @private
 */
function applyGoldInputRules_(sheet, start, count) {
  var column = function (name) { return GOLD_HEADERS.indexOf(name) + 1; };
  var taxonomy = readTaxonomy_();
  var mids = taxonomy.categories.map(function (category) { return category.mid; });
  var subs = [];
  taxonomy.categories.forEach(function (category) {
    category.subs.forEach(function (sub) { if (subs.indexOf(sub) < 0) subs.push(sub); });
  });

  if (mids.length > 0) {
    sheet.getRange(start, column('中カテゴリ'), count, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(mids, true)
        .setAllowInvalid(false).build()
    );
    sheet.getRange(start, column('小カテゴリ'), count, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(subs, true)
        .setAllowInvalid(false).build()
    );
  }
  insertCheckboxesKeepingValues_(sheet.getRange(start, column('確認済'), count, 1));
}
