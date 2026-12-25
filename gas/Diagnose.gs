/**
 * データの状況を数えて表示する。
 *
 * 「ビューワーに出ない」「行が入っていない」という症状は、シートに行が
 * 無いのか、あるのに絞り込みで外れているのかで原因が全く違う。推測せず
 * 実数を見られるようにする。頒布先で問題が起きたときの最初の一手にも
 * なる（配布者はシートを覗けない）。
 */

/**
 * メニュー「データの状況を確認」。
 */
function showDataDiagnosis() {
  var report = buildDataDiagnosis();
  SpreadsheetApp.getUi().alert('データの状況', report, SpreadsheetApp.getUi().ButtonSet.OK);
}

/**
 * 各シートの実数を集めて、そのまま読める文にする。
 * @return {string} 表示用の文
 */
function buildDataDiagnosis() {
  var work = getActiveWork();
  var lines = [];

  lines.push('■ 分析対象');
  var works = readWorks();
  lines.push('  登録: ' + (works.map(function (w) { return w.name; }).join('、') || 'なし'));
  lines.push('  作業対象: ' + (work || '未設定'));
  // 共有ドライブに置いたつもりでマイドライブに作られている事故を防ぐ
  var root = PropertiesService.getScriptProperties()
    .getProperty(DATA_ROOT_PROPERTY_KEY);
  lines.push('  データの保存先: ' + (root
    ? 'https://drive.google.com/drive/folders/' + root
    : '未設定（初回の「分析対象を追加」で自動作成されます）'));
  lines.push('');

  var novels = works.filter(isNovelWork);
  // 小説だけのときにコマやページの 0 行を並べると、コマ検出が要るように見える
  if (novels.length < works.length || works.length === 0) {
    mangaDiagnosisLines_(work).forEach(function (line) { lines.push(line); });
  }
  if (novels.length > 0) {
    novelDiagnosisLines_(novels).forEach(function (line) { lines.push(line); });
  }

  lines.push('■ 作品ごとのシート');
  if (works.length === 0) {
    lines.push('  （分析対象が未登録）');
  }
  works.forEach(function (work) {
    var names = WORK_SHEET_KINDS
      .filter(function (kind) { return existingWorkSheet_(kind, work.name); })
      .map(function (kind) { return workSheetName(kind, workSuffixFor_(work.name)); });
    lines.push('  ' + work.name + ': ' + (names.join(' / ') || '（まだ無し）'));
  });

  return lines.join('\n');
}

/**
 * 漫画の作品のコマ・ページ・ビューワー・話構成の数を、表示用の文にする。
 * @param {string} work 作業対象の作品名
 * @return {string[]} 表示用の行
 * @private
 */
function mangaDiagnosisLines_(work) {
  var lines = [];

  lines.push('■ panels（コマ）');
  var panels = summarizePanels_();
  lines.push('  総行数: ' + panels.total);
  if (panels.total === 0) {
    lines.push('  → コマが1行もありません。「コマ検出を実行」が必要です');
  }
  panels.groups.forEach(function (group) {
    lines.push('  ' + (group.work || '(作品なし)') + ' / ' +
      (group.volume || '(巻なし)') + ': ' + group.count + '行 / ' +
      group.pageCount + 'ページ（p.' + group.minPage + '〜p.' + group.maxPage + '）' +
      (group.deleted > 0 ? ' / 論理削除 ' + group.deleted + '行' : '') +
      ' / 枠あり ' + group.withBbox + '行');
    if (group.withBbox < group.count - group.deleted) {
      lines.push('    → 枠（bbox）の無い行があります。ビューワーに枠が出ません');
    }
  });
  lines.push('');

  lines.push('■ pages（ページ）');
  var pages = summarizePages_();
  lines.push('  総行数: ' + pages.total +
    ' / 画像あり ' + pages.withImage + ' / 画像なし ' + pages.withoutImage);
  pages.groups.forEach(function (group) {
    lines.push('  ' + (group.work || '(作品なし)') + ' / ' +
      (group.volume || '(巻なし)') + ': ' + group.count + '行');
  });
  lines.push('');

  // コマのビューワーは漫画だけ。小説が作業対象なら 0 ページで当たり前
  if (!isNovelWork(findWork_(work))) {
    viewerDiagnosisLines_(work, panels.total)
      .forEach(function (line) { lines.push(line); });
  }

  lines.push('■ chapters（話構成）: ' +
    collectWorkSheetRows_('chapters', CHAPTERS_HEADERS.length).length + '行');
  lines.push('');
  return lines;
}

/**
 * コマのビューワーに出るページの数と、先頭ページの中身を、表示用の文にする。
 * @param {string} work 作業対象の作品名
 * @param {number} panelTotal 全作品のコマの行数
 * @return {string[]} 表示用の行
 * @private
 */
function viewerDiagnosisLines_(work, panelTotal) {
  var lines = [];

  lines.push('■ ビューワーに出るページ');
  var bootstrap = getViewerBootstrap(work);
  lines.push('  ' + bootstrap.pages.length + 'ページ');
  if (bootstrap.pages.length === 0 && panelTotal > 0) {
    lines.push('  → コマはあるのに0ページです。pages と panels で');
    lines.push('     作品名か巻数が食い違っている可能性があります');
  }
  if (bootstrap.pages.length > 0) {
    var first = bootstrap.pages[0];
    var last = bootstrap.pages[bootstrap.pages.length - 1];
    lines.push('  範囲: ' + (first.volume || '') + ' p.' + first.page +
      ' 〜 ' + (last.volume || '') + ' p.' + last.page);
  }
  if (bootstrap.pages.length > 0) {
    var sample = bootstrap.pages[0];
    var data = getViewerData(sample.work, sample.volume, sample.page);
    lines.push('  先頭ページの中身: コマ ' + data.panels.length + '件 / 画像 ' +
      (data.imageFileId ? 'あり' : 'なし'));
    if (data.panels.length === 0) {
      lines.push('  → コマ0件です。pages と panels の作品名・巻数が');
      lines.push('     食い違っています。生の値を続けて示します');
      lines.push('');
      pageMatchLines_(sample).forEach(function (line) { lines.push(line); });
    }
  }
  lines.push('');
  return lines;
}

/**
 * 小説の作品の段落の数と、分析済みの数を、表示用の文にする。
 *
 * 分析済みはシーン番号の入った段落（AI 分析が続きを決めるときと同じ見方。
 * NovelLogic.gs）。論理削除した段落は、分析済みにも残りにも数えない。
 *
 * @param {Array<{name: string}>} novels 小説の作品
 * @return {string[]} 表示用の行
 * @private
 */
function novelDiagnosisLines_(novels) {
  var lines = ['■ paragraphs（小説の段落）'];

  novels.forEach(function (novel) {
    var sheet = existingWorkSheet_('paragraphs', novel.name);
    var rows = sheet ? readParagraphRows_(sheet) : [];
    if (rows.length === 0) {
      lines.push('  ' + novel.name + ': 0段落');
      lines.push('    → 段落がありません。メニュー「小説」→「小説を取り込む」が必要です');
      return;
    }

    var volumes = [];
    var byVolume = {};
    rows.forEach(function (row) {
      var volume = String(row[PARAGRAPHS_COL.VOLUME - 1] || '');
      if (!byVolume[volume]) {
        byVolume[volume] = { count: 0, analyzed: 0, deleted: 0 };
        volumes.push(volume);
      }
      var group = byVolume[volume];
      if (String(row[PARAGRAPHS_COL.DELETED - 1]).toUpperCase() === 'TRUE') {
        group.deleted += 1;
        return;
      }
      group.count += 1;
      if (sceneKey_(row[PARAGRAPHS_COL.SCENE - 1]) !== null) group.analyzed += 1;
    });

    volumes.forEach(function (volume) {
      var group = byVolume[volume];
      lines.push('  ' + novel.name + ' / ' + (volume || '(巻なし)') + ': ' +
        group.count + '段落 / 分析済み ' + group.analyzed +
        (group.deleted > 0 ? ' / 論理削除 ' + group.deleted : ''));
      if (group.analyzed < group.count) {
        lines.push('    → まだ分析していない段落が ' + (group.count - group.analyzed) +
          ' あります。メニュー「小説」→「AIで物語構造を分析（小説）」で続きから進みます');
      }
    });
  });
  lines.push('');
  return lines;
}

/**
 * 全作品のコマのシートを、作品・巻ごとに数える。
 *
 * シートは作品ごとに分かれているので、全作品ぶんを集めてから数える。
 * 行に作品名は残してあるので、集計の仕方は分ける前と同じ。
 *
 * @return {{total: number, groups: Array<Object>}} 集計
 * @private
 */
function summarizePanels_() {
  var values = collectWorkSheetRows_('panels', PANELS_COLUMN_COUNT);
  if (values.length === 0) return { total: 0, groups: [] };

  var byGroup = {};
  var total = 0;

  values.forEach(function (row) {
    var page = Number(row[PANELS_COL.PAGE - 1]);
    var panelId = String(row[PANELS_COL.PANEL_ID - 1] || '');
    // 見出し下の空行を数えない
    if (!panelId && !(page >= 1)) return;
    total += 1;

    var key = String(row[PANELS_COL.WORK - 1] || '') + '\u0000' +
      String(row[PANELS_COL.VOLUME - 1] || '');
    if (!byGroup[key]) {
      byGroup[key] = {
        work: String(row[PANELS_COL.WORK - 1] || ''),
        volume: String(row[PANELS_COL.VOLUME - 1] || ''),
        count: 0, deleted: 0, withBbox: 0, pages: {},
        minPage: Infinity, maxPage: 0
      };
    }
    var group = byGroup[key];
    group.count += 1;
    if (row[PANELS_COL.DELETED - 1] === true) group.deleted += 1;
    // 表示は bbox_final || bbox_ai。どちらも無い行は枠を描けない
    var hasBbox = String(row[PANELS_COL.BBOX_FINAL - 1] || '') !== '' ||
      String(row[PANELS_COL.BBOX_AI - 1] || '') !== '';
    if (hasBbox) group.withBbox += 1;
    if (page >= 1) {
      group.pages[page] = true;
      group.minPage = Math.min(group.minPage, page);
      group.maxPage = Math.max(group.maxPage, page);
    }
  });

  var groups = Object.keys(byGroup).map(function (key) {
    var group = byGroup[key];
    group.pageCount = Object.keys(group.pages).length;
    if (group.minPage === Infinity) group.minPage = 0;
    return group;
  });
  return { total: total, groups: groups };
}

/**
 * 全作品のページのシートを、作品・巻ごとに数える。
 * @return {{total: number, withImage: number, withoutImage: number,
 *     groups: Array<Object>}} 集計
 * @private
 */
function summarizePages_() {
  var values = collectWorkSheetRows_('pages', PAGES_COLUMN_COUNT);
  if (values.length === 0) {
    return { total: 0, withImage: 0, withoutImage: 0, groups: [] };
  }

  var byGroup = {};
  var total = 0;
  var withImage = 0;

  values.forEach(function (row) {
    var page = Number(row[PAGES_COL.PAGE - 1]);
    if (!(page >= 1)) return;
    total += 1;
    if (String(row[PAGES_COL.IMAGE_FILE_ID - 1] || '') !== '') withImage += 1;

    var key = String(row[PAGES_COL.WORK - 1] || '') + '\u0000' +
      String(row[PAGES_COL.VOLUME - 1] || '');
    if (!byGroup[key]) {
      byGroup[key] = {
        work: String(row[PAGES_COL.WORK - 1] || ''),
        volume: String(row[PAGES_COL.VOLUME - 1] || ''),
        count: 0
      };
    }
    byGroup[key].count += 1;
  });

  return {
    total: total,
    withImage: withImage,
    withoutImage: total - withImage,
    groups: Object.keys(byGroup).map(function (key) { return byGroup[key]; })
  };
}

/**
 * 1ページ分の突き合わせを、生の値のまま並べる。
 *
 * 「行はあるのに表示されない」は、作品名や巻数の型・空白の違いで起きる。
 * 見た目が同じでも一致しないため、推測せず値そのものを見せる。
 * 食い違いを検出したときだけ「データの状況を確認」が呼ぶ。
 *
 * @param {{work: string, volume: string, page: number}} sample 調べるページ
 * @return {string[]} 表示用の行
 * @private
 */
function pageMatchLines_(sample) {
  var lines = [];

  lines.push('■ ビューワーが要求する値');
  lines.push('  作品: ' + describeValue_(sample.work));
  lines.push('  巻:   ' + describeValue_(sample.volume));
  lines.push('  ページ: ' + describeValue_(sample.page));
  lines.push('');

  lines.push('■ pages シートで同じページ番号の行');
  var pagesSheet = existingWorkSheet_('pages', sample.work);
  var pageHits = 0;
  if (pagesSheet && pagesSheet.getLastRow() >= 2) {
    pagesSheet.getRange(2, 1, pagesSheet.getLastRow() - 1, PAGES_COLUMN_COUNT)
      .getValues().forEach(function (row) {
        if (Number(row[PAGES_COL.PAGE - 1]) !== Number(sample.page)) return;
        pageHits += 1;
        if (pageHits > 2) return;
        lines.push('  作品: ' + describeValue_(row[PAGES_COL.WORK - 1]));
        lines.push('  巻:   ' + describeValue_(row[PAGES_COL.VOLUME - 1]));
        lines.push('  画像: ' + describeValue_(row[PAGES_COL.IMAGE_FILE_ID - 1]));
        lines.push('  判定: 巻 ' + sameVolume(row[PAGES_COL.VOLUME - 1], sample.volume) +
          ' / 作品 ' + sameWork(row[PAGES_COL.WORK - 1], sample.work));
      });
  }
  lines.push('  該当行数: ' + pageHits);
  lines.push('');

  lines.push('■ panels シートで同じページ番号の行');
  var panelsSheet = existingWorkSheet_('panels', sample.work);
  var panelHits = 0;
  if (panelsSheet && panelsSheet.getLastRow() >= 2) {
    panelsSheet.getRange(2, 1, panelsSheet.getLastRow() - 1, PANELS_COLUMN_COUNT)
      .getValues().forEach(function (row) {
        if (Number(row[PANELS_COL.PAGE - 1]) !== Number(sample.page)) return;
        panelHits += 1;
        if (panelHits > 2) return;
        lines.push('  作品: ' + describeValue_(row[PANELS_COL.WORK - 1]));
        lines.push('  巻:   ' + describeValue_(row[PANELS_COL.VOLUME - 1]));
        lines.push('  bbox_ai: ' + describeValue_(row[PANELS_COL.BBOX_AI - 1]));
        lines.push('  削除: ' + describeValue_(row[PANELS_COL.DELETED - 1]));
        lines.push('  判定: 範囲内 ' + samePanelScope_(row, sample.work, sample.volume));
      });
  }
  lines.push('  該当行数: ' + panelHits);

  return lines;
}

/**
 * 値を型つきで見せる（空文字と空白、数値と文字列を区別するため）。
 * @param {*} value 対象の値
 * @return {string} 表示用
 * @private
 */
function describeValue_(value) {
  if (value === null) return '(null)';
  if (value === undefined) return '(undefined)';
  var text = String(value);
  return '"' + text + '" [' + typeof value + ', ' + text.length + '文字]';
}

/**
 * ある種類のシートを全作品ぶん読み、行をひとまとめにする。
 *
 * @param {string} kind シートの種類
 * @param {number} width 読み取る列数
 * @return {Array<Array<*>>} 全作品の行
 * @private
 */
function collectWorkSheetRows_(kind, width) {
  var rows = [];
  eachWorkSheet_(kind, function (sheet) {
    if (sheet.getLastRow() < 2) return;
    sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues()
      .forEach(function (row) { rows.push(row); });
  });
  return rows;
}
