#!/usr/bin/env python3
"""Sets up one station's website on the VPS. Run as root by the Windows installer over SSH.

  python3 provision.py check  params.json     look only, change nothing
  python3 provision.py deploy params.json     create or update this station

Every station gets its own env file, systemd service, port and Traefik file, all named
after its domain. Files this script did not create are never changed. The last line of
output is JSON: {"ok": bool, "error": str, "warnings": [str], "port": int}.
"""
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

PREFIX = os.environ.get("PROVISION_ROOT", "")  # only for tests
APP = PREFIX + "/opt/radio-site/radio-website"
UNITS = PREFIX + "/etc/systemd/system"
TRAEFIK = PREFIX + "/etc/dokploy/traefik/dynamic"
BACKUPS = PREFIX + "/var/backups/radio-site"
MARK = "# Managed by the OtsAV Streamer installer"
CODE_MARK = os.path.join(APP, ".installed-by-otsav")
HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC_PATHS = ["/", "/index.html", "/banner", "/robots.txt", "/listen.m3u", "/listen.pls"]


class Problem(Exception):
    pass


def run(*cmd):
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except FileNotFoundError:
        return None


def write(path, text, mode):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


class Station:
    def __init__(self, p):
        self.p = p
        d = self.domain = p["domain"]
        if not re.match(r"^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$", d):
            raise Problem("The domain is not valid.")
        for key in ("serverIp", "shoutcastIp"):
            if not re.match(r"^\d{1,3}(\.\d{1,3}){3}$", p[key]):
                raise Problem("The server address is not valid.")
        p["shoutcastPort"] = int(p["shoutcastPort"])
        for v in p.values():
            if isinstance(v, str) and re.search(r"[\x00-\x1f]", v):
                raise Problem("The settings contain characters that are not allowed.")
        self.service = "radio-site-" + d
        self.key = "otsav-" + d.replace(".", "-") + "-" + hashlib.sha256(d.encode()).hexdigest()[:6]
        self.env = os.path.join(APP, ".env." + d)
        self.unit = os.path.join(UNITS, self.service + ".service")
        self.route = os.path.join(TRAEFIK, self.service + ".yml")

    def check(self):
        if not PREFIX and os.geteuid() != 0:
            raise Problem("Root access is needed on the VPS.")
        if not os.path.isdir(UNITS) or not shutil.which("systemctl"):
            raise Problem("This server does not use systemd, which the website needs.")
        if not os.path.isdir(TRAEFIK):
            raise Problem("Dokploy/Traefik was not found on this server (" + TRAEFIK + "). Install Dokploy first.")
        for path in (self.env, self.unit, self.route):
            text = read(path)
            if text is not None and not text.startswith(MARK):
                raise Problem(path + " already exists and was not made by this installer, so it was left alone.")
        hosts = {self.domain}
        if self.p.get("www"):
            hosts.add("www." + self.domain)
        for name in sorted(os.listdir(TRAEFIK)):
            path = os.path.join(TRAEFIK, name)
            if path == self.route or not name.endswith((".yml", ".yaml")):
                continue
            used = set(re.findall(r"[`'\"]([A-Za-z0-9.-]+)[`'\"]", (read(path) or "").lower()))
            if hosts & used:
                raise Problem("This domain is already set up by hand on the VPS, in " + path
                              + ". It was left alone. Use another domain, or remove that file first.")
        code = read(os.path.join(APP, "server.py"))
        if code is not None and "ENV_FILE" not in code:
            raise Problem("The website code in " + APP + " is too old. Update it first (sudo git pull).")

    def port(self):
        """Keep this station's port, or take the first one nobody has claimed."""
        m = re.search(r"^PORT=\"?(\d+)", read(self.env) or "", re.M)
        if m:
            return int(m.group(1))
        claimed = {8080} if os.path.exists(os.path.join(UNITS, "radio-site.service")) else set()
        for folder in (APP, TRAEFIK):
            for name in os.listdir(folder):
                if name.startswith(".env") and name != ".env.example" or name.endswith((".yml", ".yaml")):
                    text = read(os.path.join(folder, name)) or ""
                    claimed |= {int(x) for x in re.findall(r"^\s*PORT=[\"']?(\d+)", text, re.M)}
                    claimed |= {int(x) for x in re.findall(r"https?://[^\s/:]+:(\d+)", text)}
        for port in range(8080, 8200):
            if port in claimed:
                continue
            with socket.socket() as s:
                try:
                    s.bind(("0.0.0.0", port))
                    return port
                except OSError:
                    pass
        raise Problem("No free website port was found on the VPS (8080-8199).")

    def env_text(self, port):
        p = self.p
        stats_host = "127.0.0.1" if p["shoutcastIp"] == p["serverIp"] else p["shoutcastIp"]
        values = {
            "PORT": str(port),
            "STATION_NAME": p["stationName"],
            "FACEBOOK_URL": p["facebookUrl"],
            "UPLOAD_TOKEN": p["uploadToken"],
            "STREAM_URL": "",
            "SHOUTCAST_STATS": "http://%s:%d/stats?sid=1&json=1" % (stats_host, p["shoutcastPort"]),
        }
        lines = [MARK]
        for k, v in values.items():
            lines.append('%s="%s"' % (k, re.sub(r'(["\\$`])', r"\\\1", v)))
        # keep anything added by hand, such as FB_PAGE_ID or LOGO_FILE
        for line in (read(self.env) or "").splitlines():
            if line.strip() and line != MARK and line.split("=", 1)[0].strip() not in values:
                lines.append(line)
        return "\n".join(lines) + "\n"

    def unit_text(self):
        app = APP[len(PREFIX):]
        return """%s
[Unit]
Description=Radio website - %s
After=network.target

[Service]
User=nobody
WorkingDirectory=%s
StateDirectory=%s
EnvironmentFile=%s
Environment="ENV_FILE=%s/.env.%s"
ExecStart=/usr/bin/python3 %s/server.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
""" % (MARK, self.domain, app, self.service, app + "/.env." + self.domain, app, self.domain, app)

    def route_text(self, port):
        p = self.p
        host = "Host(`%s`)" % self.domain
        if p.get("www"):
            host = "(%s || Host(`www.%s`))" % (host, self.domain)
        paths = " || ".join(["Path(`%s`)" % x for x in PUBLIC_PATHS]
                            + ["PathPrefix(`/app/`)", "PathPrefix(`/api/`)"])
        out = [MARK, "http:", "  routers:"]
        for name, rule, prio in (("site", host + " && (" + paths + ")", 100), ("audio", host, 10)):
            out += ["    %s-%s:" % (self.key, name), "      rule: " + rule, "      priority: %d" % prio,
                    "      entryPoints:", "        - websecure", "      service: %s-%s" % (self.key, name),
                    "      tls:", "        certResolver: letsencrypt"]
        out.append("  services:")
        for name, ip, prt in (("site", p["serverIp"], port), ("audio", p["shoutcastIp"], p["shoutcastPort"])):
            out += ["    %s-%s:" % (self.key, name), "      loadBalancer:", "        servers:",
                    "          - url: http://%s:%d" % (ip, prt), "        passHostHeader: true"]
        return "\n".join(out) + "\n"

    def install_code(self):
        """Install the website code, but never touch a copy that is managed with git."""
        if os.path.exists(os.path.join(APP, "server.py")) and not os.path.exists(CODE_MARK):
            return
        os.makedirs(os.path.join(APP, "site"), exist_ok=True)
        for rel in self.p["files"]:
            if not re.match(r"^(site/)?[A-Za-z0-9_-]+\.[a-z0-9]+$", rel):
                raise Problem("Unexpected website file: " + rel)
            dest = os.path.join(APP, rel)
            shutil.copyfile(os.path.join(HERE, "files", rel), dest + ".tmp")
            os.chmod(dest + ".tmp", 0o644)
            os.replace(dest + ".tmp", dest)
        for folder in (os.path.dirname(APP), APP, os.path.join(APP, "site")):
            os.chmod(folder, 0o755)
        write(CODE_MARK, "", 0o644)

    def healthy(self, port):
        for _ in range(20):
            time.sleep(0.5)
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/api/info" % port, timeout=2) as r:
                    if json.loads(r.read().decode())["name"] == self.p["stationName"]:
                        return True
            except (OSError, ValueError, KeyError):
                pass
        return False

    def deploy(self):
        self.check()
        warnings = []
        self.install_code()
        port = self.port()
        before = {path: read(path) for path in (self.env, self.unit, self.route)}
        if any(v is not None for v in before.values()):
            folder = os.path.join(BACKUPS, self.domain + "-" + time.strftime("%Y%m%d-%H%M%S"))
            os.makedirs(folder, mode=0o700, exist_ok=True)
            for path, text in before.items():
                if text is not None:
                    write(os.path.join(folder, os.path.basename(path)), text, 0o600)
        try:
            write(self.env, self.env_text(port), 0o600)
            write(self.unit, self.unit_text(), 0o644)
            for cmd in (("daemon-reload",), ("enable", self.service), ("restart", self.service)):
                r = run("systemctl", *cmd)
                if r.returncode:
                    raise Problem("systemctl %s failed: %s" % (cmd[0], r.stdout.strip()[-300:]))
            if not self.healthy(port):
                logs = run("journalctl", "-u", self.service, "-n", "5", "--no-pager", "-o", "cat").stdout
                raise Problem("The website service did not start. " + logs.strip()[-400:])
            if shutil.which("ufw") and "Status: active" in run("ufw", "status").stdout:
                if run("ufw", "allow", "%d/tcp" % port).returncode:
                    warnings.append("Could not open port %d in the firewall (ufw)." % port)
            write(self.route, self.route_text(port), 0o644)  # last, so the domain goes live only when it works
        except Exception:
            self.restore(before)
            raise
        try:
            with urllib.request.urlopen("http://%s:%d/stats?sid=1&json=1"
                                        % (self.p["shoutcastIp"], self.p["shoutcastPort"]), timeout=5) as r:
                r.read(1)
        except OSError:
            warnings.append("Shoutcast did not answer on port %d, so the player will have no sound yet."
                            % self.p["shoutcastPort"])
        return {"port": port, "warnings": warnings}

    def restore(self, before):
        if before[self.unit] is None:
            run("systemctl", "disable", "--now", self.service)
        for path, text in before.items():
            if text is None:
                if os.path.exists(path):
                    os.unlink(path)
            else:
                write(path, text, 0o600 if path == self.env else 0o644)
        run("systemctl", "daemon-reload")
        if before[self.unit] is not None:
            run("systemctl", "restart", self.service)


def main():
    result = {"ok": False, "error": "", "warnings": []}
    try:
        with open(sys.argv[2], encoding="utf-8") as f:
            station = Station(json.load(f))
        if sys.argv[1] == "deploy":
            result.update(station.deploy())
        else:
            station.check()
        result["ok"] = True
    except Problem as e:
        result["error"] = str(e)
    except Exception as e:
        result["error"] = "%s: %s" % (type(e).__name__, e)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
