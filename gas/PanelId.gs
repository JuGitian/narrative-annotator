/**
 * panel_id 発行ユーティリティ（GAS 版）。
 *
 * panel_id はコマを一意に識別する不変キー。形式は `p{page:03d}-{rand4}`
 * （例: "p001-a3f9"）。Python 側（api/panel_id.py）と同一形式を保つこと。
 */

var PANEL_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
var PANEL_ID_SUFFIX_LENGTH = 4;
var PANEL_ID_PATTERN = /^p\d{3,}-[0-9a-z]{4}$/;

/**
 * 新しい panel_id を発行する。
 * @param {number} page ページ番号（1始まり）
 * @return {string} `p{page:03d}-{rand4}` 形式の panel_id
 */
function newPanelId(page) {
  if (!Number.isInteger(page) || page < 1) {
    throw new Error('page must be an integer >= 1, got ' + page);
  }
  var suffix = '';
  for (var i = 0; i < PANEL_ID_SUFFIX_LENGTH; i++) {
    suffix += PANEL_ID_ALPHABET.charAt(
      Math.floor(Math.random() * PANEL_ID_ALPHABET.length)
    );
  }
  var pageStr = String(page);
  while (pageStr.length < 3) {
    pageStr = '0' + pageStr;
  }
  return 'p' + pageStr + '-' + suffix;
}

/**
 * 文字列が panel_id 形式に一致するか判定する。
 * @param {string} panelId 判定対象の文字列
 * @return {boolean} 形式に完全一致すれば true
 */
function isValidPanelId(panelId) {
  return PANEL_ID_PATTERN.test(String(panelId));
}
