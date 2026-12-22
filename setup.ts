// Helper the installer runs (bundled as setup.cjs). It saves the wizard answers to
// config.json and sets up the public website on the VPS over SSH.
//
//   setup.cjs dump  - out.ini          current settings, without passwords
//   setup.cjs probe in.txt out.ini     SSH fingerprint + DNS check, nothing is sent
//   setup.cjs check in.txt out.ini     log in and look, nothing is changed
//   setup.cjs apply in.txt out.ini     save the settings, deploy the website, write shortcuts
//
// in.txt is UTF-8 "key=value" lines and is deleted once read. The SSH password is never saved.

import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Client } from "ssh2";

const DATA_DIR = path.join(process.env.APPDATA || process.cwd(), "OtsavStreamer");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const KNOWN_PATH = path.join(DATA_DIR, "known-vps.json");
const DEFAULT_DASHBOARD_PORT = 9690;

type Dict = Record<string, any>;

// ---------- files ----------
function readJson(file: string): Dict {
  if (!fs.existsSync(file)) return {};
  const v = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(file + " is not valid");
  return v;
}

function writeJson(file: string, v: Dict) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(v, null, 2), "utf8");
  fs.renameSync(file + ".tmp", file);
}

function readInput(file: string): Record<string, string> {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  fs.unlinkSync(file);
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

// UTF-16 with BOM is what the Windows INI functions need for non-English text
function writeIni(file: string, v: Dict) {
  const lines = Object.entries(v).map(
    ([k, x]) => `${k}="${String(x ?? "").replace(/\r?\n/g, "\\n")}"`
  );
  fs.writeFileSync(file, "\uFEFF[r]\r\n" + lines.join("\r\n") + "\r\n", "utf16le");
}

// ---------- validation ----------
function text(v: string | undefined, max: number, label: string): string {
  const t = (v ?? "").trim();
  if (t.length > max || /[\x00-\x1f]/.test(t)) throw new Error(label + " is too long or not valid.");
  return t;
}

function port(v: string | undefined, label: string): number {
  const n = Number((v ?? "").trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(label + " must be a number from 1 to 65535.");
  return n;
}

function host(v: string | undefined, label: string): string {
  const h = text(v, 253, label);
  if (!/^[A-Za-z0-9.-]+$/.test(h)) throw new Error(label + " must be an IP or domain, without http://");
  return h;
}

function domainOf(v: string | undefined): string {
  const d = text(v, 260, "Domain").toLowerCase()
    .replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(d) || net.isIP(d)) {
    throw new Error("Enter a domain such as mystation.duckdns.org");
  }
  return d;
}

function facebookOf(v: string | undefined): string {
  const f = text(v, 260, "Facebook page");
  if (!f) return "";
  const url = /^https?:\/\//i.test(f) ? f : "https://" + f;
  if (!/^https?:\/\/[^\s/"'<>]+\.[^\s"'<>]+$/i.test(url)) throw new Error("The Facebook page must be a link.");
  return url;
}

// ---------- station settings ----------
function mergeStation(old: Dict, i: Record<string, string>): Dict {
  const next: Dict = {
    ...old,
    host: host(i.host, "Shoutcast host"),
    sourcePort: port(i.sourcePort, "Source port"),
    adminPort: port(i.adminPort, "Listener port"),
    sourcePassword: i.sourcePassword || old.sourcePassword || "",
    adminPassword: i.adminPassword || old.adminPassword || "",
    station: {
      ...(old.station ?? {}),
      name: text(i.stationName, 100, "Station name"),
      genre: text(i.stationGenre, 60, "Genre") || "Various",
    },
    facebookUrl: facebookOf(i.facebookUrl),
  };
  if (!next.station.name) throw new Error("Enter the station name.");
  if (!next.sourcePassword) throw new Error("Enter the Shoutcast source password.");
  return next;
}

// ---------- network ----------
async function ipOf(h: string): Promise<string> {
  try {
    return (await dns.promises.lookup(h, { family: 4 })).address;
  } catch {
    throw new Error(`Could not find the server "${h}".`);
  }
}
const aRecords = (h: string) => dns.promises.resolve4(h).catch(() => [] as string[]);

interface Vps { ip: string; port: number; user: string; password: string }

async function vpsOf(i: Record<string, string>): Promise<Vps> {
  return {
    ip: await ipOf(host(i.vpsHost, "VPS IP")),
    port: port(i.sshPort, "SSH port"),
    user: text(i.sshUser, 64, "SSH username") || "root",
    password: i.sshPassword || "",
  };
}

const fingerprintOf = (key: Buffer) =>
  "SHA256:" + crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "");

/** Reads the server's fingerprint, then hangs up before any login. */
function probeFingerprint(v: Vps): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let fp = "";
    const done = (e?: Error) => {
      c.end();
      if (fp) resolve(fp);
      else reject(new Error(`Could not reach SSH on ${v.ip}:${v.port}. ${e?.message ?? ""}`.trim()));
    };
    c.on("error", done).on("close", () => done());
    c.connect({
      host: v.ip, port: v.port, username: v.user, readyTimeout: 15000,
      hostVerifier: (key: Buffer) => { fp = fingerprintOf(key); return false; },
    });
  });
}

function connect(v: Vps, expected: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let trusted = true;
    c.on("ready", () => resolve(c));
    c.on("keyboard-interactive", (_n, _i, _l, prompts, finish) => finish(prompts.map(() => v.password)));
    c.on("error", (e: any) => {
      if (!trusted) reject(new Error("The server's fingerprint changed. Nothing was sent to it."));
      else if (e.level === "client-authentication") {
        reject(new Error("SSH login failed. Check the username and password, and that the VPS allows password login."));
      } else reject(new Error("SSH connection failed: " + e.message));
    });
    c.connect({
      host: v.ip, port: v.port, username: v.user, password: v.password,
      tryKeyboard: true, readyTimeout: 20000, keepaliveInterval: 10000,
      hostVerifier: (key: Buffer) => (trusted = !!expected && fingerprintOf(key) === expected),
    });
  });
}

function exec(c: Client, cmd: string, stdin: string | Buffer = "", timeoutMs = 60000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("The VPS took too long to answer."));
      c.end();
    }, timeoutMs);
    c.exec(cmd, (err, s) => {
      if (err) { clearTimeout(timer); return reject(err); }
      const out: Buffer[] = [];
      let errText = "";
      s.on("data", (d: Buffer) => out.push(d));
      s.stderr.on("data", (d: Buffer) => (errText += d.toString()));
      s.on("error", () => { /* stdin closed early: the exit code tells the story */ });
      s.on("close", (code: number | null) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else reject(new Error("A command failed on the VPS: " + (errText.trim().slice(-300) || "exit code " + code)));
      });
      s.end(stdin);
    });
  });
}

// ---------- website ----------
/** Installed: {app}\website. While the wizard is open: flat in {tmp}. From source: radio-website. */
function websiteFile(rel: string): string {
  for (const base of ["website", "radio-website", "."]) {
    const p = path.join(__dirname, base, rel);
    if (fs.existsSync(p)) return p;
  }
  throw new Error("The installer is missing " + rel);
}

function websiteFiles(): string[] {
  const site = path.join(path.dirname(websiteFile("server.py")), "site");
  return ["server.py", ...fs.readdirSync(site).map((f) => "site/" + f)];
}

async function provision(
  mode: "check" | "deploy", i: Record<string, string>, cfg: Dict, uploadToken: string
): Promise<Dict> {
  const domain = domainOf(i.domain);
  const v = await vpsOf(i);
  const shoutIp = await ipOf(cfg.host);
  const files = mode === "deploy" ? websiteFiles() : [];
  const params = {
    domain,
    www: (await aRecords("www." + domain)).includes(v.ip),
    serverIp: v.ip,
    shoutcastIp: shoutIp.startsWith("127.") ? v.ip : shoutIp,
    shoutcastPort: cfg.adminPort,
    stationName: cfg.station.name,
    facebookUrl: cfg.facebookUrl ?? "",
    uploadToken,
    files,
  };

  const c = await connect(v, i.fingerprint);
  try {
    const dir = (await exec(c, "umask 077 && mktemp -d /tmp/otsav-setup.XXXXXXXX")).trim();
    if (!/^\/tmp\/otsav-setup\.\w+$/.test(dir)) throw new Error("Unexpected answer from the VPS.");
    try {
      const put = (rel: string, data: string | Buffer) => exec(c, `cat > ${dir}/${rel}`, data);
      await exec(c, `mkdir -p ${dir}/files/site`);
      await put("provision.py", fs.readFileSync(websiteFile("provision.py")));
      await put("params.json", JSON.stringify(params));
      for (const f of files) {
        if (!/^[\w./-]+$/.test(f)) throw new Error("Unexpected website file: " + f);
        await put("files/" + f, fs.readFileSync(websiteFile(f)));
      }
      const script =
        (mode === "deploy"
          ? "command -v python3 >/dev/null || { apt-get update && apt-get install -y python3; } >&2; "
          : "command -v python3 >/dev/null || { echo '{\"ok\":true}'; exit 0; }; ") +
        `exec python3 ${dir}/provision.py ${mode} ${dir}/params.json`;
      const quoted = "'" + script.replace(/'/g, "'\\''") + "'";
      const isRoot = (await exec(c, "id -u")).trim() === "0";
      const out = isRoot
        ? await exec(c, "sh -c " + quoted, "", 300000)
        : await exec(c, "sudo -S -p '' sh -c " + quoted, v.password + "\n", 300000);
      const result = JSON.parse(out.trim().split("\n").pop() || "{}");
      if (!result.ok) throw new Error(result.error || "Website setup failed on the VPS.");
      return result;
    } finally {
      await exec(c, `rm -rf ${dir}`).catch(() => {});
    }
  } finally {
    c.end();
  }
}

/** The certificate is issued on the first visits, so allow some time. */
async function waitForSite(domain: string, name: string): Promise<boolean> {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    try {
      const r = await fetch(`https://${domain}/api/info`, { signal: AbortSignal.timeout(8000) });
      if (((await r.json()) as any).name === name) return true;
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}

// ---------- commands ----------
function dump(): Dict {
  const c = readJson(CONFIG_PATH);
  return {
    host: c.host, sourcePort: c.sourcePort ?? 8001, adminPort: c.adminPort ?? 8000,
    stationName: c.station?.name, stationGenre: c.station?.genre, facebookUrl: c.facebookUrl,
    domain: String(c.websiteUrl ?? "").replace(/^https?:\/\//, ""),
    sourcePasswordSet: c.sourcePassword ? 1 : 0,
  };
}

async function probe(i: Record<string, string>): Promise<Dict> {
  const domain = domainOf(i.domain);
  const v = await vpsOf(i);
  const ips = await aRecords(domain);
  const fingerprint = await probeFingerprint(v);
  const known = readJson(KNOWN_PATH)[`${v.ip}:${v.port}`];
  return {
    fingerprint,
    trust: !known ? "new" : known === fingerprint ? "known" : "changed",
    dnsOk: ips.includes(v.ip) ? 1 : 0,
    dnsNow: ips.join(", ") || "nothing",
    vpsIp: v.ip,
    domain,
  };
}

async function check(i: Record<string, string>): Promise<Dict> {
  const cfg = mergeStation(readJson(CONFIG_PATH), i);
  await provision("check", i, cfg, "");
  const v = await vpsOf(i);
  writeJson(KNOWN_PATH, { ...readJson(KNOWN_PATH), [`${v.ip}:${v.port}`]: i.fingerprint });
  return {};
}

function writeShortcuts(appDir: string, dashboardPort: number) {
  for (const [name, page] of [["Dashboard", ""], ["Settings", "settings"]]) {
    fs.writeFileSync(
      path.join(appDir, name + ".url"),
      `[InternetShortcut]\r\nURL=http://127.0.0.1:${dashboardPort}/${page}\r\n` +
        `IconFile=${path.join(appDir, "app.ico")}\r\nIconIndex=0\r\n`
    );
  }
}

async function apply(i: Record<string, string>): Promise<Dict> {
  let cfg: Dict = {};
  let saved = false;
  try {
    cfg = readJson(CONFIG_PATH);
    if (i.mode !== "keep") {
      cfg = mergeStation(cfg, i);
      cfg.dashboardPort ??= DEFAULT_DASHBOARD_PORT;
      writeJson(CONFIG_PATH, cfg);
      saved = true;
    }
  } finally {
    if (i.appDir) writeShortcuts(i.appDir, cfg.dashboardPort ?? DEFAULT_DASHBOARD_PORT);
  }
  if (i.mode !== "website") return {};

  const domain = domainOf(i.domain);
  const url = "https://" + domain;
  const token = cfg.websiteUrl === url && cfg.websiteToken
    ? cfg.websiteToken
    : crypto.randomBytes(24).toString("hex");
  let result: Dict;
  try {
    result = await provision("deploy", i, cfg, token);
  } catch (e) {
    throw new Error((e as Error).message + (saved ? "\n\nThe station settings on this PC were saved." : ""));
  }
  writeJson(CONFIG_PATH, { ...cfg, websiteUrl: url, websiteToken: token });

  const warnings: string[] = result.warnings ?? [];
  if (!(await waitForSite(domain, cfg.station.name))) {
    warnings.push(`${url} does not answer yet. The certificate can take a few minutes. Also check that the domain points to the VPS.`);
  }
  return { url, warning: warnings.join("\n") };
}

async function main() {
  const [cmd, inFile, outFile] = process.argv.slice(2);
  let result: Dict;
  try {
    if (cmd === "dump") result = dump();
    else {
      const input = readInput(inFile);
      if (cmd === "probe") result = await probe(input);
      else if (cmd === "check") result = await check(input);
      else if (cmd === "apply") result = await apply(input);
      else throw new Error("Unknown command");
    }
    result = { ok: 1, ...result };
  } catch (e) {
    result = { ok: 0, error: (e as Error).message };
  }
  writeIni(outFile, result);
  process.exit(0);
}
main();
