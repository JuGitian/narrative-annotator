/**
 * シーン値の伝播。
 *
 * シーン単位の項目（主語・中カテゴリ・小カテゴリ・目的語）は、
 * 同一シーンの全行に同じ値を複製する（CLAUDE.md / データモデル §1.1）。
 * 入力は任意の1行に対して行い、メニュー「シーン値を伝播」で展開する。
 *
 * computeScenePropagation / computeKomaNumbers は純粋関数として切り出し、
 * gas/tests/run_tests.js（Node）でテストする。
 */

// シーン単位の項目。同一シーンの全行に同じ値を複製する
var SCENE_FIELDS = [
  'subject', 'midCat', 'subCat', 'object',
  'synopsis', 'sceneChars', 'sceneEmotion'
];

// F〜I列に連続して並ぶ分（主語・中カテゴリ・小カテゴリ・目的語）。
// あらすじ（K列）以降は備考（J列）を挟むので別に書き戻す
var SCENE_CONTIGUOUS_FIELDS = ['subject', 'midCat', 'subCat', 'object'];

/**
 * シーン単位項目の伝播結果を計算する（純粋関数）。
 *
 * 各シーンについて「最初に現れた非空値」を採用し、同一シーンの全行へ
 * 複製する。同一シーン内に異なる非空値があれば競合として報告する
 * （先勝ちで揃える）。シーンが空の行は対象外。
 *
 * @param {Array<{scene: (string|number), subject: string, midCat: string,
 *     subCat: string, object: string}>} rows 行順の配列
 * @return {{values: Array<Object>, conflicts: Array<{scene: *, field: string}>}}
 *     伝播後の4項目の配列（入力と同じ長さ・同じ順）と競合一覧
 */
function computeScenePropagation(rows) {
  // シーンキー → {field: 採用値}
  var adopted = {};
  var conflicts = [];

  rows.forEach(function (row) {
    var key = sceneKey_(row.scene);
    if (key === null) return;
    if (!adopted[key]) adopted[key] = {};

    SCENE_FIELDS.forEach(function (field) {
      var value = String(row[field] == null ? '' : row[field]).trim();
      if (value === '') return;
      if (adopted[key][field] === undefined) {
        adopted[key][field] = value;
      } else if (adopted[key][field] !== value) {
        conflicts.push({ scene: row.scene, field: field });
      }
    });
  });

  var values = rows.map(function (row) {
    var key = sceneKey_(row.scene);
    var result = {};
    SCENE_FIELDS.forEach(function (field) {
      var original = String(row[field] == null ? '' : row[field]).trim();
      if (key !== null && adopted[key] && adopted[key][field] !== undefined) {
        result[field] = adopted[key][field];
      } else {
        result[field] = original;
      }
    });
    return result;
  });

  return { values: values, conflicts: conflicts };
}

/**
 * シーン値を比較用キーに正規化する。空なら null。
 * "2"（文字列）と 2（数値）は同一視する。
 * @param {*} scene シーン列の値
 * @return {string|null} 正規化キー
 * @private
 */
function sceneKey_(scene) {
  var text = String(scene == null ? '' : scene).trim();
  return text === '' ? null : text;
}

/**
 * コマ番号を再採番する（純粋関数）。
 *
 * ページ→ページ内読み順（order）の昇順に 1 始まりの連番を振り、
 * 入力と同じ行順で返す。**採番の範囲は巻全体**で、話をまたいでも
 * 通し番号が続く（巻の中でコマ番号が一意になる）。
 *
 * @param {Array<{page: number, order: number}>} rows 同一巻の非削除行
 * @return {number[]} 各行に対応するコマ番号
 */
function computeKomaNumbers(rows) {
  var indices = rows.map(function (_, i) { return i; });
  indices.sort(function (a, b) {
    return (rows[a].page - rows[b].page) || (rows[a].order - rows[b].order);
  });
  var numbers = new Array(rows.length);
  indices.forEach(function (rowIndex, position) {
    numbers[rowIndex] = position + 1;
  });
  return numbers;
}

/**
 * シーン番号を話ごとに1から振り直す（純粋関数）。
 *
 * コマ番号が巻全体で一意なのに対し、シーン番号は話ごとの連番にする。
 * 元の番号に隙間があっても、出現順に詰めて振り直す。
 *
 * @param {Array<{title: string, scene: (string|number)}>} rows 行順の配列
 * @return {Array<number|string>} 各行の新しいシーン番号。
 *     シーン未設定の行は空文字のまま。
 */
function renumberScenesPerChapter(rows) {
  // 話キー → （元のシーン値 → 新しい番号）
  var mapping = {};
  var nextNumber = {};

  rows.forEach(function (row) {
    var scene = sceneKey_(row.scene);
    if (scene === null) return;

    var title = String(row.title == null ? '' : row.title);
    if (!mapping[title]) {
      mapping[title] = {};
      nextNumber[title] = 1;
    }
    if (mapping[title][scene] === undefined) {
      mapping[title][scene] = nextNumber[title]++;
    }
  });

  return rows.map(function (row) {
    var scene = sceneKey_(row.scene);
    if (scene === null) return '';
    return mapping[String(row.title == null ? '' : row.title)][scene];
  });
}

/**
 * メニュー「シーン値を伝播」。
 * panels シート全体を対象に、シーン単位項目を同一シーンの全行へ複製する。
 */
function propagateSceneValues() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  var sheet = panelsSheetFor_(null);
  if (!sheet || sheet.getLastRow() < 2) {
    ui.alert('伝播対象の行がありません');
    return;
  }

  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();

  var rows = data.map(function (row) {
    return {
      scene: row[PANELS_COL.SCENE - 1],
      subject: row[PANELS_COL.SUBJECT - 1],
      midCat: row[PANELS_COL.MID_CAT - 1],
      subCat: row[PANELS_COL.SUB_CAT - 1],
      object: row[PANELS_COL.OBJECT - 1],
      synopsis: row[PANELS_COL.SYNOPSIS - 1],
      sceneChars: row[PANELS_COL.SCENE_CHARS - 1],
      sceneEmotion: row[PANELS_COL.SCENE_EMOTION - 1]
    };
  });

  var result = computeScenePropagation(rows);

  // 主語〜目的語（F〜I列）は連続しているため一括で書き戻す
  var output = result.values.map(function (value) {
    return [value.subject, value.midCat, value.subCat, value.object];
  });
  sheet
    .getRange(2, PANELS_COL.SUBJECT, output.length, SCENE_CONTIGUOUS_FIELDS.length)
    .setValues(output);

  // あらすじ（K列）・シーンの登場人物（L列）・シーンの感情（N列）は
  // 備考（J列）を挟んで離れているので個別に書く
  [
    { column: PANELS_COL.SYNOPSIS, field: 'synopsis' },
    { column: PANELS_COL.SCENE_CHARS, field: 'sceneChars' },
    { column: PANELS_COL.SCENE_EMOTION, field: 'sceneEmotion' }
  ].forEach(function (target) {
    sheet.getRange(2, target.column, output.length, 1).setValues(
      result.values.map(function (value) { return [value[target.field]]; })
    );
  });

  var message = '伝播が完了しました。';
  if (result.conflicts.length > 0) {
    var described = result.conflicts.slice(0, 5).map(function (conflict) {
      return 'シーン' + conflict.scene + 'の' + fieldLabel_(conflict.field);
    });
    message += '\n\n注意: 同一シーン内で値の競合が ' + result.conflicts.length +
      ' 件あり、先に入力されていた値で揃えました。\n' + described.join(' / ');
  }
  ui.alert('シーン値を伝播', message, ui.ButtonSet.OK);
}

/**
 * フィールド名の表示ラベル。
 * @param {string} field SCENE_FIELDS の要素
 * @return {string} 日本語ラベル
 * @private
 */
function fieldLabel_(field) {
  var labels = {
    subject: '主語',
    midCat: '中カテゴリ',
    subCat: '小カテゴリ',
    object: '目的語'
  };
  return labels[field] || field;
}
