#!/usr/bin/env bash
# 本番の API を、AI を呼ばずに確かめる（反映の後の確かめを 1 コマンドにする）。
#
# 確かめること:
#   1. /health が 200
#   2. 鍵の違う呼び出しを、AI を呼ぶ入口が断る（401）
#   3. 正しい鍵が通る
#   4. 既定のモデルと、候補のモデル（#141）が、選べるモデルに入っている
#
# 2〜4 は、AI を呼ぶ前に止まる要求だけを送る。
#   - モデルの確かめは /novel/ingest に「知らないモデル」を送り、400 の文を読む。
#     モデルを確かめてから Drive を読むので、Drive にも AI にも届かない。
#     その日の呼び出しの上限（require_llm_quota）も数えない
#   - 鍵の違う呼び出しは、上限を数える前に断られる
# 費用は 0 円。宛先と鍵は画面に出さない。
#
# 使い方:
#   API_URL=... API_KEY=... bash scripts/smoke_prod.sh
set -uo pipefail

DEFAULT_MODEL="${SMOKE_DEFAULT_MODEL:-gemini-3.5-flash-lite}"
CANDIDATE_MODEL="${SMOKE_CANDIDATE_MODEL:-gemini-3.1-flash-lite}"
BAD_KEY="smoke-invalid-key"

if [[ -z "${API_URL:-}" || -z "${API_KEY:-}" ]]; then
  echo "ERROR: API_URL と API_KEY を環境変数で渡してください（何も送っていません）" >&2
  exit 2
fi
BASE="${API_URL%/}"
FAILED=0
ok() { echo "  ok: $1"; }
ng() { FAILED=$((FAILED + 1)); echo "  NG: $1" >&2; }

# 本文と HTTP の番号を返す。最後の行が番号
call() {  # call <GET|POST> <path> <key> [json]
  local method="$1" path="$2" key="$3" body="${4:-}"
  if [[ "$method" == "GET" ]]; then
    curl -s --max-time 60 -w '\n%{http_code}' "${BASE}${path}"
  else
    curl -s --max-time 60 -w '\n%{http_code}' -X POST \
      -H "Content-Type: application/json" -H "X-Api-Key: ${key}" -d "$body" "${BASE}${path}"
  fi
}
code_of() { tail -n 1 <<< "$1"; }
body_of() { sed '$d' <<< "$1"; }

# 1. 動いているか
RESPONSE="$(call GET /health "")"
if [[ "$(code_of "$RESPONSE")" == "200" ]]; then ok "/health が 200"; else ng "/health が $(code_of "$RESPONSE")"; fi

# 2. 鍵の違う呼び出しを断るか（AI を呼ぶ・ファイルを読む入口）
REFUSED=1
for path in /novel/ingest /annotate-text /page-images; do
  code="$(code_of "$(call POST "$path" "$BAD_KEY" '{}')")"
  if [[ "$code" != "401" ]]; then REFUSED=0; ng "鍵の違う呼び出しを ${path} が断らない（${code}）"; fi
done
[[ $REFUSED -eq 1 ]] && ok "鍵の違う呼び出しを、3 つの入口が断る"

# 3・4. 正しい鍵で、知らないモデルを送り、選べるモデルの一覧を読む
PAYLOAD='{"drive_file_id":"smoke-none","filename":"smoke.png","model":"no-such-model"}'
RESPONSE="$(call POST /novel/ingest "$API_KEY" "$PAYLOAD")"
CODE="$(code_of "$RESPONSE")"
BODY="$(body_of "$RESPONSE")"
if [[ "$CODE" == "401" ]]; then
  ng "鍵が通らない（401）。API_KEY が本番の鍵と同じか確かめてください"
elif [[ "$CODE" != "400" ]]; then
  ng "知らないモデルを 400 で止めない（${CODE}）。古い版が動いているかもしれません"
else
  ok "正しい鍵が通る"
  if grep -q "$DEFAULT_MODEL" <<< "$BODY"; then ok "既定のモデル ${DEFAULT_MODEL} を選べる"
  else ng "既定のモデル ${DEFAULT_MODEL} が、選べるモデルに無い"; fi
  if grep -q "$CANDIDATE_MODEL" <<< "$BODY"; then ok "候補のモデル ${CANDIDATE_MODEL} を選べる"
  else ng "候補のモデル ${CANDIDATE_MODEL} が、選べるモデルに無い（#141 より前の版が動いている）"; fi
fi

echo
if [[ $FAILED -eq 0 ]]; then echo "本番の確かめ: すべて通りました（費用 0 円）"; exit 0; fi
echo "本番の確かめ: ${FAILED} 件が通りませんでした" >&2
exit 1
