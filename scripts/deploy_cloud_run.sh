#!/usr/bin/env bash
# Cloud Run へのデプロイスクリプト。
#
# 前提:
#   - gcloud auth login 済み（個人 or 大学アカウント。会社アカウント不可）
#   - デプロイ先の PROJECT_ID を scripts/.deploy.env（.gitignore 済み。
#     scripts/.deploy.env.example を参照）か環境変数で指定する。
#     gcloud の既定プロジェクト（gcloud config）には頼らない。既定が別の
#     プロジェクトを向いていると、そこへデプロイしてしまうため
#   - API_KEY: 新規作成のときだけ必須（コードにもシェル履歴にも残さない運用推奨）:
#       API_KEY="$(openssl rand -hex 32)" ./scripts/deploy_cloud_run.sh
#     発行したキーは GAS の Script Properties にも設定する。
#     既存のサービスへの再デプロイでは省いてよく、省くと今のキーを引き継ぐ。
#     キーを替えるときだけ指定する（GAS の Script Properties も同時に替えること）
#   - 環境変数は --update-env-vars で渡す（指定したものだけ更新し、ほかは残す）。
#     LLM_DAILY_CALL_LIMIT など運用で足した値は、再デプロイしても消えない
#
# 認証の構成（docs/IMPLEMENTATION_PLAN.md Day 2）:
#   - LT まで: --no-allow-unauthenticated（IAM 認証。自分の gcloud からのみ疎通確認）
#   - Day 3 で GAS から呼ぶ段階: ALLOW_UNAUTH=1 を付けて再デプロイし、
#     アプリ層の X-Api-Key 認証で保護する
#
# 環境変数:
#   PROJECT_ID       デプロイ先の GCP プロジェクト ID（必須）
#   REGION           リージョン（既定: asia-northeast1）
#   CONFIRM=0        宛先の確認（y/N）を省略する
#   DEPLOY_ENV_FILE  設定ファイルの場所（既定: scripts/.deploy.env）
set -euo pipefail

SERVICE_NAME="manga-panel-api"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ENV_FILE="${DEPLOY_ENV_FILE:-${SCRIPT_DIR}/.deploy.env}"

# 設定ファイルを読む。環境変数で指定された値はファイルより優先する
ENV_PROJECT_ID="${PROJECT_ID:-}"
ENV_REGION="${REGION:-}"
if [[ -f "$DEPLOY_ENV_FILE" ]]; then
  # shellcheck source=/dev/null
  source "$DEPLOY_ENV_FILE"
fi
PROJECT_ID="${ENV_PROJECT_ID:-${PROJECT_ID:-}}"
REGION="${ENV_REGION:-${REGION:-asia-northeast1}}"

if [[ -z "$PROJECT_ID" ]]; then
  echo "ERROR: デプロイ先の PROJECT_ID が設定されていません" >&2
  echo "  scripts/.deploy.env.example を scripts/.deploy.env にコピーして PROJECT_ID を書くか、" >&2
  echo "  PROJECT_ID=<プロジェクトID> ./scripts/deploy_cloud_run.sh のように指定してください" >&2
  exit 1
fi

# 宛先のプロジェクトが実在し、今のアカウントで見えることを確かめる
if ! gcloud projects describe "$PROJECT_ID" --project "$PROJECT_ID" \
     --format="value(projectId)" >/dev/null 2>&1; then
  echo "ERROR: プロジェクト ${PROJECT_ID} が見つからないか、権限がありません" >&2
  exit 1
fi
ACCOUNT="$(gcloud config get-value account --project "$PROJECT_ID" 2>/dev/null || true)"

echo "デプロイ先:"
echo "  プロジェクト: ${PROJECT_ID}"
echo "  リージョン  : ${REGION}"
echo "  サービス    : ${SERVICE_NAME}"
echo "  アカウント  : ${ACCOUNT:-（不明）}"
if [[ "${CONFIRM:-1}" != "0" ]]; then
  answer=""
  read -r -p "この宛先へデプロイしますか？ [y/N] " answer || true
  if [[ "$answer" != "y" && "$answer" != "Y" ]]; then
    echo "中止しました" >&2
    exit 1
  fi
fi

# 公開設定は既存サービスのものを引き継ぐ。
# 既定を --no-allow-unauthenticated にしていたため、再デプロイのたびに
# 公開設定が非公開へ戻り、GAS からの呼び出しが全て 403 になった。
# 認証設定はデプロイの副作用で変わってよいものではない。
AUTH_FLAG=()
SERVICE_EXISTS=1
if ! gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" \
     --format="value(metadata.name)" >/dev/null 2>&1; then
  SERVICE_EXISTS=0
  # 新規作成時だけ明示する。既定は非公開（安全側）
  if [[ "${ALLOW_UNAUTH:-0}" == "1" ]]; then
    AUTH_FLAG=(--allow-unauthenticated)
  else
    AUTH_FLAG=(--no-allow-unauthenticated)
  fi
fi

# API キーの扱い。新しいキーを勝手に作ると GAS 側のキーと食い違い、
# 全ての呼び出しが 401 になる。省いたときは今のキーを引き継ぐ
ENV_VARS="VERTEX_PROJECT=${PROJECT_ID}"
if [[ -n "${API_KEY:-}" ]]; then
  ENV_VARS="API_KEY=${API_KEY},${ENV_VARS}"
  echo "API キー: 指定された値に替えます（GAS の Script Properties も同じ値にすること）"
elif [[ "$SERVICE_EXISTS" == "0" ]]; then
  echo "ERROR: 新規作成では API_KEY 環境変数が必要です" >&2
  # shellcheck disable=SC2016  # 例示のため展開させない
  echo '例: API_KEY="$(openssl rand -hex 32)" ./scripts/deploy_cloud_run.sh' >&2
  exit 1
else
  ENV_NAMES="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" \
    --format="value(spec.template.spec.containers[0].env[].name)" 2>/dev/null || true)"
  if [[ ";${ENV_NAMES};" != *";API_KEY;"* ]]; then
    echo "ERROR: 今のサービスに API_KEY がありません。API_KEY 環境変数を指定してください" >&2
    exit 1
  fi
  echo "API キー: 今のサービスの値を引き継ぎます"
fi

# Vertex AI の呼び先はデプロイ先と同じプロジェクトにする（VERTEX_PROJECT。
# api/annotator/vertex.py の resolve_project が最優先の環境変数として読む）
gcloud run deploy "$SERVICE_NAME" \
  --source . \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  "${AUTH_FLAG[@]}" \
  --memory 2Gi \
  --cpu 2 \
  --timeout 300 \
  --max-instances 2 \
  --update-env-vars "$ENV_VARS" \
  --quiet

# 公開設定を必ず表示する。403 は GAS 側では原因が分からないため、
# デプロイ直後に気づけるようにしておく
echo
if gcloud run services get-iam-policy "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" \
     --format="value(bindings.members)" 2>/dev/null | grep -q allUsers; then
  echo "公開設定: 誰でも呼び出し可（アプリ層の X-Api-Key で保護）"
else
  echo "警告: 公開設定が外れています。GAS からの呼び出しは 403 になります。"
  echo "      README の「公開設定の復旧」を参照してください。"
fi

# 稼働中のイメージだけ残して古い世代を消す。
# Artifact Registry のクリーンアップポリシーは1日1回程度の非同期実行で、
# 連続デプロイに追いつかず容量（=課金）が膨らむため、ここで確実に消す
echo
echo "古いイメージを掃除しています…"
REPO="${REGION}-docker.pkg.dev/${PROJECT_ID}/cloud-run-source-deploy/${SERVICE_NAME}"
IN_USE=$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" \
  --format="value(spec.template.spec.containers[0].image)" 2>/dev/null | sed 's/.*@//')
if [[ -n "$IN_USE" ]]; then
  for digest in $(gcloud artifacts docker images list "$REPO" --project "$PROJECT_ID" \
      --format="value(DIGEST)" 2>/dev/null); do
    [[ "$digest" == "$IN_USE" ]] && continue
    gcloud artifacts docker images delete "${REPO}@${digest}" --project "$PROJECT_ID" \
      --delete-tags --quiet >/dev/null 2>&1 && echo "  削除: ${digest:0:19}"
  done
fi

# 本番の確かめ（scripts/smoke_prod.sh）を、今のサービスの宛先と鍵で流す。
# AI を呼ぶ前に止まる要求だけなので費用は 0 円。鍵は画面に出さない。SMOKE=0 で省く
if [[ "${SMOKE:-1}" != "0" ]]; then
  echo
  echo "本番の確かめ:"
  SMOKE_URL="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" \
    --format="value(status.url)" 2>/dev/null)"
  SMOKE_KEY="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" \
    --format=json 2>/dev/null | python3 -c '
import json, sys
env = json.load(sys.stdin)["spec"]["template"]["spec"]["containers"][0].get("env", [])
print(next((e.get("value", "") for e in env if e.get("name") == "API_KEY"), ""))')"
  SMOKE_SCRIPT="${SMOKE_SCRIPT:-$(dirname "$0")/smoke_prod.sh}"
  if ! API_URL="$SMOKE_URL" API_KEY="$SMOKE_KEY" bash "$SMOKE_SCRIPT"; then
    echo "ERROR: 本番の確かめが通りませんでした。上の NG の行を見てください" >&2
    exit 1
  fi
fi

echo
echo "デプロイ完了。疎通確認（IAM 認証時）:"
# shellcheck disable=SC2016  # コピーして使うコマンドの表示なので展開させない
echo '  URL=$(gcloud run services describe '"$SERVICE_NAME"' --project '"$PROJECT_ID"' --region '"$REGION"' --format "value(status.url)")'
# shellcheck disable=SC2016
echo '  curl -H "Authorization: Bearer $(gcloud auth print-identity-token)" "$URL/health"'
