"""Google Drive からのファイル取得。

Cloud Run 上ではサービスアカウントの既定認証情報、ローカルでは
GOOGLE_APPLICATION_CREDENTIALS（.env 参照）を使う。
認証情報ファイルはリポジトリに含めない（.gitignore 済み）。
"""

import io

import google.auth
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaIoBaseDownload, MediaIoBaseUpload

# 読み取り（PDF取得）と書き込み（ページ画像アップロード）の両方を行う。
# アクセス範囲はサービスアカウントに共有されたファイル・フォルダに限られる
_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive"


def download_drive_file(file_id: str) -> bytes:
    """Drive のファイルをバイト列として取得する。

    Args:
        file_id: Drive のファイル ID。

    Returns:
        ファイルの中身のバイト列。
    """
    credentials, _ = google.auth.default(scopes=[_DRIVE_SCOPE])
    service = build("drive", "v3", credentials=credentials)
    request = service.files().get_media(fileId=file_id)

    buffer = io.BytesIO()
    downloader = MediaIoBaseDownload(buffer, request)
    done = False
    try:
        while not done:
            _, done = downloader.next_chunk()
    except HttpError as error:
        # 未共有のファイルも Drive API は 404 を返す（存在を隠すため）
        if error.resp.status in (403, 404):
            raise FileNotFoundError(f"drive file not found: {file_id}") from error
        raise
    return buffer.getvalue()


def upload_png_to_drive(folder_id: str, name: str, png_bytes: bytes) -> str:
    """PNG を Drive のフォルダにアップロードし、ファイル ID を返す。

    ビューワーが表示するページ画像を配置するために使う。
    フォルダはサービスアカウントに共有されている必要がある。

    Args:
        folder_id: アップロード先フォルダの Drive ID。
        name: ファイル名（例: "page_001.png"）。
        png_bytes: PNG のバイト列。

    Returns:
        作成されたファイルの Drive ID。
    """
    credentials, _ = google.auth.default(scopes=[_DRIVE_SCOPE])
    service = build("drive", "v3", credentials=credentials)

    media = MediaIoBaseUpload(io.BytesIO(png_bytes), mimetype="image/png")
    created = (
        service.files()
        .create(
            body={"name": name, "parents": [folder_id]},
            media_body=media,
            fields="id",
        )
        .execute()
    )
    return created["id"]
