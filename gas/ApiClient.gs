/**
 * Cloud Run API の呼び出し。
 *
 * エンドポイント URL と API キーは Script Properties に置く
 * （コードに直書きしない。CLAUDE.md）:
 *   API_URL          … Cloud Run のベース URL（例 https://xxx.a.run.app）
 *   API_KEY          … X-Api-Key の値
 *   PAGES_FOLDER_ID  … ページ画像を置く Drive フォルダ ID（任意）
 */

/**
 * Script Properties から API 設定を読む。
 * @return {{url: string, key: string, folderId: string|null}} API 設定
 * @private
 */
function getApiConfig_() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('API_URL');
  var key = props.getProperty('API_KEY');
  if (!url || !key) {
    throw new Error(
      'Script Properties に API_URL と API_KEY を設定してください' +
      '（拡張機能 → Apps Script → プロジェクトの設定）'
    );
  }
  return {
    url: url.replace(/\/+$/, ''),
    key: key,
    folderId: props.getProperty('PAGES_FOLDER_ID')
  };
}

// UrlFetchApp のタイムアウト（約60秒・変更不可）に収めるための1回あたりのページ数
var DETECT_PAGES_PER_CALL = 3;

/**
 * POST /detect を呼ぶ。
 * @param {Object} payload API 契約どおりのリクエストボディ
 * @return {Object} レスポンス JSON
 * @private
 */
function callDetectApi_(payload) {
  var config = getApiConfig_();
  var response = UrlFetchApp.fetch(config.url + '/detect', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Api-Key': config.key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200) {
    throw new Error('API エラー (' + code + '): ' + response.getContentText());
  }
  return JSON.parse(response.getContentText());
}

/**
 * GET /health でコンテナをウォームアップする（コールドスタート対策）。
 * 失敗しても検出処理は続行する。
 * @private
 */
function warmUpApi_() {
  try {
    var config = getApiConfig_();
    UrlFetchApp.fetch(config.url + '/health', { muteHttpExceptions: true });
  } catch (ignored) {
    // ウォームアップ失敗は致命的でない
  }
}


/**
 * POST /page-images を呼ぶ（ページ画像だけを取得する）。
 * @param {Object} payload リクエストボディ
 * @return {Object} レスポンス JSON
 * @private
 */
function callPageImagesApi_(payload) {
  var config = getApiConfig_();
  var response = UrlFetchApp.fetch(config.url + '/page-images', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Api-Key': config.key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  if (code !== 200) {
    throw new Error('API エラー (' + code + '): ' +
      response.getContentText().slice(0, 300));
  }
  return JSON.parse(response.getContentText());
}

/**
 * 検出モデルを先に読み込ませる（コールドスタート対策）。
 *
 * モデルは初回推論時に遅延ロードされ、最初の /detect が数分かかる。
 * 検出を始める前に呼んでおくと、その待ちを肩代わりできる。
 * 失敗しても検出自体は続行する。
 * @private
 */
function warmUpDetector_() {
  try {
    var config = getApiConfig_();
    UrlFetchApp.fetch(config.url + '/warmup', {
      method: 'post',
      headers: { 'X-Api-Key': config.key },
      muteHttpExceptions: true
    });
  } catch (ignored) {
    // ウォームアップ失敗は致命的でない
  }
}

/**
 * Drive の URL や余計なパスが付いた入力からファイル ID を取り出す。
 *
 * 対応形式:
 * - https://drive.google.com/file/d/<ID>/view?usp=...
 * - https://drive.google.com/open?id=<ID>
 * - <ID>/view や <ID> そのもの
 *
 * @param {string} text 入力文字列
 * @return {string} ファイル ID。読み取れなければ空文字
 * @private
 */
function normalizeDriveFileId_(text) {
  var value = String(text).trim();
  var match = value.match(/\/d\/([A-Za-z0-9_-]{10,})/) ||
    value.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (match) return match[1];
  var bare = value.split(/[\/?#]/)[0];
  return /^[A-Za-z0-9_-]{10,}$/.test(bare) ? bare : '';
}


/**
 * PDF の共有先として使うサービスアカウントのメールアドレスを返す。
 *
 * Drive は「存在しない」と「共有されていない」をどちらも 404 で返すため、
 * 共有先を利用者に示せないと原因にたどり着けない。1回引いたら
 * Script Properties に覚える（毎回の往復を避ける）。
 *
 * @return {string} メールアドレス。取得できなければ空文字
 * @private
 */
function getServiceAccountEmail_() {
  var props = PropertiesService.getScriptProperties();
  var cached = props.getProperty('API_SERVICE_ACCOUNT');
  if (cached) return cached;

  try {
    var config = getApiConfig_();
    var response = UrlFetchApp.fetch(config.url + '/service-account', {
      headers: { 'X-Api-Key': config.key },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) return '';
    var email = String(JSON.parse(response.getContentText()).email || '');
    if (email) props.setProperty('API_SERVICE_ACCOUNT', email);
    return email;
  } catch (ignored) {
    // 取得できなくても処理は続ける（案内が出ないだけ）
    return '';
  }
}
