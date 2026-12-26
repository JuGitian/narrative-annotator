#!/usr/bin/env bash
# scripts/run_approved_checks.sh のテスト。
#
# 承認待ちの有料の確かめを 1 コマンドで流す道具。テストでは Python をスタブにし、
# AI を呼ばない。既定は計画と見込みを出すだけで、承認の記録なしには流さないことを確かめる。
#
# 実行: bash scripts/tests/test_run_approved_checks.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/run_approved_checks.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILED=0
PASSED=0
pass() { PASSED=$((PASSED + 1)); echo "  ok: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  NG: $1" >&2; }

# 呼ばれた引数を 1 行ずつ残す偽の Python
cat > "${WORK}/python" <<'PY'
#!/usr/bin/env bash
echo "$*" >> "${CALLS_LOG}"
PY
chmod +x "${WORK}/python"
export CALLS_LOG="${WORK}/calls.log"

run() {
  : > "$CALLS_LOG"
  (cd "$ROOT" && env PYTHON="${WORK}/python" "$@" bash "$SCRIPT" "${ARGS[@]}" > "${WORK}/out.log" 2>&1)
  RC=$?
}

# 1. 引数なしは、計画と費用の見込みを出すだけで、何も呼ばない
ARGS=(prompt)
run
if [[ $RC -eq 0 ]] && [[ ! -s "$CALLS_LOG" ]] && grep -q "約 12 円" "${WORK}/out.log" && grep -q -- "--run" "${WORK}/out.log"; then
  pass "既定は計画と見込みだけで、何も呼ばない"
else
  fail "既定は計画と見込みだけで、何も呼ばない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 2. --run でも、承認の記録（APPROVED_IN）が無ければ流さない
ARGS=(prompt --run)
run
if [[ $RC -ne 0 ]] && [[ ! -s "$CALLS_LOG" ]] && grep -q "APPROVED_IN" "${WORK}/out.log"; then
  pass "承認の記録が無ければ流さない"
else
  fail "承認の記録が無ければ流さない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 3. 承認の記録と API の宛先があれば、指示の文の確かめ（2 作品）を流す
ARGS=(prompt --run)
run APPROVED_IN="JUL-307 12/27 のコメント" API_URL="https://api.example" API_KEY="k"
if [[ $RC -eq 0 ]] && [[ "$(grep -c compare_text_models "$CALLS_LOG")" == "2" ]] \
   && grep -q "quality-1226/gauche" "$CALLS_LOG" && grep -q "quality-1226/lamp" "$CALLS_LOG" \
   && ! grep -q "gemini-3.1-flash-lite" "$CALLS_LOG"; then
  pass "指示の文の確かめは、2 作品を今の既定のモデルで流す"
else
  fail "指示の文の確かめは、2 作品を今の既定のモデルで流す (rc=$RC)"; cat "${WORK}/out.log" "$CALLS_LOG" >&2
fi

# 4. モデルの比較は、同じ置き場所に候補のモデルを足す（今の既定の結果は呼び直さない）。メロスも足す
ARGS=(models --run)
run APPROVED_IN="JUL-307" API_URL="https://api.example" API_KEY="k"
if [[ $RC -eq 0 ]] && [[ "$(grep -c "gemini-3.1-flash-lite" "$CALLS_LOG")" == "3" ]] \
   && grep -q "text-compare/melos" "$CALLS_LOG" && grep -q "quality-1226/gauche" "$CALLS_LOG"; then
  pass "モデルの比較は、3 作品に候補のモデルを足す"
else
  fail "モデルの比較は、3 作品に候補のモデルを足す (rc=$RC)"; cat "${WORK}/out.log" "$CALLS_LOG" >&2
fi

# 5. 宛先の鍵は画面に出さない
if ! grep -q "api.example\|API_KEY=k" "${WORK}/out.log"; then
  pass "API の宛先と鍵を画面に出さない"
else
  fail "API の宛先と鍵を画面に出さない"
fi

# 6. 知らない確かめの名前は断る
ARGS=(nothing)
run
if [[ $RC -ne 0 ]] && grep -q "prompt" "${WORK}/out.log"; then pass "知らない名前は、選べるものを出して断る"; else fail "知らない名前は断る (rc=$RC)"; fi

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ $FAILED -eq 0 ]]
