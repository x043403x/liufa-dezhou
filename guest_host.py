"""Publish the standalone guest page to ship.page so invites travel as a link.

In bridge mode the host's server uploads dist/六发德州.html with one anonymous
POST to https://ship.page/deploy and keeps the returned URL, e.g.
https://calm-otter-ab12c.ship.place/.  The host then copies
<url>?c=<6-digit code> and the guest just opens it.  Anonymous ship.page drops
live for 7 days, so every launch publishes a fresh copy; a failed upload only
disables the link (invites fall back to the 6-digit code + html file).  Set
BH_PAGE_URL to a static host of your own to skip the upload.
"""

from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path

import aiohttp

ROOT = Path(__file__).resolve().parent
PAGE_FILE = ROOT / "dist" / "六发德州.html"
DEPLOY_URL = "https://ship.page/deploy"
RETRY_SECONDS = 20.0

page_url: str | None = None


def current_url() -> str | None:
    return page_url


async def deploy(data: bytes) -> str:
    timeout = aiohttp.ClientTimeout(total=60)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        headers = {"Content-Type": "text/html; charset=utf-8"}
        async with session.post(DEPLOY_URL, data=data, headers=headers) as resp:
            if resp.status != 200:
                raise RuntimeError(f"HTTP {resp.status}")
            info = await resp.json(content_type=None)
    url = info.get("url") if isinstance(info, dict) else None
    if not isinstance(url, str) or not url.startswith("https://"):
        raise RuntimeError("响应中没有链接")
    return url


async def publish(on_ready=None):
    """Background task: upload the page once, retrying until it succeeds."""
    global page_url
    override = os.environ.get("BH_PAGE_URL", "").strip()
    if override:
        page_url = override
        print(f"[邀请链接] 使用自定义网页地址：{page_url}", flush=True)
        if on_ready is not None:
            await on_ready()
        return
    if not PAGE_FILE.is_file():
        print("[邀请链接] 找不到 dist/六发德州.html，无法生成邀请链接。", flush=True)
        return
    data = PAGE_FILE.read_bytes()
    failures = 0
    last_print = 0.0
    while True:
        try:
            page_url = await deploy(data)
            print(f"[邀请链接] 单文件网页已上传：{page_url}", flush=True)
            if on_ready is not None:
                await on_ready()
            return
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            failures += 1
            now = time.time()
            if failures == 1 or now - last_print >= 60:
                last_print = now
                print(f"[邀请链接] 上传单文件网页失败（{exc}），{int(RETRY_SECONDS)} 秒后重试…",
                      flush=True)
            await asyncio.sleep(RETRY_SECONDS)
