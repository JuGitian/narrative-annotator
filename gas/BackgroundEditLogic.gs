/**
 * 背景史を付ける画面の保存の純粋関数（JUL-650 の⑤）。SpreadsheetApp に触れない。
 *
 * 画面は保存のときに編集の一覧を一括で送る。全件を確かめ、誤りが 1 つでもあれば何も書かない
 * （途中まで書くと、連鎖と背景史の組がずれる）。人が付けた行は確認済にする。
 * 備考・描写の文章・背景史ID などの、画面で扱わない列には触れない。
 */

/**
 * 保存の計画を作る。
 *
 * @param {{work: string, vocab: Object, scenes: Array<Object>, chains: Array<Object>,
 *     links: Array<Array<*>>, edits: Array<Object>, newChains: Array<Object>, makeId: function(): string}} input
 *     scenes・chains は見出しの名前をキーにした行、links は _bg_links のシートの行（並びのまま）。
 *     edits は {link_id（新しい行は空）, chainId, scene, elements: {content: {majors, minors}, ...}, deleted}。
 *     newChains は {tempId, subject, name}（edits の chainId に tempId を使える）
 * @return {{updates: Array<{index: number, row: Array<*>}>, appends: Array<Array<*>>,
 *     chainAppends: Array<Array<*>>, errors: Array<string>}} errors があれば、ほかは空
 */
function backgroundEditPlan(input) {
  var headers = BACKGROUND_SHEET_HEADERS._bg_links;
  var col = function (name) { return headers.indexOf(name); };
  var text = function (value) { return String(value === undefined || value === null ? '' : value).trim(); };
  var errors = [];

  var scenes = {};
  (input.scenes || []).forEach(function (scene) {
    if (String(scene.deleted).toUpperCase() !== 'TRUE') scenes[text(scene['全編シーン'])] = scene;
  });
  var chains = {};
  (input.chains || []).forEach(function (chain) {
    if (String(chain.deleted).toUpperCase() !== 'TRUE') chains[text(chain['連鎖ID'])] = { subject: text(chain['背景史主体']), name: text(chain['連鎖名']) };
  });

  var chainHeaders = BACKGROUND_SHEET_HEADERS._bg_chains;
  var chainAppends = [];
  (input.newChains || []).forEach(function (chain) {
    var subject = text(chain.subject);
    var name = text(chain.name);
    if (subject === '') errors.push('新しい連鎖の背景史主体が空です');
    if (name === '') errors.push('新しい連鎖の名前が空です');
    if (subject === '' || name === '') return;
    var id = input.makeId();
    chains[text(chain.tempId)] = { subject: subject, name: name, id: id };
    var values = { '連鎖ID': id, '背景史主体': subject, '連鎖名': name, deleted: false, '作品': input.work };
    chainAppends.push(chainHeaders.map(function (header) {
      return values.hasOwnProperty(header) ? values[header] : '';
    }));
  });

  var index = {};
  (input.links || []).forEach(function (row, i) { index[text(row[col('link_id')])] = i; });

  var updates = [];
  var appends = [];
  (input.edits || []).forEach(function (edit, n) {
    var where = (edit.link_id ? '背景史 ' + edit.link_id : '新しい背景史（' + (n + 1) + ' 件目）') + ': ';
    var existing = edit.link_id && bgHas_(index, text(edit.link_id)) ? index[text(edit.link_id)] : undefined;
    if (edit.link_id && existing === undefined) {
      errors.push(where + 'シートに見つかりません（画面を開き直してください）');
      return;
    }
    var row = existing === undefined ? headers.map(function () { return ''; }) : input.links[existing].slice();
    if (edit.deleted) {
      if (existing === undefined) return;  // 足す前に消した行は、書かない
      row[col('deleted')] = true;
      updates.push({ index: existing, row: row });
      return;
    }

    var chain = bgHas_(chains, text(edit.chainId)) ? chains[text(edit.chainId)] : null;
    if (!chain) {
      errors.push(where + '連鎖が一覧にありません: ' + text(edit.chainId));
      return;
    }
    var scene = bgHas_(scenes, text(edit.scene)) ? scenes[text(edit.scene)] : null;
    if (!scene) {
      errors.push(where + '本編シーンにない通し番号です: ' + text(edit.scene));
      return;
    }
    BACKGROUND_ELEMENTS.forEach(function (element) {
      var columns = BACKGROUND_ELEMENT_COLUMNS[element.key];
      var chosen = (edit.elements && edit.elements[element.key]) || { majors: [], minors: [] };
      var found = backgroundOutOfVocabulary(input.vocab, element.key, (chosen.majors || []).join(','),
        (chosen.minors || []).join(','));
      found.majors.concat(found.minors).forEach(function (word) {
        errors.push(where + columns.label + 'の「' + word + '」は語彙に無い');
      });
      found.misplaced.forEach(function (word) {
        errors.push(where + columns.label + 'の小カテゴリ「' + word + '」は、選んだ大カテゴリの下に無い');
      });
      row[col(columns.major)] = splitBackgroundList((chosen.majors || []).join(',')).join(',');
      row[col(columns.minor)] = splitBackgroundList((chosen.minors || []).join(',')).join(',');
    });

    row[col('連鎖ID')] = chain.id || text(edit.chainId);
    row[col('背景史主体')] = chain.subject;
    row[col('連鎖名')] = chain.name;
    row[col('シーン')] = Number(text(edit.scene));
    // 物語の中・小カテゴリは本編シーンの値に合わせる（検査の「本編シーンと中カテゴリが違う」を出さない）
    row[col('中カテゴリ')] = text(scene['中カテゴリ']);
    row[col('小カテゴリ')] = text(scene['小カテゴリ']);
    row[col('確認済')] = true;
    if (existing === undefined) {
      row[col('link_id')] = input.makeId();
      row[col('deleted')] = false;
      row[col('作品')] = input.work;
      appends.push(row);
    } else {
      updates.push({ index: existing, row: row });
    }
  });

  if (errors.length > 0) return { updates: [], appends: [], chainAppends: [], errors: errors };
  return { updates: updates, appends: appends, chainAppends: chainAppends, errors: [] };
}
