"""FastAPI 本体。API 契約は docs/IMPLEMENTATION_PLAN.md §2 を参照。

- POST /detect: PDF をページ分解 → コマ検出 → 読み順推定 → 被覆率算出
- GET /health: コールドスタート対策のウォームアップ用（認証不要）

認証は X-Api-Key ヘッダ。値は環境変数 API_KEY（コードに直書きしない）。
"""

import base64
import io
import os
import secrets
from collections.abc import Callable
from pathlib import PurePosixPath
from typing import Annotated

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from api.annotator.emotion import EmotionTaxonomy
from api.annotator.expand import PanelRef, expand_scenes_to_panels
from api.annotator.people import collect_new_characters
from api.annotator.taxonomy import Taxonomy
from api.structure import PageInfo, build_chapters, cross_check_with_toc
from api.detector import PanelDetector
from api.drive_io import download_drive_file, upload_png_to_drive
from api.llm_quota import DailyCallLimiter, LlmQuotaExceededError, limit_from_env
from api.novel.aozora import parse_aozora
from api.novel.ingest import UnsupportedNovelFormat, document_to_dict, ingest_bytes
from api.novel.pdf_text import pdf_text_to_aozora
from api.novel.transcribe import (
    TranscriptionError,
    load_page_images,
    needs_transcription,
    transcribe_document,
)
from api.order import estimate_reading_order
from api.pdf_split import render_pdf_pages
from api.quality import page_coverage

# 出典情報。_meta シートにもこの値が記録される
MODEL_NAME = os.environ.get("MODEL_NAME", "leoxs22/manga-panel-detector-yolo26n")
DATASET_NAME = "Manga109-s"

# 検出画像の長辺ピクセル数。固定 dpi だと大判 PDF（例: 電書バト版の
# 1414x2000pt）で画像が過大になりメモリと時間を浪費するため、長辺基準で
# ページごとに倍率を決める。2400px は docs/accuracy-day2.md で精度検証済み
# の水準（約2800px）に相当する
DETECT_TARGET_LONG_EDGE = 2400

# ビューワー用画像の最大幅 px。GAS ダイアログの往復が遅いため縮小して置く
# （docs/spike-day1.md）。bbox は正規化座標なので縮小の影響を受けない
VIEWER_IMAGE_MAX_WIDTH = 1200

# 保存用画像は JPEG にする。漫画のページは線画主体で PNG の圧縮が効かず
# 1ページ約2.3MB になり、13巻で約6.4GB と Drive の無料枠15GB を圧迫する。
# JPEG なら約1/4で済み、表示用の背景画像なので画質上の問題はない
VIEWER_IMAGE_FORMAT = "JPEG"
VIEWER_IMAGE_MIME = "image/jpeg"
VIEWER_IMAGE_EXT = "jpg"
VIEWER_IMAGE_QUALITY = 85

# アノテーション用の画像解像度。検出用（2400px）より落として費用を抑える
ANNOTATE_TARGET_LONG_EDGE = 1400

# 構造抽出用の画像解像度。タイトル文字はページの1/10以上あるためこれで読める
STRUCTURE_TARGET_LONG_EDGE = 1024

# 1回の VLM 呼び出しに載せるページ数。多すぎると応答が途中で切れて
# ページを取りこぼす
STRUCTURE_PAGES_PER_CALL = 10

# /page-images の1回あたりの上限。Cloud Run の応答上限は 32MiB で、
# 1ページの JPEG を base64 にすると 200KB 前後になる。メモリ上限
# （2GiB）にも触れるため、実測に対して十分な余裕を取る
PAGE_IMAGES_MAX_PAGES = 12

app = FastAPI(title="manga-panel-annotator API")

DriveDownloader = Callable[[str], bytes]
# (folder_id, name, png_bytes) -> file_id
DriveUploader = Callable[[str, str, bytes], str]

_detector_singleton: PanelDetector | None = None


def get_detector() -> PanelDetector:
    """検出器のシングルトンを返す（モデルの多重ロードを防ぐ）。"""
    global _detector_singleton
    if _detector_singleton is None:
        _detector_singleton = PanelDetector()
    return _detector_singleton


def get_drive_downloader() -> DriveDownloader:
    """Drive ダウンロード関数を返す（テストで差し替えるための注入点）。"""
    return download_drive_file


def get_drive_uploader() -> DriveUploader:
    """Drive アップロード関数を返す（テストで差し替えるための注入点）。"""
    return upload_png_to_drive


_annotator_singleton = None
_structure_reader_singleton = None


def get_structure_reader():
    """ページ構造の読み取り器を返す（テストで差し替えるための注入点）。"""
    global _structure_reader_singleton
    if _structure_reader_singleton is None:
        from api.annotator.structure_vlm import VlmStructureReader

        _structure_reader_singleton = VlmStructureReader()
    return _structure_reader_singleton


def get_annotator():
    """アノテーターを返す（テストで差し替えるための注入点）。

    実装の選択は環境変数 ANNOTATOR / ANNOTATOR_MODEL で行う
    （docs/PHASE2_DESIGN.md §7.2）。
    """
    global _annotator_singleton
    if _annotator_singleton is None:
        from api.annotator.vlm import VlmSceneAnnotator

        _annotator_singleton = VlmSceneAnnotator()
    return _annotator_singleton


_text_annotator_singleton = None


def get_text_annotator():
    """文字だけの分析（小説）のアノテーターを返す（テストで差し替えるための注入点）。

    モデルは用途ごとに選ぶ（ANNOTATOR_TEXT_MODEL。未設定なら ANNOTATOR_MODEL）。
    """
    global _text_annotator_singleton
    if _text_annotator_singleton is None:
        from api.annotator.models import model_for_purpose
        from api.annotator.text_llm import TextSceneAnnotator

        _text_annotator_singleton = TextSceneAnnotator(model_for_purpose("text"))
    return _text_annotator_singleton


_background_annotator_singleton = None


def get_background_annotator():
    """背景史の AI 下書きのアノテーターを返す（テストで差し替えるための注入点）。

    文字だけを送るので、モデルは文字の分析と同じ用途（ANNOTATOR_TEXT_MODEL）で選ぶ。
    """
    global _background_annotator_singleton
    if _background_annotator_singleton is None:
        from api.annotator.background_llm import BackgroundAnnotator
        from api.annotator.models import model_for_purpose

        _background_annotator_singleton = BackgroundAnnotator(model_for_purpose("text"))
    return _background_annotator_singleton


_novel_transcriber_singleton = None


def get_novel_transcriber():
    """小説のページ画像の文字起こしの器を返す（テストで差し替えるための注入点）。

    モデルは用途ごとに選ぶ（ANNOTATOR_VISION_MODEL。未設定なら ANNOTATOR_MODEL）。
    """
    global _novel_transcriber_singleton
    if _novel_transcriber_singleton is None:
        from api.annotator.models import model_for_purpose
        from api.novel.transcribe import PageTranscriber

        _novel_transcriber_singleton = PageTranscriber(model_for_purpose("vision"))
    return _novel_transcriber_singleton


_llm_limiter_singleton: DailyCallLimiter | None = None


def get_llm_limiter() -> DailyCallLimiter:
    """1日あたりの LLM 呼び出しの上限を返す（テストで差し替えるための注入点）。"""
    global _llm_limiter_singleton
    if _llm_limiter_singleton is None:
        _llm_limiter_singleton = DailyCallLimiter(limit_from_env())
    return _llm_limiter_singleton


def require_llm_quota(
    limiter: Annotated[DailyCallLimiter, Depends(get_llm_limiter)],
) -> None:
    """Vertex AI を呼ぶエンドポイントで、その日の上限を数える。

    キーが漏れたときに従量課金を上限なく使われないための歯止め
    （api/llm_quota.py）。API キーの検証より後に置き、キーの無い呼び出しは数えない。

    Raises:
        HTTPException: その日の上限に達していれば 429。
    """
    try:
        limiter.consume()
    except LlmQuotaExceededError as error:
        raise HTTPException(status_code=429, detail=str(error)) from error


def require_api_key(
    x_api_key: Annotated[str | None, Header(alias="X-Api-Key")] = None,
) -> None:
    """X-Api-Key ヘッダを検証する。

    Raises:
        HTTPException: サーバー側の API_KEY 未設定は 500、キー不一致は 401。
    """
    expected = os.environ.get("API_KEY")
    if not expected:
        # 未設定のまま認証を素通しにしない（安全側に倒す）
        raise HTTPException(status_code=500, detail="server API_KEY is not configured")
    if x_api_key is None or not secrets.compare_digest(x_api_key, expected):
        raise HTTPException(status_code=401, detail="invalid or missing API key")



# Compute 認証情報が名乗る別名。実アドレスではないので共有先に使えない
_SERVICE_ACCOUNT_ALIAS = "default"

# メタデータサーバ（Cloud Run 上でのみ到達できる）
_METADATA_EMAIL_URL = (
    "http://metadata.google.internal/computeMetadata/v1/"
    "instance/service-accounts/default/email"
)


def _metadata_service_account_email() -> str:
    """メタデータサーバから実行中のサービスアカウントを引く。

    Compute 認証情報の `service_account_email` は別名 "default" を返す
    ことがあり、共有先として使えない。メタデータサーバは実アドレスを返す。

    Returns:
        メールアドレス。Cloud Run 外など取得できない場合は空文字。
    """
    try:
        import urllib.request

        request = urllib.request.Request(
            _METADATA_EMAIL_URL, headers={"Metadata-Flavor": "Google"}
        )
        with urllib.request.urlopen(request, timeout=2) as response:
            return response.read().decode("utf-8").strip()
    except Exception:  # noqa: BLE001
        return ""


def _default_credentials() -> object | None:
    """ADC の認証情報を返す。取得できなければ None。"""
    try:
        import google.auth

        credentials, _ = google.auth.default()
        return credentials
    except Exception:  # noqa: BLE001
        return None


def service_account_email() -> str:
    """実行中のサービスアカウントのメールアドレスを返す。

    PDF の共有先として利用者に伝えるために使う。環境変数 →
    メタデータサーバ → ADC の順に見る。取得できない場合は空文字を返し、
    処理は止めない（案内が欠けるだけ）。

    Returns:
        メールアドレス。分からなければ空文字。
    """
    configured = os.environ.get("SERVICE_ACCOUNT_EMAIL")
    if configured:
        return configured

    from_metadata = _metadata_service_account_email()
    if from_metadata and from_metadata != _SERVICE_ACCOUNT_ALIAS:
        return from_metadata

    credentials = _default_credentials()
    email = str(getattr(credentials, "service_account_email", "") or "")
    return "" if email == _SERVICE_ACCOUNT_ALIAS else email


def download_pdf_or_404(drive_download: "DriveDownloader", file_id: str) -> bytes:
    """PDF を取得する。読めなければ対処の分かる 404 にする。

    Drive は「存在しない」と「共有されていない」をどちらも 404 で返す。
    実際にはほぼ共有し忘れなので、共有先のサービスアカウントまで示す。

    Args:
        drive_download: ダウンロード関数。
        file_id: Drive のファイル ID。

    Returns:
        PDF のバイト列。

    Raises:
        HTTPException: 読めない場合は 404。
    """
    try:
        return drive_download(file_id)
    except FileNotFoundError:
        email = service_account_email()
        share_to = f"（共有先: {email}）" if email else ""
        raise HTTPException(
            status_code=404,
            detail=(
                f"Drive ファイルを読み取れません: {file_id}。"
                f"サービスアカウントに共有されているか確認してください{share_to}。"
                "作品のフォルダごと共有しておくと、以後のファイルも読めます"
            ),
        ) from None


@app.get("/service-account", dependencies=[Depends(require_api_key)])
def service_account() -> dict[str, str]:
    """PDF の共有先として使うサービスアカウントを返す。"""
    return {"email": service_account_email()}


class DetectRequest(BaseModel):
    """POST /detect のリクエスト。"""

    drive_file_id: str = Field(min_length=1)
    page_range: tuple[int, int] | None = None
    volume: str = ""
    title: str = ""
    # 指定するとページ画像 PNG をこのフォルダへアップロードし、
    # レスポンスの image_file_id で返す（ビューワー表示用）。
    # 注意: サービスアカウントは My Drive に保存容量を持たないため、
    # 個人アカウント運用では include_images を使うこと
    drive_folder_id: str | None = None
    # 指定するとページ画像 PNG を base64 でレスポンスに同梱する。
    # Drive への保存は GAS 側がユーザー権限で行う
    include_images: bool = False

    @field_validator("page_range")
    @classmethod
    def validate_page_range(cls, value: tuple[int, int] | None) -> tuple[int, int] | None:
        """1始まり・開始 <= 終了 であることを検証する。"""
        if value is not None:
            start, end = value
            if start < 1 or end < start:
                raise ValueError(f"invalid page_range: {value}")
        return value


class PanelOut(BaseModel):
    """検出された1コマ。bbox は正規化 0〜1 の [x, y, w, h]。"""

    bbox: tuple[float, float, float, float]
    conf: float
    order: int


class PageOut(BaseModel):
    """1ページ分の検出結果。"""

    page: int
    width: int
    height: int
    coverage: float
    image_file_id: str | None = None
    image_base64: str | None = None
    image_mime: str | None = None
    panels: list[PanelOut]


class DetectResponse(BaseModel):
    """POST /detect のレスポンス。"""

    model_config = ConfigDict(protected_namespaces=())

    model: str
    dataset: str
    pages: list[PageOut]


class ExtractStructureRequest(BaseModel):
    """POST /extract-structure のリクエスト。"""

    drive_file_id: str = Field(min_length=1)
    # 省略時は全ページを走査する
    page_range: tuple[int, int] | None = None


class PageTypeOut(BaseModel):
    """1ページの読み取り結果。"""

    page: int
    page_type: str
    chapter_title: str
    confidence: float


class ChapterOut(BaseModel):
    """1話分の範囲。"""

    number: int
    title: str
    start_page: int
    end_page: int
    page_count: int
    confidence: float
    toc_matched: bool | None
    count_matches_toc: bool | None


class ExtractStructureResponse(BaseModel):
    """POST /extract-structure のレスポンス。"""

    model: str
    toc_titles: list[str]
    pages: list[PageTypeOut]
    chapters: list[ChapterOut]


@app.post(
    "/extract-structure",
    dependencies=[Depends(require_api_key), Depends(require_llm_quota)],
)
def extract_structure(
    request: ExtractStructureRequest,
    reader: Annotated[object, Depends(get_structure_reader)],
    drive_download: Annotated[DriveDownloader, Depends(get_drive_downloader)],
) -> ExtractStructureResponse:
    """ページ種別と話タイトルを読み取り、話構成を組み立てて返す。

    扉ページから読んだタイトルと目次から読んだ一覧を突き合わせて確信度を
    補正する。独立した2つの情報源が一致すれば信頼でき、食い違えば人手
    確認に回す（docs/PHASE2_DESIGN.md §1.3）。
    """
    pdf_bytes = download_pdf_or_404(drive_download, request.drive_file_id)

    pages = [
        {"page": image.page_number, "image": image.image}
        for image in render_pdf_pages(
            pdf_bytes,
            page_range=request.page_range,
            target_long_edge=STRUCTURE_TARGET_LONG_EDGE,
        )
    ]

    # 一度に多くのページを渡すとモデルが最後まで報告しきれず取りこぼすため、
    # 少しずつ分割して読む（209ページを1回で渡して4話しか返らなかった事例あり）
    entries: list[dict] = []
    for start in range(0, len(pages), STRUCTURE_PAGES_PER_CALL):
        entries.extend(reader.read_pages(pages[start:start + STRUCTURE_PAGES_PER_CALL]))

    toc_titles: list[str] = []
    page_infos: list[PageInfo] = []
    for entry in entries:
        page_infos.append(PageInfo(
            page=entry["page"],
            page_type=entry["page_type"],
            chapter_title=entry.get("chapter_title", ""),
            confidence=entry.get("confidence", 0.0),
        ))
        toc_titles.extend(entry.get("toc_titles") or [])

    chapters = cross_check_with_toc(build_chapters(page_infos), toc_titles)

    return ExtractStructureResponse(
        model=getattr(reader, "model_id", "unknown"),
        toc_titles=toc_titles,
        pages=[
            PageTypeOut(
                page=info.page, page_type=info.page_type,
                chapter_title=info.chapter_title, confidence=info.confidence,
            )
            for info in page_infos
        ],
        chapters=[
            ChapterOut(
                number=chapter.number, title=chapter.title,
                start_page=chapter.start_page, end_page=chapter.end_page,
                page_count=chapter.page_count, confidence=chapter.confidence,
                toc_matched=chapter.toc_matched,
                count_matches_toc=chapter.count_matches_toc,
            )
            for chapter in chapters
        ],
    )


class PanelIn(BaseModel):
    """シートが持つコマ1件。"""

    panel_id: str
    koma: int
    bbox: tuple[float, float, float, float]


class AnnotatePageIn(BaseModel):
    """アノテーション対象の1ページ。"""

    page: int
    panels: list[PanelIn]


class AnnotateRequest(BaseModel):
    """POST /annotate のリクエスト。

    コマはシートが持つものをそのまま受け取る。API 側で検出し直すと
    シートの行と対応が取れなくなるため。
    """

    drive_file_id: str = Field(min_length=1)
    volume: str = ""
    title: str = ""
    # 話ごとに1から振り直すため、開始番号は呼び出し側が決める
    start_scene: int = 1
    taxonomy: dict
    # 感情の代表語彙と類義語彙。省略時は感情を書かない
    emotions: dict = Field(default_factory=dict)
    characters: list[str] = Field(default_factory=list)
    pages: list[AnnotatePageIn]
    context: str = ""
    # 作品ごとのモデル（works の「モデル」列）。空なら用途 vision の既定
    model: str = ""


class AnnotatedPanelOut(BaseModel):
    """コマ1件分のアノテーション結果（シートの1行に対応）。"""

    panel_id: str
    koma: int
    page: int
    scene: int | None
    subject: str
    mid_category: str
    sub_category: str
    object: str
    summary: str
    reason: str
    confidence: float | None
    category_status: str
    # シーン単位は同一シーンの全コマに複製、コマ単位はコマごと
    scene_characters: str = ""
    panel_characters: str = ""
    scene_emotions: str = ""
    panel_emotions: str = ""


class LlmUsageOut(BaseModel):
    """1回の依頼で使ったトークン数と概算の費用。"""

    input_tokens: int
    cached_tokens: int
    output_tokens: int
    thinking_tokens: int
    cost_usd: float


class AnnotateResponse(BaseModel):
    """POST /annotate のレスポンス。"""

    model: str
    scene_count: int
    next_scene: int
    context: str
    # 今回読み取れた、名簿にまだ無い人物名。呼び出し側が名簿へ追記し、
    # 次のチャンクへ渡すことで表記が揃う（_characters を人手で
    # 用意しなくても分析できるようにするため）
    characters: list[str]
    panels: list[AnnotatedPanelOut]
    # GAS が費用の上限で止まるために使う。使用量が取れなければ None
    usage: LlmUsageOut | None = None


@app.post(
    "/annotate",
    dependencies=[Depends(require_api_key), Depends(require_llm_quota)],
)
def annotate(
    request: AnnotateRequest,
    annotator: Annotated[object, Depends(get_annotator)],
    drive_download: Annotated[DriveDownloader, Depends(get_drive_downloader)],
) -> AnnotateResponse:
    """シーン分割と物語構造アノテーションを行い、コマ単位で返す。

    シートは 1コマ = 1行 なので、シーン単位の項目は同一シーンの全コマへ
    複製して返す。どのシーンにも割り当たらなかったコマも空の行として返し、
    シートの行と1対1を保つ。
    """
    from api.annotator.usage import collect_usage

    model = _vision_model_or_400(request.model)
    taxonomy = _taxonomy_or_400(request.taxonomy)
    emotions = EmotionTaxonomy.from_dict(request.emotions)
    pdf_bytes = download_pdf_or_404(drive_download, request.drive_file_id)

    page_numbers = [page.page for page in request.pages]
    rendered = {
        image.page_number: image.image
        for image in render_pdf_pages(
            pdf_bytes,
            pages=page_numbers,
            target_long_edge=ANNOTATE_TARGET_LONG_EDGE,
        )
    }

    # コマ番号を焼き込んだ画像を作る。モデルはこの番号でコマを指す
    pages_for_model = [
        {
            "page": page.page,
            "image": rendered.get(page.page),
            "panels": [
                {"koma": panel.koma, "bbox": panel.bbox} for panel in page.panels
            ],
        }
        for page in request.pages
        if rendered.get(page.page) is not None
    ]

    with collect_usage() as usage:
        scenes = annotator.annotate_pages(
            pages_for_model,
            taxonomy,
            request.characters,
            request.context,
            request.start_scene,
            emotions,
            model=model,
        )

    panel_refs = [
        PanelRef(panel_id=panel.panel_id, koma=panel.koma, page=page.page)
        for page in request.pages
        for panel in page.panels
    ]
    rows = expand_scenes_to_panels(
        scenes, panel_refs, taxonomy, emotions, request.characters
    )

    scene_numbers = [row["scene"] for row in rows if row["scene"] is not None]
    next_scene = max(scene_numbers) + 1 if scene_numbers else request.start_scene
    context = "\n".join(
        f"S{scene.get('scene')}: {scene.get('summary', '')}"
        f"（{scene.get('mid_category', '')}/{scene.get('sub_category', '')}）"
        for scene in scenes[-3:]
    )

    new_characters = collect_new_characters(
        [
            name
            for scene in scenes
            for name in (scene.get("subject", ""), scene.get("object", ""))
        ],
        request.characters,
    )

    return AnnotateResponse(
        model=model or getattr(annotator, "model_id", "unknown"),
        scene_count=len(scenes),
        next_scene=next_scene,
        context=context,
        characters=new_characters,
        panels=[AnnotatedPanelOut(**row) for row in rows],
        usage=usage.total(),
    )


def _viewer_image_bytes(image: object) -> bytes:
    """ビューワー用にページ画像を縮小し、保存用の形式に符号化する。

    幅 VIEWER_IMAGE_MAX_WIDTH 以下に縮めてから JPEG にする。

    Args:
        image: PIL 画像。

    Returns:
        符号化した画像のバイト列。
    """
    viewer_image = image
    if viewer_image.width > VIEWER_IMAGE_MAX_WIDTH:
        scale = VIEWER_IMAGE_MAX_WIDTH / viewer_image.width
        viewer_image = viewer_image.resize(
            (VIEWER_IMAGE_MAX_WIDTH, round(viewer_image.height * scale))
        )
    # JPEG はアルファを扱えないため RGB に落とす
    if viewer_image.mode != "RGB":
        viewer_image = viewer_image.convert("RGB")

    buffer = io.BytesIO()
    viewer_image.save(
        buffer, format=VIEWER_IMAGE_FORMAT, quality=VIEWER_IMAGE_QUALITY,
        optimize=True,
    )
    return buffer.getvalue()


class PageImagesRequest(BaseModel):
    """POST /page-images のリクエスト。

    `pages` でページ番号を明示できる。離れた数ページだけが必要なときに
    `page_range` を使うと、その間の全ページを描いてしまい、Cloud Run の
    応答上限（32MiB）とメモリ上限の両方を超える。
    """

    drive_file_id: str = Field(min_length=1)
    page_range: tuple[int, int] | None = None
    pages: list[int] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_page_selection(self) -> "PageImagesRequest":
        """ページの指定が必要で、かつ1回の枚数が上限を超えないこと。

        Raises:
            ValueError: 指定が無い、または1回の枚数が多すぎる場合。
        """
        if self.pages:
            count = len({int(number) for number in self.pages})
            if any(int(number) < 1 for number in self.pages):
                raise ValueError("pages は1以上で指定してください")
        elif self.page_range is not None:
            start, end = self.page_range
            count = end - start + 1
        else:
            raise ValueError(
                "pages または page_range でページを指定してください"
                "（全ページを返すと応答の上限を超えます）"
            )

        if count > PAGE_IMAGES_MAX_PAGES:
            raise ValueError(
                f"1回に要求できるのは {PAGE_IMAGES_MAX_PAGES} ページまでです"
                f"（指定 {count} ページ）。分割して呼んでください"
            )
        return self

    @field_validator("page_range")
    @classmethod
    def validate_page_range(
        cls, value: tuple[int, int] | None
    ) -> tuple[int, int] | None:
        """1始まり・開始 <= 終了 であることを検証する。"""
        if value is not None:
            start, end = value
            if start < 1 or end < start:
                raise ValueError(f"invalid page_range: {value}")
        return value


class PageImageOut(BaseModel):
    """1ページ分の画像。"""

    page: int
    width: int
    height: int
    image_base64: str
    image_mime: str


class PageImagesResponse(BaseModel):
    """POST /page-images のレスポンス。"""

    pages: list[PageImageOut]


@app.post("/page-images", dependencies=[Depends(require_api_key)])
def page_images(
    request: PageImagesRequest,
    drive_download: Annotated[DriveDownloader, Depends(get_drive_downloader)],
) -> PageImagesResponse:
    """ページ画像だけを返す（コマ検出は行わない）。

    検出済みなのに画像が保存されていない場合の修復に使う。検出を
    やり直す必要がないため速い。
    """
    pdf_bytes = download_pdf_or_404(drive_download, request.drive_file_id)

    pages = []
    for image in render_pdf_pages(
        pdf_bytes,
        page_range=request.page_range,
        target_long_edge=DETECT_TARGET_LONG_EDGE,
        pages=request.pages or None,
    ):
        viewer_bytes = _viewer_image_bytes(image.image)
        pages.append(PageImageOut(
            page=image.page_number,
            width=image.width,
            height=image.height,
            image_base64=base64.b64encode(viewer_bytes).decode("ascii"),
            image_mime=VIEWER_IMAGE_MIME,
        ))
    return PageImagesResponse(pages=pages)


class NovelIngestRequest(BaseModel):
    """小説の取り込みの依頼。"""

    drive_file_id: str = Field(min_length=1)
    # 拡張子で形式を決める（TXT は青空文庫の形として読み、画像・PDF は文字に起こす）
    filename: str = Field(min_length=1)
    # PDF の（開始, 終了）ページ。両端を含み、1 から数える
    page_range: tuple[int, int] | None = None
    # 登場人物の名簿（_characters_<作品>）。画像・PDF で、似た字を取り違えた名前を寄せる
    characters: list[str] = Field(default_factory=list)
    # 作品ごとのモデル（works の「モデル」列）。文字起こしにだけ使う。空なら用途 vision の既定
    model: str = ""


@app.post("/novel/ingest", dependencies=[Depends(require_api_key)])
def novel_ingest(
    request: NovelIngestRequest,
    drive_download: Annotated[DriveDownloader, Depends(get_drive_downloader)],
    transcriber: Annotated[object, Depends(get_novel_transcriber)],
    limiter: Annotated[DailyCallLimiter, Depends(get_llm_limiter)],
) -> dict:
    """利用者が Drive に置いた小説のファイルを、章と段落に分けて返す。

    TXT・EPUB と、文字の層のある横書きの PDF では AI を呼ばない（費用はかからない）。
    画像と、それ以外の PDF はページごとに1回 AI を呼び、その回数を1日の上限に数える。
    応答の method は text（TXT・EPUB）・text_layer（PDF の文字の層）・transcription（文字起こし）。URL からの取り込みはしない
    （docs/NOVEL_DESIGN.md §1）。保存と、シートへの書き込みは GAS が行う。
    """
    model = _vision_model_or_400(request.model)
    data = download_pdf_or_404(drive_download, request.drive_file_id)
    title = PurePosixPath(request.filename).stem
    if PurePosixPath(request.filename).suffix.lower() == ".pdf":
        # 文字の層があれば AI を呼ばずに全ページを読む（費用なし・上限に数えない）。
        # 1回で全ページを返すので、source_pages は返さない（GAS は残りの範囲を足さない）
        text = pdf_text_to_aozora(data, title)
        if text is not None:
            return {**document_to_dict(parse_aozora(text)), "source_pages": None, "method": "text_layer"}
    if needs_transcription(request.filename):
        try:
            images = load_page_images(data, request.filename, request.page_range)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from None
        for _ in images:
            require_llm_quota(limiter)
        from api.annotator.usage import collect_usage

        try:
            with collect_usage() as usage:
                doc = transcribe_document(images, title, transcriber, request.characters, model=model)
        except TranscriptionError as error:
            raise HTTPException(status_code=502, detail=str(error)) from None
        # PDF は GAS が page_range で分けて呼ぶので、全ページ数を返す。
        # 使用量は、GAS が費用の記録を見込みではなく実績にするために返す
        return {
            **document_to_dict(doc),
            "source_pages": _pdf_page_count(data, request.filename),
            "method": "transcription",
            "usage": usage.total(),
        }
    try:
        doc = ingest_bytes(data, request.filename)
    except UnsupportedNovelFormat as error:
        raise HTTPException(status_code=415, detail=str(error)) from None
    return {**document_to_dict(doc), "source_pages": None, "method": "text"}


def _taxonomy_or_400(payload: dict) -> Taxonomy:
    """シートから渡されたカテゴリの体系を読む。壊れていれば、原因つきの 400 にする。

    _categories が空・小カテゴリが重複していると、体系を作れない。500 のままでは
    画面に「API エラー (500)」としか出ず、分析者が直す所を見つけられない。
    """
    try:
        return Taxonomy.from_dict(payload)
    except (ValueError, KeyError, TypeError) as error:
        reason = error.args[0] if isinstance(error, ValueError) and error.args else f"読めない行があります（{error}）"
        raise HTTPException(
            status_code=400,
            detail=f"カテゴリの体系（_categories シート）を読めません: {reason}。"
                   "_categories シートの領域・中カテゴリ・小カテゴリの列を確かめてください",
        ) from None


def _vision_model_or_400(requested: str) -> str | None:
    """作品ごとの画像を見るモデルの指定を確かめる。空なら None（器の既定を使う）。

    単価を確かめていないモデルは 400 にする（AI を呼ぶ前に止め、上限も使わない）。
    """
    if not requested:
        return None
    from api.annotator.models import model_for_purpose

    try:
        return model_for_purpose("vision", requested)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from None


def _pdf_page_count(data: bytes, filename: str) -> int | None:
    """PDF の全ページ数（見開きは 1 と数える）。PDF でなければ None。"""
    if PurePosixPath(filename).suffix.lower() != ".pdf":
        return None
    import pypdfium2 as pdfium

    return len(pdfium.PdfDocument(data))


class TextParagraphIn(BaseModel):
    """分析する段落（シートの paragraphs_<作品名> の1行）。"""

    paragraph_id: str = Field(min_length=1)
    number: int
    text: str
    kind: str = ""
    break_before: bool = False


class AnnotateTextRequest(BaseModel):
    """文字だけの分析の依頼。1回分（約 6,000 字）の段落を送る。"""

    taxonomy: dict
    emotions: dict = Field(default_factory=dict)
    characters: list[str] = Field(default_factory=list)
    paragraphs: list[TextParagraphIn]
    context: str = ""
    start_scene: int = 1
    # 作品ごとのモデルの指定（works の「モデル」列）。空なら用途の既定
    model: str = ""


class AnnotatedParagraphOut(BaseModel):
    """段落ごとの結果。シーン単位の項目は同じシーンの全段落に複製する。"""

    paragraph_id: str
    number: int
    scene: int | None
    subject: str
    mid_category: str
    sub_category: str
    object: str
    summary: str
    reason: str
    confidence: float | None
    category_status: str
    scene_characters: str = ""
    paragraph_characters: str = ""
    scene_emotions: str = ""
    paragraph_emotions: str = ""
    viewpoint: str = ""
    flashback: bool = False
    speaker: str = ""


class AnnotateTextResponse(BaseModel):
    """文字だけの分析の結果。"""

    model: str
    scene_count: int
    next_scene: int
    context: str
    characters: list[str]
    paragraphs: list[AnnotatedParagraphOut]
    # GAS が費用の上限で止まるために使う。使用量が取れなければ None
    usage: LlmUsageOut | None = None


@app.post(
    "/annotate-text",
    dependencies=[Depends(require_api_key), Depends(require_llm_quota)],
)
def annotate_text(
    request: AnnotateTextRequest,
    annotator: Annotated[object, Depends(get_text_annotator)],
) -> AnnotateTextResponse:
    """小説の段落をシーンに分け、漫画と同じ体系でアノテーションして返す。

    段落を漫画のコマに見立て、コマへの展開（expand_scenes_to_panels）と補正を
    共有する。小説に固有の視点・回想はシーンから、話者は段落ごとに付ける。
    """
    from api.annotator.models import model_for_purpose
    from api.annotator.usage import collect_usage

    try:
        model = model_for_purpose("text", request.model) if request.model else None
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from None

    taxonomy = _taxonomy_or_400(request.taxonomy)
    emotions = EmotionTaxonomy.from_dict(request.emotions)
    paragraphs = [paragraph.model_dump() for paragraph in request.paragraphs]
    with collect_usage() as usage:
        scenes = annotator.annotate_paragraphs(
            paragraphs, taxonomy, request.characters, request.context,
            request.start_scene, emotions, model=model,
        )

    # 段落の番号は、送った順の 1 から（build_text_request の [番号]）
    refs = [
        PanelRef(panel_id=paragraph.paragraph_id, koma=index, page=0)
        for index, paragraph in enumerate(request.paragraphs, start=1)
    ]
    rows = expand_scenes_to_panels(scenes, refs, taxonomy, emotions, request.characters)
    by_scene = {scene.get("scene"): scene for scene in scenes}
    speakers = {
        int(entry.get("panel")): str(entry.get("speaker") or "")
        for scene in scenes
        for entry in scene.get("paragraph_speakers") or []
        if str(entry.get("panel", "")).lstrip("-").isdigit()
    }
    numbers = {paragraph.paragraph_id: paragraph.number for paragraph in request.paragraphs}

    out = []
    for row in rows:
        scene = by_scene.get(row["scene"], {})
        out.append(AnnotatedParagraphOut(
            paragraph_id=row["panel_id"],
            number=numbers[row["panel_id"]],
            scene=row["scene"],
            subject=row["subject"],
            mid_category=row["mid_category"],
            sub_category=row["sub_category"],
            object=row["object"],
            summary=row["summary"],
            reason=row["reason"],
            confidence=row["confidence"],
            category_status=row["category_status"],
            scene_characters=row.get("scene_characters", ""),
            paragraph_characters=row.get("panel_characters", ""),
            scene_emotions=row.get("scene_emotions", ""),
            paragraph_emotions=row.get("panel_emotions", ""),
            viewpoint=str(scene.get("viewpoint") or ""),
            flashback=bool(scene.get("flashback")),
            speaker=speakers.get(row["koma"], ""),
        ))

    scene_numbers = [row.scene for row in out if row.scene is not None]
    context = "\n".join(
        f"S{scene.get('scene')}: {scene.get('summary', '')}"
        f"（{scene.get('mid_category', '')}/{scene.get('sub_category', '')}）"
        for scene in scenes[-3:]
    )
    # 小説では目的語に場所や出来事が入るので（「村」「妹の結婚式」）、名簿には
    # 主語とシーンの登場人物だけを足す
    new_characters = collect_new_characters(
        [
            name
            for scene in scenes
            for name in [scene.get("subject", ""), *(scene.get("characters") or [])]
        ],
        request.characters,
    )
    return AnnotateTextResponse(
        # どのモデルで付けたかを残す（作品ごとの指定 → 既定の順）
        model=model or getattr(annotator, "model_id", "unknown"),
        scene_count=len(scenes),
        next_scene=max(scene_numbers) + 1 if scene_numbers else request.start_scene,
        context=context,
        characters=new_characters,
        paragraphs=out,
        usage=usage.total(),
    )


class BackgroundSceneIn(BaseModel):
    """本編シーン。target が true のシーンを当て、ほかは前後の手がかりにする。"""

    no: int
    volume: str = ""
    title: str = ""
    subject: str = ""
    mid: str = ""
    sub: str = ""
    object: str = ""
    summary: str = ""
    target: bool = False


class BackgroundStoryIn(BaseModel):
    """人物の背景史の物語。"""

    character: str = ""
    scene: str = ""
    text: str = ""


class BackgroundChainIn(BaseModel):
    """今ある連鎖。当てるシーンに付いた行は、GAS の側で除いて送る（答えが漏れないように）。"""

    id: str
    subject: str = ""
    name: str = ""


class AnnotateBackgroundRequest(BaseModel):
    """背景史の AI 下書きの依頼。"""

    work: str
    vocab: dict
    scenes: list[BackgroundSceneIn]
    stories: list[BackgroundStoryIn] = Field(default_factory=list)
    chains: list[BackgroundChainIn] = Field(default_factory=list)
    examples: list[dict] = Field(default_factory=list)
    # 作品ごとのモデルの指定（works の「モデル」列）。空なら用途の既定
    model: str = ""
    # 出力のトークン数の上限。GAS が費用の見込みに使った値を送り、実費が見込みを超えないようにする
    max_output_tokens: int | None = Field(default=None, ge=1, le=65536)
    # 入力のトークン数の上限。GAS が費用の見込みに使った値。超える入力なら呼ばずに 400 で断る
    max_input_tokens: int | None = Field(default=None, ge=1)


class BackgroundElementOut(BaseModel):
    majors: list[str]
    minors: list[str]


class BackgroundReviewOut(BaseModel):
    element: str
    word: str
    kind: str


class BackgroundLinkOut(BaseModel):
    chain_id: str
    new_chain_subject: str
    new_chain_name: str
    content: BackgroundElementOut
    method: BackgroundElementOut
    function: BackgroundElementOut
    acceptance: BackgroundElementOut
    reason: str
    confidence: float
    review: list[BackgroundReviewOut]


class BackgroundSceneOut(BaseModel):
    no: int
    # True: 背景史に当たらない。False: 当たる（links に候補）。None: 答えが無かった
    none: bool | None
    links: list[BackgroundLinkOut]


class AnnotateBackgroundResponse(BaseModel):
    model: str
    scenes: list[BackgroundSceneOut]
    # GAS が費用の上限で止まるために使う。使用量が取れなければ None
    usage: LlmUsageOut | None = None


@app.post(
    "/annotate-background",
    dependencies=[Depends(require_api_key), Depends(require_llm_quota)],
)
def annotate_background(
    request: AnnotateBackgroundRequest,
    annotator: Annotated[object, Depends(get_background_annotator)],
) -> AnnotateBackgroundResponse:
    """本編シーンの背景史を、AI が下書きとして付ける（文字だけ。語彙外の語は値に入れず印にする）。"""
    from api.annotator.models import model_for_purpose
    from api.annotator.usage import collect_usage

    try:
        model = model_for_purpose("text", request.model) if request.model else None
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from None
    if not any(scene.target for scene in request.scenes):
        raise HTTPException(status_code=400, detail="当てるシーン（target）がありません")

    from api.annotator.background_llm import BackgroundInputTooLarge

    with collect_usage() as usage:
        try:
            scenes = annotator.annotate_background(
                work=request.work,
                vocab=request.vocab,
                scenes=[scene.model_dump() for scene in request.scenes],
                stories=[story.model_dump() for story in request.stories],
                chains=[chain.model_dump() for chain in request.chains],
                examples=request.examples,
                model=model,
                max_output_tokens=request.max_output_tokens,
                max_input_tokens=request.max_input_tokens,
            )
        except BackgroundInputTooLarge as error:
            # 呼ぶ前に断ったので、費用はかかっていない
            raise HTTPException(status_code=400, detail=str(error)) from None
    return AnnotateBackgroundResponse(
        model=model or getattr(annotator, "model_id", "unknown"),
        scenes=scenes,
        usage=usage.total(),
    )


@app.post("/warmup", dependencies=[Depends(require_api_key)])
def warmup(detector: Annotated[PanelDetector, Depends(get_detector)]) -> dict[str, str]:
    """検出モデルを先に読み込む。

    モデルは初回推論時に遅延ロードされるため、コールドスタート直後の
    最初の /detect が数分かかり、呼び出し側が待ちきれない。検出を
    始める前にこれを呼んでおくと、その待ちを肩代わりできる。
    """
    from PIL import Image

    detector.detect(Image.new("RGB", (64, 64), "white"))
    return {"status": "warm"}


@app.get("/health")
def health() -> dict[str, str]:
    """ウォームアップ用ヘルスチェック。"""
    return {"status": "ok"}


@app.post("/detect", dependencies=[Depends(require_api_key)])
def detect(
    request: DetectRequest,
    detector: Annotated[PanelDetector, Depends(get_detector)],
    drive_download: Annotated[DriveDownloader, Depends(get_drive_downloader)],
    drive_upload: Annotated[DriveUploader, Depends(get_drive_uploader)],
) -> DetectResponse:
    """Drive 上の PDF からコマを検出し、正規化済み JSON を返す。"""
    pdf_bytes = download_pdf_or_404(drive_download, request.drive_file_id)

    pages: list[PageOut] = []
    for page_image in render_pdf_pages(
        pdf_bytes,
        page_range=request.page_range,
        target_long_edge=DETECT_TARGET_LONG_EDGE,
    ):
        panels = detector.detect(page_image.image)
        bboxes = [panel.bbox for panel in panels]

        # 読み順（1始まり）をコマごとに割り当て、読み順で並べて返す
        reading_order = estimate_reading_order(bboxes)
        panels_out = [
            PanelOut(bbox=panels[index].bbox, conf=panels[index].conf, order=position)
            for position, index in enumerate(reading_order, start=1)
        ]

        # ビューワー表示用のページ画像（縮小 PNG）。
        # include_images: base64 同梱（GAS がユーザー権限で Drive 保存）
        # drive_folder_id: サービスアカウントで直接アップロード（共有ドライブ向け）
        image_file_id: str | None = None
        image_base64: str | None = None
        image_mime: str | None = None
        if request.include_images or request.drive_folder_id is not None:
            viewer_bytes = _viewer_image_bytes(page_image.image)
            image_mime = VIEWER_IMAGE_MIME
            if request.include_images:
                image_base64 = base64.b64encode(viewer_bytes).decode("ascii")
            if request.drive_folder_id is not None:
                image_file_id = drive_upload(
                    request.drive_folder_id,
                    f"page_{page_image.page_number:03d}.{VIEWER_IMAGE_EXT}",
                    viewer_bytes,
                )

        pages.append(
            PageOut(
                page=page_image.page_number,
                width=page_image.width,
                height=page_image.height,
                coverage=round(page_coverage(bboxes), 4),
                image_file_id=image_file_id,
                image_base64=image_base64,
                image_mime=image_mime,
                panels=panels_out,
            )
        )

    return DetectResponse(model=MODEL_NAME, dataset=DATASET_NAME, pages=pages)
