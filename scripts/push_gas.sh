#!/usr/bin/env bash
# gas/ を複数のスプレッドシート（開発用・頒布用）へまとめて push する。
#
# 開発用と頒布用を分ける運用では、更新が頒布用に届かないのが唯一の弱点。
# 宛先を並べて1コマンドで押し出せるようにして、その弱点を消す。
#
# 宛先は gas/.clasp-targets に「名前<TAB>スクリプトID」で1行ずつ書く。
# スクリプト ID は秘匿情報なのでコミットしない（.gitignore 済み。CLAUDE.md）。
#
#   開発用	1AbC...xyz
#   頒布用	1DeF...uvw
#
# 使い方:
#   ./scripts/push_gas.sh            # 全ての宛先へ
#   ./scripts/push_gas.sh 頒布用      # 名前で絞って
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GAS_DIR="${REPO_DIR}/gas"
TARGETS_FILE="${GAS_DIR}/.clasp-targets"
FILTER="${1:-}"

if [[ ! -f "$TARGETS_FILE" ]]; then
  echo "ERROR: 宛先の一覧がありません: ${TARGETS_FILE}" >&2
  echo "次の形式で作成してください（タブ区切り）:" >&2
  printf '  開発用\\t<スクリプトID>\n' >&2
  printf '  頒布用\\t<スクリプトID>\n' >&2
  echo "スクリプト ID は Apps Script の「プロジェクトの設定」で確認できます。" >&2
  exit 1
fi

# clasp 3.x は rootDir が「.clasp.json のある場所」の内側であることを検査する。
# 設定ファイルを一時ディレクトリに置くと gas/ が外へ出てしまうので、
# リポジトリ直下に置いて rootDir は相対パス（gas）にする。
WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
  rm -f "${REPO_DIR}"/.clasp-push-*.json
}
trap cleanup EXIT

pushed=0
skipped=0
failed=0

while IFS=$'\t' read -r name script_id || [[ -n "${name:-}" ]]; do
  # 空行とコメント行を飛ばす
  [[ -z "${name// }" ]] && continue
  [[ "${name:0:1}" == "#" ]] && continue
  if [[ -z "${script_id:-}" ]]; then
    echo "WARN: スクリプト ID がありません（${name}）。タブ区切りか確認してください" >&2
    continue
  fi
  if [[ -n "$FILTER" && "$name" != "$FILTER" ]]; then
    skipped=$((skipped + 1))
    continue
  fi

  echo "── ${name} へ push"
  target_dir="${WORK_DIR}/${pushed}_${RANDOM}"
  mkdir -p "$target_dir"
  # 既定の .clasp.json（開発用）を上書きしないよう別名にする
  config="${REPO_DIR}/.clasp-push-${pushed}-${RANDOM}.json"
  printf '{"scriptId":"%s","rootDir":"gas"}\n' "$script_id" > "$config"

  if (cd "$REPO_DIR" && clasp push -f -P "$config") > "${target_dir}/log" 2>&1; then
    echo "   OK（$(grep -c '└─' "${target_dir}/log" || echo 0) ファイル）"
    pushed=$((pushed + 1))
  else
    echo "   失敗:" >&2
    sed 's/^/     /' "${target_dir}/log" >&2
    failed=$((failed + 1))
  fi
done < "$TARGETS_FILE"

echo
echo "完了: ${pushed} 件に push / ${skipped} 件を対象外 / ${failed} 件失敗"
if [[ "$failed" -gt 0 ]]; then
  exit 1
fi
if [[ "$pushed" -eq 0 ]]; then
  echo "WARN: push した宛先がありません。名前の指定を確認してください" >&2
  exit 1
fi

echo
echo "利用者にはスプレッドシートの再読み込みを案内してください。"
echo "列を増やす変更をした場合は「初期セットアップ」の実行も必要です。"
