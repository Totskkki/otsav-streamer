#!/usr/bin/env python3
"""Tiny radio website server (Python 3 standard library only).

Serves the files in ./site and small API endpoints:
  /api/info         station name, stream URL, Facebook page link
  /api/nowplaying   current song + listener count (read from the Shoutcast server)
  /api/history      recently played songs (recorded by this server, survives restarts)
  /listen.m3u       playlist file for radio apps / VLC
  /listen.pls       same, .pls format
  /banner           1280x720 page for the Facebook Live video (OBS Browser Source)
  /app/...          images and other static files

Settings come from .env (next to server.py) or environment variables.
"""
import hmac
import datetime
import hmac
import html
import json
import mimetypes
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                    val = val[1:-1]
                if key:
                    os.environ.setdefault(key, val)
    except OSError:
        pass


ENV_FILE = os.environ.get("ENV_FILE") or os.path.join(HERE, ".env")
_load_dotenv(ENV_FILE)

ROOT = os.path.join(HERE, "site")
PORT = int(os.environ.get("PORT", "8080"))
HOST = os.environ.get("BIND", "0.0.0.0")
STATS_URL = os.environ.get("SHOUTCAST_STATS", "http://127.0.0.1:8000/stats?sid=1&json=1")
STREAM_URL = os.environ.get("STREAM_URL", "")          # empty = <this site>/;
STATION = os.environ.get("STATION_NAME", "Radio")
FACEBOOK = os.environ.get("FACEBOOK_URL", "")
LOGO_FILE = os.environ.get("LOGO_FILE", "").strip()    # optional per-station logo path
UPLOAD_TOKEN = os.environ.get("UPLOAD_TOKEN", "").strip()
FB_PAGE_ID = os.environ.get("FB_PAGE_ID", "").strip()
FB_PAGE_TOKEN = os.environ.get("FB_PAGE_TOKEN", "").strip()
FB_GRAPH_VERSION = os.environ.get("FB_GRAPH_VERSION", "v21.0").strip() or "v21.0"
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "5"))
HISTORY_MAX = int(os.environ.get("HISTORY_MAX", "30"))
STATE_DIR = os.environ.get("STATE_DIRECTORY") or HERE
HISTORY_FILE = os.path.join(STATE_DIR, "history.json")
CHAT_FILE = os.path.join(STATE_DIR, "chat.json")
CHAT_MAX = 60
CHAT_NAME_MAX = 30
CHAT_TEXT_MAX = 220
CHAT_BODY_MAX = 2048
MAX_LOGO_BYTES = 2 * 1024 * 1024
LOGO_EXTS = (".png", ".jpg", ".webp")


def _detect_image_ext(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def _resolve_logo():
    for ext in LOGO_EXTS:
        uploaded = os.path.join(STATE_DIR, "custom-logo" + ext)
        if os.path.isfile(uploaded):
            return uploaded
    if not LOGO_FILE:
        return None
    candidate = LOGO_FILE if os.path.isabs(LOGO_FILE) else os.path.join(ROOT, LOGO_FILE)
    return candidate if os.path.isfile(candidate) else None

# ---------- now playing (cached so many visitors cost one request) ----------
_np_cache = {"t": 0.0, "data": None}
_np_lock = threading.Lock()


def now_playing(force=False):
    with _np_lock:
        if not force and _np_cache["data"] is not None and time.time() - _np_cache["t"] < 4:
            return _np_cache["data"]
    data = {"online": False, "song": "", "listeners": None}
    try:
        req = urllib.request.Request(STATS_URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=4) as r:
            j = json.loads(r.read().decode("utf-8", "replace"))
        if isinstance(j, dict):
            streams = j.get("streams")
            s = streams[0] if isinstance(streams, list) and streams else j
            status = s.get("streamstatus", j.get("streamstatus", 0))
            data["online"] = str(status) == "1"
            data["song"] = html.unescape(str(s.get("songtitle") or j.get("songtitle") or "")).strip()
            cur = s.get("currentlisteners", j.get("currentlisteners"))
            data["listeners"] = int(cur) if cur is not None else None
    except Exception:
        pass
    with _np_lock:
        _np_cache["t"] = time.time()
        _np_cache["data"] = data
    return data


# ---------- history of played songs ----------
_hist_lock = threading.Lock()
_history = []  # newest first: {"t": epoch seconds, "title": str}


def _load_history():
    try:
        with open(HISTORY_FILE, "r", encoding="utf-8") as f:
            items = json.load(f)
        for it in items[:HISTORY_MAX]:
            if isinstance(it, dict) and isinstance(it.get("title"), str) and isinstance(it.get("t"), int):
                _history.append({"t": it["t"], "title": it["title"][:300]})
    except Exception:
        pass


def _save_history():
    try:
        os.makedirs(os.path.dirname(HISTORY_FILE), exist_ok=True)
        tmp = HISTORY_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_history, f)
        os.replace(tmp, HISTORY_FILE)
    except Exception:
        pass  # history still works in memory


def _record_loop():
    while True:
        d = now_playing(force=True)
        if d["online"] and d["song"]:
            with _hist_lock:
                if not _history or _history[0]["title"] != d["song"]:
                    _history.insert(0, {"t": int(time.time()), "title": d["song"][:300]})
                    del _history[HISTORY_MAX:]
                    _save_history()
        time.sleep(POLL_SECONDS)


# ---------- live shoutbox / chat (strictly sanitized, no links/HTML) ----------
_chat_lock = threading.Lock()
_chat = []          # newest last: {"id": int, "t": int, "name": str, "text": str}
_chat_seq = 0
_chat_rates = {}    # ip -> list of recent post timestamps

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]+")
_TAG_RE = re.compile(r"<[^>]*>")
_LINK_RE = re.compile(
    r"(?:https?://|ftp://|www\.|javascript:|data:|vbscript:|file:|"
    r"\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|co|ph|online|xyz|top|site|info|biz|me|tv|cc|gg|ly|to|ru|cn|tk|ml|ga|cf|gq|link|click|shop|app|dev|exe|apk|zip|scr|bat|cmd|ps1)\b)",
    re.IGNORECASE,
)


def _sanitize_chat(name, text):
    """Trim, strip control chars & HTML tags, and block links/scripts/malware payloads."""
    raw_name = _CTRL_RE.sub(" ", str(name or ""))
    raw_text = _CTRL_RE.sub(" ", str(text or ""))
    if _LINK_RE.search(raw_name) or _LINK_RE.search(raw_text):
        return None, None, "Links and file URLs are not allowed in chat."
    if "<" in raw_text or ">" in raw_text or "<" in raw_name or ">" in raw_name:
        raw_name = _TAG_RE.sub("", raw_name).replace("<", "").replace(">", "")
        raw_text = _TAG_RE.sub("", raw_text).replace("<", "").replace(">", "")
    clean_name = " ".join(raw_name.split())[:CHAT_NAME_MAX] or "Listener"
    clean_text = " ".join(raw_text.split())
    if not clean_text:
        return None, None, "Please enter a message."
    if len(clean_text) > CHAT_TEXT_MAX:
        return None, None, f"Message must be {CHAT_TEXT_MAX} characters or less."
    return clean_name, clean_text, None


def _load_chat():
    global _chat_seq
    try:
        with open(CHAT_FILE, "r", encoding="utf-8") as f:
            items = json.load(f)
        for it in items[-CHAT_MAX:]:
            if (isinstance(it, dict) and isinstance(it.get("name"), str)
                    and isinstance(it.get("text"), str) and isinstance(it.get("t"), int)):
                _chat_seq += 1
                _chat.append({
                    "id": _chat_seq,
                    "t": it["t"],
                    "name": it["name"][:CHAT_NAME_MAX],
                    "text": it["text"][:CHAT_TEXT_MAX],
                })
    except Exception:
        pass


def _save_chat():
    try:
        os.makedirs(os.path.dirname(CHAT_FILE), exist_ok=True)
        tmp = CHAT_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_chat, f)
        os.replace(tmp, CHAT_FILE)
    except Exception:
        pass


def _check_rate_limit(ip):
    now = time.time()
    recent = [ts for ts in _chat_rates.get(ip, []) if now - ts < 300]
    if recent and now - recent[-1] < 5:
        _chat_rates[ip] = recent
        return "Please wait a few seconds before sending another message."
    if len(recent) >= 10:
        _chat_rates[ip] = recent
        return "Too many messages. Please wait a few minutes."
    recent.append(now)
    _chat_rates[ip] = recent
    return None


# ---------- Facebook Live comments (cached server-side, read-only) ----------
_fb_cache = {"t": 0.0, "data": None}
_fb_lock = threading.Lock()


def _fb_graph_get(path, params):
    q = urllib.parse.urlencode({**params, "access_token": FB_PAGE_TOKEN})
    url = f"https://graph.facebook.com/{FB_GRAPH_VERSION}/{path}?{q}"
    req = urllib.request.Request(url, headers={"User-Agent": "RadioSite/1.0"})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def _parse_fb_time(iso_str):
    try:
        s = str(iso_str or "").replace("Z", "+00:00")
        if len(s) >= 5 and s[-5] in ("+", "-") and s[-3] != ":":
            s = s[:-2] + ":" + s[-2:]
        return int(datetime.datetime.fromisoformat(s).timestamp())
    except Exception:
        return int(time.time())


def _clean_fb_text(raw, limit):
    cleaned = _TAG_RE.sub("", _CTRL_RE.sub(" ", str(raw or ""))).replace("<", "").replace(">", "")
    return " ".join(cleaned.split())[:limit]


def fb_comments(force=False):
    if not (FB_PAGE_ID and FB_PAGE_TOKEN):
        return {"configured": False, "live": False, "videoUrl": "", "title": "", "items": []}
    with _fb_lock:
        if not force and _fb_cache["data"] is not None and time.time() - _fb_cache["t"] < 8:
            return _fb_cache["data"]
    data = {"configured": True, "live": False, "videoUrl": "", "title": "", "items": []}
    try:
        live_res = _fb_graph_get(
            f"{FB_PAGE_ID}/live_videos",
            {"broadcast_status": '["LIVE"]', "fields": "id,title,permalink_url", "limit": "1"},
        )
        vids = live_res.get("data") if isinstance(live_res, dict) else None
        if isinstance(vids, list) and vids:
            v = vids[0]
            vid = str(v.get("id") or "")
            if vid:
                data["live"] = True
                data["title"] = _clean_fb_text(v.get("title") or "", 120)
                perm = str(v.get("permalink_url") or "")
                data["videoUrl"] = perm if perm.startswith("http") else (f"https://www.facebook.com{perm}" if perm.startswith("/") else "")
                cm_res = _fb_graph_get(
                    f"{vid}/comments",
                    {"order": "reverse_chronological", "limit": "30", "fields": "id,from{name},message,created_time"},
                )
                raw_items = cm_res.get("data") if isinstance(cm_res, dict) else []
                parsed = []
                for it in reversed(raw_items or []):
                    msg = _clean_fb_text(it.get("message") or "", 240)
                    if not msg:
                        continue
                    frm = it.get("from") if isinstance(it.get("from"), dict) else {}
                    name = _clean_fb_text(frm.get("name") or "", CHAT_NAME_MAX) or "Facebook Viewer"
                    parsed.append({
                        "id": str(it.get("id") or ""),
                        "t": _parse_fb_time(it.get("created_time")),
                        "name": name,
                        "text": msg,
                    })
                data["items"] = parsed
    except Exception:
        pass
    with _fb_lock:
        _fb_cache["t"] = time.time()
        _fb_cache["data"] = data
    return data


# ---------- web handler ----------
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def _send(self, code, body, ctype, extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj), "application/json", {"Cache-Control": "no-store"})

    def _origin(self):
        host = self.headers.get("Host", "")
        proto = self.headers.get("X-Forwarded-Proto", "http").split(",")[0].strip()
        return f"{proto}://{host}"

    def _stream_url(self):
        return STREAM_URL or (self._origin() + "/;")

    def do_HEAD(self):
        return self._dispatch(head=True)

    def do_GET(self):
        return self._dispatch(head=False)

    def _dispatch(self, head=False):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/api/info":
            return self._json({"name": STATION, "streamUrl": self._stream_url(), "facebookUrl": FACEBOOK})
        if path == "/api/nowplaying":
            return self._json(now_playing())
        if path == "/api/history":
            with _hist_lock:
                return self._json({"items": list(_history)})
        if path == "/api/chat":
            with _chat_lock:
                return self._json({"items": list(_chat)})
        if path == "/api/fb-comments":
            return self._json(fb_comments())
        if path == "/listen.m3u":
            body = f"#EXTM3U\n#EXTINF:-1,{STATION}\n{self._stream_url()}\n"
            return self._send(200, body, "audio/x-mpegurl",
                              {"Content-Disposition": 'attachment; filename="listen.m3u"'})
        if path == "/listen.pls":
            body = (f"[playlist]\nNumberOfEntries=1\nFile1={self._stream_url()}\n"
                    f"Title1={STATION}\nLength1=-1\nVersion=2\n")
            return self._send(200, body, "audio/x-scpls",
                              {"Content-Disposition": 'attachment; filename="listen.pls"'})
        if path == "/robots.txt":
            return self._send(200, "User-agent: *\nAllow: /\n", "text/plain; charset=utf-8", {"Cache-Control": "public, max-age=3600"})
        if path in ("/", "/index.html"):
            return self._page("index.html")
        if path in ("/banner", "/banner.html"):
            return self._page("banner.html")
        if path in ("/app/logo.png", "/app/og.png"):
            logo_path = _resolve_logo()
            if logo_path:
                return self._serve_file(logo_path)
        if path.startswith("/app/"):
            inner = path[4:]  # "/app/logo.png" -> "/logo.png"
            if inner in ("/", "/index.html", "/banner.html"):
                return self._send(404, "Not found", "text/plain")
            self.path = inner
        return super().do_HEAD() if head else super().do_GET()

    def _serve_file(self, file_path):
        try:
            with open(file_path, "rb") as f:
                data = f.read()
        except OSError:
            return self._send(404, "Not found", "text/plain")
        ctype = mimetypes.guess_type(file_path)[0] or "application/octet-stream"
        self._send(200, data, ctype, {"Cache-Control": "public, max-age=300"})

    def _client_ip(self):
        fwd = self.headers.get("X-Forwarded-For", "").split(",")[0].strip()
        return fwd or self.headers.get("X-Real-IP", "").strip() or (self.client_address[0] if self.client_address else "unknown")

    def _handle_chat_post(self):
        global _chat_seq
        ct = self.headers.get("Content-Type", "")
        if not ct.lower().startswith("application/json"):
            return self._send(400, json.dumps({"ok": False, "error": "Invalid content type"}), "application/json")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > CHAT_BODY_MAX:
            return self._send(400, json.dumps({"ok": False, "error": "Request too large"}), "application/json")
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
        except Exception:
            return self._send(400, json.dumps({"ok": False, "error": "Invalid JSON"}), "application/json")
        if not isinstance(payload, dict):
            return self._send(400, json.dumps({"ok": False, "error": "Invalid payload"}), "application/json")
        name, text, err = _sanitize_chat(payload.get("name"), payload.get("text"))
        if err:
            return self._send(400, json.dumps({"ok": False, "error": err}), "application/json")
        ip = self._client_ip()
        with _chat_lock:
            rate_err = _check_rate_limit(ip)
            if rate_err:
                return self._send(429, json.dumps({"ok": False, "error": rate_err}), "application/json")
            if _chat and _chat[-1]["name"] == name and _chat[-1]["text"] == text and time.time() - _chat[-1]["t"] < 60:
                return self._send(429, json.dumps({"ok": False, "error": "Duplicate message"}), "application/json")
            _chat_seq += 1
            item = {"id": _chat_seq, "t": int(time.time()), "name": name, "text": text}
            _chat.append(item)
            if len(_chat) > CHAT_MAX:
                del _chat[:-CHAT_MAX]
            _save_chat()
        return self._json({"ok": True, "item": item})

    def do_DELETE(self):
        path = urllib.parse.urlsplit(self.path).path
        if path != "/api/chat":
            return self._send(404, json.dumps({"ok": False, "error": "Not found"}), "application/json")
        if not UPLOAD_TOKEN:
            return self._send(403, json.dumps({"ok": False, "error": "Moderation disabled (set UPLOAD_TOKEN)"}), "application/json")
        auth = self.headers.get("Authorization", "")
        token = auth[7:].strip() if auth.startswith("Bearer ") else self.headers.get("X-Upload-Token", "").strip()
        if not token or not hmac.compare_digest(token, UPLOAD_TOKEN):
            return self._send(401, json.dumps({"ok": False, "error": "Invalid token"}), "application/json")
        with _chat_lock:
            _chat.clear()
            _save_chat()
        return self._json({"ok": True, "message": "Chat cleared"})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/api/chat":
            return self._handle_chat_post()
        if path != "/api/logo":
            return self._send(404, json.dumps({"ok": False, "error": "Not found"}), "application/json")
        if not UPLOAD_TOKEN:
            return self._send(403, json.dumps({"ok": False, "error": "Logo upload is disabled (set UPLOAD_TOKEN in .env)"}), "application/json")
        auth = self.headers.get("Authorization", "")
        token = auth[7:].strip() if auth.startswith("Bearer ") else self.headers.get("X-Upload-Token", "").strip()
        if not token or not hmac.compare_digest(token, UPLOAD_TOKEN):
            return self._send(401, json.dumps({"ok": False, "error": "Invalid upload token"}), "application/json")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_LOGO_BYTES:
            return self._send(400, json.dumps({"ok": False, "error": "Image must be between 1 byte and 2 MB"}), "application/json")
        data = self.rfile.read(length)
        ext = _detect_image_ext(data)
        if not ext:
            return self._send(400, json.dumps({"ok": False, "error": "Unsupported image format (use PNG, JPG, or WebP)"}), "application/json")
        try:
            os.makedirs(STATE_DIR, exist_ok=True)
            for old_ext in LOGO_EXTS:
                old_p = os.path.join(STATE_DIR, "custom-logo" + old_ext)
                if old_ext != ext and os.path.exists(old_p):
                    os.unlink(old_p)
            dest = os.path.join(STATE_DIR, "custom-logo" + ext)
            tmp = dest + ".tmp"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, dest)
        except OSError as e:
            return self._send(500, json.dumps({"ok": False, "error": f"Could not save logo: {e}"}), "application/json")
        return self._json({"ok": True, "message": "Logo updated"})

    def _page(self, name):
        try:
            with open(os.path.join(ROOT, name), "r", encoding="utf-8") as f:
                text = f.read()
        except OSError:
            return self._send(404, "Not found", "text/plain")
        text = text.replace("%%NAME%%", html.escape(STATION)).replace("%%ORIGIN%%", html.escape(self._origin()))
        self._send(200, text, "text/html; charset=utf-8", {"Cache-Control": "no-cache"})

    def list_directory(self, path):  # no directory listings
        self.send_error(404, "Not found")
        return None

    def log_message(self, fmt, *args):  # keep the journal quiet
        pass


if __name__ == "__main__":
    _load_history()
    _load_chat()
    threading.Thread(target=_record_loop, daemon=True).start()
    print(f"Radio site on http://{HOST}:{PORT}/  (stream: {STREAM_URL or 'same site /;'})", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
