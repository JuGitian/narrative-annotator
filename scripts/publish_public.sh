#!/usr/bin/env bash
# 開発用（非公開）のリポジトリの「今の中身」だけを、公開用のリポジトリへ1コミットで出す。
#
# なぜ履歴ごと公開しないか:
#   開発用の履歴には、作者欄の個人のメールアドレスと、過去にコミットした
#   GCP のプロジェクト ID が残っている。履歴の書き換えは規約で禁止なので、
#   中身だけを別のリポジトリに出す（AGPL-3.0 のソース提供は中身で満たせる）。
#
# 動き:
#   1. 公開用のリポジトリを一時ディレクトリに clone する（空でもよい）
#   2. 開発用の main（無ければ HEAD）の中身を git archive で取り出す。
#      内部向けの文書（EXCLUDES）は出さない。CI の runs-on は ubuntu-latest に置き換える
#   3. 出してはいけない文字列と、個人のメールアドレスが無いかを調べる。
#      見つかったら push せずに止める（値は画面に出さず、ファイル名だけ出す）
#   4. 差分があれば、公開用の名前とメールで1コミット足して push する。
#      force push はしない（公開側の履歴も書き換えない）
#
# 環境変数:
#   PUBLIC_REMOTE            公開用のリポジトリ（既定: https://github.com/JuGitian/narrative-annotator.git）
#   PUBLIC_AUTHOR_NAME       公開用のコミットの名前（既定: JuGitian）
#   PUBLIC_AUTHOR_EMAIL      公開用のコミットのメール（必須。GitHub の noreply を使う）
#                            例: PUBLIC_AUTHOR_EMAIL="$(gh api user -q '"\(.id)+\(.login)@users.noreply.github.com"')"
#   PUBLIC_SOURCE_REF        出す元のコミット（既定: origin/main。無ければ HEAD）
#   FORBIDDEN_PATTERNS_FILE  出してはいけない文字列（1行1つ。固定文字列）の一覧
#                            （既定: scripts/.publish-forbidden。.gitignore 済み。
#                            プロジェクト ID・URL・スプレッドシート ID などを書く。
#                            無い・空なら公開せずに止める）
#   TAXONOMY_FILE            研究室の物語構造カテゴリ定義（既定: data/taxonomy.json。.gitignore 済み）。
#                            4 字以上の語が中身にあれば止める。無ければ公開せずに止める
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUBLIC_REMOTE="${PUBLIC_REMOTE:-https://github.com/JuGitian/narrative-annotator.git}"
PUBLIC_AUTHOR_NAME="${PUBLIC_AUTHOR_NAME:-JuGitian}"
PUBLIC_AUTHOR_EMAIL="${PUBLIC_AUTHOR_EMAIL:-}"
FORBIDDEN_PATTERNS_FILE="${FORBIDDEN_PATTERNS_FILE:-${SCRIPT_DIR}/.publish-forbidden}"
# 研究室の物語構造カテゴリ定義（gitignore 済みの data/taxonomy.json）。この語を公開に載せない
TAXONOMY_FILE="${TAXONOMY_FILE:-${SCRIPT_DIR}/../data/taxonomy.json}"

# 公開しない内部向けのファイル（作業の経緯・手元の環境の話を含む）
EXCLUDES=(
  "docs/CATCHUP.md"
)

# 中身にあってよいメールアドレス（例示・GitHub の noreply・サービスアカウントの書式・
# SSH の宛先 git@github.com）。行は「ファイル名<TAB>アドレス」
ALLOWED_EMAIL_RE='(@(users\.noreply\.github\.com|example\.(com|org|net)|[a-z.-]*gserviceaccount\.com)|[[:space:]]git@github\.com)$'

if [[ -z "$PUBLIC_AUTHOR_EMAIL" ]]; then
  echo "ERROR: PUBLIC_AUTHOR_EMAIL を設定してください（開発用のメールで公開しないため）" >&2
  # shellcheck disable=SC2016  # 例示のため展開させない
  echo '例: PUBLIC_AUTHOR_EMAIL="$(gh api user -q '"'"'"\(.id)+\(.login)@users.noreply.github.com"'"'"')"' >&2
  exit 1
fi

SRC_DIR="$(git rev-parse --show-toplevel)"
if [[ -n "${PUBLIC_SOURCE_REF:-}" ]]; then
  SRC_REF="$PUBLIC_SOURCE_REF"
elif git -C "$SRC_DIR" rev-parse --verify -q origin/main >/dev/null; then
  SRC_REF="origin/main"
else
  SRC_REF="HEAD"
fi
SRC_SHA="$(git -C "$SRC_DIR" rev-parse --short=12 "$SRC_REF")"
echo "出す元: ${SRC_REF}（${SRC_SHA}）"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
STAGE="${WORK}/stage"
PUB="${WORK}/pub"
mkdir -p "$STAGE"

# ---- 中身を取り出す ----
git -C "$SRC_DIR" archive "$SRC_REF" | tar -x -C "$STAGE"
for path in "${EXCLUDES[@]}"; do
  rm -f "${STAGE:?}/${path}"
done

# ---- 公開側の CI は GitHub の runner で動かす ----
# 開発用の CI はこの Mac の self-hosted runner（mac-ci）で動く（JUL-529）。公開リポジトリで
# self-hosted を使うと、他人の PR がこの Mac で動きうる。公開側は無料の GitHub の runner に置き換える
# （公開リポジトリには self-hosted runner を登録しない）
for wf in "${STAGE}"/.github/workflows/*.yml; do
  [[ -f "$wf" ]] || continue
  sed -E 's/^([[:space:]]+runs-on:).*/\1 ubuntu-latest/' "$wf" > "${wf}.tmp"
  mv "${wf}.tmp" "$wf"
done

# ---- 出してはいけないものを調べる ----
problems=0
# 空行とコメント行を除いた固定文字列で探す。一覧が無い・空なら、検査できないので出さない
# （worktree ごとに置く .gitignore 済みのファイルなので、置いていない所から走らせることがある）
patterns="${WORK}/patterns"
if [[ -f "$FORBIDDEN_PATTERNS_FILE" ]]; then
  grep -v -e '^[[:space:]]*$' -e '^#' "$FORBIDDEN_PATTERNS_FILE" > "$patterns" || true
fi
if [[ ! -s "$patterns" ]]; then
  echo "ERROR: 出してはいけない文字列の一覧が無いか空です（FORBIDDEN_PATTERNS_FILE=${FORBIDDEN_PATTERNS_FILE}）。" >&2
  echo "  一覧のある場所を FORBIDDEN_PATTERNS_FILE で指定してください" >&2
  exit 1
fi
# カテゴリ定義の語のうち、4 字以上か記号（括弧・中点・斜線）を含む物を足す。
# 2〜3 字の語（「依頼」など）は普通の言葉として使うので、ここでは探さない
if [[ ! -f "$TAXONOMY_FILE" ]]; then
  echo "ERROR: カテゴリ定義のファイルがありません（TAXONOMY_FILE=${TAXONOMY_FILE}）。" >&2
  echo "  定義の語が公開に載らないかを調べられないので、出しません。場所を TAXONOMY_FILE で指定してください" >&2
  exit 1
fi
python3 - "$TAXONOMY_FILE" >> "$patterns" <<'PY'
import json, re, sys
words = set()
def walk(value, key=""):
    if isinstance(value, dict):
        for k, v in value.items():
            if k not in ("note", "version"):
                walk(v, k)
    elif isinstance(value, list):
        for v in value:
            walk(v, key)
    elif isinstance(value, str) and (len(value) >= 4 or re.search(r"[()（）・/]", value)):
        words.add(value)
walk(json.load(open(sys.argv[1], encoding="utf-8")))
print("\n".join(sorted(words)))
PY
hits="$(cd "$STAGE" && grep -rlF -f "$patterns" . || true)"
if [[ -n "$hits" ]]; then
  echo "ERROR: 出してはいけない文字列が次のファイルにあります（値は表示しません）:" >&2
  while IFS= read -r f; do echo "  ${f#./}" >&2; done <<< "$hits"
  problems=1
fi

email_hits="$(cd "$STAGE" && grep -rnoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' . \
  | awk -F: '{ addr=$0; sub(/^[^:]*:[^:]*:/, "", addr); print $1 "\t" addr }' \
  | grep -vE "${ALLOWED_EMAIL_RE}" | cut -f1 | sort -u || true)"
if [[ -n "$email_hits" ]]; then
  echo "ERROR: メールアドレスが次のファイルにあります（noreply・example 以外）:" >&2
  while IFS= read -r f; do echo "  ${f#./}" >&2; done <<< "$email_hits"
  problems=1
fi

if [[ "$problems" -ne 0 ]]; then
  echo "公開を中止しました。開発用のリポジトリで直してから、もう一度実行してください" >&2
  exit 1
fi

# ---- 公開用のリポジトリに反映する ----
git clone -q "$PUBLIC_REMOTE" "$PUB" 2>/dev/null
if git -C "$PUB" rev-parse --verify -q origin/main >/dev/null; then
  git -C "$PUB" checkout -q -B main origin/main
  git -C "$PUB" rm -rq --ignore-unmatch .
else
  git -C "$PUB" checkout -q -b main
fi
cp -R "${STAGE}/." "$PUB/"
# 取り出した中身は元で追跡されていたものだけなので、.gitignore に当たっても足す
git -C "$PUB" add -A --force

if git -C "$PUB" rev-parse --verify -q HEAD >/dev/null && git -C "$PUB" diff --cached --quiet; then
  echo "公開用のリポジトリはすでに最新です（コミットは足していません）"
  exit 0
fi

git -C "$PUB" -c commit.gpgsign=false \
  -c user.name="$PUBLIC_AUTHOR_NAME" -c user.email="$PUBLIC_AUTHOR_EMAIL" \
  commit -q -m "開発版 ${SRC_SHA} の内容を公開する"
git -C "$PUB" push -q origin main
echo "公開しました: $(git -C "$PUB" rev-parse --short HEAD)（開発版 ${SRC_SHA}）"
