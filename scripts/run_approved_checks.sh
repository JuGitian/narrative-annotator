#!/usr/bin/env bash
# 承認待ちの有料の確かめを、承認の返事が来たら 1 コマンドで流す。
#
# 既定は、流すことと費用の見込みを出すだけ（AI は呼ばない）。流すには --run と、
# 承認の記録の場所（APPROVED_IN。例: "JUL-307 12/27 9:00 のコメント"）が要る。
#
# 確かめの名前:
#   prompt  分析の指示の文から分類の名前を外した影響（#136）。ゴーシュとランプを今の既定で 1 回ずつ。約 12 円
#   models  安い候補 gemini-3.1-flash-lite を、同じ 3 作品で比べる（今の既定の結果は呼び直さない）。約 11〜20 円
#           （漫画の第 1 話の比較 約 7〜10 円は、scripts/annotate_chapter.py --model で別に流す）
#
# 使い方（PMO の worktree。data/ と out/ のある所）:
#   bash scripts/run_approved_checks.sh prompt                 # 見込みだけ
#   APPROVED_IN="JUL-307 …" API_URL=… API_KEY=… bash scripts/run_approved_checks.sh prompt --run
#
# 環境変数:
#   APPROVED_IN  承認の記録の場所（必須。--run のとき）
#   API_URL・API_KEY  デプロイ済みの API（--run のとき。画面には出さない）
#   PYTHON  使う Python（既定: .venv/bin/python）
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="${PYTHON:-${ROOT}/.venv/bin/python}"
[[ -x "$PYTHON" ]] || PYTHON="python3"
TAXONOMY="${TAXONOMY_FILE:-${ROOT}/data/taxonomy.json}"
DEFAULT_MODEL="gemini-3.5-flash-lite"
CANDIDATE="gemini-3.1-flash-lite"

name="${1:-}"
run=0
[[ "${2:-}" == "--run" ]] && run=1

# 1 行 = 作品の TXT と置き場所
works_prompt=(
  "out/quality-1225/gauche/transcribed.txt out/quality-1226/gauche"
  "out/quality-1225/lamp/transcribed.txt out/quality-1226/lamp"
)
works_models=(
  "${works_prompt[@]}"
  "data/novel/melos/hashire_merosu.txt out/text-compare/melos"
)

case "$name" in
  prompt)
    title="分析の指示の文の確かめ（#136）"; estimate="約 12 円（12/25 の同じ確かめの実績 11.54 円）"
    works=("${works_prompt[@]}"); models=("$DEFAULT_MODEL") ;;
  models)
    title="安い候補のモデルの比較"; estimate="約 11〜20 円（候補の出力の量は未測定なので幅がある。prompt を先に流していないと、その約 12 円も加わる）"
    works=("${works_models[@]}"); models=("$DEFAULT_MODEL" "$CANDIDATE") ;;
  *)
    echo "使い方: bash scripts/run_approved_checks.sh {prompt|models} [--run]" >&2
    echo "  prompt … 分析の指示の文の確かめ（約 12 円）" >&2
    echo "  models … 安い候補のモデルの比較（約 11〜20 円）" >&2
    exit 2 ;;
esac

echo "■ ${title}"
echo "  費用の見込み: ${estimate}"
echo "  モデル: ${models[*]}（同じ置き場所に結果があるモデルは呼び直さない）"
for line in "${works[@]}"; do
  read -r txt out <<< "$line"
  echo "  - ${txt} → ${out}"
done

if [[ $run -eq 0 ]]; then
  echo
  echo "見込みだけを出しました（AI は呼んでいません）。流すには、承認の記録の場所を APPROVED_IN に入れ、--run を付けてください"
  exit 0
fi
if [[ -z "${APPROVED_IN:-}" ]]; then
  echo "ERROR: 承認の記録の場所（APPROVED_IN）がありません。承認者の返事を確かめてから流してください" >&2
  exit 1
fi
if [[ -z "${API_URL:-}" || -z "${API_KEY:-}" ]]; then
  echo "ERROR: API_URL と API_KEY を環境変数で渡してください（値は画面に出しません）" >&2
  exit 1
fi

echo "承認の記録: ${APPROVED_IN}"
status=0
for line in "${works[@]}"; do
  read -r txt out <<< "$line"
  "$PYTHON" "${ROOT}/scripts/compare_text_models.py" "${ROOT}/${txt}" --taxonomy "$TAXONOMY" \
    --models "${models[@]}" --reference "$DEFAULT_MODEL" --out "${ROOT}/${out}" || status=1
done
echo
echo "結果: 各置き場所の judge.tsv に「当たり」を付け、docs/novel-quality-1225.md に費用と判定を足してください"
exit $status
