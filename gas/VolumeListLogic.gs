/**
 * 分析対象の識別（作品・巻・ページ）と、複数巻の入力解析。
 *
 * 1行に1巻ずつ、Drive の URL（またはファイル ID）を貼り付ける。
 * 行頭に「5巻,」のように巻数を書けばそれを使い、省略した場合は
 * 行の位置から「1巻」「2巻」…と自動で振る。
 *
 * シートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

// 巻数として扱う文字列の上限。これより長い、または URL の一部に見える
// ものは巻数ではなく PDF の指定とみなす
var VOLUME_LABEL_MAX_LENGTH = 20;

/**
 * 複数巻の入力テキストを解析する。
 *
 * @param {string} text 1行1巻の入力。`巻数,URL` / `巻数<TAB>URL` / `URL`
 * @return {Array<{volume: string, source: string}>} 巻ごとの指定。
 *     空行は飛ばし、飛ばした行は採番に数えない
 */
function parseVolumeList(text) {
  var lines = String(text || '').split(/\r?\n/);
  var entries = [];

  lines.forEach(function (rawLine) {
    var line = rawLine.trim();
    if (!line) return;

    var position = entries.length + 1;
    var split = splitVolumeLine_(line);
    entries.push({
      volume: split.volume || position + '巻',
      source: split.source
    });
  });

  return entries;
}

/**
 * 1行を「巻数」と「PDF の指定」に分ける。
 *
 * URL にもカンマが含まれうるので、区切りの前が巻数に見えるときだけ
 * 巻数として扱う（`/` や `:` を含む＝URL の一部なら巻数ではない）。
 *
 * @param {string} line 1行分（前後の空白は除去済み）
 * @return {{volume: string, source: string}} 巻数（無ければ空文字）と PDF の指定
 * @private
 */
function splitVolumeLine_(line) {
  var match = line.match(/^([^,\t]*)[,\t]([\s\S]+)$/);
  if (!match) return { volume: '', source: line };

  var head = match[1].trim();
  var rest = match[2].trim();
  var looksLikeVolume = head !== '' &&
    head.length <= VOLUME_LABEL_MAX_LENGTH &&
    head.indexOf('/') < 0 &&
    head.indexOf(':') < 0;

  return looksLikeVolume
    ? { volume: head, source: rest }
    : { volume: '', source: line };
}

/**
 * 巻数が重複している指定を探す。
 *
 * コマ番号は巻の中で一意に振られるため、同じ巻数を2回指定すると
 * 別の巻のコマが同じ番号で混ざってしまう。開始前に弾く。
 *
 * @param {Array<{volume: string}>} entries 巻ごとの指定
 * @return {string[]} 重複していた巻数（重複1件につき1つ）
 */
function duplicateVolumeNames(entries) {
  var seen = {};
  var duplicated = [];
  (entries || []).forEach(function (entry) {
    var volume = String(entry.volume || '').trim();
    if (!volume) return;
    if (seen[volume] === 1) duplicated.push(volume);
    seen[volume] = (seen[volume] || 0) + 1;
  });
  return duplicated;
}

/**
 * 2つの巻を同じものとみなせるか判定する。
 *
 * 巻の列を足す前のデータは巻が空で、`pages` 側だけが空・`panels` 側
 * だけが空のどちらも起こりうる。片方でも空なら「不明」とみなして
 * 受け入れる。片側だけを空扱いにすると、既存データのコマが1つも
 * 表示されなくなる。
 *
 * @param {*} left 片方の巻
 * @param {*} right もう片方の巻
 * @return {boolean} 同じ巻とみなせるか
 */
function sameVolume(left, right) {
  var a = String(left === null || left === undefined ? '' : left);
  var b = String(right === null || right === undefined ? '' : right);
  return a === '' || b === '' || a === b;
}


// Drive のフォルダ名で避ける文字と、名前の長さ上限
var FOLDER_NAME_FORBIDDEN = /[\/\\:*?"<>|]/g;
var FOLDER_NAME_MAX_LENGTH = 100;

/**
 * 2つの作品名を同じものとみなせるか判定する。
 *
 * 作品の列を足す前のデータは作品が空なので、片方でも空なら「不明」と
 * みなして受け入れる（巻と同じ考え方。[[sameVolume]]）。
 *
 * @param {*} left 片方の作品名
 * @param {*} right もう片方の作品名
 * @return {boolean} 同じ作品とみなせるか
 */
function sameWork(left, right) {
  return sameVolume(left, right);
}

/**
 * ページを一意に指す文字列を作る。
 *
 * 1つのスプレッドシートで複数作品を扱い、巻をまたぐとページ番号が
 * 1 から振り直されるため、3つ揃わないとページは特定できない。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @param {number|string} page ページ番号
 * @return {string} 「ブラよろ/1巻/3」の形のキー
 */
function pageKey(work, volume, page) {
  return String(work || '') + '\u0000' + String(volume || '') +
    '\u0000' + Number(page);
}

/**
 * 作品名から Drive のフォルダ名を作る。
 *
 * Drive が嫌う文字を落とし、空白を整え、長さを切り詰める。
 * 実体が残らなければ空文字を返すので、呼び出し側で弾くこと。
 *
 * @param {string} name 作品名
 * @return {string} フォルダ名。作れなければ空文字
 */
function sanitizeFolderName(name) {
  var cleaned = String(name || '')
    .replace(FOLDER_NAME_FORBIDDEN, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, FOLDER_NAME_MAX_LENGTH);
}
