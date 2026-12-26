#!/usr/bin/env bash
# scripts/check_lab_terms.sh のテスト。
#
# 研究室の物語構造カテゴリ定義（data/taxonomy.json。コミットしない）の語が、コミットする
# ファイルに入っていないかを、コミットの前に調べる。定義の語は架空のものを使う。
#
# 実行: bash scripts/tests/test_check_lab_terms.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/check_lab_terms.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILED=0
PASSED=0
pass() { PASSED=$((PASSED + 1)); echo "  ok: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  NG: $1" >&2; }

export GIT_CONFIG_GLOBAL="${WORK}/gitconfig"
git config --global init.defaultBranch main
git config --global user.name "dev"
git config --global user.email "dev@example.org"

REPO="${WORK}/repo"
git init -q "$REPO"
mkdir -p "${REPO}/docs" "${REPO}/data"
printf '{"version":"t","note":"研究室の定義。含めないこと","categories":[{"domain":"領域甲","mid":"架空の中分類","subs":["架空の小分類","短い"]}]}' \
  > "${REPO}/data/taxonomy.json"
echo "普通の文" > "${REPO}/docs/A.md"
git -C "$REPO" add docs/A.md

run_check() {
  (cd "$REPO" && env "$@" bash "$SCRIPT" > "${WORK}/out.log" 2>&1)
  RC=$?
}

# 1. 定義の語が無ければ通る
run_check
if [[ $RC -eq 0 ]]; then pass "定義の語が無ければ通る"; else fail "定義の語が無ければ通る (rc=$RC)"; cat "${WORK}/out.log" >&2; fi

# 2. コミットするファイルに 4 字以上の定義の語があれば止め、ファイル名は出し、語は出さない
echo "| 1 | 架空の小分類 |" > "${REPO}/docs/B.md"
git -C "$REPO" add docs/B.md
run_check
if [[ $RC -ne 0 ]] && grep -q "docs/B.md" "${WORK}/out.log" && ! grep -q "架空の小分類" "${WORK}/out.log"; then
  pass "定義の語があれば止め、語は画面に出さない"
else
  fail "定義の語があれば止め、語は画面に出さない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi
git -C "$REPO" rm -q --cached docs/B.md && rm "${REPO}/docs/B.md"

# 3. 3 字以下の語（普通の言葉として使う）では止めない
echo "短い説明" > "${REPO}/docs/C.md"
git -C "$REPO" add docs/C.md
run_check
if [[ $RC -eq 0 ]]; then pass "3 字以下の語では止めない"; else fail "3 字以下の語では止めない (rc=$RC)"; cat "${WORK}/out.log" >&2; fi

# 4. 定義のファイルが無い場所（CI・ほかの人の手元）では、調べずに通す
run_check TAXONOMY_FILE="${WORK}/none.json"
if [[ $RC -eq 0 ]] && grep -q "調べません" "${WORK}/out.log"; then
  pass "定義のファイルが無ければ、知らせて通す"
else
  fail "定義のファイルが無ければ、知らせて通す (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 5. 引数でファイルを渡せば、そのファイルだけを調べる（ステージしていない物も）
echo "架空の中分類 の話" > "${REPO}/docs/D.md"
run_check
rc_staged=$RC
(cd "$REPO" && bash "$SCRIPT" docs/D.md > "${WORK}/out.log" 2>&1); rc_args=$?
if [[ $rc_staged -eq 0 ]] && [[ $rc_args -ne 0 ]]; then
  pass "引数のファイルを調べる（既定はステージした物だけ）"
else
  fail "引数のファイルを調べる (staged=$rc_staged args=$rc_args)"
fi

# 6. 公開の道具と同じ語の取り出し方を使う（片方だけ直して食い違わないように）
if grep -q "lab_terms.py" "${ROOT}/scripts/publish_public.sh" && grep -q "lab_terms.py" "$SCRIPT"; then
  pass "公開の道具と同じ語の取り出し方を使う"
else
  fail "公開の道具と同じ語の取り出し方を使う"
fi

# 7. フック（リンク）から直接呼べるよう、実行の権限が付いている（git は権限の無いフックを黙って飛ばす）
if [[ "$(git -C "$ROOT" ls-files -s scripts/check_lab_terms.sh | cut -d' ' -f1)" == "100755" ]]; then
  pass "実行の権限が付いている"
else
  fail "実行の権限が付いている"
fi

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ $FAILED -eq 0 ]]
