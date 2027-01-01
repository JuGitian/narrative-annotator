/**
 * panels シートの整理（空行の除去と並べ替え）。
 *
 * 検出はシートの末尾に追記する。取り込み済みのアノテーションを保てる
 * 反面、空行を挟んだままデータが下へ伸びることがある。分析は上から順に
 * 読む作業なので、読む順に詰め直せるようにする。
 *
 * 行の識別は `panel_id` なので、並べ替えてもアノテーションとの対応は
 * 崩れない（行番号では識別しない。CLAUDE.md）。
 */

/**
 * panels シートのデータ行を、渡した順に書き直す。
 *
 * 1行ずつ消すのは遅いので、整えた内容で上から書き直し、余った行を
 * まとめて削除する。固定行の下に1行は残す必要がある。
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet panels シート
 * @param {Array<{values: Array<*>}>} ordered 並べ替え済みの行
 * @private
 */
function rewritePanelRows_(sheet, ordered) {
  var lastRow = sheet.getLastRow();

  if (ordered.length > 0) {
    sheet
      .getRange(2, 1, ordered.length, PANELS_COLUMN_COUNT)
      .setValues(ordered.map(function (row) { return row.values; }));
    // 付けると値が false になるので、書いた値（確認済）を保って付ける
    insertCheckboxesKeepingValues_(sheet.getRange(2, PANELS_COL.CHECKED, ordered.length, 1));
  }

  // 余った行を削除する。1行も残らない状態は作れないので、最後の1行は
  // 内容を消すだけにする
  var surplusStart = ordered.length + 2;
  if (surplusStart > lastRow) return;

  if (surplusStart === 2) {
    sheet.getRange(2, 1, 1, PANELS_COLUMN_COUNT).clearContent();
    if (lastRow > 2) sheet.deleteRows(3, lastRow - 2);
    return;
  }
  sheet.deleteRows(surplusStart, lastRow - surplusStart + 1);
}

/**
 * 指定の作品・巻に属する行を panels / pages / chapters から消す。
 * chapters は、確認済の行が1つでもあればその巻の分を残す。
 *
 * 検出をやり直すときに、古い結果を残さないために使う。行は物理削除する
 * （論理削除は「そのコマは無い」を表す印で、取り込み自体のやり直しには
 * 使えない）。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @param {{keepChapters: boolean}=} options keepChapters なら話構成は消さない（読み直した話構成で置き換えるとき）
 * @return {{panels: number, pages: number, chapters: number}} 消した行数
 * @private
 */
function removeVolumeRows_(work, volume, options) {
  var removed = { panels: 0, pages: 0, chapters: 0 };
  // 分析者が確認済にした話構成は、コマを検出し直しても残す（取り込み直しでそのまま使う）
  var keepChapters = Boolean(options && options.keepChapters) || hasCheckedChapters_(work, volume);
  // 話構成・ページ・コマの順に消す。途中で失敗しても、分析の値を持つコマの行が最後まで残る
  [
    {
      key: 'chapters', width: CHAPTERS_HEADERS.length,
      workColumn: CHAPTERS_COL.WORK, volumeColumn: CHAPTERS_COL.VOLUME
    },
    {
      key: 'pages', width: PAGES_COLUMN_COUNT,
      workColumn: PAGES_COL.WORK, volumeColumn: PAGES_COL.VOLUME
    },
    {
      key: 'panels', width: PANELS_COLUMN_COUNT,
      workColumn: PANELS_COL.WORK, volumeColumn: PANELS_COL.VOLUME
    }
  ].forEach(function (target) {
    if (target.key === 'chapters' && keepChapters) return;
    var sheet = existingWorkSheet_(target.key, work);
    if (!sheet || sheet.getLastRow() < 2) return;

    var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, target.width).getValues();
    var keep = values.filter(function (row) {
      return !(sameWork(row[target.workColumn - 1], work) &&
        sameVolume(row[target.volumeColumn - 1], volume));
    });
    removed[target.key] = values.length - keep.length;
    if (removed[target.key] === 0) return;

    if (keep.length > 0) {
      sheet.getRange(2, 1, keep.length, target.width).setValues(keep);
    }
    var surplusStart = keep.length + 2;
    var lastRow = sheet.getLastRow();
    if (surplusStart > lastRow) return;
    if (surplusStart === 2) {
      sheet.getRange(2, 1, 1, target.width).clearContent();
      if (lastRow > 2) sheet.deleteRows(3, lastRow - 2);
      return;
    }
    sheet.deleteRows(surplusStart, lastRow - surplusStart + 1);
  });
  return removed;
}

/**
 * 指定の作品・巻のコマ番号をページ順で振り直す。
 *
 * 検出の取り込みが前後に分かれると、コマ番号が取り込み順になる。
 * 巻の検出が終わった時点で呼び、ページ順の通し番号に揃える。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @return {number} 番号を振ったコマ数
 */
function renumberVolumeKoma(work, volume) {
  var sheet = existingWorkSheet_('panels', work);
  if (!sheet || sheet.getLastRow() < 2) return 0;

  var lastRow = sheet.getLastRow();
  var values = sheet.getRange(2, 1, lastRow - 1, PANELS_COLUMN_COUNT).getValues();
  var rows = values.map(function (row) {
    return {
      work: String(row[PANELS_COL.WORK - 1] || ''),
      volume: String(row[PANELS_COL.VOLUME - 1] || ''),
      page: Number(row[PANELS_COL.PAGE - 1]) || 0,
      order: Number(row[PANELS_COL.ORDER - 1]) || 0,
      deleted: row[PANELS_COL.DELETED - 1] === true,
      // 対象外の行は番号を変えないよう、元の値を持っておく
      inScope: sameWork(row[PANELS_COL.WORK - 1], work) &&
        sameVolume(row[PANELS_COL.VOLUME - 1], volume) &&
        String(row[PANELS_COL.PANEL_ID - 1] || '') !== '',
      koma: row[PANELS_COL.KOMA - 1]
    };
  });

  var numbers = assignKomaNumbers(rows.map(function (row) {
    // 対象外は削除扱いにして採番から外す
    return row.inScope ? row : { work: '', volume: '', deleted: true };
  }));

  var column = rows.map(function (row, index) {
    return [row.inScope ? numbers[index] : row.koma];
  });
  sheet.getRange(2, PANELS_COL.KOMA, column.length, 1).setValues(column);
  clearViewerCache();

  return column.filter(function (cell) { return cell[0] !== ''; }).length;
}
