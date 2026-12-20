/**
 * 登場人物の名簿を育てるための純粋関数。
 *
 * `_characters` シートを人手で用意しなくても分析できるよう、AI が作中
 * から読み取った人物名をそのまま名簿にする。名簿は次のチャンクへ渡って
 * 表記の基準になるため、重複や「不明」を混ぜないことが重要になる。
 *
 * ここはシートに触れない純粋関数だけを置く（テストのため。CLAUDE.md）。
 */

/**
 * 名簿にまだ無い人物名を、出現順で重複なく返す。
 *
 * @param {string[]} existing 既に名簿にある名前
 * @param {string[]} incoming AI が読み取った名前
 * @return {string[]} 追記すべき名前
 */
function newCharacterNames(existing, incoming) {
  var known = {};
  (existing || []).forEach(function (name) {
    known[String(name || '').trim()] = true;
  });

  var added = [];
  (incoming || []).forEach(function (raw) {
    var name = String(raw || '').trim();
    // 「不明」は人物名ではないので名簿に入れない（入れると次のチャンクへ
    // 「既知の人物」として渡ってしまい、不明が増える）
    if (!name || name === '不明' || known[name]) return;
    known[name] = true;
    added.push(name);
  });
  return added;
}
