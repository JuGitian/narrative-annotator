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

// ---- 別名（_characters の「別名」列） ----

// 別名の区切り。人名の中に出る「・」は区切りにしない
var CHARACTER_ALIAS_SEPARATOR_ = /[、,，\/／]/;

// AI の値のうち、人物名が入る項目。人物名の一覧（「,」区切り）と感情
// （『主体:感情:客体』を「,」で並べ、複数の主体・客体は「&」）も含む
var CHARACTER_NAME_FIELDS_ = ['subject', 'object', 'speaker', 'viewpoint'];
var CHARACTER_LIST_FIELDS_ = ['scene_characters', 'panel_characters', 'paragraph_characters'];
var CHARACTER_EMOTION_FIELDS_ = ['scene_emotions', 'panel_emotions', 'paragraph_emotions'];

/**
 * 名簿の行から、別名 → 名前の表を作る。
 *
 * 語り手の「おじいさん」と回想の「巳之助」のように、同じ人を別の呼び名で
 * 返されると、シーンの登場人物や感情が 2 人に分かれてしまう。分析者が
 * 「別名」に書いた呼び名は、AI の値では本名にそろえる。
 * ほかの人の名前と同じ別名、2 人が同じ別名は、どちらの人か決められないので使わない。
 *
 * @param {Array<Array>} rows 名簿の行（[名前, 別名, ...]）
 * @return {Object<string, string>} 別名 → 名前
 */
function characterAliasMap(rows) {
  var names = {};
  (rows || []).forEach(function (row) {
    var name = String(row[0] || '').trim();
    if (name) names[name] = true;
  });

  var owners = {};
  (rows || []).forEach(function (row) {
    var name = String(row[0] || '').trim();
    if (!name) return;
    String(row[1] || '').split(CHARACTER_ALIAS_SEPARATOR_).forEach(function (raw) {
      var alias = raw.trim();
      if (!alias || names[alias]) return;
      owners[alias] = owners[alias] || {};
      owners[alias][name] = true;
    });
  });

  var map = {};
  Object.keys(owners).forEach(function (alias) {
    var candidates = Object.keys(owners[alias]);
    if (candidates.length === 1) map[alias] = candidates[0];
  });
  return map;
}

/** 名前 1 つを本名にする。一致しなければそのまま。 @private */
function canonicalName_(name, aliases) {
  var text = String(name === null || name === undefined ? '' : name);
  var key = text.trim();
  return Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : text;
}

/** 区切った名前をそれぞれ本名にし、重なりを 1 つにして戻す。 @private */
function canonicalJoined_(text, separator, aliases) {
  var seen = {};
  var parts = [];
  String(text).split(separator).forEach(function (part) {
    var name = canonicalName_(part, aliases);
    var key = name.trim();
    if (key && seen[key]) return;
    seen[key] = true;
    parts.push(name);
  });
  return parts.join(separator);
}

/** 感情 1 件（主体:感情:客体）の主体・客体を本名にする。 @private */
function canonicalEmotion_(text, aliases) {
  var fields = String(text).split(':');
  if (fields.length < 2) return text;
  return fields.map(function (field, index) {
    return index === 1 ? field : canonicalJoined_(field, '&', aliases);
  }).join(':');
}

/**
 * AI の値 1 件の人物名を、別名の表で本名にそろえる。元の値は変えない。
 *
 * 名前の全体が別名と同じときだけ変える（「おじいさんの孫」は変えない）。
 *
 * @param {Object} entry /annotate・/annotate-text の panels・paragraphs の 1 件
 * @param {Object<string, string>} aliases characterAliasMap の結果
 * @return {Object} そろえた値
 */
function canonicalizeAnnotationEntry(entry, aliases) {
  var result = {};
  Object.keys(entry || {}).forEach(function (key) { result[key] = entry[key]; });
  if (!aliases || Object.keys(aliases).length === 0) return result;

  CHARACTER_NAME_FIELDS_.forEach(function (key) {
    if (typeof result[key] === 'string') result[key] = canonicalName_(result[key], aliases);
  });
  CHARACTER_LIST_FIELDS_.forEach(function (key) {
    if (typeof result[key] === 'string' && result[key] !== '') {
      result[key] = canonicalJoined_(result[key], ',', aliases);
    }
  });
  CHARACTER_EMOTION_FIELDS_.forEach(function (key) {
    if (typeof result[key] !== 'string' || result[key] === '') return;
    result[key] = result[key].split(',').map(function (part) {
      return canonicalEmotion_(part, aliases);
    }).join(',');
  });
  return result;
}

/**
 * AI が読み取った人物の一覧を本名にそろえる（名簿に別名を足さないため）。
 * @param {string[]} names AI が読み取った名前
 * @param {Object<string, string>} aliases characterAliasMap の結果
 * @return {string[]} 本名の一覧（出現順・重複なし）
 */
function canonicalCharacterNames(names, aliases) {
  var seen = {};
  var result = [];
  (names || []).forEach(function (raw) {
    var name = canonicalName_(raw, aliases).trim();
    if (!name || seen[name]) return;
    seen[name] = true;
    result.push(name);
  });
  return result;
}
