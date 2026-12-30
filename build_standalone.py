"""Build dist/六发德州.html: a single-file guest page for the MQTT relay mode.

CSS, fonts, hero image, favicon, music, action voices, mqtt.js and the game code
are all inlined, so the host can send one .html file over any chat app; the guest
opens it, enters the invite code and plays through the public EMQX broker
(WSS + TLS).

Usage:  python build_standalone.py
"""

from __future__ import annotations

import base64
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DIST = ROOT / "dist"
OUT_NAME = "六发德州.html"

MIME = {
    ".woff2": "font/woff2",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".m4a": "audio/mp4",
    ".wav": "audio/wav",
}

URL_RE = re.compile(r"url\(\s*(['\"]?)([^'\")]+)\1\s*\)")


def data_uri(path: Path) -> str:
    mime = MIME.get(path.suffix.lower(), "application/octet-stream")
    b64 = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{b64}"


def inline_css() -> str:
    css_path = STATIC / "css" / "style.css"
    css = css_path.read_text(encoding="utf-8")

    def repl(match: re.Match) -> str:
        ref = match.group(2).strip()
        if ref.startswith(("data:", "http:", "https:", "//")):
            return match.group(0)
        target = (css_path.parent / ref).resolve()
        if not target.is_file():
            raise SystemExit(f"CSS asset missing: {ref} -> {target}")
        return f'url("{data_uri(target)}")'

    return URL_RE.sub(repl, css)


def inline_js(path: Path) -> str:
    return path.read_text(encoding="utf-8").replace("</script", "<\\/script")


def build() -> Path:
    html = (STATIC / "index.html").read_text(encoding="utf-8")

    favicon = STATIC / "favicon.svg"
    if favicon.is_file():
        old_icon = '<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">'
        if old_icon not in html:
            raise SystemExit("favicon link not found in index.html")
        html = html.replace(old_icon, f'<link rel="icon" href="{data_uri(favicon)}" type="image/svg+xml">')

    for audio_name in (
        "shanghai-bgm.m4a", "raise.wav", "call.wav", "check.wav", "allin.wav",
    ):
        audio_path = STATIC / "assets" / "audio" / audio_name
        if not audio_path.is_file():
            raise SystemExit(f"audio asset missing: {audio_path}")
        old_src = f'src="/static/assets/audio/{audio_name}"'
        if old_src not in html:
            raise SystemExit(f"audio tag not found: {audio_name}")
        html = html.replace(old_src, f'src="{data_uri(audio_path)}"')

    old_css = '<link rel="stylesheet" href="/static/css/style.css">'
    if old_css not in html:
        raise SystemExit("stylesheet link not found in index.html")
    html = html.replace(old_css, "<style>\n" + inline_css() + "\n  </style>")

    old_scripts = (
        '  <script src="/static/js/audio.js"></script>\n'
        '  <script src="/static/js/app.js"></script>'
    )
    if old_scripts not in html:
        raise SystemExit("script tags not found in index.html")
    bundle = [
        "  <script>window.BH_STANDALONE = true;</script>",
        "  <script>" + inline_js(STATIC / "vendor" / "mqtt.min.js") + "</script>",
        "  <script>" + inline_js(STATIC / "js" / "mqtt-guest.js") + "</script>",
        "  <script>" + inline_js(STATIC / "js" / "audio.js") + "</script>",
        "  <script>" + inline_js(STATIC / "js" / "app.js") + "</script>",
    ]
    html = html.replace(old_scripts, "\n".join(bundle))

    DIST.mkdir(exist_ok=True)
    out = DIST / OUT_NAME
    out.write_text(html, encoding="utf-8", newline="\n")
    return out


if __name__ == "__main__":
    out = build()
    size = out.stat().st_size
    print(f"Built {out}  ({size / 1024:.0f} KB)")
