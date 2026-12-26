#!/usr/bin/env bash
# scripts/deploy_cloud_run.sh のテスト。
#
# gcloud を PATH 上のスタブに差し替えて実行する。実際の GCP には一切触れない。
# スタブは呼び出された引数を1行ずつ記録し、それを検査する。
#
# 実行: bash scripts/tests/test_deploy_cloud_run.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/deploy_cloud_run.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILED=0
PASSED=0

pass() { PASSED=$((PASSED + 1)); echo "  ok: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  NG: $1" >&2; }

# ---- gcloud スタブ ----
mkdir -p "${WORK}/bin"
cat > "${WORK}/bin/gcloud" <<'STUB'
#!/usr/bin/env bash
# 引数を記録し、サブコマンドごとにそれらしい応答を返す
printf '%s\n' "$*" >> "${GCLOUD_LOG:?}"
case "$*" in
  "projects describe"*)
    [[ "${STUB_PROJECT_MISSING:-0}" == "1" ]] && exit 1
    echo "stub-project" ;;
  "config get-value account"*) echo "someone@example.com" ;;
  "run services describe"*)
    [[ "${STUB_SERVICE_MISSING:-0}" == "1" ]] && exit 1
    case "$*" in
      *json*) echo '{"spec":{"template":{"spec":{"containers":[{"env":[{"name":"VERTEX_PROJECT","value":"p"},{"name":"API_KEY","value":"live-key"}]}]}}}}' ;;
      *status.url*) echo "https://stub.example" ;;
      *image*) echo "registry/manga-panel-api@sha256:inuse" ;;
      *env*) echo "${STUB_ENV_NAMES-API_KEY;VERTEX_PROJECT}" ;;
      *) echo "manga-panel-api" ;;
    esac ;;
  "run services get-iam-policy"*) echo "allUsers" ;;
  "artifacts docker images list"*) printf 'sha256:inuse\nsha256:old\n' ;;
esac
exit 0
STUB
chmod +x "${WORK}/bin/gcloud"

# 本番の確かめ（scripts/smoke_prod.sh）の偽物: 渡された宛先と鍵を記録し、STUB_SMOKE_RC で終わる
cat > "${WORK}/smoke.sh" <<'STUB'
#!/usr/bin/env bash
echo "${API_URL} ${API_KEY}" >> "${SMOKE_LOG:?}"
exit "${STUB_SMOKE_RC:-0}"
STUB
chmod +x "${WORK}/smoke.sh"

# 実行補助: 第1引数を標準入力に流し、残りの引数（VAR=値）を環境変数として足して
# スクリプトを走らせる。終了コードは RC に入る。既定値は後の引数で上書きできる。
# scripts/.deploy.env が手元にあっても読まないよう、既定では存在しないパスを指す
run_deploy() {
  local input="$1"; shift
  : > "${WORK}/gcloud.log"
  : > "${WORK}/smoke.log"
  (
    cd "$WORK" || exit 99
    printf '%s' "$input" | env -u PROJECT_ID \
      PATH="${WORK}/bin:${PATH}" \
      GCLOUD_LOG="${WORK}/gcloud.log" \
      DEPLOY_ENV_FILE="${WORK}/no-such.env" \
      API_KEY="dummy-key" \
      SMOKE_SCRIPT="${WORK}/smoke.sh" SMOKE_LOG="${WORK}/smoke.log" \
      "$@" bash "$SCRIPT"
  ) > "${WORK}/out.log" 2>&1
  RC=$?
}

called() { grep -q -- "$1" "${WORK}/gcloud.log"; }

echo "test_deploy_cloud_run.sh"

# 1. PROJECT_ID 未設定ならエラー終了し、gcloud を一度も呼ばない
run_deploy "" CONFIRM=0
if [[ $RC -ne 0 ]] && [[ ! -s "${WORK}/gcloud.log" ]] && grep -q PROJECT_ID "${WORK}/out.log"; then
  pass "PROJECT_ID 未設定でエラー終了する"
else
  fail "PROJECT_ID 未設定でエラー終了する (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 2. DEPLOY_ENV_FILE から PROJECT_ID を読む
echo 'PROJECT_ID=from-env-file' > "${WORK}/deploy.env"
run_deploy "" CONFIRM=0 DEPLOY_ENV_FILE="${WORK}/deploy.env"
if [[ $RC -eq 0 ]] && called "run deploy .*--project from-env-file"; then
  pass "設定ファイルの PROJECT_ID を使う"
else
  fail "設定ファイルの PROJECT_ID を使う"; cat "${WORK}/out.log" >&2
fi

# 3. 環境変数が設定ファイルより優先される
run_deploy "" CONFIRM=0 DEPLOY_ENV_FILE="${WORK}/deploy.env" PROJECT_ID=from-env-var
if [[ $RC -eq 0 ]] && called "run deploy .*--project from-env-var" && ! called "from-env-file"; then
  pass "環境変数の PROJECT_ID が設定ファイルより優先される"
else
  fail "環境変数の PROJECT_ID が設定ファイルより優先される"; cat "${WORK}/out.log" >&2
fi

# 4. プロジェクトが存在しなければデプロイしない
run_deploy "" PROJECT_ID=stub-project CONFIRM=0 STUB_PROJECT_MISSING=1
if [[ $RC -ne 0 ]] && ! called "run deploy"; then
  pass "存在しないプロジェクトならデプロイしない"
else
  fail "存在しないプロジェクトならデプロイしない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 5. 確認で n ならデプロイせずに中止し、宛先を表示している
run_deploy $'n\n' PROJECT_ID=stub-project
if [[ $RC -ne 0 ]] && ! called "run deploy" \
   && grep -q "stub-project" "${WORK}/out.log" \
   && grep -q "asia-northeast1" "${WORK}/out.log" \
   && grep -q "someone@example.com" "${WORK}/out.log"; then
  pass "確認で n なら中止する（宛先を表示する）"
else
  fail "確認で n なら中止する (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 6. 入力が無い（EOF）場合も中止する
run_deploy "" PROJECT_ID=stub-project
if [[ $RC -ne 0 ]] && ! called "run deploy"; then
  pass "確認に応答が無ければ中止する"
else
  fail "確認に応答が無ければ中止する (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 7. 確認で y ならデプロイし、全ての gcloud 呼び出しに --project が付く
run_deploy $'y\n' PROJECT_ID=stub-project
missing=$(grep -v -- "--project stub-project" "${WORK}/gcloud.log" || true)
if [[ $RC -eq 0 ]] && called "run deploy" && [[ -z "$missing" ]]; then
  pass "y でデプロイし、全ての gcloud 呼び出しに --project が付く"
else
  fail "全ての gcloud 呼び出しに --project が付く (rc=$RC)"
  echo "--project の無い呼び出し:" >&2; echo "$missing" >&2; cat "${WORK}/out.log" >&2
fi

# 8. Artifact Registry の掃除と公開設定の確認も行われ、宛先プロジェクトを向く
if called "run services get-iam-policy" \
   && called "artifacts docker images list asia-northeast1-docker.pkg.dev/stub-project/" \
   && called "artifacts docker images delete asia-northeast1-docker.pkg.dev/stub-project/.*sha256:old" \
   && ! called "images delete .*sha256:inuse"; then
  pass "公開設定の確認と古いイメージの掃除が宛先プロジェクトに向く"
else
  fail "公開設定の確認と古いイメージの掃除が宛先プロジェクトに向く"; cat "${WORK}/gcloud.log" >&2
fi

# 9. gcloud の既定プロジェクトを参照しない
if ! called "config get-value project"; then
  pass "gcloud の既定プロジェクトを参照しない"
else
  fail "gcloud の既定プロジェクトを参照しない"
fi

# 10. REGION を変えるとリージョン指定とレジストリの両方が追従する
run_deploy "" PROJECT_ID=stub-project CONFIRM=0 REGION=us-central1
if [[ $RC -eq 0 ]] && ! called "asia-northeast1" \
   && called "run deploy .*--region us-central1" \
   && called "images list us-central1-docker.pkg.dev/stub-project/"; then
  pass "REGION の指定がリージョンとレジストリの両方に効く"
else
  fail "REGION の指定がリージョンとレジストリの両方に効く (rc=$RC)"; cat "${WORK}/gcloud.log" >&2
fi

# 11. CONFIRM=0 なら確認を省略してデプロイする（入力なしでも止まらない）
run_deploy "" PROJECT_ID=stub-project CONFIRM=0
if [[ $RC -eq 0 ]] && called "run deploy"; then
  pass "CONFIRM=0 で確認を省略する"
else
  fail "CONFIRM=0 で確認を省略する (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 12. 新規作成で API_KEY 未設定ならエラー終了する（キーの無いサービスを作らない）
run_deploy "" PROJECT_ID=stub-project CONFIRM=0 API_KEY= STUB_SERVICE_MISSING=1
if [[ $RC -ne 0 ]] && ! called "run deploy" && grep -q API_KEY "${WORK}/out.log"; then
  pass "新規作成で API_KEY 未設定ならエラー終了する"
else
  fail "新規作成で API_KEY 未設定ならエラー終了する (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 13. Vertex AI の呼び先をデプロイ先と連動させる（VERTEX_PROJECT=PROJECT_ID を渡す）
#     環境変数は全置き換え（--set-env-vars）ではなく追記・更新（--update-env-vars）で渡す。
#     全置き換えだと、運用で足した LLM_DAILY_CALL_LIMIT などが再デプロイで消えるため
run_deploy "" PROJECT_ID=stub-project CONFIRM=0
if [[ $RC -eq 0 ]] \
   && called "run deploy .*--update-env-vars [^ ]*VERTEX_PROJECT=stub-project" \
   && called "run deploy .*--update-env-vars [^ ]*API_KEY=dummy-key" \
   && ! called "--set-env-vars"; then
  pass "VERTEX_PROJECT と API_KEY を --update-env-vars で渡す"
else
  fail "VERTEX_PROJECT と API_KEY を --update-env-vars で渡す (rc=$RC)"; cat "${WORK}/gcloud.log" >&2
fi

# 14. 既存サービスで API_KEY を省くと、今のキーを引き継ぐ（キーを渡さない）
#     新しいキーを作ると GAS 側に設定したキーと食い違い、全ての呼び出しが 401 になる
run_deploy "" PROJECT_ID=stub-project CONFIRM=0 API_KEY=
if [[ $RC -eq 0 ]] \
   && called "run deploy .*--update-env-vars VERTEX_PROJECT=stub-project" \
   && ! called "API_KEY=" \
   && grep -q "引き継" "${WORK}/out.log"; then
  pass "既存サービスで API_KEY を省くと今のキーを引き継ぐ"
else
  fail "既存サービスで API_KEY を省くと今のキーを引き継ぐ (rc=$RC)"
  cat "${WORK}/gcloud.log" "${WORK}/out.log" >&2
fi

# 15. 引き継ぐキーが既存サービスに無ければ、デプロイせずに止める
run_deploy "" PROJECT_ID=stub-project CONFIRM=0 API_KEY= STUB_ENV_NAMES="VERTEX_PROJECT"
if [[ $RC -ne 0 ]] && ! called "run deploy" && grep -q API_KEY "${WORK}/out.log"; then
  pass "既存サービスにキーが無ければ止める"
else
  fail "既存サービスにキーが無ければ止める (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 16. API_KEY の値を画面に出さない
run_deploy "" PROJECT_ID=stub-project CONFIRM=0
if ! grep -q "dummy-key" "${WORK}/out.log"; then
  pass "API_KEY の値を画面に出さない"
else
  fail "API_KEY の値を画面に出さない"
fi

# 反映の後に、本番の確かめを、今のサービスの宛先と鍵で流す（鍵は画面に出さない）
run_deploy "" CONFIRM=0 PROJECT_ID=p
if [[ $RC -eq 0 ]] && grep -qx "https://stub.example live-key" "${WORK}/smoke.log" && ! grep -q "live-key" "${WORK}/out.log"; then
  pass "反映の後に本番の確かめを流す"
else
  fail "反映の後に本番の確かめを流す (rc=$RC)"; cat "${WORK}/out.log" "${WORK}/smoke.log" >&2
fi

# 確かめが通らなければ、デプロイの道具も失敗で終わる
run_deploy "" CONFIRM=0 PROJECT_ID=p STUB_SMOKE_RC=1
if [[ $RC -ne 0 ]] && grep -q "本番の確かめ" "${WORK}/out.log"; then
  pass "本番の確かめが通らなければ失敗で終わる"
else
  fail "本番の確かめが通らなければ失敗で終わる (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# SMOKE=0 なら流さない
run_deploy "" CONFIRM=0 PROJECT_ID=p SMOKE=0
if [[ $RC -eq 0 ]] && [[ ! -s "${WORK}/smoke.log" ]]; then
  pass "SMOKE=0 なら本番の確かめを流さない"
else
  fail "SMOKE=0 なら本番の確かめを流さない (rc=$RC)"
fi

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ $FAILED -eq 0 ]]
