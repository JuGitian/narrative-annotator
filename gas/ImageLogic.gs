/**
 * ページ画像のファイル名と重複判定（純粋関数）。
 *
 * 画像の保存は常に新規作成していたため、同じページを取り込み直すたびに
 * 同名のファイルが増えていた。Drive は同名ファイルを許すので気づきにくく、
 * 容量だけが増えていく。
 *
 * 名前は（作品, 巻, ページ）で一意にし、同名が複数あれば1つだけ残す。
 *
 * シートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

/**
 * ページ画像のファイル名を作る。
 *
 * 作品・巻をまたぐとページ番号が重なるため、両方を名前に入れる。
 * フォルダは作品ごとに分かれているが、共有フォルダを1つにまとめる運用も
 * あるので名前だけで一意になるようにする。
 *
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @param {number} pageNumber ページ番号
 * @param {string} mimeType 画像の MIME タイプ
 * @return {string} ファイル名
 */
function pageImageName(work, volume, pageNumber, mimeType) {
  var extension = mimeType === 'image/png' ? 'png' : 'jpg';
  return (work ? String(work) + '_' : '') +
    (volume ? String(volume) + '_' : '') +
    'page_' + ('000' + pageNumber).slice(-3) + '.' + extension;
}

/**
 * 同名のファイルのうち、捨ててよいものの ID を返す。
 *
 * シートが参照しているものを優先して残す。参照が無ければ最後の1つを残す
 * （新しく作られたものが後ろに来るため）。
 *
 * @param {Array<{id: string, name: string}>} files フォルダ内のファイル
 * @param {Object<string, boolean>} keepIds シートが参照しているファイル ID
 * @return {string[]} 捨ててよいファイル ID
 */
function duplicateImageFileIds(files, keepIds) {
  var list = files || [];
  var referenced = keepIds || {};

  var byName = {};
  list.forEach(function (file) {
    var name = String(file.name || '');
    if (!byName[name]) byName[name] = [];
    byName[name].push(file);
  });

  var trash = [];
  Object.keys(byName).forEach(function (name) {
    var group = byName[name];
    if (group.length <= 1) return;

    // 残す1つを決める。参照されているものがあればその最初の1つ
    var keep = null;
    for (var i = 0; i < group.length; i++) {
      if (referenced[group[i].id] === true) { keep = group[i]; break; }
    }
    if (!keep) keep = group[group.length - 1];

    group.forEach(function (file) {
      if (file.id !== keep.id) trash.push(file.id);
    });
  });
  return trash;
}
