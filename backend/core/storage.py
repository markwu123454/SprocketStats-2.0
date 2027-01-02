"""Drawing files in an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO...).

Optional: without all four `STORAGE_*` settings `enabled()` is False. File bytes
go straight between the browser and the bucket on presigned URLs; the server
only reads the first few to check what was uploaded.

Settings are read when used, not at import, and boto3 is only imported once a
bucket is configured and needed. Every failure is a `StorageError`.
"""

import asyncio
import logging
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

logger = logging.getLogger(__name__)

# How long a presigned URL works, in seconds.
UPLOAD_EXPIRES = 600
DOWNLOAD_EXPIRES = 300

_REQUIRED_SETTINGS = (
    "STORAGE_ENDPOINT_URL", "STORAGE_BUCKET", "STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY",
)
_MISSING_CODES = ("404", "NoSuchKey", "NotFound")

# Not the default executor: asyncio resolves host names there, so a hung bucket
# would also stop new database connections.
_WORKERS = 8
_executor = ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix="storage")

_client = None
# Calls run on worker threads, and building a client isn't thread-safe.
_client_lock = threading.Lock()


class StorageError(Exception):
    """The bucket couldn't be reached, or refused the request."""


def _setting(name: str) -> str:
    return os.environ.get(name, "").strip()


def enabled() -> bool:
    return all(_setting(name) for name in _REQUIRED_SETTINGS)


def _get_client():
    global _client
    with _client_lock:
        if _client is None:
            import boto3
            from botocore.config import Config

            _client = boto3.session.Session().client(
                "s3",
                endpoint_url=_setting("STORAGE_ENDPOINT_URL"),
                aws_access_key_id=_setting("STORAGE_ACCESS_KEY_ID"),
                aws_secret_access_key=_setting("STORAGE_SECRET_ACCESS_KEY"),
                region_name=_setting("STORAGE_REGION") or "auto",
                config=Config(
                    signature_version="s3v4",
                    s3={"addressing_style": "path"},
                    # The default checksum would be signed into the upload URL,
                    # and a browser doesn't send it.
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                    connect_timeout=3,
                    read_timeout=5,
                    max_pool_connections=_WORKERS,
                    retries={"max_attempts": 2, "mode": "standard"},
                ),
            )
        return _client


def _error_code(error: Exception) -> str:
    response = getattr(error, "response", None) or {}
    return str(response.get("Error", {}).get("Code", ""))


async def _call(name: str, work, missing_ok: bool = False):
    """Run `work(client, bucket)` off the event loop. With `missing_ok`, a
    missing object is None rather than an error."""
    try:
        return await asyncio.get_running_loop().run_in_executor(
            _executor, lambda: work(_get_client(), _setting("STORAGE_BUCKET")),
        )
    except Exception as e:
        code = _error_code(e)
        if missing_ok and code in _MISSING_CODES:
            return None
        # Not the message: botocore puts request URLs in it.
        logger.error("storage %s failed: %s %s", name, type(e).__name__, code)
        raise StorageError(name) from e


async def presign_upload(key: str, content_type: str, size: int) -> str:
    """A URL that accepts one PUT of exactly this type and size. `If-None-Match`
    lets it create the object but never replace it."""
    return await _call("presign_upload", lambda client, bucket: client.generate_presigned_url(
        "put_object",
        Params={
            "Bucket": bucket, "Key": key, "ContentType": content_type,
            "ContentLength": size, "IfNoneMatch": "*",
        },
        ExpiresIn=UPLOAD_EXPIRES,
    ))


async def head(key: str) -> int | None:
    """The stored object's size, or None if there is no such object."""

    def work(client, bucket):
        try:
            return client.head_object(Bucket=bucket, Key=key)["ContentLength"]
        except Exception as e:
            if _error_code(e) not in _MISSING_CODES:
                raise
        # A HEAD answer has no body, so a missing bucket looks like a missing
        # object. A GET says which, and a wrong bucket name must be an error.
        try:
            client.get_object(Bucket=bucket, Key=key, Range="bytes=0-0")["Body"].close()
        except Exception as e:
            if _error_code(e) != "NoSuchKey":
                raise
        return None

    return await _call("head", work)


async def read_start(key: str, n: int) -> bytes | None:
    """Up to the first `n` bytes of a non-empty object, or None if it's missing."""

    def work(client, bucket):
        body = client.get_object(Bucket=bucket, Key=key, Range=f"bytes=0-{n - 1}")["Body"]
        try:
            return body.read(n)
        finally:
            body.close()

    return await _call("read_start", work, missing_ok=True)


def content_disposition(filename: str, inline: bool) -> str:
    """A `Content-Disposition` value that any filename is safe in."""
    fallback = "".join(ch for ch in filename if " " <= ch <= "~" and ch not in '"\\') or "file"
    kind = "inline" if inline else "attachment"
    return f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename, safe='')}"


async def presign_download(key: str, filename: str, inline: bool) -> str:
    """A short-lived URL for the object. `inline` is for PDFs only."""
    params = {"Key": key, "ResponseContentDisposition": content_disposition(filename, inline)}
    if inline:
        # Never let a browser render it as anything else.
        params["ResponseContentType"] = "application/pdf"
    return await _call("presign_download", lambda client, bucket: client.generate_presigned_url(
        "get_object", Params={"Bucket": bucket, **params}, ExpiresIn=DOWNLOAD_EXPIRES,
    ))


async def delete(key: str) -> None:
    """Delete an object; deleting a missing one is fine."""
    await _call("delete", lambda client, bucket: client.delete_object(Bucket=bucket, Key=key))
