#!/usr/bin/env bash
# scripts/smoke_prod.sh のテスト。curl を偽物にして、本番には触れない。
#
# 実行: bash scripts/tests/test_smoke_prod.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/smoke_prod.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0
PASSED=0
pass() { PASSED=$((PASSED + 1)); echo "  ok: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  NG: $1" >&2; }

# 偽の curl: 宛先と鍵で、本番の応答をまねる。-w '%{http_code}' の形で、本文のあとに番号を出す
mkdir -p "${WORK}/bin"
cat > "${WORK}/bin/curl" <<'SH'
#!/usr/bin/env bash
url=""; key=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -H) [[ "$2" == X-Api-Key:* ]] && key="${2#X-Api-Key: }"; shift 2 ;;
    -d|--data|-o|-w|-X) shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
echo "$url" >> "${CURL_LOG}"
case "$url" in
  */health) printf '{"status":"ok"}\n200' ;;
  *)
    if [[ "$key" != "right-key" ]]; then printf '{"detail":"invalid"}\n401'
    else printf '{"detail":"単価を確かめていないモデルは選べません: %s。選べるモデル: %s"}\n400' "'no-such-model'" "${FAKE_MODELS:-gemini-3.1-flash-lite, gemini-3.5-flash-lite}"; fi ;;
esac
SH
chmod +x "${WORK}/bin/curl"
export CURL_LOG="${WORK}/curl.log"

run() {
  : > "$CURL_LOG"
  env PATH="${WORK}/bin:${PATH}" API_URL="https://api.example" "$@" bash "$SCRIPT" > "${WORK}/out.log" 2>&1
  RC=$?
}

# 1. 正しい鍵なら、5 つの確かめがすべて通る
run API_KEY="right-key"
if [[ $RC -eq 0 ]] && [[ "$(grep -c "^  ok" "${WORK}/out.log")" == "5" ]]; then
  pass "正しい鍵なら 5 つとも通る"
else
  fail "正しい鍵なら 5 つとも通る (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 2. AI を呼ぶ形の要求は送らない（モデルの確かめで、AI を呼ぶ前に 400 で止まる物だけ）
if ! grep -q "annotate$\|/annotate-panels" "$CURL_LOG" && [[ "$(wc -l < "$CURL_LOG" | tr -d ' ')" == "5" ]]; then
  pass "AI を呼ぶ前に止まる要求だけを送る"
else
  fail "AI を呼ぶ前に止まる要求だけを送る"; cat "$CURL_LOG" >&2
fi

# 3. 候補のモデルが本番の一覧に無ければ（古い版が動いている）、失敗にする
run API_KEY="right-key" FAKE_MODELS="gemini-3.5-flash-lite"
if [[ $RC -ne 0 ]] && grep -q "gemini-3.1-flash-lite" "${WORK}/out.log"; then
  pass "本番の選べるモデルに候補が無ければ失敗にする"
else
  fail "本番の選べるモデルに候補が無ければ失敗にする (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 4. 鍵が違えば、それと分かるように失敗する。鍵と宛先は画面に出さない
run API_KEY="wrong-key"
if [[ $RC -ne 0 ]] && grep -q "API_KEY" "${WORK}/out.log" && ! grep -q "wrong-key\|api.example" "${WORK}/out.log"; then
  pass "鍵が違えば失敗し、鍵と宛先は出さない"
else
  fail "鍵が違えば失敗し、鍵と宛先は出さない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 5. 宛先か鍵が無ければ、何も送らない
: > "$CURL_LOG"
env PATH="${WORK}/bin:${PATH}" API_URL="" API_KEY="" bash "$SCRIPT" > "${WORK}/out.log" 2>&1; RC=$?
if [[ $RC -ne 0 ]] && [[ ! -s "$CURL_LOG" ]]; then pass "宛先か鍵が無ければ送らない"; else fail "宛先か鍵が無ければ送らない (rc=$RC)"; fi

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ $FAILED -eq 0 ]]
