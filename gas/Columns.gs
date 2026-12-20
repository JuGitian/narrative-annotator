/**
 * 列番号の定数定義（1始まり）。
 *
 * 列構成の契約は docs/IMPLEMENTATION_PLAN.md §1 と Setup.gs のヘッダ定義。
 * 行番号・配列インデックスではなく panel_id でコマを識別すること（CLAUDE.md）。
 */

// 分析者が入力する列（A〜O）→ 参考値（P〜Q）→ システム専用（R〜V・既定
// 非表示）→ 作品（W）の順に並べる。あらすじ・登場人物・感情は分析者が
// 埋める欄なので、備考の直後にまとめる
var PANELS_COL = {
  VOLUME: 1,        // A 巻数
  TITLE: 2,         // B タイトル
  SCENE: 3,         // C シーン
  PAGE: 4,          // D ページ
  KOMA: 5,          // E コマ（巻の中での通し番号）
  SUBJECT: 6,       // F 主語
  MID_CAT: 7,       // G 中カテゴリ
  SUB_CAT: 8,       // H 小カテゴリ
  OBJECT: 9,        // I 目的語
  NOTE: 10,         // J 備考
  SYNOPSIS: 11,     // K あらすじ（シーン単位）
  SCENE_CHARS: 12,  // L シーンの登場人物（「,」区切り）
  PANEL_CHARS: 13,  // M コマの登場人物（「,」区切り）
  SCENE_EMOTION: 14, // N シーンの感情（主体:感情:客体 を「,」区切り）
  PANEL_EMOTION: 15, // O コマの感情（同じ書式）
  CONF: 16,         // P conf（コマ検出の確信度）
  CHECKED: 17,      // Q 確認済
  PANEL_ID: 18,     // R panel_id（不変キー・非表示）
  ORDER: 19,        // S ページ内読み順（非表示）
  BBOX_AI: 20,      // T 検出結果。上書き禁止（非表示）
  BBOX_FINAL: 21,   // U 人手修正後（非表示）
  DELETED: 22,      // V 論理削除フラグ（非表示）
  WORK: 23          // W 作品名
};

var PANELS_COLUMN_COUNT = 23;

// ページは（作品, 巻, ページ番号）で識別する。1つのスプレッドシートで
// 複数作品を扱い、巻をまたぐとページ番号が 1 から振り直されるため、
// 3つ揃わないとページは特定できない。
// 作品・巻の列は末尾に足す（既存データの列位置を崩さないため。8〜10 は
// Structure.gs が使う構造情報の列）
var PAGES_COL = {
  PAGE: 1,
  IMAGE_FILE_ID: 2,
  WIDTH: 3,
  HEIGHT: 4,
  COVERAGE: 5,
  PANEL_COUNT: 6,
  IS_SPREAD: 7,
  VOLUME: 11,
  WORK: 12
};

var PAGES_COLUMN_COUNT = 12;

