#!/usr/bin/env bash
# 文字列の ${...} をそのまま探すため、単引用符の中の展開の注意（SC2016）は全体で外す
# shellcheck disable=SC2016
# CI の定義（.github/workflows/*.yml）の安全の条件を固定するテスト。
#
# 背景: 12 月の GitHub Actions の無料枠を使い切り、2026-12-22 からアカウント全体の CI が
# 「支払いの上限」で止まった（JUL-529）。CI はこの Mac の self-hosted runner（ラベル mac-ci）で動かす。
# self-hosted runner はこの Mac の利用者の権限で動くため、次を守る。
#   - Dependabot の PR は self-hosted に回さない（依存の更新のインストール時のスクリプトを、この Mac で動かさない）
#   - pull_request_target を使わない（PR の側のコードを、書き込みの権限つきで動かしうる）
#   - schedule を使わない（定期実行に Actions を使わない）
#   - 依存はジョブごとの venv に入れる（実行の間で依存が残り、前の PR の依存で検査が通るのを防ぐ）
#
# 使い方: bash scripts/tests/test_ci_workflow.sh [ワークフローのディレクトリ]
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1

workflows="${1:-.github/workflows}"
ci="$workflows/ci.yml"
pass=0
fail=0

assert_eq() {
  local expected="$1" actual="$2" label="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass=$((pass + 1))
    echo "  ok: $label"
  else
    fail=$((fail + 1))
    echo "  NG: $label（期待 $expected / 実際 $actual）"
  fi
}

runs_on="$(grep -E '^[[:space:]]+runs-on:' "$ci" | head -1)"

echo "- ci.yml の runs-on"
assert_eq "1" "$(grep -c 'mac-ci' <<<"$runs_on")" "通常のジョブは self-hosted runner（ラベル mac-ci）で動かす"
assert_eq "1" "$(grep -c "dependabot\[bot\]" <<<"$runs_on")" "Dependabot の PR を見分ける"
assert_eq "1" "$(grep -c 'ubuntu-latest' <<<"$runs_on")" "Dependabot の PR は GitHub の runner に回す"
assert_eq "1" "$(grep -c 'github.event.pull_request.user.login' <<<"$runs_on")" \
  "PR の作成者で見分ける（人が再実行しても Dependabot の PR は self-hosted に回らない）"
assert_eq "1" "$(grep -cE '^[[:space:]]+runs-on:' "$ci")" "ジョブは 1 つ（runs-on は 1 か所）"

echo "- self-hosted runner でのキャッシュと依存"
assert_eq "0" "$(grep -cE '^[[:space:]]+cache(-dependency-path)?:' "$ci")" \
  "setup-python のキャッシュを使わない（self-hosted で後処理が止まる）"
assert_eq "1" "$(grep -c "if: runner.environment == 'github-hosted'" "$ci")" \
  "setup-python は GitHub の runner でだけ使う（macOS の self-hosted では /Users/runner に入れようとして失敗する）"
assert_eq "1" "$(grep -c 'python3.11 -m venv "${RUNNER_TEMP}/venv"' "$ci")" \
  "依存はジョブごとの一時の venv（RUNNER_TEMP の下）に入れる"
assert_eq "0" "$(grep -cE '^[[:space:]]*-?[[:space:]]*run:[[:space:]]*(python -m )?pip install' "$ci")" \
  "venv の外の Python に直接 pip install しない"

echo "- 全ワークフローの起動の条件"
assert_eq "0" "$(cat "$workflows"/*.yml | grep -c 'pull_request_target')" "pull_request_target を使わない"
assert_eq "0" "$(cat "$workflows"/*.yml | grep -cE '^[[:space:]]*schedule:')" "schedule（cron）を使わない"

echo "成功 ${pass} 件 / 失敗 ${fail} 件"
[[ "$fail" -eq 0 ]]
