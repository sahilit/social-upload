#!/usr/bin/env python3
"""Best-effort scheduled publisher for the private Postroom repository."""
from __future__ import annotations

import base64
import json
import mimetypes
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[1]
QUEUE = ROOT / "queue" / "posts"
GRAPH_VERSION = os.getenv("META_GRAPH_VERSION", "v27.0")
GRAPH = f"https://graph.facebook.com/{GRAPH_VERSION}"


class PublishError(Exception):
    def __init__(self, message: str, retryable: bool = False, ambiguous: bool = False):
        super().__init__(message)
        self.retryable = retryable
        self.ambiguous = ambiguous


def request(url: str, *, method: str = "GET", data: bytes | None = None,
            headers: dict[str, str] | None = None, timeout: int = 180) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.status, dict(response.headers.items()), response.read()
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            parsed = json.loads(body.decode("utf-8", "replace"))
            err = parsed.get("error", parsed)
            text = str(err.get("message", body[:500].decode("utf-8", "replace")))
            is_transient = bool(err.get("is_transient"))
            code = err.get("code")
        except Exception:
            text, is_transient, code = body[:500].decode("utf-8", "replace"), False, None
        if exc.code in (429, 500, 502, 503, 504) or is_transient:
            raise PublishError(text, retryable=True) from exc
        raise PublishError(f"HTTP {exc.code}: {text} (code {code})") from exc
    except (TimeoutError, urllib.error.URLError) as exc:
        raise PublishError(f"Network error: {exc}", retryable=True) from exc


def form_request(url: str, fields: dict[str, str], files: dict[str, tuple[str, bytes, str]] | None = None) -> dict:
    boundary = "----postroom" + uuid.uuid4().hex
    chunks: list[bytes] = []
    for key, value in fields.items():
        chunks.extend([f"--{boundary}\r\n".encode(), f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode(), value.encode(), b"\r\n"])
    for key, (filename, content, mime) in (files or {}).items():
        chunks.extend([f"--{boundary}\r\n".encode(), f'Content-Disposition: form-data; name="{key}"; filename="{filename}"\r\n'.encode(), f"Content-Type: {mime}\r\n\r\n".encode(), content, b"\r\n"])
    chunks.append(f"--{boundary}--\r\n".encode())
    _, _, body = request(url, method="POST", data=b"".join(chunks), headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}, timeout=900)
    try:
        result = json.loads(body)
    except json.JSONDecodeError as exc:
        raise PublishError(f"Unexpected response: {body[:300]!r}") from exc
    if "error" in result:
        err = result["error"]
        raise PublishError(str(err.get("message", err)), retryable=bool(err.get("is_transient")))
    return result


def meta_post(path: str, fields: dict[str, str]) -> dict:
    token = os.environ["META_PAGE_ACCESS_TOKEN"]
    _, _, body = request(f"{GRAPH}/{path}", method="POST", data=urllib.parse.urlencode({**fields, "access_token": token}).encode(), headers={"Content-Type": "application/x-www-form-urlencoded"})
    result = json.loads(body)
    if "error" in result:
        err = result["error"]
        raise PublishError(str(err.get("message", err)), retryable=bool(err.get("is_transient")))
    return result


def publish_facebook(post: dict, video_path: pathlib.Path) -> dict:
    token = os.environ["META_PAGE_ACCESS_TOKEN"]
    page_id = os.environ["META_PAGE_ID"]
    mime = post.get("mime_type") or mimetypes.guess_type(video_path.name)[0] or "video/mp4"
    content = video_path.read_bytes()
    try:
        return form_request(f"{GRAPH}/{page_id}/videos", {"access_token": token, "title": post["title"], "description": post["description"]}, {"source": (video_path.name, content, mime)})
    except PublishError as exc:
        # The Page video create call may have succeeded even if its response
        # was lost, so do not automatically repeat it and risk a duplicate.
        if exc.retryable:
            raise PublishError(f"Facebook upload outcome is uncertain: {exc}", ambiguous=True) from exc
        raise


def publish_instagram(post: dict, video_path: pathlib.Path) -> dict:
    token = os.environ["META_PAGE_ACCESS_TOKEN"]
    ig_id = os.environ["META_IG_USER_ID"]
    container = meta_post(f"{ig_id}/media", {"media_type": "REELS", "caption": post["description"], "upload_type": "resumable"})
    container_id = container["id"]
    mime = post.get("mime_type") or mimetypes.guess_type(video_path.name)[0] or "video/mp4"
    data = video_path.read_bytes()
    upload_url = f"https://rupload.facebook.com/ig-api-upload/{GRAPH_VERSION}/{container_id}"
    status, _, body = request(upload_url, method="POST", data=data, headers={
        "Authorization": f"OAuth {token}",
        "offset": "0",
        "file_size": str(len(data)),
        "Content-Type": mime,
    }, timeout=600)
    if status not in (200, 201):
        raise PublishError(f"Instagram upload returned HTTP {status}", retryable=status in (429, 500, 502, 503, 504), ambiguous=True)
    try:
        result = json.loads(body or b"{}")
    except json.JSONDecodeError:
        result = {}
    if result.get("debug_info") or result.get("success") is False:
        detail = result.get("debug_info", {}).get("message", "Instagram did not confirm the video upload")
        raise PublishError(str(detail), retryable=bool(result.get("debug_info", {}).get("retriable")))
    # Meta processes the uploaded Reel asynchronously. Only publish once its
    # container is ready; a processing failure is safe to retry as a new upload.
    deadline = time.monotonic() + 20 * 60
    while time.monotonic() < deadline:
        query = urllib.parse.urlencode({"fields": "status_code", "access_token": token})
        _, _, status_body = request(f"{GRAPH}/{container_id}?{query}")
        container_status = json.loads(status_body).get("status_code")
        if container_status == "FINISHED":
            break
        if container_status in ("ERROR", "EXPIRED"):
            raise PublishError(f"Instagram video processing ended with {container_status}", retryable=True)
        time.sleep(10)
    else:
        raise PublishError("Instagram video is still processing; safe to retry later", retryable=True)
    # The media_publish request is the irreversible external publish boundary.
    try:
        return meta_post(f"{ig_id}/media_publish", {"creation_id": container_id})
    except PublishError as exc:
        if exc.retryable or exc.ambiguous:
            raise PublishError(f"Instagram publish outcome is uncertain: {exc}", ambiguous=True) from exc
        raise


def youtube_token() -> str:
    fields = urllib.parse.urlencode({
        "client_id": os.environ["YT_CLIENT_ID"],
        "client_secret": os.environ["YT_CLIENT_SECRET"],
        "refresh_token": os.environ["YT_REFRESH_TOKEN"],
        "grant_type": "refresh_token",
    }).encode()
    _, _, body = request("https://oauth2.googleapis.com/token", method="POST", data=fields, headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        return json.loads(body)["access_token"]
    except (json.JSONDecodeError, KeyError) as exc:
        raise PublishError("Google did not return an access token") from exc


def publish_youtube(post: dict, video_path: pathlib.Path) -> dict:
    token = youtube_token()
    mime = post.get("mime_type") or mimetypes.guess_type(video_path.name)[0] or "video/mp4"
    content = video_path.read_bytes()
    metadata = {"snippet": {"title": post["title"], "description": post["description"], "categoryId": "22"}, "status": {"privacyStatus": "public"}}
    url = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status"
    status, headers, _ = request(url, method="POST", data=json.dumps(metadata).encode(), headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": str(len(content)), "X-Upload-Content-Type": mime,
    })
    upload_url = headers.get("Location") or headers.get("location")
    if status not in (200, 201) or not upload_url:
        raise PublishError("YouTube did not start a resumable upload")
    try:
        _, _, body = request(upload_url, method="PUT", data=content, headers={"Authorization": f"Bearer {token}", "Content-Type": mime}, timeout=900)
    except PublishError as exc:
        # A lost response after the binary upload can mean the video was created.
        raise PublishError(f"YouTube upload outcome is uncertain: {exc}", ambiguous=True) from exc
    try:
        return json.loads(body)
    except json.JSONDecodeError as exc:
        raise PublishError("YouTube accepted the upload but returned an unreadable result", ambiguous=True) from exc


PUBLISHERS = {"instagram": publish_instagram, "facebook": publish_facebook, "youtube": publish_youtube}


def save_post(path: pathlib.Path, post: dict) -> None:
    post["updated_at"] = datetime.now(timezone.utc).isoformat()
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(post, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def process(path: pathlib.Path) -> bool:
    try:
        post = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"Skipping invalid queue record {path.name}: {exc}", file=sys.stderr)
        return False
    due = datetime.fromisoformat(post["scheduled_at"].replace("Z", "+00:00")) <= datetime.now(timezone.utc)
    if not due:
        return False
    recovered = False
    for result in post.get("platforms", {}).values():
        if result.get("status") == "publishing":
            result.update(status="needs_review", error="The previous publisher run stopped while this destination was in progress. Check the platform before retrying.")
            recovered = True
    if recovered:
        save_post(path, post)
        return True
    video_path = ROOT / post["media_path"]
    if not video_path.is_file():
        for target, result in post["platforms"].items():
            if result.get("status") == "scheduled":
                result.update(status="failed", error="Video file is missing from the repository.")
        save_post(path, post)
        return True
    changed = False
    for platform, result in post.get("platforms", {}).items():
        if result.get("status") != "scheduled":
            continue
        result.update(status="publishing", started_at=datetime.now(timezone.utc).isoformat())
        save_post(path, post)
        try:
            publish_result = PUBLISHERS[platform](post, video_path)
            result.update(status="published", published_at=datetime.now(timezone.utc).isoformat(), remote_id=publish_result.get("id"))
            result.pop("error", None)
            changed = True
        except PublishError as exc:
            if exc.retryable and not exc.ambiguous:
                attempts = int(result.get("attempts", 0)) + 1
                result.update(status="scheduled" if attempts < 4 else "failed", attempts=attempts, error=str(exc), retry_after_seconds=min(300, 30 * (2 ** (attempts - 1))))
                if attempts < 4:
                    delay = min(30, 5 * (2 ** (attempts - 1)))
                    print(f"{platform} temporary error; retrying safely in {delay}s (attempt {attempts}/4): {exc}")
                    time.sleep(delay)
            elif exc.ambiguous:
                result.update(status="needs_review", error=str(exc))
            else:
                result.update(status="failed", error=str(exc))
            changed = True
            print(f"{platform} result for {post.get('id')}: {result['status']} — {exc}")
        except KeyError as exc:
            result.update(status="failed", error=f"Missing required Actions secret: {exc.args[0]}")
            changed = True
        save_post(path, post)
    return changed


def main() -> int:
    QUEUE.mkdir(parents=True, exist_ok=True)
    changed = False
    for path in sorted(QUEUE.glob("*.json")):
        changed = process(path) or changed
    print("Queue checked. Updated status files will be committed by the workflow." if changed else "Queue checked. No due posts to publish.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyError as exc:
        print(f"Missing required GitHub Actions secret or field: {exc}", file=sys.stderr)
        raise SystemExit(2)
