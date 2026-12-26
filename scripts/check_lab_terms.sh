#!/usr/bin/env bash
# コミットするファイルに、研究室の物語構造カテゴリ定義の語が入っていないかを調べる。
#
# 定義（data/taxonomy.json）はコミットしないので、手元にあるときだけ調べる（CI では調べない）。
# 語は画面に出さず、当たったファイルの名前だけを出す。
#
# 使い方:
#   bash scripts/check_lab_terms.sh            # ステージしたファイルを調べる（pre-commit フック用）
#   bash scripts/check_lab_terms.sh <file>...  # 渡したファイルを調べる
# フックに入れる: ln -s ../../scripts/check_lab_terms.sh .git/hooks/pre-commit
#   （worktree では git rev-parse --git-path hooks で場所を確かめる）
#
# 環境変数:
#   TAXONOMY_FILE  定義の場所（既定: リポジトリの data/taxonomy.json。worktree ではメインのチェックアウトの物）
set -uo pipefail

TOP="$(git rev-parse --show-toplevel)"
# worktree には data/ が無いので、無ければメインのチェックアウトの物を使う
MAIN_TOP="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"
if [[ -z "${TAXONOMY_FILE:-}" ]]; then
  TAXONOMY_FILE="${TOP}/data/taxonomy.json"
  [[ -f "$TAXONOMY_FILE" ]] || TAXONOMY_FILE="${MAIN_TOP}/data/taxonomy.json"
fi
# フック（リンク）から呼ばれたときはリポジトリの物、直接呼ばれたときは自分の隣の物を使う
TERMS_PY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lab_terms.py"
[[ -f "$TERMS_PY" ]] || TERMS_PY="${TOP}/scripts/lab_terms.py"

if [[ ! -f "$TAXONOMY_FILE" ]]; then
  echo "カテゴリ定義のファイルが無いので、定義の語は調べません（TAXONOMY_FILE=${TAXONOMY_FILE}）" >&2
  exit 0
fi

patterns="$(mktemp)"
trap 'rm -f "$patterns"' EXIT
if ! python3 "$TERMS_PY" "$TAXONOMY_FILE" > "$patterns"; then
  echo "ERROR: 定義の語を取り出せませんでした（${TERMS_PY}）" >&2
  exit 1
fi
[[ -s "$patterns" ]] || exit 0

hits=()
if [[ $# -gt 0 ]]; then
  for f in "$@"; do
    [[ -f "$f" ]] && grep -qF -f "$patterns" "$f" && hits+=("$f")
  done
else
  while IFS= read -r -d '' f; do
    # ステージした中身（作業中のファイルではない）を調べる
    # grep -q だと途中で読むのをやめ、pipefail で git show の失敗（SIGPIPE）と見なされるので使わない
    if git show ":${f}" 2>/dev/null | grep -F -f "$patterns" > /dev/null; then hits+=("$f"); fi
  done < <(git diff --cached --name-only --diff-filter=ACMR -z)
fi

if [[ ${#hits[@]} -gt 0 ]]; then
  echo "ERROR: 研究室のカテゴリ定義の語（4 字以上）が入っています。伏せるか、架空の語に替えてください:" >&2
  printf '  %s\n' "${hits[@]}" >&2
  exit 1
fi
exit 0
