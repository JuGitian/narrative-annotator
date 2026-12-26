/**
 * @fileoverview 承認者の読むだけの確認を 1 つにまとめる（純粋関数）。
 *
 * docs/APPROVER_TODO.md の読むだけの手順（移行の有無・出典・複数巻・伝播の影響）を
 * まとめて調べ、手順書の順で「次に押すもの」か「ここで終わり」を返す。
 * シートの値を変える操作は、承認者がメニューから押す。
 */

/**
 * 調べた事実から、確認の結果と次に押すものを作る。
 *
 * @param {{legacyKinds: Array<string>, works: Array<{name: string, kind: string, author: string,
 *   url: string, volumes: Array<string>, analyzedLaterVolumes: Array<string>,
 *   damage: {total: number, sure: number}}>}} facts
 * @return {{items: Array<{label: string, ok: boolean, detail: string}>, next: string, done: boolean}}
 */
function approverCheckSteps(facts) {
  if ((facts.legacyKinds || []).length > 0) {
    return {
      items: [{ label: '移行', ok: false, detail: '旧い形式のシートが残っています: ' + facts.legacyKinds.join(', ') }],
      next: 'メニュー「コマ注釈」の一番上の「★ 最初にこれを押す（移行・1回だけ）」（手順 1）。' +
        '済んだら、もう一度この確認を押してください',
      done: false
    };
  }

  var items = [{ label: '移行', ok: true, detail: '済んでいます' }];
  var nexts = [];
  var works = facts.works || [];

  var noCredit = works.filter(function (work) { return !work.author || !work.url; });
  works.forEach(function (work) {
    var missing = noCredit.indexOf(work) >= 0;
    items.push({ label: '出典: ' + work.name, ok: !missing,
      detail: missing ? 'works の「著作者名」「出典URL」が空です' : '書いてあります' });
  });
  if (noCredit.length > 0) {
    nexts.push('works シートの ' + noCredit.map(function (w) { return w.name; }).join('・') +
      ' の行に「著作者名」「出典URL」を書く（手順 2）');
  }

  // API に繋がり、鍵が通るか（AI を使う手順 3〜5 の前に分かるように）。調べていなければ出さない
  var api = facts.api;
  if (api) {
    var apiItem = approverApiItem_(api);
    items.push({ label: 'API', ok: apiItem.ok, detail: apiItem.detail });
    if (!apiItem.ok) nexts.push(apiItem.next);
  }

  var manga = works.filter(function (work) { return !isNovelWorkKind_(work.kind); });
  var multi = manga.filter(function (work) { return (work.analyzedLaterVolumes || []).length > 0; });
  manga.forEach(function (work) {
    if ((work.volumes || []).length < 2) return;
    var later = work.analyzedLaterVolumes || [];
    items.push({ label: '複数巻: ' + work.name, ok: later.length === 0,
      detail: later.length === 0
        ? '2 巻目以降はまだ分析していません（確かめは不要）'
        : later.join('・') + ' に分析の値があります。最初の巻の PDF を見て付けた値かもしれません' });
  });
  if (multi.length > 0) {
    nexts.push('「コマ注釈」→「ビューワーを開く」で ' + multi.map(function (w) {
      return w.name + ' の ' + w.analyzedLaterVolumes.join('・');
    }).join('、') + ' を数ページ開き、画像とあらすじが合うかを見る。合わなければ巻の名前を PMO に知らせる（手順 6）');
  }

  var damaged = manga.filter(function (work) { return work.damage && work.damage.total > 0; });
  manga.forEach(function (work) {
    var damage = work.damage || { total: 0, sure: 0 };
    items.push({ label: '伝播の影響: ' + work.name, ok: damage.total === 0,
      detail: damage.total === 0 ? '怪しいシーンはありません'
        : '怪しいシーン ' + damage.total + '（確度高 ' + damage.sure + '）' });
  });
  if (damaged.length > 0) {
    nexts.push('「ファイル」→「変更履歴」→「変更履歴を表示」で、最初に伝播を実行する前の版のコピーを作る（手順 7）。' +
      '怪しいシーンの一覧は「伝播の影響を調べる（読むだけ）」で出ます');
  }

  if (nexts.length === 0) {
    return { items: items, next: '確認はここで終わりです（手順 6〜12 は要りません）。次は手順書の 3〜5 です', done: true };
  }
  return { items: items, next: nexts[0], done: false, rest: nexts.slice(1) };
}

/**
 * API の確かめの結果を、確認の 1 行と次の手順にする。
 * @param {{status: string, detail: (string|undefined)}} api ok・unset・badkey・unreachable
 * @return {{ok: boolean, detail: string, next: string}}
 * @private
 */
function approverApiItem_(api) {
  var where = '（拡張機能 → Apps Script → プロジェクトの設定 → スクリプト プロパティ）';
  if (api.status === 'ok') return { ok: true, detail: '繋がり、鍵が通ります', next: '' };
  if (api.status === 'unset') {
    return { ok: false, detail: 'API_URL か API_KEY が設定されていません',
      next: 'スクリプト プロパティに API_URL と API_KEY を書く' + where };
  }
  if (api.status === 'badkey') {
    return { ok: false, detail: '鍵が通りません（401）',
      next: 'スクリプト プロパティの API_KEY を、Cloud Run の API_KEY と同じ値に直す' + where };
  }
  return { ok: false, detail: '繋がりません' + (api.detail ? ': ' + api.detail : ''),
    next: 'スクリプト プロパティの API_URL が Cloud Run の URL か確かめる' + where +
      '。合っていれば、しばらく待ってもう一度この確認を押す' };
}

/** 種別の値が小説か（isNovelWork と同じ判定を、種別の文字列だけで行う）。 @private */
function isNovelWorkKind_(kind) {
  return String(kind || '') === '小説';
}
