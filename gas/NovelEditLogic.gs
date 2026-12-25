/**
 * 小説の本文・段落を直す操作の純粋関数（シートと Drive に触らない）。
 *
 * 元の取り込みの本文（<巻>.paragraphs.json）は変えず、直した本文を別に作る。
 * 画面から届いた操作（ops）を順に当て、シートの行をその結果に合わせる。
 * 設計: docs/NOVEL_TEXT_EDIT.md。シートと Drive に書くのは NovelEdit.gs。
 *
 * テスト: node gas/tests/run_tests.js
 */

// 直しの種類（「本文の直し」の列と、直した本文の段落の edits に残す）
var NOVEL_EDIT_TEXT = '本文';
var NOVEL_EDIT_BREAK = '切れ目';
var NOVEL_EDIT_CHAPTER = '章の区切り';
var NOVEL_EDIT_TITLE = '章の題';

// 「本文の直し」の列に付ける、分析のやり直しが要る印
var NOVEL_STALE_SUFFIX = '（要再分析）';

// 直しをすべて元に戻した段落の印
var NOVEL_RESTORED_LABEL = '元に戻した';

// 前の段落とつないで論理削除した行の印。この印のある行だけを、つなぐ前に戻すときに復活させる
// （分析者が自分で論理削除した行は復活させない）
var NOVEL_JOINED_LABEL = '前の段落とつないだ';

// シーン単位の項目（分けた段落に複製し、戻した段落をそろえる列）
var NOVEL_SCENE_KEYS_ = [
  'SUBJECT', 'MID_CAT', 'SUB_CAT', 'OBJECT', 'SYNOPSIS',
  'SCENE_CHARS', 'SCENE_EMOTION', 'VIEWPOINT', 'FLASHBACK'
];

/**
 * 元の取り込みの本文に戻した本文を作る。
 *
 * @param {Object} current 今の（直した）本文
 * @param {Object} original 元の取り込みの本文
 * @return {{doc: Object, touched: Object<string, {kind: (string|undefined)}>, titles: Object<string, string>}}
 *     元の本文と、直してあった段落・章の題の変わる段落
 */
function restoreNovelDoc(current, original) {
  var edited = novelParagraphsById_(current);
  var touched = {};
  var doc = JSON.parse(JSON.stringify(original));
  var originals = novelParagraphsById_(doc);
  var titles = {};
  var currentTitles = novelChapterTitles_(current);
  var originalTitles = novelChapterTitles_(original);
  Object.keys(originals).forEach(function (id) {
    if (currentTitles[id] !== originalTitles[id]) titles[id] = originalTitles[id];
    if (edited[id] && !edited[id].edits) return;
    touched[id] = {};
    if (!edited[id] || edited[id].kind !== originals[id].kind) touched[id].kind = originals[id].kind;
  });
  return { doc: doc, touched: touched, titles: titles };
}

/**
 * 画面に出す段落の行に、直した段落だけ、元の本文と元に戻せるかを付ける。
 *
 * @param {Object} paragraph 今の本文の段落
 * @param {Object<string, Object>} originals 元の取り込みの段落（ID ごと）
 * @param {Object} row 画面に出す行
 * @return {Object} 同じ行
 */
function withNovelOriginal(paragraph, originals, row) {
  var source = originals[row.paragraph_id];
  if (!paragraph.edits || !source) return row;
  row.originalText = source.text;
  // つないだ・分けた段落の本文だけを戻すと、ほかの段落と本文が重なるか消える
  row.restorable = source.text !== paragraph.text && !paragraph.merged && !paragraph.split;
  return row;
}

/**
 * 段落の種類を規則で決める。規則は api/novel/aozora.py の _kind_of と同じ。
 * @param {string} text 本文
 * @return {string} 会話 / 心の声 / 地の文
 */
function novelParagraphKind(text) {
  if (/^[「『]/.test(text)) return '会話';
  if (/^[（(]/.test(text)) return '心の声';
  return '地の文';
}

/**
 * 本文の書き換えに合わせて、ルビの位置を直す。
 *
 * 前後の変わっていない部分のルビだけを残す。直した部分に掛かるルビは、
 * 付く字が変わっているかもしれないので外す。
 *
 * @param {string} before 書き換える前の本文
 * @param {string} after 書き換えた後の本文
 * @param {Array<{base: string, reading: string, start: number}>} rubies ルビ
 * @return {Array<{base: string, reading: string, start: number}>} 直したルビ
 */
function moveNovelRubies(before, after, rubies) {
  var shorter = Math.min(before.length, after.length);
  var head = 0;
  while (head < shorter && before[head] === after[head]) head += 1;
  var tail = 0;
  while (tail < shorter - head &&
      before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;

  var shift = after.length - before.length;
  var moved = [];
  (rubies || []).forEach(function (ruby) {
    if (ruby.start + ruby.base.length <= head) {
      moved.push({ base: ruby.base, reading: ruby.reading, start: ruby.start });
    } else if (ruby.start >= before.length - tail) {
      moved.push({ base: ruby.base, reading: ruby.reading, start: ruby.start + shift });
    }
  });
  return moved;
}

/**
 * 画面の操作を順に当てて、直した本文を作る。
 *
 * 操作:
 *   `{op: 'text', id, text}` 本文の書き換え
 *   `{op: 'merge', id, into}` 段落 id を、すぐ前の段落 into につなぐ（ID は into が残る）
 *   `{op: 'split', id, at, newId}` at 文字目の前で分ける（後半が newId）
 *   `{op: 'unmerge', id}` 最後につないだ段落を、つなぐ直前の形に戻す
 *
 * つないだ段落は、丸ごと前の段落の `merged` に積む。戻すときに、それまでの直しも戻る。
 *
 * @param {Object} doc 今の本文（直した本文。まだ無ければ元の取り込みの本文）
 * @param {Object} original 元の取り込みの本文
 * @param {Array<Object>} ops 操作の並び
 * @param {{usedIds: (Object<string, boolean>|undefined),
 *     deletedIds: (Object<string, boolean>|undefined)}} options シートで使っている ID（論理削除した行も）と、
 *     論理削除した段落の ID（画面に出ないので、つなぐときに飛ばす）
 * @return {{doc: Object, touched: Object<string, {kind: (string|undefined)}>}}
 *     新しい本文（引数は変えない）と、直した段落。種類が変わった段落には kind が付く
 * @throws {Error} できない操作のとき
 */
function applyNovelEditOps(doc, original, ops, options) {
  var context = {
    doc: JSON.parse(JSON.stringify(doc)),
    originals: novelParagraphsById_(original),
    usedIds: (options && options.usedIds) || {},
    deletedIds: (options && options.deletedIds) || {},
    touched: {}
  };
  var handlers = {
    text: editNovelText_, merge: mergeNovelParagraph_,
    split: splitNovelParagraph_, unmerge: unmergeNovelParagraph_
  };
  (ops || []).forEach(function (op) {
    if (!Object.prototype.hasOwnProperty.call(handlers, op.op)) throw new Error('知らない操作です: ' + op.op);
    handlers[op.op](context, op);
  });
  numberNovelParagraphs_(context.doc);
  return { doc: context.doc, touched: context.touched };
}

/** 段落の本文を書き換える。 @private */
function editNovelText_(context, op) {
  var paragraph = findNovelParagraph_(context.doc, op.id).paragraph;
  checkNovelText_(op.text);
  var before = paragraph.text;
  paragraph.rubies = moveNovelRubies(before, op.text, paragraph.rubies);
  paragraph.text = op.text;
  recordNovelEdit_(context, paragraph, before, NOVEL_EDIT_TEXT);
}

/** 段落を、すぐ前の段落につなぐ。 @private */
function mergeNovelParagraph_(context, op) {
  var found = findNovelParagraph_(context.doc, op.id);
  var at = found.index - 1;
  while (at >= 0 && context.deletedIds[found.list[at].paragraph_id]) at -= 1;
  var into = found.list[at];
  if (!into || into.paragraph_id !== op.into) {
    throw new Error('同じ章の、すぐ前の段落とだけつなげます。画面を開き直してください');
  }
  var before = into.text;
  joinNovelParagraph_(into, found.paragraph);
  into.merged = (into.merged || []).concat([found.paragraph]);
  found.list.splice(found.index, 1);
  delete context.touched[op.id];
  recordNovelEdit_(context, into, before, NOVEL_EDIT_BREAK);
}

/** 段落を2つに分ける。前半が元の ID のまま残る。 @private */
function splitNovelParagraph_(context, op) {
  var found = findNovelParagraph_(context.doc, op.id);
  var paragraph = found.paragraph;
  var before = paragraph.text;
  var head = before.slice(0, op.at);
  var rest = before.slice(op.at);
  checkNovelText_(head);
  checkNovelText_(rest);
  checkNovelNewId_(context, op.id, op.newId);

  var rubies = paragraph.rubies || [];
  found.list.splice(found.index + 1, 0, {
    paragraph_id: op.newId, number: 0, text: rest, kind: novelParagraphKind(rest),
    rubies: rubies.filter(function (ruby) { return ruby.start >= op.at; }).map(function (ruby) {
      return { base: ruby.base, reading: ruby.reading, start: ruby.start - op.at };
    }),
    break_before: false, edits: [NOVEL_EDIT_BREAK],
    // シートの行を作るときに値を写す元。近い順（同じ保存の中で続けて分けたときは、行のあるものを使う）
    split_from: [op.id].concat(paragraph.split_from || [])
  });
  paragraph.text = head;
  paragraph.rubies = rubies.filter(function (ruby) { return ruby.start + ruby.base.length <= op.at; });
  paragraph.split = true;
  touchNovelParagraph_(context, op.newId);
  recordNovelEdit_(context, paragraph, before, NOVEL_EDIT_BREAK);
}

/** 最後につないだ段落を、つなぐ直前の形に戻す。 @private */
function unmergeNovelParagraph_(context, op) {
  var found = findNovelParagraph_(context.doc, op.id);
  var paragraph = found.paragraph;
  var last = (paragraph.merged || [])[(paragraph.merged || []).length - 1];
  var length = last ? paragraph.text.length - last.text.length : 0;
  if (length <= 0 || paragraph.text.slice(length) !== last.text) {
    throw new Error('つないだ後に本文を書き換えているので、つなぐ前に戻せません。「分ける」を使ってください');
  }
  var before = paragraph.text;
  paragraph.merged.pop();
  if (paragraph.merged.length === 0) delete paragraph.merged;
  paragraph.text = before.slice(0, length);
  paragraph.rubies = (paragraph.rubies || []).filter(function (ruby) {
    return ruby.start + ruby.base.length <= length;
  });
  // 分けた後半を戻したなら、前半はまた「分けた段落」になる
  if (last.split_from) paragraph.split = true;
  found.list.splice(found.index + 1, 0, last);
  touchNovelParagraph_(context, last.paragraph_id);
  recordNovelEdit_(context, paragraph, before, NOVEL_EDIT_BREAK);
}

/**
 * 段落の直しを記録する。元の取り込みの本文に戻っていれば、逆に記録を消す。
 * @private
 */
function recordNovelEdit_(context, paragraph, before, label) {
  touchNovelParagraph_(context, paragraph.paragraph_id);
  var source = context.originals[paragraph.paragraph_id];
  var restored = source && source.text === paragraph.text &&
    !holdsOriginalNovelParagraph_(paragraph.merged, context.originals);
  if (restored) {
    paragraph.rubies = source.rubies || [];
    // つないだ記録（merged）は残す。画面では、まだ「つなぐ前に戻す」を押せるため
    delete paragraph.split;
    [NOVEL_EDIT_TEXT, NOVEL_EDIT_BREAK].forEach(function (own) { removeNovelEdit_(paragraph, own); });
  } else {
    addNovelEdit_(paragraph, label);
    // つなぐ前に戻して、つないだ・分けた所が残っていなければ「切れ目」を外す
    if (!paragraph.merged && !paragraph.split && !paragraph.split_from) removeNovelEdit_(paragraph, NOVEL_EDIT_BREAK);
  }
  updateNovelKind_(context, paragraph, before);
}

/** つないだ段落の中に、元の取り込みの段落があるか（分けてできた段落だけなら false）。 @private */
function holdsOriginalNovelParagraph_(merged, originals) {
  return (merged || []).some(function (paragraph) {
    return Boolean(originals[paragraph.paragraph_id]) ||
      holdsOriginalNovelParagraph_(paragraph.merged, originals);
  });
}

/** 段落と、その章の段落の並び・位置を探す。 @private */
function findNovelParagraph_(doc, id) {
  var found = null;
  (doc.chapters || []).forEach(function (chapter) {
    (chapter.paragraphs || []).forEach(function (paragraph, index) {
      if (paragraph.paragraph_id === id) found = { list: chapter.paragraphs, index: index, paragraph: paragraph };
    });
  });
  if (!found) throw new Error('直す段落が見つかりません: ' + id);
  return found;
}

/** 分けた後半の ID が、決まりどおりで、まだ使われていないかを確かめる。 @private */
function checkNovelNewId_(context, id, newId) {
  var suffix = String(newId || '').slice(id.length);
  var used = context.usedIds[newId] || context.originals[newId] ||
    novelSplitIds([], context.doc).indexOf(newId) >= 0;
  if (String(newId || '').indexOf(id) !== 0 || !/^-s\d+$/.test(suffix) || used) {
    throw new Error('分けた段落の ID が使えません: ' + newId + '。画面を開き直してください');
  }
}

/** 分けてできた段落の ID か。 @private */
function isNovelSplitId_(id) {
  return /-s\d+$/.test(String(id));
}

/**
 * 分けてできた段落の ID のうち、使ったことのあるものを集める（使い回さないため）。
 * @param {Array<string>} sheetIds シートの paragraph_id（論理削除した行も）
 * @param {Object} doc 今の本文。つないで消えた段落も見る
 * @return {Array<string>} ID
 */
function novelSplitIds(sheetIds, doc) {
  var ids = {};
  var add = function (id) { if (isNovelSplitId_(id)) ids[id] = true; };
  var walk = function (paragraphs) {
    (paragraphs || []).forEach(function (paragraph) {
      add(paragraph.paragraph_id);
      walk(paragraph.merged);
    });
  };
  sheetIds.forEach(add);
  (doc.chapters || []).forEach(function (chapter) { walk(chapter.paragraphs); });
  return Object.keys(ids);
}

/** 段落の番号を章の中で振り直し、段落の数を数え直す。 @private */
function numberNovelParagraphs_(doc) {
  doc.paragraph_count = 0;
  (doc.chapters || []).forEach(function (chapter) {
    chapter.paragraphs.forEach(function (paragraph, index) { paragraph.number = index + 1; });
    doc.paragraph_count += chapter.paragraphs.length;
  });
}

/**
 * 章の操作を順に当てる。
 *
 * 操作:
 *   `{op: 'splitChapter', id, title}` 段落 id から新しい章にする
 *   `{op: 'mergeChapters', id または fromTitle, through または throughTitle}` 続いた章を1つにつなぐ
 *     （題は先頭の章のもの）。段落の ID か、章の題で指す
 *   `{op: 'title', id, title}` 段落 id のある章の題を直す
 *
 * 章の題は、分析者がシートで直していることがあるので、シートの題（rowTitles）を今の題とみなす。
 *
 * @param {Object} doc 今の本文
 * @param {Object} original 元の取り込みの本文
 * @param {Array<Object>} ops 操作の並び
 * @param {{rowTitles: Object<string, string>, deletedIds: Object<string, boolean>}} options
 *     シートの題（段落の ID ごと）と、論理削除した段落の ID
 * @return {{doc: Object, touched: Object<string, {titleOnly: boolean}>, titles: Object<string, string>}}
 *     新しい本文（引数は変えない）、印の変わる段落、題を書く段落
 * @throws {Error} できない操作のとき
 */
function applyNovelChapterOps(doc, original, ops, options) {
  var context = {
    doc: JSON.parse(JSON.stringify(doc)),
    deletedIds: options.deletedIds || {},
    now: novelChapterTitles_(doc),
    titles: {}
  };
  Object.keys(options.rowTitles || {}).forEach(function (id) {
    if (context.now[id] !== undefined) context.now[id] = options.rowTitles[id];
  });
  var handlers = {
    splitChapter: splitNovelChapter_, mergeChapters: mergeNovelChapters_, title: renameNovelChapter_
  };
  ops.forEach(function (op) {
    if (!Object.prototype.hasOwnProperty.call(handlers, op.op)) throw new Error('知らない操作です: ' + op.op);
    handlers[op.op](context, op);
  });
  numberNovelParagraphs_(context.doc);
  return {
    doc: context.doc, titles: context.titles,
    touched: labelNovelChapters_(context.doc, original, context.deletedIds)
  };
}

/** 段落から新しい章にする。 @private */
function splitNovelChapter_(context, op) {
  var at = novelChapterIndex_(context.doc, op.id);
  var chapter = context.doc.chapters[at];
  var position = chapter.paragraphs.map(function (p) { return p.paragraph_id; }).indexOf(op.id);
  if (liveNovelParagraphs_(chapter.paragraphs.slice(0, position), context.deletedIds).length === 0) {
    throw new Error('章の先頭の段落からは、新しい章にできません');
  }
  var added = { title: '', paragraphs: chapter.paragraphs.splice(position) };
  context.doc.chapters.splice(at + 1, 0, added);
  setNovelChapterTitle_(context, added, checkNovelTitle_(context, added, op.title));
}

/** 続いた章を1つにつなぐ。 @private */
function mergeNovelChapters_(context, op) {
  var first = novelChapterIndex_(context.doc, op.id || lastIdOfNovelTitle_(context, op.fromTitle));
  var last = novelChapterIndex_(context.doc, op.through || lastIdOfNovelTitle_(context, op.throughTitle));
  if (last < first) throw new Error('つなぐ章の順が違います。画面を開き直してください');
  var chapters = context.doc.chapters.splice(first, last - first + 1);
  var joined = chapters[0];
  var live = liveNovelParagraphs_(joined.paragraphs, context.deletedIds)[0] || joined.paragraphs[0];
  chapters.slice(1).forEach(function (chapter) {
    joined.paragraphs = joined.paragraphs.concat(chapter.paragraphs);
  });
  context.doc.chapters.splice(first, 0, joined);
  setNovelChapterTitle_(context, joined, context.now[live.paragraph_id]);
}

/** 章の題を直す。 @private */
function renameNovelChapter_(context, op) {
  var chapter = context.doc.chapters[novelChapterIndex_(context.doc, op.id)];
  setNovelChapterTitle_(context, chapter, checkNovelTitle_(context, chapter, op.title));
}

/** 章の題を付け、その章の段落すべてに題を書くよう覚える。 @private */
function setNovelChapterTitle_(context, chapter, title) {
  if (novelChapterTitle_(context.doc, chapter) !== title) chapter.title = title;
  chapter.paragraphs.forEach(function (paragraph) {
    context.now[paragraph.paragraph_id] = title;
    context.titles[paragraph.paragraph_id] = title;
  });
}

/** 章は（巻, 題）で見分けるので、空の題と、同じ巻のほかの章にある題は使えない。 @private */
function checkNovelTitle_(context, chapter, title) {
  var text = String(title === undefined || title === null ? '' : title).trim();
  if (text === '' || /[\r\n]/.test(text)) throw new Error('章の題を、改行を入れずに書いてください');
  var own = {};
  chapter.paragraphs.forEach(function (paragraph) { own[paragraph.paragraph_id] = true; });
  var taken = Object.keys(context.now).some(function (id) { return !own[id] && context.now[id] === text; });
  if (taken) throw new Error('この巻には、同じ題の章があります: ' + text);
  return text;
}

/** その題の章の、最後の段落の ID。 @private */
function lastIdOfNovelTitle_(context, title) {
  var id = null;
  context.doc.chapters.forEach(function (chapter) {
    liveNovelParagraphs_(chapter.paragraphs, context.deletedIds).forEach(function (paragraph) {
      if (context.now[paragraph.paragraph_id] === title) id = paragraph.paragraph_id;
    });
  });
  if (id === null) throw new Error('つなぐ章が見つかりません: ' + title);
  return id;
}

/** 段落のある章の位置。 @private */
function novelChapterIndex_(doc, id) {
  for (var i = 0; i < doc.chapters.length; i++) {
    if (doc.chapters[i].paragraphs.some(function (p) { return p.paragraph_id === id; })) return i;
  }
  throw new Error('章の段落が見つかりません: ' + id);
}

/** シートに出る章の題（見出しの無い章は作品の題。buildParagraphRows と同じ）。 @private */
function novelChapterTitle_(doc, chapter) {
  return chapter.title || doc.title || '';
}

/** 段落の ID → 章の題。つないで消えた段落も、つないだ先の章に入れる。 @private */
function novelChapterTitles_(doc) {
  var titles = Object.create(null);
  (doc.chapters || []).forEach(function (chapter) {
    var walk = function (paragraphs) {
      (paragraphs || []).forEach(function (paragraph) {
        titles[paragraph.paragraph_id] = novelChapterTitle_(doc, chapter);
        walk(paragraph.merged);
      });
    };
    walk(chapter.paragraphs);
  });
  return titles;
}

/** 論理削除していない段落。 @private */
function liveNovelParagraphs_(paragraphs, deletedIds) {
  return paragraphs.filter(function (paragraph) { return !deletedIds[paragraph.paragraph_id]; });
}

/**
 * 章の区切りと題の直しを、元の取り込みと比べて段落に記録する。
 *
 * 区切りは、章の先頭かどうかが元と違う段落と、新しい区切りのすぐ前の段落に付ける
 * （どちらの章も直したと分かるように）。題は、章の先頭の段落に付ける。
 *
 * @return {Object<string, {titleOnly: boolean}>} 記録の変わった段落
 * @private
 */
function labelNovelChapters_(doc, original, deletedIds) {
  var heads = Object.create(null);
  original.chapters.forEach(function (chapter) {
    var first = liveNovelParagraphs_(chapter.paragraphs, deletedIds)[0];
    if (first) heads[first.paragraph_id] = novelChapterTitle_(original, chapter);
  });
  var chapters = doc.chapters.map(function (chapter) {
    return { title: novelChapterTitle_(doc, chapter), list: liveNovelParagraphs_(chapter.paragraphs, deletedIds) };
  }).filter(function (chapter) { return chapter.list.length > 0; });

  var touched = {};
  chapters.forEach(function (chapter, at) {
    var next = chapters[at + 1];
    chapter.list.forEach(function (paragraph, index) {
      var original = heads[paragraph.paragraph_id];
      var isHead = index === 0;
      var beforeNewHead = index === chapter.list.length - 1 && next && heads[next.list[0].paragraph_id] === undefined;
      var moved = switchNovelEdit_(paragraph, NOVEL_EDIT_CHAPTER,
        isHead !== (original !== undefined) || Boolean(beforeNewHead));
      var renamed = switchNovelEdit_(paragraph, NOVEL_EDIT_TITLE,
        isHead && original !== undefined && original !== chapter.title);
      if (moved || renamed) touched[paragraph.paragraph_id] = { titleOnly: !moved };
    });
  });
  return touched;
}

/** 直しの種類を付ける・外す。変わったら true。 @private */
function switchNovelEdit_(paragraph, label, on) {
  if (on === ((paragraph.edits || []).indexOf(label) >= 0)) return false;
  if (on) addNovelEdit_(paragraph, label);
  else removeNovelEdit_(paragraph, label);
  return true;
}

/** 本文として書けるかを確かめる（画面の novelEditTextError と同じ決まり）。 @private */
function checkNovelText_(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new Error('本文が空の段落は作れません');
  if (/[\r\n]/.test(text)) throw new Error('段落の本文に改行は入れられません');
}

/**
 * 規則で決まる種類が、書き換えの前後で変わったときだけ、種類を直す。
 * 変わらなければ、人が直した種類かもしれないので触らない。
 * @private
 */
function updateNovelKind_(context, paragraph, before) {
  var kind = novelParagraphKind(paragraph.text);
  if (kind === novelParagraphKind(before)) return;
  paragraph.kind = kind;
  context.touched[paragraph.paragraph_id].kind = kind;
}

/** 直した段落として覚える。 @private */
function touchNovelParagraph_(context, id) {
  if (!context.touched[id]) context.touched[id] = {};
}

/** 直しの種類を記録する（同じ種類は1度だけ）。 @private */
function addNovelEdit_(paragraph, label) {
  paragraph.edits = paragraph.edits || [];
  if (paragraph.edits.indexOf(label) < 0) paragraph.edits.push(label);
}

/** 直しの種類の記録を消す。 @private */
function removeNovelEdit_(paragraph, label) {
  var rest = (paragraph.edits || []).filter(function (own) { return own !== label; });
  if (rest.length > 0) paragraph.edits = rest;
  else delete paragraph.edits;
}

/**
 * 本文の段落を ID で引けるようにする。
 * @param {Object} doc 本文
 * @return {Object<string, Object>} paragraph_id → 段落（写しではない）
 * @private
 */
function novelParagraphsById_(doc) {
  var byId = Object.create(null);
  (doc.chapters || []).forEach(function (chapter) {
    (chapter.paragraphs || []).forEach(function (paragraph) {
      byId[paragraph.paragraph_id] = paragraph;
    });
  });
  return byId;
}

/**
 * シートの行を、直した本文に合わせる。
 *
 * 突き合わせは（巻, paragraph_id）で行う。今ある行の分析の値と備考には触らない。
 *   ・本文から消えた段落（つないだ・分けたものを戻した）は論理削除する
 *   ・つないだ印のある行の段落が本文に戻っていれば、復活させる
 *   ・分けてできた段落の行が無ければ、分けた元の行から作る
 * 前の保存がシートに書く途中で失敗していても、同じ規則で合う。
 *
 * @param {Array<Array>} rows シートのデータ行（空行も含めた、シートの並び）
 * @param {Object} doc 直した本文
 * @param {Object} original 元の取り込みの本文
 * @param {{volume: string, touched: Object<string, Object>, titles: (Object<string, string>|undefined)}} options
 *     巻、今回直した段落、題を書く段落（ほかの段落の題は、分析者がシートで直していることがあるので触らない）
 * @return {{rows: Array<Array>, inserts: Array<{after: number, row: Array}>, revived: Array<string>}}
 *     新しい行（引数は変えない）、差し込む行（after は rows の位置。この行の下に、並びの順で入れる）、
 *     復活させた段落の ID
 */
function syncNovelRows(rows, doc, original, options) {
  var C = PARAGRAPHS_COL;
  var paragraphs = novelParagraphsById_(doc);
  var originals = novelParagraphsById_(original);
  var out = rows.map(function (row) { return row.slice(); });
  var positions = Object.create(null);
  var revived = [];

  out.forEach(function (row, index) {
    var id = String(row[C.PARAGRAPH_ID - 1] || '');
    if (id === '' || String(row[C.VOLUME - 1]) !== String(options.volume)) return;
    positions[id] = index;
    var paragraph = paragraphs[id];
    if (!paragraph) {
      // 本文に無い行のうち、この機能で消えたものだけを論理削除する
      if (isNovelRowDeleted(row) || !(originals[id] || isNovelSplitId_(id))) return;
      row[C.DELETED - 1] = true;
      row[C.TEXT_EDIT - 1] = NOVEL_JOINED_LABEL;
      return;
    }

    var back = isNovelRowDeleted(row) && row[C.TEXT_EDIT - 1] === NOVEL_JOINED_LABEL;
    if (back) {
      row[C.DELETED - 1] = false;
      revived.push(id);
    }
    var touched = options.touched[id];
    if (options.titles && options.titles[id] !== undefined) row[C.TITLE - 1] = options.titles[id];
    row[C.PARAGRAPH - 1] = paragraph.number;
    row[C.OPENING - 1] = paragraph.text.slice(0, PARAGRAPH_OPENING_CHARS);
    if (touched && touched.kind) row[C.KIND - 1] = touched.kind;
    row[C.TEXT_EDIT - 1] = novelEditMark(back ? '' : row[C.TEXT_EDIT - 1], paragraph.edits,
      Boolean(touched) || back, String(row[C.SCENE - 1]) !== '' && !(touched && touched.titleOnly));
  });

  return { rows: out, inserts: novelRowInserts_(out, positions, doc), revived: revived };
}

/** 分けてできた段落のうち、まだ行の無いものの行を作る。 @private */
function novelRowInserts_(rows, positions, doc) {
  var inserts = [];
  var added = Object.create(null);
  var rowOf = function (id) { return added[id] || rows[positions[id]]; };
  (doc.chapters || []).forEach(function (chapter) {
    var after = -1;
    var previous = null;
    chapter.paragraphs.forEach(function (paragraph) {
      var id = paragraph.paragraph_id;
      if (positions[id] !== undefined) {
        after = positions[id];
      } else if (paragraph.split_from && previous) {
        var from = paragraph.split_from.filter(rowOf)[0];
        added[id] = novelSplitRow(from ? rowOf(from) : previous, paragraph);
        inserts.push({ after: after, row: added[id] });
      }
      previous = rowOf(id) || previous;
    });
  });
  return inserts;
}

/**
 * 分けてできた段落の行を作る。
 *
 * シーン番号とシーン単位の項目は元の行から写し（同じシーンの全行に同じ値を置く決まり）、
 * 段落単位の項目・話者・備考・確認済は空から始める。
 *
 * @param {Array} source 分けた元の行
 * @param {Object} paragraph 分けてできた段落
 * @return {Array} 新しい行
 */
function novelSplitRow(source, paragraph) {
  var C = PARAGRAPHS_COL;
  var row = new Array(PARAGRAPHS_HEADERS.length).fill('');
  ['VOLUME', 'TITLE', 'SCENE', 'WORK'].concat(NOVEL_SCENE_KEYS_).forEach(function (key) {
    row[C[key] - 1] = source[C[key] - 1];
  });
  row[C.PARAGRAPH - 1] = paragraph.number;
  row[C.KIND - 1] = paragraph.kind;
  row[C.OPENING - 1] = paragraph.text.slice(0, PARAGRAPH_OPENING_CHARS);
  row[C.CHECKED - 1] = false;
  row[C.PARAGRAPH_ID - 1] = paragraph.paragraph_id;
  row[C.DELETED - 1] = false;
  row[C.TEXT_EDIT - 1] = novelEditMark('', paragraph.edits, true, String(row[C.SCENE - 1]) !== '');
  return row;
}

/**
 * 復活させた行と、組み合わせの変わった章のシーン番号を合わせる（章の直しと、巻を元に戻すとき）。
 *
 * 番号は章ごとに 1 からなので、章をつなぐと重なり、分けると途中から始まる。その章だけ、
 * 出てくる順に振り直す（題を直しただけの章の番号には触らない）。
 *
 * 復活させた行は、論理削除している間にほかの行の番号が変わっていることがある。
 *   ・シーンの途中に戻る行は、そのシーンに入れて値をそろえる
 *   ・隣のシーンと値が同じ行は、そのシーンに入れる
 *   ・それ以外は別のシーンにする
 * 画面の「つなぐ前に戻す」（noveledit.html の novelEditUnmerge）と同じ規則。
 *
 * @param {{rows: Array<Array>, inserts: Array<Object>, revived: Array<string>}} plan syncNovelRows の結果。
 *     行のシーンを書き換える
 * @param {Array<Array>} before 合わせる前のシートの行
 * @param {Object} doc 本文
 * @param {string} volume 巻
 */
function settleNovelScenes(plan, before, doc, volume) {
  var C = PARAGRAPHS_COL;
  var byId = Object.create(null);
  var oldTitles = Object.create(null);
  var firstOf = Object.create(null);
  var isLive = function (row) {
    return String(row[C.VOLUME - 1]) === String(volume) && !isNovelRowDeleted(row);
  };
  before.forEach(function (row) {
    var id = String(row[C.PARAGRAPH_ID - 1] || '');
    if (id === '' || String(row[C.VOLUME - 1]) !== String(volume)) return;
    oldTitles[id] = String(row[C.TITLE - 1]);
    if (isLive(row) && firstOf[oldTitles[id]] === undefined) firstOf[oldTitles[id]] = id;
  });
  plan.rows.concat(plan.inserts.map(function (insert) { return insert.row; })).forEach(function (row) {
    if (isLive(row)) byId[String(row[C.PARAGRAPH_ID - 1])] = row;
  });

  (doc.chapters || []).forEach(function (chapter) {
    var previousTitle = '';
    var list = chapter.paragraphs.filter(function (paragraph) {
      return byId[paragraph.paragraph_id];
    }).map(function (paragraph) {
      var id = paragraph.paragraph_id;
      if (oldTitles[id] !== undefined) previousTitle = oldTitles[id];
      return { id: id, row: byId[id], oldTitle: previousTitle, revived: plan.revived.indexOf(id) >= 0 };
    });
    var changed = list.some(function (entry) { return entry.revived; }) || isNovelChapterRearranged_(list, firstOf);
    if (!changed) return;
    list = list.filter(function (entry) { return String(entry.row[C.SCENE - 1]) !== ''; });
    groupNovelScenes_(list);
    renumberScenesPerChapter(list.map(function (entry) {
      return { title: chapter.title, scene: entry.group };
    })).forEach(function (number, index) { list[index].row[C.SCENE - 1] = number; });
  });
}

/**
 * 章の段落の組み合わせが変わったか。別の章の段落が混ざったか、章の途中から始まる。
 * @private
 */
function isNovelChapterRearranged_(list, firstOf) {
  if (list.length === 0) return false;
  if (!list.some(function (entry) { return String(entry.row[PARAGRAPHS_COL.TITLE - 1]) !== entry.oldTitle; })) return false;
  return list.some(function (entry) { return entry.oldTitle !== list[0].oldTitle; }) ||
    firstOf[list[0].oldTitle] !== list[0].id;
}

/** 章の中の行に、同じシーンなら同じになる鍵（group）を付ける。 @private */
function groupNovelScenes_(list) {
  var keyOf = function (entry) { return 'scene ' + entry.oldTitle + '\t' + entry.row[PARAGRAPHS_COL.SCENE - 1]; };
  var revived = 0;
  list.forEach(function (entry, index) {
    if (!entry.revived) {
      entry.group = keyOf(entry);
      return;
    }
    var previous = list[index - 1];
    var next = list.slice(index + 1).filter(function (other) { return !other.revived; })[0];
    if (previous && next && previous.group === keyOf(next)) {
      copyNovelSceneFields_(previous.row, entry.row);
      entry.group = previous.group;
    } else if (previous && sameNovelScene_(previous.row, entry.row)) {
      entry.group = previous.group;
    } else if (next && sameNovelScene_(next.row, entry.row)) {
      entry.group = keyOf(next);
    } else {
      revived += 1;
      entry.group = 'revived ' + revived;
    }
  });
}

/** シーン単位の項目を写す。 @private */
function copyNovelSceneFields_(from, to) {
  NOVEL_SCENE_KEYS_.forEach(function (key) {
    to[PARAGRAPHS_COL[key] - 1] = from[PARAGRAPHS_COL[key] - 1];
  });
}

/** 同じシーンだったと言えるか。項目がすべて同じで、番号が同じか、あらすじが入っている。 @private */
function sameNovelScene_(a, b) {
  var C = PARAGRAPHS_COL;
  return NOVEL_SCENE_KEYS_.every(function (key) { return String(a[C[key] - 1]) === String(b[C[key] - 1]); }) &&
    (String(a[C.SCENE - 1]) === String(b[C.SCENE - 1]) || String(a[C.SYNOPSIS - 1] || '') !== '');
}

/**
 * 「本文の直し」の列に書く印を決める。例: 「本文（要再分析）」。
 *
 * 今回直した段落のほか、記録と印が食い違う段落（前の保存が途中で失敗した）も
 * 直したものとして扱う。分析前の段落は、どのみち分析するので「要再分析」にしない。
 *
 * @param {*} current 今の印
 * @param {Array<string>|undefined} edits 段落の直しの種類
 * @param {boolean} touched 今回直したか
 * @param {boolean} analyzed 分析済みか（シーンが入っているか）
 * @return {string} 新しい印
 */
function novelEditMark(current, edits, touched, analyzed) {
  var mark = String(current || '');
  var label = (edits || []).join('・');
  var currentLabel = clearNovelStale(mark);
  if (currentLabel === NOVEL_RESTORED_LABEL) currentLabel = '';
  if (!touched && label === currentLabel) return mark;
  var stale = analyzed || isNovelStale(mark);
  if (label === '' && !stale) return '';
  return (label || NOVEL_RESTORED_LABEL) + (stale ? NOVEL_STALE_SUFFIX : '');
}

/** 分析のやり直しが要る印か。 */
function isNovelStale(mark) {
  return String(mark || '').indexOf(NOVEL_STALE_SUFFIX) >= 0;
}

/** 印から「要再分析」を外す（直しの種類は残す）。 */
function clearNovelStale(mark) {
  return String(mark || '').replace(NOVEL_STALE_SUFFIX, '');
}

/** 論理削除した行か。 */
function isNovelRowDeleted(row) {
  return String(row[PARAGRAPHS_COL.DELETED - 1]).toUpperCase() === 'TRUE';
}

/**
 * 前の版の段落のシートの見出しを、今の列に対応づける。
 *
 * 分析者が足した列（知らない見出し・見出しの無い列・同じ名前の2つ目）は、消さずに
 * 右へ残す。そのために、名前の代わりの鍵（列の位置）を付ける。
 *
 * @param {Array<*>} headers 今のシートの見出し（右端まで）
 * @return {{oldKeys: Array<string>, newKeys: Array<string>, headers: Array<*>}}
 *     remapRowsByHeader に渡す前後の鍵と、新しい見出し
 */
function paragraphColumnPlan(headers) {
  var seen = {};
  var names = {};
  var oldKeys = headers.map(function (header, index) {
    var name = normalizeHeader_(header);
    var key = name === '' || seen[name] ? '#' + index : name;
    seen[name] = true;
    names[key] = header;
    return key;
  });
  var newKeys = PARAGRAPHS_HEADERS.concat(oldKeys.filter(function (key) {
    return PARAGRAPHS_HEADERS.indexOf(key) < 0;
  }));
  return {
    oldKeys: oldKeys,
    newKeys: newKeys,
    headers: newKeys.map(function (key, index) {
      return index < PARAGRAPHS_HEADERS.length ? key : names[key];
    })
  };
}
