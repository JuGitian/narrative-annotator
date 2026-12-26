#!/usr/bin/env bash
# scripts/publish_public.sh のテスト。
#
# 開発用（非公開）と公開用のリモートを、どちらも一時ディレクトリの bare リポジトリで
# 作って実行する。GitHub には一切触れない。
#
# 実行: bash scripts/tests/test_publish_public.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/publish_public.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILED=0
PASSED=0

pass() { PASSED=$((PASSED + 1)); echo "  ok: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  NG: $1" >&2; }

export GIT_CONFIG_GLOBAL="${WORK}/gitconfig"
git config --global init.defaultBranch main
git config --global user.name "dev"
git config --global user.email "dev-private@example.org"

# ---- 開発用（非公開）のリポジトリ ----
SRC="${WORK}/src"
git init -q "$SRC"
mkdir -p "${SRC}/docs" "${SRC}/api"
printf '# ツール\n\ngit clone git@github.com:someone/tool.git\n' > "${SRC}/README.md"
echo "print('hi')" > "${SRC}/api/main.py"
echo "内部の経緯" > "${SRC}/docs/CATCHUP.md"
echo "手順" > "${SRC}/docs/MANUAL.md"
git -C "$SRC" add -A
git -C "$SRC" commit -q -m "最初"

# ---- 公開用のリモート（空） ----
PUB="${WORK}/pub.git"
git init -q --bare "$PUB"

AUTHOR_EMAIL="12345+someone@users.noreply.github.com"

# 禁止の文字列の一覧（中身には現れない語を 1 つだけ）。一覧が無いと公開は止まる（下の 11・12）
printf '# 説明の行\nnever-appears-in-src\n' > "${WORK}/patterns-ok.txt"
# カテゴリ定義（研究室の物）の写し。語は架空のもの。中身に現れない語だけにしておく
printf '{"version":"t","note":"テスト","categories":[{"domain":"領域甲","mid":"架空の中分類","subs":["架空の小分類"]}]}' > "${WORK}/taxonomy-ok.json"

# 実行補助: 残りの引数（VAR=値）を環境変数として足して走らせる。終了コードは RC に入る
run_publish() {
  (
    cd "$SRC" || exit 99
    env PUBLIC_REMOTE="$PUB" \
      PUBLIC_AUTHOR_NAME="someone" \
      PUBLIC_AUTHOR_EMAIL="$AUTHOR_EMAIL" \
      FORBIDDEN_PATTERNS_FILE="${WORK}/patterns-ok.txt" \
      TAXONOMY_FILE="${WORK}/taxonomy-ok.json" \
      "$@" bash "$SCRIPT"
  ) > "${WORK}/out.log" 2>&1
  RC=$?
}

pub_files() { git --git-dir="$PUB" ls-tree -r --name-only main 2>/dev/null; }
pub_count() { git --git-dir="$PUB" rev-list --count main 2>/dev/null || echo 0; }

echo "test_publish_public.sh"

# 1. 初回: 空の公開リポジトリに、今の中身を1コミットで出す
run_publish
if [[ $RC -eq 0 ]] && [[ "$(pub_count)" == "1" ]] \
   && pub_files | grep -qx "README.md" && pub_files | grep -qx "api/main.py"; then
  pass "空の公開リポジトリに1コミットで出す"
else
  fail "空の公開リポジトリに1コミットで出す (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 2. 内部向けの文書（docs/CATCHUP.md）は出さない
if ! pub_files | grep -qx "docs/CATCHUP.md" && pub_files | grep -qx "docs/MANUAL.md"; then
  pass "docs/CATCHUP.md を出さない"
else
  fail "docs/CATCHUP.md を出さない"; pub_files >&2
fi

# 3. 作者・コミッターは公開用の名前とメール。開発用のメールを出さない
log="$(git --git-dir="$PUB" log -1 --format='%an %ae %cn %ce' main 2>/dev/null)"
if [[ "$log" == "someone ${AUTHOR_EMAIL} someone ${AUTHOR_EMAIL}" ]] \
   && ! git --git-dir="$PUB" log --format='%B' main | grep -q "dev-private"; then
  pass "作者とコミッターは公開用のメールにする"
else
  fail "作者とコミッターは公開用のメールにする: ${log}"
fi

# 4. 変更が無ければコミットを足さない
run_publish
if [[ $RC -eq 0 ]] && [[ "$(pub_count)" == "1" ]]; then
  pass "変更が無ければコミットを足さない"
else
  fail "変更が無ければコミットを足さない (rc=$RC, count=$(pub_count))"; cat "${WORK}/out.log" >&2
fi

# 5. 開発用で変えた分を、公開用に1コミット足して出す（履歴を書き換えない）
first="$(git --git-dir="$PUB" rev-parse main)"
echo "print('bye')" > "${SRC}/api/main.py"
git -C "$SRC" rm -q docs/MANUAL.md
git -C "$SRC" commit -q -am "変更"
run_publish
if [[ $RC -eq 0 ]] && [[ "$(pub_count)" == "2" ]] \
   && [[ "$(git --git-dir="$PUB" rev-parse main~1)" == "$first" ]] \
   && [[ "$(git --git-dir="$PUB" show main:api/main.py)" == "print('bye')" ]] \
   && ! pub_files | grep -qx "docs/MANUAL.md"; then
  pass "変更を1コミット足して出す（消したファイルも消える）"
else
  fail "変更を1コミット足して出す (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 6. 出してはいけない文字列（プロジェクト ID など）が中身にあれば、push せずに止める
echo "project = secret-project-123" > "${SRC}/api/config.py"
git -C "$SRC" add -A && git -C "$SRC" commit -q -m "ID を書いてしまった"
printf 'secret-project-123\n' > "${WORK}/forbidden.txt"
before="$(pub_count)"
run_publish FORBIDDEN_PATTERNS_FILE="${WORK}/forbidden.txt"
if [[ $RC -ne 0 ]] && [[ "$(pub_count)" == "$before" ]] \
   && grep -q "api/config.py" "${WORK}/out.log" \
   && ! grep -q "secret-project-123" "${WORK}/out.log"; then
  pass "禁止の文字列があれば止め、値は画面に出さない"
else
  fail "禁止の文字列があれば止め、値は画面に出さない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi
git -C "$SRC" rm -q api/config.py && git -C "$SRC" commit -q -m "戻す"

# 7. 中身にメールアドレス（noreply・example 以外）があれば止める
# スクリプト自身の検査に当たらないよう、アドレスは実行時に組み立てる
echo "連絡先 someone.real@""gmail.com" > "${SRC}/docs/CONTACT.md"
git -C "$SRC" add -A && git -C "$SRC" commit -q -m "メール"
before="$(pub_count)"
run_publish
if [[ $RC -ne 0 ]] && [[ "$(pub_count)" == "$before" ]] && grep -q "docs/CONTACT.md" "${WORK}/out.log"; then
  pass "個人のメールアドレスがあれば止める"
else
  fail "個人のメールアドレスがあれば止める (rc=$RC)"; cat "${WORK}/out.log" >&2
fi
git -C "$SRC" rm -q docs/CONTACT.md && git -C "$SRC" commit -q -m "戻す"

# 8. 公開用のメールが未設定ならエラー（開発用のメールで出さない）
run_publish PUBLIC_AUTHOR_EMAIL=
if [[ $RC -ne 0 ]] && grep -q "PUBLIC_AUTHOR_EMAIL" "${WORK}/out.log"; then
  pass "公開用のメールが未設定ならエラー"
else
  fail "公開用のメールが未設定ならエラー (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 9. 公開用のコミットに、元にした開発用のコミットを短い SHA で記す（追跡のため）
echo "追記" >> "${SRC}/README.md"
git -C "$SRC" commit -q -am "追記"
run_publish
src_sha="$(git -C "$SRC" rev-parse --short=12 HEAD)"
if [[ $RC -eq 0 ]] && git --git-dir="$PUB" log -1 --format='%B' main | grep -q "$src_sha"; then
  pass "元にしたコミットを記す"
else
  fail "元にしたコミットを記す (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 10. 公開側の CI は GitHub の runner で動かす。開発用の self-hosted runner（mac-ci）を指さない
#     （公開リポジトリに self-hosted を使うと、他人の PR がこの Mac で動きうる。runner も登録しない）
mkdir -p "${SRC}/.github/workflows"
cat > "${SRC}/.github/workflows/ci.yml" <<'YAML'
jobs:
  test:
    runs-on: ${{ github.event.pull_request.user.login == 'dependabot[bot]' && 'ubuntu-latest' || 'mac-ci' }}
    steps:
      - run: echo mac-ci のままでよいコメント以外の行
YAML
git -C "$SRC" add -A && git -C "$SRC" commit -q -m "CI"
run_publish
pub_ci="$(git --git-dir="$PUB" show main:.github/workflows/ci.yml 2>/dev/null)"
if [[ $RC -eq 0 ]] && grep -qx '    runs-on: ubuntu-latest' <<<"$pub_ci" \
   && ! grep -q "'mac-ci'" <<<"$pub_ci" \
   && grep -q "'mac-ci'" "${SRC}/.github/workflows/ci.yml"; then
  pass "公開側の CI の runs-on を ubuntu-latest にする（開発用は変えない）"
else
  fail "公開側の CI の runs-on を ubuntu-latest にする (rc=$RC)"; echo "$pub_ci" >&2; cat "${WORK}/out.log" >&2
fi

# 11. 禁止の文字列の一覧が無ければ、検査を飛ばして出さずに止める
#     （12/26、一覧の無いメインのチェックアウトから公開し、検査が黙って飛ばされた）
echo "追記 2" >> "${SRC}/README.md"
git -C "$SRC" commit -q -am "追記 2"
before="$(pub_count)"
run_publish FORBIDDEN_PATTERNS_FILE="${WORK}/no-such-file"
if [[ $RC -ne 0 ]] && [[ "$(pub_count)" == "$before" ]] && grep -q "FORBIDDEN_PATTERNS_FILE" "${WORK}/out.log"; then
  pass "禁止の文字列の一覧が無ければ止める"
else
  fail "禁止の文字列の一覧が無ければ止める (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 12. 一覧に、空行とコメント以外の行が無いときも止める
printf '# 説明だけ\n\n' > "${WORK}/patterns-empty.txt"
run_publish FORBIDDEN_PATTERNS_FILE="${WORK}/patterns-empty.txt"
if [[ $RC -ne 0 ]] && [[ "$(pub_count)" == "$before" ]] && grep -q "FORBIDDEN_PATTERNS_FILE" "${WORK}/out.log"; then
  pass "禁止の文字列の一覧が空なら止める"
else
  fail "禁止の文字列の一覧が空なら止める (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

# 13. 研究室のカテゴリ定義の語（4 字以上）が中身にあれば、push せずに止め、語は画面に出さない
echo "| 1 | 架空の小分類 | ○ |" > "${SRC}/docs/SAMPLE.md"
git -C "$SRC" add -A && git -C "$SRC" commit -q -m "定義の語を書いてしまった"
before="$(pub_count)"
run_publish
if [[ $RC -ne 0 ]] && [[ "$(pub_count)" == "$before" ]] \
   && grep -q "docs/SAMPLE.md" "${WORK}/out.log" && ! grep -q "架空の小分類" "${WORK}/out.log"; then
  pass "カテゴリ定義の語があれば止め、語は画面に出さない"
else
  fail "カテゴリ定義の語があれば止め、語は画面に出さない (rc=$RC)"; cat "${WORK}/out.log" >&2
fi
git -C "$SRC" rm -q docs/SAMPLE.md && git -C "$SRC" commit -q -m "戻す"

# 14. カテゴリ定義のファイルが無ければ、検査できないので止める
before="$(pub_count)"
run_publish TAXONOMY_FILE="${WORK}/no-such-taxonomy.json"
if [[ $RC -ne 0 ]] && [[ "$(pub_count)" == "$before" ]] && grep -q "TAXONOMY_FILE" "${WORK}/out.log"; then
  pass "カテゴリ定義のファイルが無ければ止める"
else
  fail "カテゴリ定義のファイルが無ければ止める (rc=$RC)"; cat "${WORK}/out.log" >&2
fi

echo
echo "${PASSED} passed, ${FAILED} failed"
[[ $FAILED -eq 0 ]]
