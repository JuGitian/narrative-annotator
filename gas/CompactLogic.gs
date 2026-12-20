/**
 * panels シートの行を整理する純粋関数。
 *
 * 検出はシートの末尾に追記する。この方式は取り込み済みのアノテーションを
 * 保てる一方で、空行を挟んだままデータが下へ伸びていくことがある。
 * 初期セットアップが全行にチェックボックスを入れると、その値（FALSE）が
 * 内容として数えられて `getLastRow()` が膨らみ、検出がその下から始まる
 * ためである。
 *
 * 分析は上から順に読む作業なので、空行を落として読む順に並べ替える。
 * 行の識別は `panel_id`（行番号では識別しない。CLAUDE.md）なので、
 * 並べ替えてもアノテーションとの対応は崩れない。
 *
 * シートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

// 作品と巻を1つの鍵にまとめるときの区切り
var KOMA_GROUP_SEPARATOR = '\u0000';

/**
 * 巻数を並べ替え用の数値にする。
 *
 * 文字列のままだと「10巻」が「2巻」より前に来る。先頭に現れる数字を
 * 使い、数字が無ければ 0 を返して文字列側の比較に委ねる。
 *
 * @param {string} volume 巻数
 * @return {number} 並べ替えに使う数値
 */
function volumeSortKey(volume) {
  var match = String(volume || '').match(/\d+/);
  return match ? Number(match[0]) : 0;
}

/**
 * 空行を落とし、読む順に並べ替える。
 *
 * 論理削除された行は残す（削除の履歴を消さない。CLAUDE.md）。
 *
 * @param {Array<{panelId: string, work: string, volume: string,
 *     page: number, koma: number}>} rows panels の行
 * @return {Array<Object>} 整理した行
 */
function compactPanelRows(rows) {
  var kept = (rows || []).filter(function (row) {
    return String(row.panelId || '') !== '';
  });

  // 安定した並びにするため、元の位置を最後の比較材料にする
  var indexed = kept.map(function (row, index) {
    return { row: row, index: index };
  });

  indexed.sort(function (a, b) {
    var work = String(a.row.work || '').localeCompare(String(b.row.work || ''));
    if (work !== 0) return work;

    var volume = volumeSortKey(a.row.volume) - volumeSortKey(b.row.volume);
    if (volume !== 0) return volume;
    var volumeText = String(a.row.volume || '')
      .localeCompare(String(b.row.volume || ''));
    if (volumeText !== 0) return volumeText;

    var page = (Number(a.row.page) || 0) - (Number(b.row.page) || 0);
    if (page !== 0) return page;

    var koma = (Number(a.row.koma) || 0) - (Number(b.row.koma) || 0);
    if (koma !== 0) return koma;

    return a.index - b.index;
  });

  return indexed.map(function (entry) { return entry.row; });
}

/**
 * 巻ごとにコマ番号をページ順で振り直す。
 *
 * 検出は「既存の最大値＋1」で採番するため、取り込みが前後に分かれると
 * 番号が取り込み順になる（先に p.70 以降を取り込むと 1〜、あとから入った
 * p.4 以降が 637〜 になる）。コマ番号は巻の中でページ順の通し番号である
 * 必要があるので、並べ直したうえで振り直す。
 *
 * 論理削除された行には番号を振らない（振ると生きているコマの通し番号に
 * 穴が開く）。
 *
 * @param {Array<{work: string, volume: string, page: number, order: number,
 *     deleted: boolean}>} rows panels の行
 * @return {Array<number|string>} 各行に対応するコマ番号（削除行は空文字）
 */
function assignKomaNumbers(rows) {
  var list = rows || [];
  var groups = {};

  list.forEach(function (row, index) {
    if (row.deleted === true) return;
    var key = String(row.work || '') + KOMA_GROUP_SEPARATOR +
      String(row.volume || '');
    if (!groups[key]) groups[key] = [];
    groups[key].push(index);
  });

  var numbers = list.map(function (row) {
    return row.deleted === true ? '' : 0;
  });

  Object.keys(groups).forEach(function (key) {
    var indices = groups[key];
    indices.sort(function (a, b) {
      var page = (Number(list[a].page) || 0) - (Number(list[b].page) || 0);
      if (page !== 0) return page;
      var order = (Number(list[a].order) || 0) - (Number(list[b].order) || 0);
      if (order !== 0) return order;
      return a - b;
    });
    indices.forEach(function (rowIndex, position) {
      numbers[rowIndex] = position + 1;
    });
  });

  return numbers;
}
