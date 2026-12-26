/**
 * 小説の段落のシート（paragraphs_<作品名>）の純粋関数。
 *
 * 漫画のコマに当たる単位を「段落」とする（docs/NOVEL_DESIGN.md §2）。
 * 本文の全文はシートに置かず、作品の元データフォルダの JSON に置く。
 * シートには位置を知るための冒頭だけを書く。
 */

var NOVEL_KIND = '小説';
var MANGA_KIND = '漫画';

// 分析者が見る列 → システム専用の列（既定で非表示）→ 作品 → 本文の直し の順。
// 名前は panels とそろえ、評価のスクリプトがそのまま読めるようにする
var PARAGRAPHS_HEADERS = [
  '巻数', 'タイトル', 'シーン', '段落', '種類', '話者', '冒頭',
  '主語', '中カテゴリ', '小カテゴリ', '目的語', '備考', 'あらすじ',
  'シーンの登場人物', '段落の登場人物', 'シーンの感情', '段落の感情',
  '視点', '回想', '確認済',
  'paragraph_id', 'deleted', '作品', '本文の直し'
];

var PARAGRAPHS_COL = {
  VOLUME: 1, TITLE: 2, SCENE: 3, PARAGRAPH: 4, KIND: 5, SPEAKER: 6, OPENING: 7,
  SUBJECT: 8, MID_CAT: 9, SUB_CAT: 10, OBJECT: 11, NOTE: 12, SYNOPSIS: 13,
  SCENE_CHARS: 14, PARAGRAPH_CHARS: 15, SCENE_EMOTION: 16, PARAGRAPH_EMOTION: 17,
  VIEWPOINT: 18, FLASHBACK: 19, CHECKED: 20,
  PARAGRAPH_ID: 21, DELETED: 22, WORK: 23, TEXT_EDIT: 24
};

// paragraph_id と deleted は分析者が触らないので隠す（作品と本文の直しの列は見せる）
var PARAGRAPHS_HIDDEN_START_COLUMN = 21;
var PARAGRAPHS_HIDDEN_COLUMN_COUNT = 2;

// シートに置く本文の冒頭の字数（位置を知るためだけ）
var PARAGRAPH_OPENING_CHARS = 40;

// 1回の分析で送る字数の目安（API の DEFAULT_CHUNK_CHARS と同じ）
var TEXT_CHUNK_CHARS = 6000;

/**
 * 小説の作品かを返す。種別が空の作品は漫画とみなす（今の作品はすべて漫画）。
 * @param {?{kind: string}} work works の1件
 * @return {boolean} 小説なら true
 */
function isNovelWork(work) {
  return Boolean(work) && String(work.kind || '').trim() === NOVEL_KIND;
}

/** 別の巻と重なった段落の ID に付ける印。ID は「<元の ID>~<巻>」になる。 */
var NOVEL_VOLUME_ID_MARK = '~';

/**
 * 同じ作品の別の巻に同じ ID の段落があれば、その段落の ID に巻を付ける。
 *
 * ID は本文から作るので、別の巻に同じ文（「はい」など）があると重なる。重なったままだと、
 * 後の巻の段落の行が作られない。先に取り込んだ巻の ID は変えず、後の巻の側だけを変える。
 * 同じシートの状態からは毎回同じ ID になるので、取り込み直しても行は増えない。
 *
 * @param {Object} doc /novel/ingest の応答（書き換えない）
 * @param {string} volume 取り込む巻
 * @param {Object<string, boolean>} otherVolumeIds 別の巻の段落の ID
 * @return {Object} ID を直した doc
 */
function scopeNovelParagraphIds(doc, volume, otherVolumeIds) {
  var copy = JSON.parse(JSON.stringify(doc));
  (copy.chapters || []).forEach(function (chapter) {
    (chapter.paragraphs || []).forEach(function (paragraph) {
      if (otherVolumeIds[paragraph.paragraph_id]) {
        paragraph.paragraph_id = paragraph.paragraph_id + NOVEL_VOLUME_ID_MARK + volume;
      }
    });
  });
  return copy;
}

/**
 * 取り込みの結果から、シートに足す段落の行を作る。
 *
 * もうシートにある段落（同じ paragraph_id）は足さない。取り込み直しても
 * 分析の結果が残る。
 *
 * @param {{title: string, chapters: Array<Object>}} doc /novel/ingest の応答
 * @param {{work: string, volume: string, existingIds: Object<string, boolean>}} options
 * @return {Array<Array>} 行（PARAGRAPHS_HEADERS の並び）
 */
function buildParagraphRows(doc, options) {
  var rows = [];
  (doc.chapters || []).forEach(function (chapter) {
    var title = chapter.title || doc.title || '';
    (chapter.paragraphs || []).forEach(function (paragraph) {
      if (options.existingIds[paragraph.paragraph_id]) return;
      var row = new Array(PARAGRAPHS_HEADERS.length).fill('');
      row[PARAGRAPHS_COL.VOLUME - 1] = options.volume;
      row[PARAGRAPHS_COL.TITLE - 1] = title;
      row[PARAGRAPHS_COL.PARAGRAPH - 1] = paragraph.number;
      row[PARAGRAPHS_COL.KIND - 1] = paragraph.kind || '';
      row[PARAGRAPHS_COL.OPENING - 1] =
        String(paragraph.text || '').slice(0, PARAGRAPH_OPENING_CHARS);
      row[PARAGRAPHS_COL.FLASHBACK - 1] = false;
      row[PARAGRAPHS_COL.CHECKED - 1] = false;
      row[PARAGRAPHS_COL.PARAGRAPH_ID - 1] = paragraph.paragraph_id;
      row[PARAGRAPHS_COL.DELETED - 1] = false;
      row[PARAGRAPHS_COL.WORK - 1] = options.work;
      rows.push(row);
    });
  });
  return rows;
}

/**
 * 次に分析へ送る段落のまとまりを選ぶ。
 *
 * 進み具合はシートのシーン番号から読み直すので、途中で止まっても
 * もう一度実行すれば続きから進む（進捗を別に覚えない）。
 * シーン番号と直前の流れは章ごとに引き継ぎ、章が変われば 1 から振る。
 *
 * @param {Array<{volume: string, chapters: Array<{title: string,
 *     paragraphs: Array<Object>}>}>} volumes 取り込んだ本文（巻の順）
 * @param {Object<string, {scene: *, summary: string, mid: string, sub: string,
 *     deleted: boolean}>} state シートの段落の状態（paragraph_id ごと）
 * @param {number} maxChars 1回に送る字数の目安
 * @return {?{volume: string, title: string, paragraphs: Array<Object>,
 *     startScene: number, context: string}} 送るもの。すべて済めば null
 */
function nextTextChunk(volumes, state, maxChars) {
  for (var v = 0; v < volumes.length; v++) {
    var chapters = volumes[v].chapters || [];
    for (var c = 0; c < chapters.length; c++) {
      var chunk = nextChunkInChapter_(chapters[c], state, maxChars);
      if (!chunk) continue;
      chunk.volume = volumes[v].volume;
      chunk.title = chapters[c].title;
      return chunk;
    }
  }
  return null;
}

/**
 * 1つの章の中で、次に送る段落を選ぶ。
 * @private
 */
function nextChunkInChapter_(chapter, state, maxChars) {
  var paragraphs = (chapter.paragraphs || []).filter(function (paragraph) {
    var entry = state[paragraph.paragraph_id];
    return entry && !entry.deleted;
  });
  var isDone = function (paragraph) {
    var scene = state[paragraph.paragraph_id].scene;
    return scene !== '' && scene !== null && scene !== undefined;
  };

  var start = -1;
  for (var i = 0; i < paragraphs.length; i++) {
    if (!isDone(paragraphs[i])) { start = i; break; }
  }
  if (start < 0) return null;

  var picked = [];
  var size = 0;
  for (var j = start; j < paragraphs.length && !isDone(paragraphs[j]); j++) {
    var length = String(paragraphs[j].text || '').length;
    if (picked.length > 0 && size + length > maxChars) break;
    picked.push(paragraphs[j]);
    size += length;
  }

  // 済んだ段落から、シーンの順に あらすじ（中/小）を集める
  var scenes = [];
  var seen = {};
  paragraphs.slice(0, start).forEach(function (paragraph) {
    var entry = state[paragraph.paragraph_id];
    if (!isDone(paragraph) || seen[entry.scene]) return;
    seen[entry.scene] = true;
    scenes.push(entry);
  });
  var maxScene = scenes.reduce(function (max, entry) {
    return Math.max(max, Number(entry.scene) || 0);
  }, 0);

  return {
    paragraphs: picked,
    startScene: maxScene + 1,
    context: scenes.slice(-3).map(function (entry) {
      return 'S' + entry.scene + ': ' + (entry.summary || '') +
        '（' + (entry.mid || '') + '/' + (entry.sub || '') + '）';
    }).join('\n')
  };
}

// 結果の項目 → 段落の列。人が入力済みの値は上書きしない
var TEXT_RESULT_FIELDS_ = [
  ['subject', 'SUBJECT'], ['mid_category', 'MID_CAT'], ['sub_category', 'SUB_CAT'],
  ['object', 'OBJECT'], ['summary', 'SYNOPSIS'],
  ['scene_characters', 'SCENE_CHARS'], ['paragraph_characters', 'PARAGRAPH_CHARS'],
  ['scene_emotions', 'SCENE_EMOTION'], ['paragraph_emotions', 'PARAGRAPH_EMOTION'],
  ['viewpoint', 'VIEWPOINT'], ['speaker', 'SPEAKER']
];

/**
 * /annotate-text の結果を段落の行へ書く。
 *
 * 照合は paragraph_id で行う（行の位置では識別しない）。シーン番号は
 * 振り直すので常に書き、ほかは空欄だけを埋める。備考には書かない。
 *
 * @param {Array<Array>} rows シートの行（PARAGRAPHS_HEADERS の並び）
 * @param {Array<Object>} results 応答の paragraphs
 * @return {{rows: Array<Array>, updated: number}} 書いた後の行と、書いた行数
 */
function applyTextResults(rows, results) {
  var index = {};
  rows.forEach(function (row, i) {
    index[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])] = i;
  });

  var updated = 0;
  results.forEach(function (entry) {
    var i = index[entry.paragraph_id];
    if (i === undefined) return;
    if (entry.scene === null || entry.scene === undefined) return;

    var row = rows[i];
    row[PARAGRAPHS_COL.SCENE - 1] = entry.scene;
    TEXT_RESULT_FIELDS_.forEach(function (pair) {
      var column = PARAGRAPHS_COL[pair[1]] - 1;
      if (String(row[column] || '') === '') row[column] = entry[pair[0]] || '';
    });
    // 回想の印は付けるだけ（人が付けた印を AI で外さない）
    if (entry.flashback) row[PARAGRAPHS_COL.FLASHBACK - 1] = true;
    updated += 1;
  });
  return { rows: rows, updated: updated };
}

/**
 * 今回の結果のシーン番号が、同じ章の前からあるシーンと重なったら、章の番号を読む順に振り直す。
 *
 * 章の途中の段落だけを送り直すと、番号は手前のシーンの続きから付くので、後ろのシーンと
 * 同じ番号になる。混ざったままだと「シーン値を伝播」で、別のシーンの値に上書きされる。
 * 重ならなければ、番号は変えない（人が直した番号を動かさない）。
 *
 * @param {Array<Array>} rows applyTextResults で書いた後の行（書き換える）
 * @param {Array<{paragraph_id: string, scene: ?number}>} results 今回書いた結果
 */
function separateTextScenes(rows, results) {
  var added = {};
  results.forEach(function (entry) {
    if (entry.scene !== null && entry.scene !== undefined) added[entry.paragraph_id] = true;
  });
  var isAdded = function (row) { return Boolean(added[String(row[PARAGRAPHS_COL.PARAGRAPH_ID - 1])]); };

  var chapters = {};
  rows.forEach(function (row) {
    if (String(row[PARAGRAPHS_COL.SCENE - 1]) === '') return;
    if (String(row[PARAGRAPHS_COL.DELETED - 1]).toUpperCase() === 'TRUE') return;
    var key = JSON.stringify([row[PARAGRAPHS_COL.VOLUME - 1], row[PARAGRAPHS_COL.TITLE - 1]]);
    (chapters[key] = chapters[key] || []).push(row);
  });

  Object.keys(chapters).forEach(function (key) {
    var list = chapters[key];
    var addedScenes = {};
    list.filter(isAdded).forEach(function (row) { addedScenes[row[PARAGRAPHS_COL.SCENE - 1]] = true; });
    var overlaps = list.some(function (row) {
      return !isAdded(row) && addedScenes[row[PARAGRAPHS_COL.SCENE - 1]];
    });
    if (!overlaps) return;
    renumberScenesPerChapter(list.map(function (row) {
      return {
        scene: row[PARAGRAPHS_COL.SCENE - 1],
        order: row[PARAGRAPHS_COL.PARAGRAPH - 1],
        // 番号が同じでも、今回のシーンと前からあるシーンを別に数える
        previousTitle: isAdded(row) ? '今回' : '前から'
      };
    })).forEach(function (number, index) { list[index][PARAGRAPHS_COL.SCENE - 1] = number; });
  });
}

// ---- 画像・PDF の取り込み ----

// 1回の取り込みで送る PDF のページ数。見開きは分けると 2 ページになり、
// API の上限（24 ページ）と UrlFetchApp の約 60 秒に収まる大きさにする
// （18 ページを 4 ページずつ並行に起こして約 25 秒。JUL-603 の測定）
var PDF_PAGES_PER_CALL = 8;

// 画像をまとめて取り込むときの巻の名前
var IMAGE_VOLUME_NAME = '画像';

/**
 * ファイル名から、取り込める形式を返す。
 * @param {string} filename ファイル名
 * @return {string} 'txt' / 'epub' / 'pdf' / 'image'。取り込めなければ空文字
 */
function novelSourceKind(filename) {
  var name = String(filename || '').toLowerCase();
  if (/\.txt$/.test(name)) return 'txt';
  if (/\.epub$/.test(name)) return 'epub';
  if (/\.pdf$/.test(name)) return 'pdf';
  if (/\.(png|jpe?g|webp)$/.test(name)) return 'image';
  return '';
}

/**
 * 元データフォルダのファイルから、取り込みの選択肢を作る。
 *
 * TXT・EPUB・PDF は1ファイルを1巻とする。画像は名前の順に並べて、まとめて
 * 1巻とする（ページごとに1枚、見開きは1枚で2ページ）。
 *
 * @param {Array<{id: string, name: string}>} files フォルダのファイル
 * @return {Array<{label: string, kind: string, volume: string,
 *     files: Array<{id: string, name: string}>}>} 選択肢
 */
function novelIngestChoices(files) {
  var sorted = files.slice().sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  var choices = [];
  ['txt', 'epub', 'pdf'].forEach(function (kind) {
    sorted.forEach(function (file) {
      if (novelSourceKind(file.name) !== kind) return;
      choices.push({
        label: file.name, kind: kind,
        volume: String(file.name).replace(/\.[^.]+$/, ''), files: [file]
      });
    });
  });
  var images = sorted.filter(function (file) { return novelSourceKind(file.name) === 'image'; });
  if (images.length > 0) {
    choices.push({
      label: '画像 ' + images.length + ' 枚（' + images[0].name + ' から名前の順に1巻として）',
      kind: 'image', volume: IMAGE_VOLUME_NAME, files: images
    });
  }
  return choices;
}

/**
 * PDF を何ページずつ取り込むかを決める。
 * @param {number} total PDF の全ページ数
 * @param {number} perCall 1回のページ数
 * @return {Array<Array<number>>} [開始, 終了]（両端を含み、1 から）の並び
 */
function pdfPageRanges(total, perCall) {
  var ranges = [];
  for (var start = 1; start <= total; start += perCall) {
    ranges.push([start, Math.min(start + perCall - 1, total)]);
  }
  return ranges;
}

// 前の回までにこの回数以上出た並びを、名簿と一緒に送る（API の names.py の MIN_MAJORITY と同じ）
var NOVEL_KNOWN_NAME_COUNT = 5;

// 段落の途中で分かれたなら、前の側は1行以上ある（API の transcribe.py の MIN_OPEN_CHARS と同じ）
var NOVEL_OPEN_PARAGRAPH_CHARS = 20;

/**
 * 分けて起こした1回分に、作品の題を付ける。
 *
 * API は見出しの無い本文に、ファイル名を章の題として付ける。画像は1枚ずつ起こすので、
 * そのままでは1枚ごとに「p001」のような章ができる。自動で付いた題を空にして、
 * 前の章の続きと分かるようにする。
 *
 * @param {Object} doc /novel/ingest の応答
 * @param {string} title 作品の題（見出しの無い章の題になる）
 * @return {Object} 題を付けた応答（元は変えない）
 */
function nameNovelPart(doc, title) {
  var named = {};
  Object.keys(doc).forEach(function (key) { named[key] = doc[key]; });
  named.title = title;
  named.chapters = (doc.chapters || []).map(function (chapter, index) {
    return index === 0 && chapter.title === doc.title
      ? { title: '', paragraphs: chapter.paragraphs } : chapter;
  });
  return named;
}

/**
 * 分け目の後の段落が、前の段落の続きか。
 *
 * 規則は API の transcribe.py の _continues と同じ（ページの頭の判断）。
 *
 * @param {string} previous 前の段落の本文
 * @param {string} text 後の段落の本文
 * @param {string} head 応答の part.head（'continues' / 'new' / 'break'。前の版の API では空）
 * @return {boolean} つなぐなら true
 */
function novelParagraphContinues(previous, text, head) {
  if (head !== 'continues' && head !== 'new') return false;
  if (/^「/.test(text)) return false;
  var answered = head === 'continues';
  var dialogueOpen = /^「/.test(previous) && previous.split('「').length > previous.split('」').length;
  if (answered && dialogueOpen) return true;
  return /[ぁ-ゖァ-ヺー、，㐀-鿿々〆]$/.test(previous) &&
    (answered || previous.length >= NOVEL_OPEN_PARAGRAPH_CHARS);
}

/**
 * 続きの段落を、前の段落につなぐ。ID と種類は前のまま（シートに書いた行をそのまま使う）。
 * @private
 */
function joinNovelParagraph_(previous, next) {
  var offset = previous.text.length;
  previous.rubies = (previous.rubies || []).concat((next.rubies || []).map(function (ruby) {
    return { base: ruby.base, reading: ruby.reading, start: ruby.start + offset };
  }));
  previous.text += next.text;
}

/**
 * 次の回に名簿として送る名前。分析者の名簿に、前の回までに何度も出た並びを足す。
 *
 * 画像は1枚ずつ起こすので、1回の中の多数だけでは、似た字の取り違え（巳之助 → 己之助）を
 * 寄せられない。名簿のシートには書かない。
 *
 * @param {Array<string>} roster 名簿（_characters_<作品>）
 * @param {?Object} doc 前の回までの本文（mergeNovelDocs の結果）。最初の回は null
 * @return {Array<string>} 送る名前
 */
function novelNamesToSend(roster, doc) {
  var counts = (doc && doc.part && doc.part.name_counts) || {};
  return roster.concat(Object.keys(counts).filter(function (name) {
    return counts[name] >= NOVEL_KNOWN_NAME_COUNT && roster.indexOf(name) < 0;
  }));
}

/**
 * 分けて取り込んだ結果を、1つの本文にまとめる。
 *
 * 後の結果の先頭の章に題が無ければ、前の結果の最後の章の続きとする
 * （ページの途中で切っても章が分かれない）。段落の番号は章の中で振り直し、
 * 同じ paragraph_id が出たら「-2」「-3」を付けて分ける。
 * 分け目をまたぐ段落は、応答の part を見てつなぐ（novelParagraphContinues）。
 * part は足し合わせて結果にも残す（1回ずつ保存した本文に、次の回を足していくため）。
 *
 * @param {Array<Object>} docs /novel/ingest の応答（読む順）
 * @return {Object} まとめた本文（同じ形）
 */
function mergeNovelDocs(docs) {
  var chapters = [];
  var seen = {};
  var part = null;
  var uniqueId = function (id) {
    if (!seen[id]) { seen[id] = 1; return id; }
    var n = seen[id];
    var candidate;
    do { n += 1; candidate = id + '-' + n; } while (seen[candidate]);
    seen[id] = n;
    seen[candidate] = 1;
    return candidate;
  };
  docs.forEach(function (doc) {
    var head = (doc.part && doc.part.head) || '';
    var afterBreak = Boolean(part && part.tail_break) || head === 'break';
    (doc.chapters || []).forEach(function (chapter, index) {
      var target;
      if (index === 0 && !chapter.title && chapters.length > 0) {
        target = chapters[chapters.length - 1];
      } else {
        target = { title: chapter.title || '', paragraphs: [] };
        chapters.push(target);
      }
      (chapter.paragraphs || []).forEach(function (paragraph, position) {
        var copy = {};
        Object.keys(paragraph).forEach(function (key) { copy[key] = paragraph[key]; });
        // 分け目の直後の段落。前の回の段落につなぐか、空行の印を引き継ぐ
        var previous = target.paragraphs[target.paragraphs.length - 1];
        if (index === 0 && position === 0 && previous) {
          if (afterBreak) {
            copy.break_before = true;
          } else if (novelParagraphContinues(previous.text, copy.text, head)) {
            joinNovelParagraph_(previous, copy);
            return;
          }
        }
        copy.paragraph_id = uniqueId(paragraph.paragraph_id);
        copy.number = target.paragraphs.length + 1;
        target.paragraphs.push(copy);
      });
    });
    part = addNovelPart_(part, doc);
  });
  var first = docs[0] || {};
  var colophons = docs.map(function (doc) { return doc.colophon || ''; })
    .filter(function (text, i, all) { return text && all.indexOf(text) === i; });
  var merged = {
    title: first.title || '',
    author: first.author || '',
    colophon: colophons.join('\n'),
    paragraph_count: chapters.reduce(function (sum, c) { return sum + c.paragraphs.length; }, 0),
    chapters: chapters
  };
  if (part) merged.part = part;
  return merged;
}

/**
 * 前の回までの part に、この回の分を足す。part の無い応答（TXT・EPUB）では変えない。
 * @private
 */
function addNovelPart_(part, doc) {
  if (!doc.part) return part;
  var counts = {};
  [part, doc.part].forEach(function (source) {
    var own = (source && source.name_counts) || {};
    Object.keys(own).forEach(function (name) { counts[name] = (counts[name] || 0) + own[name]; });
  });
  // 段落の無い回（挿絵だけ）は、前の回の末尾の空行を消さない
  var empty = (doc.chapters || []).length === 0;
  return {
    head: part ? part.head : doc.part.head,
    tail_break: Boolean(doc.part.tail_break) || (empty && Boolean(part && part.tail_break)),
    name_counts: counts
  };
}

/**
 * 取り込み直しで、前回の段落と今回の本文の段落がどれだけ違うかを数える。
 *
 * 段落の ID は本文のハッシュなので、本文が1字でも変わると別の ID になる。違いがあるのに
 * 書くと、変わった段落が新しい行として足され、古い行も残る（行が重なる）。
 *
 * @param {Array<string>} existingIds シートにある、その巻の段落の ID
 * @param {{chapters: Array<Object>}} doc 今回の取り込みの結果
 * @return {{added: number, missing: number}} 今回だけにある段落・前回だけにある段落の数
 */
function novelDocChanges(existingIds, doc) {
  var before = {};
  existingIds.forEach(function (id) { before[id] = true; });
  var now = {};
  (doc.chapters || []).forEach(function (chapter) {
    (chapter.paragraphs || []).forEach(function (p) { now[p.paragraph_id] = true; });
  });
  var added = Object.keys(now).filter(function (id) { return !before[id]; }).length;
  var missing = Object.keys(before).filter(function (id) { return !now[id]; }).length;
  return { added: added, missing: missing };
}

/**
 * /novel/ingest に送る中身。名簿があれば characters に、作品のモデルがあれば model に入れる。
 *
 * 途中の記録に残す単位（unit）は変えない。続きから進めるときに、そのときの名簿を送るため。
 *
 * @param {{drive_file_id: string, filename: string, page_range: (Array<number>|undefined)}} unit 取り込みの1回分
 * @param {Array<string>} names 登場人物の名簿（_characters_<作品>）
 * @param {string} model 作品のモデル（文字起こしのときだけ渡す。空なら送らない）
 * @return {Object} 送る中身
 */
function novelIngestPayload(unit, names, model) {
  var hasNames = Boolean(names && names.length > 0);
  if (!hasNames && !model) return unit;
  var payload = {};
  Object.keys(unit).forEach(function (key) { payload[key] = unit[key]; });
  if (hasNames) payload.characters = names.slice();
  // 作品ごとのモデル（works の「モデル」列）。文字起こし（画像を見る AI）に使う
  if (model) payload.model = model;
  return payload;
}

/**
 * 文字起こし（画像を見る AI。1ページ約 0.3 円）で読む形式か。TXT と EPUB は文字を
 * そのまま読むので AI を呼ばない。
 *
 * @param {string} kind novelSourceKind の値
 * @return {boolean} PDF・画像なら true
 */
function novelNeedsTranscription(kind) {
  return kind === 'pdf' || kind === 'image';
}


/**
 * 画像の名前の最後の番号から、抜けているページの番号を返す。
 * 番号の無い名前（表紙など）が混じるときは、並びが分からないので調べない。
 * @param {Array<string>} names 画像のファイル名
 * @return {Array<number>} 抜けている番号（小さい順）。無ければ空
 */
function imagePageGaps(names) {
  var numbers = [];
  for (var i = 0; i < names.length; i++) {
    var match = String(names[i]).replace(/\.[^.]+$/, '').match(/(\d+)\D*$/);
    if (!match) return [];
    numbers.push(Number(match[1]));
  }
  if (numbers.length < 2) return [];
  var present = {};
  numbers.forEach(function (n) { present[n] = true; });
  var low = Math.min.apply(null, numbers);
  var high = Math.max.apply(null, numbers);
  var gaps = [];
  for (var n = low + 1; n < high; n++) {
    if (!present[n]) gaps.push(n);
  }
  return gaps;
}
