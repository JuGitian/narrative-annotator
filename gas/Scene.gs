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
 * （先勝ちで揃える）。シーンが空の行と、論理削除した行は対象外
 * （古い番号が残っていて、別のシーンに値が混ざるため）。
 *
 * シーン番号は話（章）ごとに 1 から振り直すので、`group`（巻と話）が
 * 違えば同じ番号でも別のシーンとして扱う。group を省くと1つのまとまり。
 *
 * @param {Array<{group: (string|undefined), scene: (string|number), subject: string, midCat: string,
 *     subCat: string, object: string, deleted: (boolean|undefined)}>} rows 行順の配列
 * @return {{values: Array<Object>, conflicts: Array<{scene: *, field: string}>}}
 *     伝播後の4項目の配列（入力と同じ長さ・同じ順）と競合一覧
 */
function computeScenePropagation(rows) {
  // シーンキー → {field: 採用値}
  var adopted = {};
  var conflicts = [];

  rows.forEach(function (row) {
    var key = groupedSceneKey_(row);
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
    var key = groupedSceneKey_(row);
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
 * まとまり（巻と話）とシーン値を組にしたキー。シーンが空か、論理削除した行なら null。
 * @param {{group: (string|undefined), scene: *}} row 行
 * @return {string|null} キー
 * @private
 */
function groupedSceneKey_(row) {
  if (row.deleted) return null;
  var scene = sceneKey_(row.scene);
  if (scene === null) return null;
  return String(row.group == null ? '' : row.group) + '\u0000' + scene;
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
 * 同じ題の話が別の巻にもあるので、`volume` が違えば別の話として数える。
 * 話の境目が変わったときは、変わる前の題を `previousTitle` に渡す。渡さないと、
 * 前の話から移ってきたシーンと元からあるシーンが、番号が同じだけで1つに混ざる。
 * 論理削除した行（`deleted`）は新しい番号を取らない。古い番号が残っていると、
 * 生きているシーンの順番が崩れるため。
 *
 * @param {Array<{title: string, scene: (string|number), volume: (string|undefined),
 *     previousTitle: (string|undefined), deleted: (boolean|undefined),
 *     page: (number|undefined), order: (number|undefined)}>} rows 行順の配列。
 *     ビューワーで描き足したコマは行の末尾に入るので、page と order があればその順
 *     （読む順）で数える。無ければ行の順
 * @return {Array<number|string>} 各行の新しいシーン番号。
 *     シーン未設定の行は空文字のまま。
 */
function renumberScenesPerChapter(rows) {
  var text = function (value) { return String(value == null ? '' : value); };
  var chapterKey = function (row) {
    return text(row.volume) + '\u0000' + text(row.title);
  };
  var sceneInChapter = function (row) {
    var previous = row.previousTitle === undefined ? row.title : row.previousTitle;
    return text(previous) + '\u0000' + sceneKey_(row.scene);
  };

  // 話キー → （元のシーン → 新しい番号）
  var mapping = {};
  var nextNumber = {};

  var inReadingOrder = rows.slice().sort(function (a, b) {
    return ((Number(a.page) || 0) - (Number(b.page) || 0)) ||
      ((Number(a.order) || 0) - (Number(b.order) || 0));
  });
  inReadingOrder.forEach(function (row) {
    if (sceneKey_(row.scene) === null || row.deleted === true) return;

    var chapter = chapterKey(row);
    if (!mapping[chapter]) {
      mapping[chapter] = {};
      nextNumber[chapter] = 1;
    }
    var scene = sceneInChapter(row);
    if (mapping[chapter][scene] === undefined) {
      mapping[chapter][scene] = nextNumber[chapter]++;
    }
  });

  return rows.map(function (row) {
    if (sceneKey_(row.scene) === null) return '';
    var number = (mapping[chapterKey(row)] || {})[sceneInChapter(row)];
    // 削除した行だけに残る番号は、対応する先が無いのでそのままにする
    return number === undefined ? row.scene : number;
  });
}

/**
 * メニュー「シーン値を伝播」。
 * 作業中の作品のコマのシート（小説なら段落のシート）全体を対象に、
 * シーン単位項目を同一シーンの全行へ複製する。
 */
function propagateSceneValues() {
  if (stopIfNotMigrated_()) return;
  var ui = SpreadsheetApp.getUi();
  // 小説の作品なら段落のシート、漫画ならコマのシート。列の名前は同じなので
  // 列の位置の表だけを取り替える
  var work = findWork_(getActiveWork());
  var novel = isNovelWork(work);
  var COL = novel ? PARAGRAPHS_COL : PANELS_COL;
  var width = novel ? PARAGRAPHS_HEADERS.length : PANELS_COLUMN_COUNT;
  var sheet = novel ? paragraphsSheetFor_(work.name) : panelsSheetFor_(null);
  if (!sheet || sheet.getLastRow() < 2) {
    ui.alert('伝播対象の行がありません');
    return;
  }

  // 読んでから列まるごと書くまでの間に、ほかの書き込み（分析・保存）が割り込まないよう、同じロックの中で読んで書く
  var result = withNovelEditLock_(function () {
    var lastRow = sheet.getLastRow();
    var data = sheet.getRange(2, 1, lastRow - 1, width).getValues();

    var rows = data.map(function (row) {
      return {
        // シーン番号は話ごとに振り直すので、巻と話で見分ける
        group: row[COL.VOLUME - 1] + '\t' + row[COL.TITLE - 1],
        scene: row[COL.SCENE - 1],
        deleted: String(row[COL.DELETED - 1]).toUpperCase() === 'TRUE',
        subject: row[COL.SUBJECT - 1],
        midCat: row[COL.MID_CAT - 1],
        subCat: row[COL.SUB_CAT - 1],
        object: row[COL.OBJECT - 1],
        synopsis: row[COL.SYNOPSIS - 1],
        sceneChars: row[COL.SCENE_CHARS - 1],
        sceneEmotion: row[COL.SCENE_EMOTION - 1]
      };
    });

    var result = computeScenePropagation(rows);

    // 主語〜目的語（F〜I列）は連続しているため一括で書き戻す
    var output = result.values.map(function (value) {
      return [value.subject, value.midCat, value.subCat, value.object];
    });
    sheet
      .getRange(2, COL.SUBJECT, output.length, SCENE_CONTIGUOUS_FIELDS.length)
      .setValues(output);

    // あらすじ（K列）・シーンの登場人物（L列）・シーンの感情（N列）は
    // 備考（J列）を挟んで離れているので個別に書く
    [
      { column: COL.SYNOPSIS, field: 'synopsis' },
      { column: COL.SCENE_CHARS, field: 'sceneChars' },
      { column: COL.SCENE_EMOTION, field: 'sceneEmotion' }
    ].forEach(function (target) {
      sheet.getRange(2, target.column, output.length, 1).setValues(
        result.values.map(function (value) { return [value[target.field]]; })
      );
    });
    return result;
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
