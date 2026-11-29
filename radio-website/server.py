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
import hmac
import html
import json
import mimetypes
import os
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
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "5"))
HISTORY_MAX = int(os.environ.get("HISTORY_MAX", "30"))
STATE_DIR = os.environ.get("STATE_DIRECTORY") or HERE
HISTORY_FILE = os.path.join(STATE_DIR, "history.json")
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
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj), "application/json", {"Cache-Control": "no-store"})

    def _origin(self):
        host = self.headers.get("Host", "")
        proto = self.headers.get("X-Forwarded-Proto", "http").split(",")[0].strip()
        return f"{proto}://{host}"

    def _stream_url(self):
        return STREAM_URL or (self._origin() + "/;")

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/api/info":
            return self._json({"name": STATION, "streamUrl": self._stream_url(), "facebookUrl": FACEBOOK})
        if path == "/api/nowplaying":
            return self._json(now_playing())
        if path == "/api/history":
            with _hist_lock:
                return self._json({"items": list(_history)})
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
        return super().do_GET()

    def _serve_file(self, file_path):
        try:
            with open(file_path, "rb") as f:
                data = f.read()
        except OSError:
            return self._send(404, "Not found", "text/plain")
        ctype = mimetypes.guess_type(file_path)[0] or "application/octet-stream"
        self._send(200, data, ctype, {"Cache-Control": "no-cache"})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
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
    threading.Thread(target=_record_loop, daemon=True).start()
    print(f"Radio site on http://{HOST}:{PORT}/  (stream: {STREAM_URL or 'same site /;'})", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
