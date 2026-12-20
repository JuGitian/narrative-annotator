# Cloud Run 用イメージ。ビルドはリポジトリルートで:
#   docker build -t manga-panel-api .
FROM python:3.11-slim

# ultralytics (OpenCV) が実行時に必要とする共有ライブラリ
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 土台に同梱の pip 24.0・setuptools 79.0.1 には既知の脆弱性がある
# （pip-audit で 2026-12-13 に確認）。依存を入れる前に修正版以上へ上げる
RUN pip install --no-cache-dir --upgrade "pip>=26.2" "setuptools>=84.1.0"

# torch を CPU 版で先に入れる。
# Linux では ultralytics が既定で CUDA 版 torch を引き込み、NVIDIA の
# 共有ライブラリだけで 2GB 近くになる。Cloud Run に GPU は無いので
# 完全な無駄で、イメージ容量（Artifact Registry の課金）とコールド
# スタートの両方を悪化させる。先に CPU 版を入れて依存を満たしておく
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu \
    torch torchvision

COPY api/requirements*.txt ./api/
RUN pip install --no-cache-dir -r api/requirements.txt

# モデル重みはリポジトリに含めないため、ビルド時に HuggingFace から取得する
# （モデルカードで Manga109-s 学習であることを確認済み）
ARG MODEL_URL=https://huggingface.co/leoxs22/manga-panel-detector-yolo26n/resolve/main/manga_panel_detector_fp32.pt
RUN mkdir -p models && curl -fsSL -o models/manga_panel_detector_fp32.pt "$MODEL_URL"
ENV MODEL_PATH=/app/models/manga_panel_detector_fp32.pt

COPY api/ ./api/

# API_KEY は Cloud Run の環境変数で注入する（イメージに焼き込まない）
# Cloud Run は $PORT を渡してくる（既定 8080）
ENV PORT=8080
CMD ["sh", "-c", "uvicorn api.main:app --host 0.0.0.0 --port ${PORT}"]
