/**
 * @fileoverview メニュー「承認者の確認（読むだけ）」。
 *
 * 移行の有無・出典・複数巻・伝播の影響をまとめて調べ、次に押すものを示す。
 * シートの値は変えない。移行の前でも止めずに、移行を促す。
 */

/** 読むだけの確認をまとめて行い、結果を画面に出す。 */
function checkForApprover() {
  var result = approverCheckSteps(approverFacts_());
  var html =
    '<div style="font-family: sans-serif; font-size: 13px">' +
    '<p>シートの値は変えていません。</p>' +
    '<p style="font-size: 14px"><b>' + (result.done ? '' : '次に押すもの: ') + escapeHtml_(result.next) + '</b></p>' +
    ((result.rest || []).length > 0
      ? '<p>そのあと: <br>' + result.rest.map(escapeHtml_).join('<br>') + '</p>' : '') +
    '<table style="border-collapse: collapse">' +
    result.items.map(function (item) {
      return '<tr><td style="padding: 2px 8px">' + (item.ok ? '✓' : '✗') + '</td>' +
        '<td style="padding: 2px 8px">' + escapeHtml_(item.label) + '</td>' +
        '<td style="padding: 2px 8px">' + escapeHtml_(item.detail) + '</td></tr>';
    }).join('') +
    '</table>' +
    '<p>手順は docs/APPROVER_TODO.md にあります。</p></div>';
  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(720).setHeight(480),
    '承認者の確認（読むだけ）'
  );
}

/**
 * 「承認者の確認」で調べる事実（移行の有無・出典・複数巻・伝播の影響）を集める。シートの値は変えない。
 * @return {Object} approverCheckSteps に渡す事実
 * @private
 */
function approverFacts_() {
  var facts = { legacyKinds: legacyKindsRemaining_(), works: [] };
  if (facts.legacyKinds.length === 0) {
    facts.works = readWorks().map(function (work) {
      var fact = { name: work.name, kind: work.kind, author: work.author, url: work.sourceUrl,
        volumes: [], analyzedLaterVolumes: [], damage: { total: 0, sure: 0 } };
      if (isNovelWork(work)) return fact;
      var sheet = existingWorkSheet_('panels', work.name);
      if (!sheet || sheet.getLastRow() < 2) return fact;
      var rows = readDamageRows_(sheet);
      rows.forEach(function (row) {
        var volume = String(row.volume || '');
        if (fact.volumes.indexOf(volume) < 0) fact.volumes.push(volume);
      });
      // 最初に取り込んだ巻（シートで最初に出る巻）より後の巻に、分析の値があるか
      fact.volumes.slice(1).forEach(function (volume) {
        var analyzed = rows.some(function (row) {
          return String(row.volume) === volume && (String(row.midCat || '') !== '' || String(row.synopsis || '') !== '');
        });
        if (analyzed) fact.analyzedLaterVolumes.push(volume);
      });
      var items = findPropagationDamage(rows);
      fact.damage = { total: items.length, sure: items.filter(function (item) { return item.sure; }).length };
      return fact;
    });
  }
  return facts;
}
