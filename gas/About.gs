/**
 * 「このツールについて」: ライセンスとソースコードの場所を表示する。
 *
 * API はコマ検出に Ultralytics YOLO（AGPL-3.0）を使うため、本ツールも
 * AGPL-3.0 で公開している。頒布先の利用者は API をネットワーク越しに使うので、
 * 第13条により、利用者がソースを入手できるよう画面から場所を示す。
 * データに触れない操作なので、移行前でも止めない（stopIfNotMigrated_ を呼ばない）。
 */

// 公開リポジトリ（開発用の中身だけを scripts/publish_public.sh で出している）
var SOURCE_CODE_URL = 'https://github.com/JuGitian/narrative-annotator';

/**
 * ライセンスとソースコードの場所をダイアログで表示する。
 */
function showAbout() {
  SpreadsheetApp.getUi().alert(
    'このツールについて',
    'NarrativeAnnotator（漫画のコマ検出と物語構造のアノテーション）\n\n' +
    'ライセンス: GNU AGPL-3.0\n' +
    'ソースコード: ' + SOURCE_CODE_URL + '\n\n' +
    'コマ検出に Ultralytics YOLO（AGPL-3.0）を使っているため、' +
    '本ツールも AGPL-3.0 で公開しています。' +
    'コマ検出のモデルは Manga109-s データセットで学習したものです。',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}
