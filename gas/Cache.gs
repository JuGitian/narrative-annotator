/**
 * ビューワー用データのキャッシュ。
 *
 * シート読み取り（getRange().getValues()）が遅延の主因なので、
 * ページ単位のビューワーデータと panel_id → 行番号のマップを
 * CacheService に持つ。シートへ書き込む操作の後は必ず無効化する。
 *
 * CacheService は1キー100KB・全体10MBの上限があるため、
 * 収まらないものは素直にキャッシュしない（正しさを優先する）。
 */

// キャッシュの保持時間（秒）。作業セッションを跨いで効くように長めにとる
var CACHE_TTL_SECONDS = 21600; // 6時間

// v3: シーンの始まりの番号（startScene）を足した。中身の形を変えたら番号を上げる
var CACHE_KEY_PREFIX_PAGE = 'viewerData_v3_';
var CACHE_KEY_ROW_INDEX = 'panelRowIndex_v2';

// 無効化に使う世代番号の置き場。キーを列挙して消す方式は、作品名や巻数が
// 変わると古いキーを消し漏らし、直したのに古い内容が出続ける。世代番号を
// キーに混ぜ、無効化は番号を1つ進めるだけにする（消し漏れが起きない）
var CACHE_GENERATION_PROPERTY_KEY = 'VIEWER_CACHE_GENERATION';

// CacheService の1キーあたりの上限（100KB）に対する安全側の閾値
var CACHE_MAX_VALUE_BYTES = 90000;

/**
 * ドキュメントキャッシュを返す。
 *
 * トリガー実行など文脈によっては getDocumentCache() が null を返すため、
 * その場合はスクリプトキャッシュにフォールバックする
 * （キャッシュが使えないだけで処理は止めない）。
 *
 * @return {GoogleAppsScript.Cache.Cache} 使えるキャッシュ
 * @private
 */
function documentCache_() {
  return CacheService.getDocumentCache() || CacheService.getScriptCache();
}

/**
 * キャッシュから JSON を読む。
 * @param {string} key キャッシュキー
 * @return {?Object} 値。無ければ null
 * @private
 */
function cacheGetJson_(key) {
  var cached = documentCache_().get(key);
  if (!cached) return null;
  try {
    return JSON.parse(cached);
  } catch (error) {
    return null; // 壊れたキャッシュは無視して読み直す
  }
}

/**
 * キャッシュへ JSON を書く。上限を超える場合は書かない。
 * @param {string} key キャッシュキー
 * @param {Object} value 保存する値
 * @private
 */
function cachePutJson_(key, value) {
  var text = JSON.stringify(value);
  if (text.length > CACHE_MAX_VALUE_BYTES) return;
  documentCache_().put(key, text, CACHE_TTL_SECONDS);
}

/**
 * panel_id → 行番号のマップを返す（キャッシュ優先）。
 *
 * focusRow が毎回 createTextFinder で列を走査していたのを置き換える。
 *
 * @return {Object<string, number>} panel_id → 行番号（1始まり）
 */
function getPanelRowIndex() {
  var cached = cacheGetJson_(rowIndexCacheKey_());
  if (cached) return cached;

  var sheet = panelsSheetFor_(null);
  var index = {};
  if (sheet && sheet.getLastRow() >= 2) {
    var ids = sheet
      .getRange(2, PANELS_COL.PANEL_ID, sheet.getLastRow() - 1, 1)
      .getValues();
    ids.forEach(function (row, offset) {
      var panelId = String(row[0] || '');
      if (panelId !== '') index[panelId] = offset + 2;
    });
  }
  cachePutJson_(rowIndexCacheKey_(), index);
  return index;
}

/**
 * 現在のキャッシュ世代を返す。
 * @return {string} 世代番号
 * @private
 */
function cacheGeneration_() {
  var props = PropertiesService.getDocumentProperties() ||
    PropertiesService.getScriptProperties();
  return props.getProperty(CACHE_GENERATION_PROPERTY_KEY) || '0';
}

/**
 * ページ単位のビューワーデータのキャッシュキーを作る。
 * @param {string} work 作品名
 * @param {string} volume 巻数
 * @param {number} page ページ番号
 * @return {string} キャッシュキー
 * @private
 */
function pageCacheKey_(work, volume, page) {
  return CACHE_KEY_PREFIX_PAGE + cacheGeneration_() + '_' +
    pageKey(work, volume, page);
}

/**
 * 行番号マップのキャッシュキーを作る。
 * @return {string} キャッシュキー
 * @private
 */
function rowIndexCacheKey_() {
  return CACHE_KEY_ROW_INDEX + '_' + cacheGeneration_();
}

/**
 * ビューワー関連のキャッシュを全て捨てる。
 *
 * シートへ書き込む操作（検出の取込・順序/シーン/編集の保存・整理・
 * データ消去）の後に必ず呼ぶこと。呼び忘れると古い内容が表示される。
 *
 * 世代番号を1つ進めるだけで、既存のキーは参照されなくなる。キーを
 * 列挙して消す方式だと、作品名や巻数が変わったときに消し漏れる。
 */
function clearViewerCache() {
  var props = PropertiesService.getDocumentProperties() ||
    PropertiesService.getScriptProperties();
  var next = Number(props.getProperty(CACHE_GENERATION_PROPERTY_KEY) || '0') + 1;
  props.setProperty(CACHE_GENERATION_PROPERTY_KEY, String(next));
}
