// OtsAV -> Shoutcast streamer
// Pipeline: audio source (VB-Cable / Line in / ...) -> FFmpeg (MP3) -> one or two Shoutcast servers
// Features: web dashboard + Settings page, optional BACKUP server, listener count,
//           silence detection, stall watchdog, log file, config saved in %APPDATA%\OtsavStreamer
// Dev run:  npx tsx streamer.ts        List audio devices:  npx tsx streamer.ts --list

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, ChildProcess } from "node:child_process";
import { LOGO_PNG_B64 } from "./logo-data";

const LOGO_PNG = Buffer.from(LOGO_PNG_B64, "base64");

// ---------- FOLDERS ----------
const DATA_DIR = process.env.APPDATA
  ? path.join(process.env.APPDATA, "OtsavStreamer")
  : process.cwd();
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* ignore */ }
const LOG_FILE = path.join(DATA_DIR, "streamer.log");
try {
  if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + ".old");
} catch { /* no log yet */ }

// ---------- CONFIG ----------
// Defaults are neutral on purpose. Real values are set on the dashboard Settings page
// and saved to config.json (or edit config.json by hand).
const DEFAULTS = {
  host: "",                      // main Shoutcast server address
  sourcePort: 8001,              // Shoutcast portbase + 1 (legacy source protocol)
  adminPort: 8000,               // Shoutcast portbase (listeners, stats, song titles)
  sourcePassword: "",
  adminPassword: "",
  // Optional second server that receives the same audio at the same time
  backup: {
    enabled: false,
    host: "",
    sourcePort: 8001,
    adminPort: 8000,
    sourcePassword: "",
    adminPassword: "",
  },
  // Audio sources to capture. One = that device; several = mixed together.
  dshowDevices: [] as string[],
  ffmpegPath: "ffmpeg",          // or a full path; ffmpeg.exe next to the app is also found
  bitrate: 128,
  sampleRate: 44100,
  station: { name: "My Station", genre: "Various", public: 0 },
  nowPlayingFile: "",            // text file OtsAV writes the current song to (optional)
  websiteUrl: "",                // optional public radio website URL (for logo upload)
  websiteToken: "",              // optional UPLOAD_TOKEN matching the website's .env

  dashboardPort: 9690,           // the installer shortcuts use this port too
  dashboardHost: "127.0.0.1",    // "0.0.0.0" = reachable from other PCs (needs dashboardPassword)
  dashboardPassword: "",         // optional; login name is "admin"

  silenceDb: -50,                // alert when quieter than this...
  silenceSeconds: 10,            // ...for this long
};
type Config = typeof DEFAULTS;
type Srv = {
  host: string;
  sourcePort: number;
  adminPort: number;
  sourcePassword: string;
  adminPassword: string;
};

let CONFIG_PATH = process.env.OTSAV_CONFIG || path.join(DATA_DIR, "config.json");

function mergeConfig(user: any): Config {
  const merged: Config = {
    ...DEFAULTS,
    ...user,
    station: { ...DEFAULTS.station, ...(user?.station ?? {}) },
    backup: { ...DEFAULTS.backup, ...(user?.backup ?? {}) },
  };
  // older config.json files used a single "dshowDevice"
  if (typeof user?.dshowDevice === "string" && !user?.dshowDevices) {
    merged.dshowDevices = [user.dshowDevice];
  }
  if (!Array.isArray(merged.dshowDevices)) merged.dshowDevices = [];
  return merged;
}

function loadConfig(): Config {
  const candidates = [
    process.env.OTSAV_CONFIG,
    path.join(process.cwd(), "config.json"),
    path.join(DATA_DIR, "config.json"),
  ].filter((p): p is string => !!p);
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
      const cfg = mergeConfig(JSON.parse(raw));
      CONFIG_PATH = p;
      console.log("Loaded config from", p);
      return cfg;
    } catch (e) {
      console.warn("Could not read", p, "-", (e as Error).message);
    }
  }
  return mergeConfig({});
}
const CONFIG = loadConfig();

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(CONFIG, null, 2), "utf8");
  fs.renameSync(tmp, CONFIG_PATH);
}

// primary server + audio source are set
const isConfigured = () =>
  !!CONFIG.host && !!CONFIG.sourcePassword && CONFIG.dshowDevices.length > 0;

// ---------- FFMPEG HELPERS ----------
function ffmpegBin(): string {
  if (CONFIG.ffmpegPath && CONFIG.ffmpegPath !== "ffmpeg") return CONFIG.ffmpegPath;
  const local = path.join(path.dirname(process.execPath), "ffmpeg.exe");
  return fs.existsSync(local) ? local : "ffmpeg";
}

function listAudioDevices(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      ffmpegBin(),
      ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
      { windowsHide: true }
    );
    let out = "";
    p.stderr.on("data", (d) => (out += d.toString()));
    p.on("error", reject);
    p.on("close", () => {
      const names: string[] = [];
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/"(.+)" \(audio\)/);
        if (m && !names.includes(m[1])) names.push(m[1]);
      }
      resolve(names);
    });
  });
}

const LIST_MODE = process.argv.includes("--list");
if (LIST_MODE) {
  listAudioDevices()
    .then((names) => {
      console.log("Audio devices (tick these on the Settings page, or copy a name into dshowDevices):");
      if (!names.length) console.log("  (none found)");
      for (const n of names) console.log('  "' + n + '"');
      process.exit(0);
    })
    .catch((e) => {
      console.log("Could not run ffmpeg:", e.message);
      process.exit(1);
    });
}

// ---------- STATE + LOG ----------
let ffmpeg: ChildProcess | null = null;
let ffRetry = 0;
let ffTimer: NodeJS.Timeout | null = null;
let stopping = false;
let lastDataAt = 0;

const status = {
  song: "",
  silent: false,
  silentSince: 0,
  lastError: "",   // audio capture problems
};

const logBuf: string[] = [];
const log = (...a: unknown[]) => {
  const line =
    new Date().toISOString() + " " +
    a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  console.log(line);
  logBuf.push(line);
  if (logBuf.length > 200) logBuf.shift();
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch { /* ignore */ }
};

// ---------- SERVER TARGETS (primary + optional backup) ----------
type TargetState = "off" | "connecting" | "live" | "reconnecting";
interface Target {
  id: "primary" | "backup";
  label: string;
  sock: net.Socket | null;
  state: TargetState;
  connectedSince: number;
  bytesSent: number;
  reconnects: number;
  retry: number;
  timer: NodeJS.Timeout | null;
  lastError: string;
  listeners: number | null;
  peak: number | null;
  songPushed: string;
}
const mkTarget = (id: "primary" | "backup", label: string): Target => ({
  id, label, sock: null, state: "off", connectedSince: 0, bytesSent: 0,
  reconnects: 0, retry: 0, timer: null, lastError: "",
  listeners: null, peak: null, songPushed: "",
});
const targets: Target[] = [mkTarget("primary", "Main server"), mkTarget("backup", "Backup server")];

function serverOf(t: Target): Srv {
  if (t.id === "primary") {
    return {
      host: CONFIG.host,
      sourcePort: CONFIG.sourcePort,
      adminPort: CONFIG.adminPort,
      sourcePassword: CONFIG.sourcePassword,
      adminPassword: CONFIG.adminPassword,
    };
  }
  const b = CONFIG.backup;
  return {
    host: b.host,
    sourcePort: b.sourcePort,
    adminPort: b.adminPort,
    sourcePassword: b.sourcePassword,
    adminPassword: b.adminPassword,
  };
}

function targetActive(t: Target): boolean {
  if (!isConfigured()) return false;
  if (t.id === "primary") return true;
  return CONFIG.backup.enabled && !!CONFIG.backup.host && !!CONFIG.backup.sourcePassword;
}

function connectTarget(t: Target) {
  if (stopping) return;
  t.timer = null;

  if (!targetActive(t)) {
    t.state = "off";
    if (t.id === "primary" && !isConfigured()) {
      log("Not configured yet. Open the dashboard and go to Settings.");
    }
    return;
  }

  const srv = serverOf(t);
  t.state = t.reconnects > 0 ? "reconnecting" : "connecting";
  log(`[${t.label}] Connecting to ${srv.host}:${srv.sourcePort}...`);

  const sock = net.connect(srv.sourcePort, srv.host);
  t.sock = sock;
  sock.setNoDelay(true);
  sock.setTimeout(10000, () => sock.destroy(new Error("connect timeout")));

  let authed = false;
  let handled = false;

  sock.on("connect", () => sock.write(`${srv.sourcePassword}\r\n`));

  sock.on("data", (d) => {
    const msg = d.toString();
    if (!authed) {
      if (!msg.startsWith("OK2")) {
        log(`[${t.label}] Login failed:`, msg.trim());
        t.lastError = "Login failed: " + msg.trim();
        sock.destroy();
        return;
      }
      authed = true;
      t.retry = 0;
      sock.setTimeout(0);
      const s = CONFIG.station;
      sock.write(
        `icy-name:${s.name}\r\n` +
        `icy-genre:${s.genre}\r\n` +
        `icy-pub:${s.public}\r\n` +
        `icy-br:${CONFIG.bitrate}\r\n` +
        `content-type:audio/mpeg\r\n\r\n`
      );
      log(`[${t.label}] Logged in. Streaming.`);
      t.state = "live";
      t.connectedSince = Date.now();
      t.bytesSent = 0;
      t.songPushed = "";
      t.lastError = "";
      ensureFfmpeg();
    } else {
      log(`[${t.label}] Server says:`, msg.trim());
    }
  });

  const onDown = (why: string) => {
    if (handled) return;
    handled = true;
    log(`[${t.label}] Connection down:`, why);
    if (t.sock === sock) {
      t.state = "reconnecting";
      t.connectedSince = 0;
      t.reconnects++;
      t.sock = null;
      if (why !== "closed") t.lastError = why;
      scheduleTarget(t);
    }
  };
  sock.on("error", (e) => onDown(e.message));
  sock.on("close", () => onDown("closed"));
}

function scheduleTarget(t: Target) {
  if (stopping || t.timer) return;
  const delay = Math.min(30000, 1000 * 2 ** t.retry++);
  log(`[${t.label}] Reconnecting in ${delay / 1000}s`);
  t.timer = setTimeout(() => connectTarget(t), delay);
}

function reconnectTarget(t: Target) {
  t.retry = 0;
  if (t.timer) {
    clearTimeout(t.timer);
    t.timer = null;
  }
  if (t.sock) t.sock.destroy(); // onDown -> scheduleTarget (1s)
  else connectTarget(t);
}

function stopTarget(t: Target) {
  if (t.timer) {
    clearTimeout(t.timer);
    t.timer = null;
  }
  const s = t.sock;
  t.sock = null; // so the close handler ignores it
  if (s) s.destroy();
  t.state = "off";
  t.connectedSince = 0;
  t.listeners = null;
  t.peak = null;
  log(`[${t.label}] Off`);
}

// one encoded audio stream is sent to every live server
function fanOut(chunk: Buffer) {
  for (const t of targets) {
    const s = t.sock;
    if (t.state !== "live" || !s || s.destroyed) continue;
    if (s.writableLength > 512 * 1024) {
      log(`[${t.label}] Connection too slow (buffer full). Reconnecting.`);
      t.lastError = "Connection too slow";
      s.destroy();
      continue;
    }
    s.write(chunk);
    t.bytesSent += chunk.length;
  }
}

// ---------- AUDIO CAPTURE (FFmpeg), independent of the servers ----------
function ensureFfmpeg() {
  if (stopping || ffmpeg || ffTimer || !isConfigured()) return;
  startFfmpeg();
}

function scheduleFfmpegRestart() {
  if (stopping || ffTimer) return;
  const delay = Math.min(30000, 2000 * 2 ** ffRetry++);
  log(`Restarting audio capture in ${delay / 1000}s`);
  ffTimer = setTimeout(() => {
    ffTimer = null;
    ensureFfmpeg();
  }, delay);
}

function stopFfmpeg() {
  if (ffTimer) {
    clearTimeout(ffTimer);
    ffTimer = null;
  }
  ffRetry = 0;
  if (ffmpeg) {
    const ff = ffmpeg;
    ffmpeg = null;
    ff.kill("SIGKILL");
  }
}

function startFfmpeg() {
  lastDataAt = Date.now();
  status.silent = false;

  const devices = CONFIG.dshowDevices;
  const silence = `silencedetect=noise=${CONFIG.silenceDb}dB:d=${CONFIG.silenceSeconds}`;

  const inputArgs: string[] = [];
  for (const dev of devices) {
    inputArgs.push("-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${dev}`);
  }

  let filterArgs: string[];
  if (devices.length === 1) {
    filterArgs = ["-af", silence];
  } else {
    const prep = devices
      .map((_, i) => `[${i}:a]aresample=async=1:first_pts=0[a${i}]`)
      .join(";");
    const ins = devices.map((_, i) => `[a${i}]`).join("");
    filterArgs = [
      "-filter_complex",
      `${prep};${ins}amix=inputs=${devices.length}:duration=longest:normalize=0,alimiter=limit=0.95,${silence}[out]`,
      "-map", "[out]",
    ];
  }

  log("Capturing:", devices.join("  +  "));

  const ff = spawn(
    ffmpegBin(),
    [
      "-nostats", "-hide_banner", "-loglevel", "info",
      ...inputArgs,
      ...filterArgs,
      "-c:a", "libmp3lame",
      "-b:a", `${CONFIG.bitrate}k`,
      "-ar", String(CONFIG.sampleRate),
      "-ac", "2",
      "-write_xing", "0",
      "-id3v2_version", "0",
      "-flush_packets", "1",
      "-f", "mp3", "pipe:1",
    ],
    { windowsHide: true }
  );
  ffmpeg = ff;
  let gotData = false;

  ff.on("error", (e) => {
    log("FFmpeg failed to start:", e.message);
    status.lastError = "FFmpeg failed to start: " + e.message;
    if (ffmpeg === ff) {
      ffmpeg = null;
      scheduleFfmpegRestart();
    }
  });

  ff.stdout!.on("data", (chunk: Buffer) => {
    lastDataAt = Date.now();
    if (!gotData) {
      gotData = true;
      ffRetry = 0;
      status.lastError = "";
    }
    fanOut(chunk);
  });

  ff.stderr!.on("data", (d) => {
    for (const line of d.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.includes("silence_start")) {
        if (!status.silent) {
          status.silent = true;
          status.silentSince = Date.now() - CONFIG.silenceSeconds * 1000;
          log("SILENCE detected: nothing audible from the audio source");
        }
      } else if (line.includes("silence_end")) {
        if (status.silent) {
          status.silent = false;
          log("Audio is back");
        }
      } else if (/error|fail|could not|cannot|no such|unable/i.test(line)) {
        log("ffmpeg:", line.trim());
        status.lastError = line.trim().replace(/^\[[^\]]*\]\s*/, "");
      }
    }
  });

  ff.on("exit", (code) => {
    if (ffmpeg === ff) {
      log("FFmpeg exited with", code);
      ffmpeg = null;
      scheduleFfmpegRestart();
    }
  });
}

// ---------- WATCHDOG + STATUS LOG ----------
setInterval(() => {
  if (ffmpeg && Date.now() - lastDataAt > 20000) {
    log("No audio data from FFmpeg for 20s. Restarting capture.");
    stopFfmpeg();
    ensureFfmpeg();
  }
}, 5000);

setInterval(() => {
  const live = targets.filter((t) => t.state === "live");
  if (!live.length) return;
  log(
    "Streaming... " +
      live.map((t) => `${t.label}: ${(t.bytesSent / 1024).toFixed(0)} KB, listeners ${t.listeners ?? "?"}`).join(" | ")
  );
}, 60000);

// ---------- LISTENER COUNT (per server) ----------
async function pollTarget(t: Target) {
  if (!targetActive(t)) {
    t.listeners = null;
    t.peak = null;
    return;
  }
  const srv = serverOf(t);
  try {
    const r = await fetch(
      `http://${srv.host}:${srv.adminPort}/statistics?json=1`,
      { signal: AbortSignal.timeout(4000), headers: { "User-Agent": "Mozilla/5.0" } }
    );
    const j: any = await r.json();
    const s = j?.streams?.[0] ?? j;
    const cur = Number(s?.currentlisteners ?? j?.currentlisteners);
    const peak = Number(s?.peaklisteners ?? j?.peaklisteners);
    t.listeners = Number.isFinite(cur) ? cur : null;
    t.peak = Number.isFinite(peak) ? peak : null;
  } catch {
    t.listeners = null;
    t.peak = null;
  }
}
setInterval(() => targets.forEach(pollTarget), 10000);
targets.forEach(pollTarget);

// ---------- SONG TITLES (sent to every live server) ----------
async function pushSongTo(t: Target, song: string) {
  const srv = serverOf(t);
  const url =
    `http://${srv.host}:${srv.adminPort}/admin.cgi` +
    `?sid=1&mode=updinfo&pass=${encodeURIComponent(srv.adminPassword)}` +
    `&song=${encodeURIComponent(song)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) log(`[${t.label}] Song title not accepted (HTTP ${r.status}). Check its admin password.`);
  } catch (e) {
    log(`[${t.label}] Song title update failed:`, (e as Error).message);
  }
}

function resolveNowPlayingPath(targetPath: string): string {
  try {
    if (!fs.statSync(targetPath).isDirectory()) return targetPath;
    const logs = fs.readdirSync(targetPath)
      .filter((f) => /-playlog\.txt$/i.test(f))
      .sort();
    return logs.length ? path.join(targetPath, logs[logs.length - 1]) : "";
  } catch {
    return "";
  }
}

function parseNowPlayingText(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  let line = lines[lines.length - 1];
  // Strip OtsAV playlog timestamp: "28-Nov-2026 16:45:10 Artist - Title"
  line = line.replace(/^\d{1,2}-[A-Za-z]{3}-\d{4}\s+\d{2}:\d{2}:\d{2}\s+/, "");
  // Clean leading "[Unknown] - " or "~Filename.mp3 - " when artist tag is missing
  line = line.replace(/^\[Unknown\]\s*-\s*/i, "");
  line = line.replace(/^~[^-]+\.(mp3|wav|m4a|flac|ogg)\s*-\s*/i, "");
  return line.trim();
}

function readNowPlaying(): string {
  if (!CONFIG.nowPlayingFile) return "";
  try {
    const file = resolveNowPlayingPath(CONFIG.nowPlayingFile);
    if (!file) return "";
    return parseNowPlayingText(fs.readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}

let lastLoggedSong = "";
setInterval(() => {
  if (!targets.some((t) => t.state === "live")) return;
  const song = readNowPlaying();
  if (!song) return;
  status.song = song;
  if (song !== lastLoggedSong) {
    lastLoggedSong = song;
    log("Now playing:", song);
  }
  for (const t of targets) {
    if (t.state === "live" && t.songPushed !== song) {
      t.songPushed = song;
      pushSongTo(t, song);
    }
  }
}, 3000);

// ---------- SETTINGS (validate + apply) ----------
function buildNextConfig(b: any): Config {
  if (!b || typeof b !== "object") throw new Error("Invalid data");

  const str = (v: unknown, max: number, label: string) => {
    if (typeof v !== "string") throw new Error(label + " must be text");
    const t = v.trim();
    if (t.length > max) throw new Error(label + " is too long");
    return t;
  };
  const int = (v: unknown, min: number, max: number, label: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new Error(`${label} must be a whole number from ${min} to ${max}`);
    }
    return n;
  };
  const hostOf = (v: unknown, label: string) => {
    const h = str(v, 253, label);
    if (!/^[A-Za-z0-9.\-]*$/.test(h)) {
      throw new Error(label + " may only contain letters, numbers, dots and dashes (no http://)");
    }
    return h;
  };
  const pw = (v: unknown, keep: string, label: string) => {
    if (v === undefined || v === "") return keep;
    if (typeof v !== "string" || v.length > 128) throw new Error(label + " is invalid or too long");
    return v;
  };

  const host = hostOf(b.host, "Host");

  const bitrate = int(b.bitrate, 32, 320, "Bitrate");
  if (![32, 48, 64, 96, 112, 128, 160, 192, 256, 320].includes(bitrate)) {
    throw new Error("Unsupported bitrate");
  }

  if (!Array.isArray(b.dshowDevices) || b.dshowDevices.length > 8) {
    throw new Error("Audio devices must be a list of up to 8 names");
  }
  const devices: string[] = b.dshowDevices
    .map((d: unknown) => str(d, 200, "Audio device"))
    .filter((d: string) => d);

  const dashboardHost = str(b.dashboardHost, 20, "Dashboard address");
  if (dashboardHost !== "127.0.0.1" && dashboardHost !== "0.0.0.0") {
    throw new Error("Dashboard address must be this PC only (127.0.0.1) or all (0.0.0.0)");
  }

  let dashboardPassword = pw(b.dashboardPassword, CONFIG.dashboardPassword, "Dashboard password");
  if (b.clearDashboardPassword === true && !b.dashboardPassword) dashboardPassword = "";
  if (dashboardHost === "0.0.0.0" && !dashboardPassword) {
    throw new Error("Set a dashboard password before allowing access from other computers");
  }

  const sourcePort = int(b.sourcePort, 1, 65535, "Source port");

  // backup server
  const bk = b.backup ?? {};
  const bkEnabled = bk.enabled === true;
  const backup = {
    enabled: bkEnabled,
    host: hostOf(bk.host ?? "", "Backup host"),
    sourcePort: int(bk.sourcePort ?? 8001, 1, 65535, "Backup source port"),
    adminPort: int(bk.adminPort ?? 8000, 1, 65535, "Backup admin port"),
    sourcePassword: pw(bk.sourcePassword, CONFIG.backup.sourcePassword, "Backup source password"),
    adminPassword: pw(bk.adminPassword, CONFIG.backup.adminPassword, "Backup admin password"),
  };
  if (bkEnabled) {
    if (!backup.host) throw new Error("The backup server needs a host");
    if (!backup.sourcePassword) throw new Error("The backup server needs a source password");
    if (backup.host === host && backup.sourcePort === sourcePort) {
      throw new Error("The backup server is the same as the main server");
    }
  }

  return {
    ...CONFIG,
    host,
    sourcePort,
    adminPort: int(b.adminPort, 1, 65535, "Admin port"),
    sourcePassword: pw(b.sourcePassword, CONFIG.sourcePassword, "Source password"),
    adminPassword: pw(b.adminPassword, CONFIG.adminPassword, "Admin password"),
    backup,
    dshowDevices: devices,
    bitrate,
    station: {
      ...CONFIG.station,
      name: str(b.stationName, 100, "Station name") || "My Station",
      genre: str(b.stationGenre, 60, "Genre") || "Various",
    },
    nowPlayingFile: str(b.nowPlayingFile, 260, "Now-playing file"),
    websiteUrl: str(b.websiteUrl ?? "", 260, "Website URL").replace(/\/+$/, ""),
    websiteToken: pw(b.websiteToken, CONFIG.websiteToken, "Website upload token"),
    dashboardPort: int(b.dashboardPort, 1024, 65535, "Dashboard port"),
    dashboardHost,
    dashboardPassword,
    silenceDb: int(b.silenceDb, -90, -10, "Silence level"),
    silenceSeconds: int(b.silenceSeconds, 1, 600, "Silence seconds"),
  };
}

const audioKey = () =>
  JSON.stringify([
    CONFIG.dshowDevices, CONFIG.bitrate, CONFIG.silenceDb, CONFIG.silenceSeconds, CONFIG.ffmpegPath,
  ]);
const targetKey = (t: Target) =>
  JSON.stringify([serverOf(t), targetActive(t), CONFIG.station, CONFIG.bitrate]);

function applyConfig(next: Config) {
  const beforeAudio = audioKey();
  const beforeTargets = targets.map(targetKey);
  const dashChanged =
    next.dashboardHost !== CONFIG.dashboardHost ||
    next.dashboardPort !== CONFIG.dashboardPort ||
    next.dashboardPassword !== CONFIG.dashboardPassword;
  Object.assign(CONFIG, next);
  saveConfig();
  log("Settings saved");
  setTimeout(() => {
    if (dashChanged) restartDashboard();
    if (audioKey() !== beforeAudio) {
      log("Audio settings changed: restarting audio capture");
      stopFfmpeg();
    }
    if (isConfigured()) ensureFfmpeg();
    else stopFfmpeg();
    targets.forEach((t, i) => {
      if (targetKey(t) === beforeTargets[i]) return;
      if (targetActive(t)) {
        log(`[${t.label}] Settings changed: reconnecting`);
        reconnectTarget(t);
      } else {
        stopTarget(t);
      }
    });
  }, 400);
}

function publicConfig() {
  return {
    configured: isConfigured(),
    configPath: CONFIG_PATH,
    host: CONFIG.host,
    sourcePort: CONFIG.sourcePort,
    adminPort: CONFIG.adminPort,
    sourcePasswordSet: !!CONFIG.sourcePassword,
    adminPasswordSet: !!CONFIG.adminPassword,
    backup: {
      enabled: CONFIG.backup.enabled,
      host: CONFIG.backup.host,
      sourcePort: CONFIG.backup.sourcePort,
      adminPort: CONFIG.backup.adminPort,
      sourcePasswordSet: !!CONFIG.backup.sourcePassword,
      adminPasswordSet: !!CONFIG.backup.adminPassword,
    },
    dshowDevices: CONFIG.dshowDevices,
    bitrate: CONFIG.bitrate,
    stationName: CONFIG.station.name,
    stationGenre: CONFIG.station.genre,
    nowPlayingFile: CONFIG.nowPlayingFile,
    websiteUrl: CONFIG.websiteUrl,
    websiteTokenSet: !!CONFIG.websiteToken,
    dashboardPort: CONFIG.dashboardPort,
    dashboardHost: CONFIG.dashboardHost,
    dashboardPasswordSet: !!CONFIG.dashboardPassword,
    silenceDb: CONFIG.silenceDb,
    silenceSeconds: CONFIG.silenceSeconds,
  };
}

// ---------- DASHBOARD PAGES ----------
function snapshot() {
  return {
    station: CONFIG.station.name,
    configured: isConfigured(),
    bitrate: CONFIG.bitrate,
    song: status.song,
    silent: status.silent,
    silentForSec: status.silent
      ? Math.floor((Date.now() - status.silentSince) / 1000)
      : 0,
    audioRunning: !!ffmpeg && Date.now() - lastDataAt < 10000,
    lastError: status.lastError,
    targets: targets.map((t) => {
      const active = targetActive(t);
      return {
        id: t.id,
        label: t.label,
        enabled: active,
        host: active ? serverOf(t).host : "",
        state: active ? t.state : "off",
        uptimeSec: t.connectedSince ? Math.floor((Date.now() - t.connectedSince) / 1000) : 0,
        kbSent: Math.round(t.bytesSent / 1024),
        listeners: t.listeners,
        peak: t.peak,
        reconnects: t.reconnects,
        lastError: t.lastError,
      };
    }),
  };
}

const CSS = `
  :root {
    --bg: #070B14;
    --surface: rgba(17, 25, 45, 0.78);
    --surface-2: rgba(255, 255, 255, 0.04);
    --surface-solid: #11192D;
    --text: #F8FAFC;
    --muted: #94A3B8;
    --dim: #64748B;
    --ok: #22C55E;
    --ok-bg: rgba(34, 197, 94, 0.14);
    --warn: #F59E0B;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --bad: #EF4444;
    --bad-bg: rgba(239, 68, 68, 0.16);
    --line: rgba(255, 255, 255, 0.09);
    --line-strong: rgba(255, 255, 255, 0.17);
    --accent: #FF6B0B;
    --accent-light: #FF8A3D;
    --accent-glow: rgba(255, 107, 11, 0.35);
    --blue: #3B82F6;
    --radius-xl: 22px;
    --radius-lg: 16px;
    --radius-md: 12px;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    color: var(--text);
    background-color: var(--bg);
    background-image:
      radial-gradient(820px 460px at 12% -8%, rgba(37, 99, 235, 0.22), transparent 65%),
      radial-gradient(640px 420px at 90% 4%, rgba(255, 107, 11, 0.14), transparent 62%),
      radial-gradient(900px 600px at 50% 100%, rgba(15, 23, 42, 0.9), var(--bg));
    background-attachment: fixed;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: rgba(7, 11, 20, 0.78);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border-bottom: 1px solid var(--line);
    padding: max(10px, env(safe-area-inset-top)) 16px 10px;
  }
  .topbar-in {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .app-brand {
    display: flex;
    align-items: center;
    gap: 11px;
    text-decoration: none;
    color: var(--text);
    min-width: 0;
  }
  .app-logo {
    width: 38px;
    height: 38px;
    border-radius: 11px;
    background: #fff;
    padding: 3px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    overflow: hidden;
  }
  .app-logo img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .app-title { font-weight: 800; font-size: 15px; letter-spacing: -0.015em; white-space: nowrap; }
  .app-sub { font-size: 11px; color: var(--muted); display: block; line-height: 1.1; }
  .tabs {
    display: inline-flex;
    gap: 4px;
    padding: 4px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--line);
  }
  .tabs a {
    color: var(--muted);
    text-decoration: none;
    font-weight: 600;
    font-size: 13px;
    padding: 7px 15px;
    border-radius: 999px;
    transition: background 0.18s, color 0.18s;
  }
  .tabs a:hover { color: var(--text); }
  .tabs a.on {
    background: linear-gradient(135deg, var(--accent-light), var(--accent));
    color: #fff;
    box-shadow: 0 4px 14px var(--accent-glow);
  }
  main {
    max-width: 920px;
    margin: 0 auto;
    padding: 20px 16px max(40px, env(safe-area-inset-bottom));
  }
  h1 { font-size: clamp(20px, 3vw, 26px); font-weight: 800; letter-spacing: -0.02em; margin: 0; }
  h2 {
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--muted);
    margin: 0 0 14px;
  }
  .card {
    background: var(--surface);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid var(--line);
    border-radius: var(--radius-xl);
    padding: 18px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.28);
  }
  .hero {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 22px;
    position: relative;
    overflow: hidden;
  }
  .hero::before {
    content: "";
    position: absolute;
    inset: -90px -40px auto auto;
    width: 280px;
    height: 220px;
    background: radial-gradient(circle, rgba(255, 107, 11, 0.2), transparent 70%);
    pointer-events: none;
  }
  .hero-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    position: relative;
    z-index: 1;
  }
  .station-meta { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 7px 14px;
    border-radius: 999px;
    font-weight: 700;
    font-size: 12px;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: #fff;
    background: var(--dim);
    white-space: nowrap;
  }
  .eq { display: inline-flex; align-items: flex-end; gap: 2.5px; height: 12px; }
  .eq span { width: 2.5px; height: 4px; border-radius: 2px; background: currentColor; }
  .badge.is-live .eq span { animation: eq 0.9s ease-in-out infinite; }
  .badge.is-live .eq span:nth-child(2) { animation-delay: 0.18s; }
  .badge.is-live .eq span:nth-child(3) { animation-delay: 0.34s; }
  .badge.is-live .eq span:nth-child(4) { animation-delay: 0.1s; }
  @keyframes eq { 0%, 100% { height: 3px; } 50% { height: 12px; } }
  .hero-now {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 0.7fr);
    gap: 12px;
    position: relative;
    z-index: 1;
  }
  .subbox {
    background: var(--surface-2);
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    padding: 14px 16px;
  }
  .label {
    color: var(--dim);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    margin-bottom: 6px;
    word-break: break-word;
  }
  .val { font-size: 19px; font-weight: 700; word-break: break-word; color: var(--text); }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 14px;
    margin-top: 16px;
  }
  .wide { grid-column: 1 / -1; }
  .srv-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
  }
  .srv-state {
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.06em;
    padding: 4px 10px;
    border-radius: 999px;
    text-transform: uppercase;
  }
  .stats-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .stat {
    background: var(--surface-2);
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    padding: 10px 12px;
  }
  .stat-k { font-size: 11px; color: var(--muted); }
  .stat-v { font-size: 15px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .line { font-size: 13px; color: var(--muted); margin-top: 8px; }
  .line b { color: var(--text); font-weight: 600; }
  .alert {
    margin-top: 14px;
    padding: 13px 16px;
    border-radius: var(--radius-lg);
    color: #fff;
    display: none;
    font-weight: 600;
    font-size: 14px;
  }
  .alert a { color: #fff; text-decoration: underline; }
  pre {
    margin: 0;
    padding: 12px;
    border-radius: var(--radius-md);
    background: rgba(5, 8, 16, 0.7);
    border: 1px solid var(--line);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    color: #CBD5E1;
    max-height: 260px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
  /* Settings form */
  .sections { display: flex; flex-direction: column; gap: 16px; margin-top: 16px; }
  form .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  label.f { display: block; font-size: 12.5px; font-weight: 600; color: var(--muted); margin: 10px 0 6px; }
  input[type=text], input[type=password], input[type=number], select {
    width: 100%;
    padding: 11px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: rgba(7, 11, 20, 0.65);
    color: var(--text);
    font-size: 14px;
    font-family: inherit;
    outline: none;
    transition: border-color 0.18s, box-shadow 0.18s;
  }
  input:focus, select:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px rgba(255, 107, 11, 0.18);
  }
  .chk {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    margin: 6px 0;
    border-radius: var(--radius-md);
    background: var(--surface-2);
    border: 1px solid var(--line);
    font-size: 14px;
    cursor: pointer;
  }
  .chk input[type=checkbox] { width: 17px; height: 17px; accent-color: var(--accent); flex: none; }
  button {
    padding: 11px 18px;
    border: 0;
    border-radius: var(--radius-md);
    background: linear-gradient(135deg, var(--accent-light), var(--accent));
    color: #fff;
    font-weight: 700;
    font-size: 14px;
    cursor: pointer;
    font-family: inherit;
    box-shadow: 0 8px 20px var(--accent-glow);
    transition: transform 0.14s, filter 0.18s;
    min-height: 44px;
  }
  button:hover { filter: brightness(1.06); transform: translateY(-1px); }
  button:active { transform: scale(0.98); }
  button.sec {
    background: rgba(255, 255, 255, 0.06);
    color: var(--text);
    border: 1px solid var(--line-strong);
    box-shadow: none;
  }
  button.sec:hover { background: rgba(255, 255, 255, 0.11); }
  .logo-upload-box {
    display: flex;
    align-items: center;
    gap: 16px;
    flex-wrap: wrap;
    margin-top: 12px;
    padding: 14px;
    border-radius: var(--radius-lg);
    background: var(--surface-2);
    border: 1px dashed var(--line-strong);
  }
  .logo-preview {
    width: 68px;
    height: 68px;
    border-radius: 16px;
    background: #fff;
    padding: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    flex: none;
  }
  .logo-preview img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .logo-controls { flex: 1; min-width: 200px; display: flex; flex-direction: column; gap: 10px; }
  input[type=file] { font-size: 13px; color: var(--muted); max-width: 100%; }
  .save-bar {
    position: sticky;
    bottom: max(12px, env(safe-area-inset-bottom));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 14px 18px;
    border-radius: var(--radius-lg);
    background: rgba(15, 23, 42, 0.92);
    backdrop-filter: blur(16px);
    border: 1px solid var(--line-strong);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .msg { margin-top: 12px; padding: 12px 14px; border-radius: var(--radius-md); display: none; font-size: 14px; font-weight: 600; }
  .hint { color: var(--muted); font-size: 12.5px; margin-top: 6px; line-height: 1.45; }
  code { background: rgba(255, 255, 255, 0.08); padding: 2px 6px; border-radius: 6px; font-size: 12px; }
  @media (max-width: 640px) {
    .hero-now, form .row { grid-template-columns: 1fr; }
    .topbar-in { flex-wrap: nowrap; }
    .app-sub { display: none; }
    .save-bar { flex-direction: column; align-items: stretch; }
    .save-bar button { width: 100%; }
  }
`;

function page(title: string, active: "status" | "settings", body: string, script: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#070B14">
<title>${title} - OtsAV Streamer</title><link rel="icon" type="image/png" href="/logo.png"><style>${CSS}</style></head><body>
<header class="topbar"><div class="topbar-in">
  <a class="app-brand" href="/">
    <span class="app-logo"><img src="/logo.png" alt=""></span>
    <span><span class="app-title">OtsAV Streamer</span><span class="app-sub">Broadcast Console</span></span>
  </a>
  <nav class="tabs" aria-label="Navigation">
    <a href="/" class="${active === "status" ? "on" : ""}">Status</a>
    <a href="/settings" class="${active === "settings" ? "on" : ""}">Settings</a>
  </nav>
</div></header>
<main>${body}<script>${script}</script></main></body></html>`;
}

const STATUS_BODY = `
<section class="card hero">
  <div class="hero-top">
    <div>
      <h1 id="station">Stream status</h1>
      <div class="station-meta" id="meta">Checking stream...</div>
    </div>
    <span class="badge" id="state"><span class="eq" aria-hidden="true"><span></span><span></span><span></span><span></span></span><span id="stateText">...</span></span>
  </div>
  <div class="hero-now">
    <div class="subbox">
      <div class="label">Now playing</div>
      <div class="val" id="song">-</div>
    </div>
    <div class="subbox">
      <div class="label">Audio capture</div>
      <div class="val" id="audio">-</div>
      <div class="line" id="audioerr"></div>
    </div>
  </div>
</section>
<div class="alert" id="cfg" style="background:var(--warn)">The streamer is not set up yet. <a href="/settings">Open Settings</a> to enter your server and audio source.</div>
<div class="alert" id="alert" style="background:var(--bad)"></div>
<div class="alert" id="audioalert" style="background:var(--bad)"></div>
<div class="grid" id="targets"></div>
<div class="grid">
  <div class="card wide"><div class="label">Live broadcast log</div><pre id="logs"></pre></div>
</div>`;

const STATUS_SCRIPT = `
function fmt(s){var h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return h+"h "+m+"m "+x+"s";}
function set(id,v){document.getElementById(id).textContent=v;}
function stat(parent,k,v){
  var d=document.createElement("div"); d.className="stat";
  var lk=document.createElement("div"); lk.className="stat-k"; lk.textContent=k;
  var lv=document.createElement("div"); lv.className="stat-v"; lv.textContent=v;
  d.appendChild(lk); d.appendChild(lv); parent.appendChild(d);
}
function card(t){
  var c=document.createElement("div"); c.className="card";
  var h=document.createElement("div"); h.className="srv-head";
  var l=document.createElement("div"); l.className="label"; l.style.margin="0";
  l.textContent=t.label+(t.host?" - "+t.host:"");
  var st=document.createElement("span"); st.className="srv-state";
  st.textContent=t.enabled?t.state.toUpperCase():"OFF";
  if(t.state==="live"){st.style.background="var(--ok-bg)";st.style.color="var(--ok)";}
  else if(t.enabled){st.style.background="var(--warn-bg)";st.style.color="var(--warn)";}
  else {st.style.background="rgba(255,255,255,0.06)";st.style.color="var(--muted)";}
  h.appendChild(l); h.appendChild(st); c.appendChild(h);
  if(!t.enabled){
    var n=document.createElement("div"); n.className="line";
    n.textContent=t.id==="backup"?"Not set up. Add a backup server in Settings.":"Not configured.";
    c.appendChild(n); return c;
  }
  var sg=document.createElement("div"); sg.className="stats-grid";
  stat(sg,"Listeners",t.listeners===null?"?":t.listeners+(t.peak!==null?" (peak "+t.peak+")":""));
  stat(sg,"Uptime",t.uptimeSec?fmt(t.uptimeSec):"-");
  stat(sg,"Data sent",t.kbSent>1024?(t.kbSent/1024).toFixed(1)+" MB":t.kbSent+" KB");
  stat(sg,"Reconnects",String(t.reconnects));
  c.appendChild(sg);
  if(t.lastError){
    var e=document.createElement("div"); e.className="line"; e.style.color="#FCA5A5";
    e.textContent="Last error: "+t.lastError; c.appendChild(e);
  }
  return c;
}
async function tick(){
  try{
    var r=await fetch("/api/status"); var d=await r.json();
    set("station",d.station);
    set("meta",d.bitrate+" kbps MP3 Shoutcast Broadcast");
    var act=d.targets.filter(function(t){return t.enabled;});
    var live=act.filter(function(t){return t.state==="live";});
    var b=document.getElementById("state");
    var bt=document.getElementById("stateText");
    var isLive=live.length>0;
    b.classList.toggle("is-live",isLive);
    if(!d.configured){bt.textContent="NOT CONFIGURED";b.style.background="var(--warn)";}
    else if(live.length&&live.length===act.length){bt.textContent=act.length>1?"ON AIR ("+live.length+"/"+act.length+")":"ON AIR";b.style.background="var(--ok)";}
    else if(live.length){bt.textContent="ON AIR ("+live.length+"/"+act.length+")";b.style.background="var(--warn)";}
    else {bt.textContent="OFF AIR";b.style.background="var(--bad)";}
    var box=document.getElementById("targets"); box.textContent="";
    d.targets.forEach(function(t){box.appendChild(card(t));});
    set("song",d.song||"On air");
    var ae=document.getElementById("audio");
    ae.textContent=d.audioRunning?"Active":"Stopped";
    ae.style.color=d.audioRunning?"var(--ok)":"var(--muted)";
    set("audioerr",d.lastError||"");
    document.getElementById("cfg").style.display=d.configured?"none":"block";
    var a=document.getElementById("alert");
    if(d.silent){a.style.display="block";a.textContent="SILENCE ALERT: No audio from source for "+d.silentForSec+"s";}
    else a.style.display="none";
    var lr=await fetch("/api/logs"); var ld=await lr.json();
    var pre=document.getElementById("logs");
    var stick=pre.scrollTop+pre.clientHeight>=pre.scrollHeight-20;
    pre.textContent=ld.lines.slice(-60).join("\\n");
    if(stick)pre.scrollTop=pre.scrollHeight;
  }catch(e){
    var b2=document.getElementById("state");
    b2.classList.remove("is-live");
    set("stateText","OFFLINE");
    b2.style.background="var(--bad)";
  }
}
tick(); setInterval(tick,3000);
`;

const SETTINGS_BODY = `
<h1 style="margin-bottom:4px">Station Settings</h1>
<div class="hint" style="margin-top:0">Configure your Shoutcast server, audio capture, song titles, and public website logo.</div>
<form id="f" class="sections" onsubmit="return false">
  <section class="card">
    <h2>Main Shoutcast server</h2>
    <div class="row">
      <div><label class="f">Host / IP address</label><input type="text" id="host" autocomplete="off" placeholder="stream.example.com"></div>
      <div><label class="f">Station name</label><input type="text" id="stationName"></div>
    </div>
    <div class="row">
      <div><label class="f">Source port (portbase + 1)</label><input type="number" id="sourcePort"></div>
      <div><label class="f">Admin / listener port (portbase)</label><input type="number" id="adminPort"></div>
    </div>
    <div class="row">
      <div><label class="f">Source password</label><input type="password" id="sourcePassword" autocomplete="new-password"></div>
      <div><label class="f">Admin password (song titles)</label><input type="password" id="adminPassword" autocomplete="new-password"></div>
    </div>
    <div class="row">
      <div><label class="f">Genre</label><input type="text" id="stationGenre"></div>
      <div><label class="f">Bitrate</label>
        <select id="bitrate"><option>64</option><option>96</option><option>128</option><option>160</option><option>192</option></select></div>
    </div>
  </section>

  <section class="card">
    <h2>Public Website Logo (optional)</h2>
    <div class="hint" style="margin-top:0">Upload a custom logo directly to your public radio website without touching the VPS. Set <code>UPLOAD_TOKEN</code> in your VPS <code>.env</code> first.</div>
    <div class="row">
      <div><label class="f">Website URL</label><input type="text" id="websiteUrl" autocomplete="off" placeholder="https://radyoastigdigos.duckdns.org"></div>
      <div><label class="f">Upload token</label><input type="password" id="websiteToken" autocomplete="new-password" placeholder="Matches UPLOAD_TOKEN in .env"></div>
    </div>
    <div class="logo-upload-box">
      <div class="logo-preview"><img id="logoPrev" src="/logo.png" alt="Logo preview"></div>
      <div class="logo-controls">
        <input type="file" id="logoFile" accept="image/png,image/jpeg,image/webp">
        <div><button type="button" class="sec" id="uploadLogo">Upload Logo to Website</button></div>
      </div>
    </div>
    <div class="msg" id="logoMsg"></div>
  </section>

  <section class="card">
    <h2>Audio sources</h2>
    <div id="devs">Loading devices...</div>
    <div class="hint">Tick one source, or several to mix them (for example the mixer's Line in).</div>
    <div style="margin-top:12px"><button type="button" class="sec" id="refresh">Refresh audio devices</button></div>
  </section>

  <section class="card">
    <h2>Song titles (optional)</h2>
    <label class="f">OtsAV Logs folder or now-playing text file</label>
    <input type="text" id="nowPlayingFile" placeholder="C:\\OtsLabs\\Logs">
    <div class="hint">Point to <code>C:\OtsLabs\Logs</code> (auto-reads today's <code>*-playlog.txt</code>) or any single <code>.txt</code> file.</div>
  </section>

  <section class="card">
    <h2>Backup server (optional)</h2>
    <label class="chk"><input type="checkbox" id="bkEnabled"> <span>Also send the stream to a second Shoutcast server</span></label>
    <div class="hint">Both servers receive the same audio simultaneously (doubles upload bandwidth).</div>
    <div class="row">
      <div><label class="f">Backup host / IP address</label><input type="text" id="bkHost" autocomplete="off"></div>
      <div><label class="f">Backup source port</label><input type="number" id="bkSourcePort"></div>
    </div>
    <div class="row">
      <div><label class="f">Backup source password</label><input type="password" id="bkSourcePassword" autocomplete="new-password"></div>
      <div><label class="f">Backup admin password</label><input type="password" id="bkAdminPassword" autocomplete="new-password"></div>
    </div>
    <div class="row">
      <div><label class="f">Backup admin / listener port</label><input type="number" id="bkAdminPort"></div>
      <div></div>
    </div>
  </section>

  <section class="card">
    <h2>Silence alert &amp; Dashboard access</h2>
    <div class="row">
      <div><label class="f">Silence level (dB)</label><input type="number" id="silenceDb"></div>
      <div><label class="f">Trigger after (seconds)</label><input type="number" id="silenceSeconds"></div>
    </div>
    <div class="row">
      <div><label class="f">Dashboard port</label><input type="number" id="dashboardPort"></div>
      <div><label class="f">Who can open dashboard</label>
        <select id="dashboardHost"><option value="127.0.0.1">This PC only</option><option value="0.0.0.0">Other computers / phones on Wi-Fi (needs password)</option></select></div>
    </div>
    <div class="row">
      <div><label class="f">Dashboard password (login name: admin)</label><input type="password" id="dashboardPassword" autocomplete="new-password"></div>
      <div><label class="f">&nbsp;</label><label class="chk"><input type="checkbox" id="clearDash"> <span>Remove dashboard password</span></label></div>
    </div>
  </section>

  <div class="save-bar">
    <div class="hint" id="where" style="margin:0"></div>
    <button type="button" id="save">Save settings</button>
  </div>
  <div class="msg" id="msg"></div>
</form>`;

const SETTINGS_SCRIPT = `
var cfg=null, devs=[], pendingLogoB64="";
function $(id){return document.getElementById(id);}
function showMsg(id,t,bad){var m=$(id);m.style.display="block";m.style.background=bad?"var(--bad)":"var(--ok)";m.style.color="#fff";m.textContent=t;}
function msg(t,bad){showMsg("msg",t,bad);}
function selectedDevs(){return Array.prototype.map.call(document.querySelectorAll("#devs input:checked"),function(i){return i.value;});}
function renderDevices(selected){
  var box=$("devs"); box.textContent="";
  var all=devs.slice();
  selected.forEach(function(s){if(all.indexOf(s)<0)all.push(s);});
  if(!all.length){box.textContent="No audio devices found.";return;}
  all.forEach(function(name){
    var lab=document.createElement("label"); lab.className="chk";
    var cb=document.createElement("input"); cb.type="checkbox"; cb.value=name; cb.checked=selected.indexOf(name)>=0;
    var sp=document.createElement("span"); sp.textContent=name+(devs.indexOf(name)<0?" (not found right now)":"");
    lab.appendChild(cb); lab.appendChild(sp); box.appendChild(lab);
  });
}
async function loadDevices(){
  var keep=selectedDevs();
  try{
    var r=await fetch("/api/devices"); var d=await r.json();
    devs=d.devices||[];
    if(d.error)msg(d.error,true);
  }catch(e){msg("Could not list audio devices.",true);}
  renderDevices(keep.length?keep:(cfg?cfg.dshowDevices:[]));
}
async function load(){
  var r=await fetch("/api/config"); cfg=await r.json();
  $("host").value=cfg.host; $("stationName").value=cfg.stationName; $("stationGenre").value=cfg.stationGenre;
  $("sourcePort").value=cfg.sourcePort; $("adminPort").value=cfg.adminPort;
  $("bitrate").value=String(cfg.bitrate);
  $("bkEnabled").checked=cfg.backup.enabled; $("bkHost").value=cfg.backup.host;
  $("bkSourcePort").value=cfg.backup.sourcePort; $("bkAdminPort").value=cfg.backup.adminPort;
  $("nowPlayingFile").value=cfg.nowPlayingFile;
  $("websiteUrl").value=cfg.websiteUrl||"";
  $("silenceDb").value=cfg.silenceDb; $("silenceSeconds").value=cfg.silenceSeconds;
  $("dashboardPort").value=cfg.dashboardPort; $("dashboardHost").value=cfg.dashboardHost;
  var ph="(unchanged)";
  if(cfg.sourcePasswordSet)$("sourcePassword").placeholder=ph;
  if(cfg.adminPasswordSet)$("adminPassword").placeholder=ph;
  if(cfg.backup.sourcePasswordSet)$("bkSourcePassword").placeholder=ph;
  if(cfg.backup.adminPasswordSet)$("bkAdminPassword").placeholder=ph;
  if(cfg.dashboardPasswordSet)$("dashboardPassword").placeholder=ph;
  if(cfg.websiteTokenSet)$("websiteToken").placeholder=ph;
  $("where").textContent="Config: "+cfg.configPath;
  await loadDevices();
}
$("logoFile").addEventListener("change",function(){
  var f=$("logoFile").files&&$("logoFile").files[0];
  pendingLogoB64="";
  if(!f)return;
  if(f.size>2*1024*1024){showMsg("logoMsg","Image is larger than 2 MB.",true);return;}
  var fr=new FileReader();
  fr.onload=function(){
    var res=String(fr.result||"");
    $("logoPrev").src=res;
    pendingLogoB64=res.indexOf(",")>=0?res.split(",")[1]:"";
  };
  fr.readAsDataURL(f);
});
$("uploadLogo").onclick=async function(){
  if(!pendingLogoB64){showMsg("logoMsg","Choose a PNG, JPG, or WebP image first.",true);return;}
  var url=$("websiteUrl").value.trim();
  if(!url){showMsg("logoMsg","Enter your Website URL first (e.g. https://radyoastigdigos.duckdns.org).",true);return;}
  showMsg("logoMsg","Uploading logo...",false);
  try{
    var r=await fetch("/api/upload-logo",{
      method:"POST",
      headers:{"Content-Type":"application/json","X-Requested-With":"otsav"},
      body:JSON.stringify({websiteUrl:url,websiteToken:$("websiteToken").value,imageBase64:pendingLogoB64})
    });
    var d=await r.json();
    if(d.ok)showMsg("logoMsg","Logo updated on website! Refresh your website to see it.",false);
    else showMsg("logoMsg",d.error||"Logo upload failed.",true);
  }catch(e){showMsg("logoMsg","Could not reach the streamer.",true);}
};
async function save(){
  var body={
    host:$("host").value, sourcePort:Number($("sourcePort").value), adminPort:Number($("adminPort").value),
    sourcePassword:$("sourcePassword").value, adminPassword:$("adminPassword").value,
    backup:{
      enabled:$("bkEnabled").checked, host:$("bkHost").value,
      sourcePort:Number($("bkSourcePort").value), adminPort:Number($("bkAdminPort").value),
      sourcePassword:$("bkSourcePassword").value, adminPassword:$("bkAdminPassword").value
    },
    dshowDevices:selectedDevs(), bitrate:Number($("bitrate").value),
    stationName:$("stationName").value, stationGenre:$("stationGenre").value,
    nowPlayingFile:$("nowPlayingFile").value,
    websiteUrl:$("websiteUrl").value, websiteToken:$("websiteToken").value,
    dashboardPort:Number($("dashboardPort").value), dashboardHost:$("dashboardHost").value,
    dashboardPassword:$("dashboardPassword").value, clearDashboardPassword:$("clearDash").checked,
    silenceDb:Number($("silenceDb").value), silenceSeconds:Number($("silenceSeconds").value)
  };
  try{
    var r=await fetch("/api/config",{method:"POST",headers:{"Content-Type":"application/json","X-Requested-With":"otsav"},body:JSON.stringify(body)});
    var d=await r.json();
    if(d.ok){
      msg(d.message,false);
      ["sourcePassword","adminPassword","bkSourcePassword","bkAdminPassword","dashboardPassword","websiteToken"].forEach(function(i){$(i).value="";});
      $("clearDash").checked=false;
      if(d.dashboardMoved){setTimeout(function(){location.href=d.dashboardUrl+"settings";},1500);}
      else setTimeout(load,600);
    } else msg(d.error||"Could not save.",true);
  }catch(e){msg("Could not reach the streamer. If you changed the dashboard port, open the new address.",true);}
}
$("save").onclick=save; $("refresh").onclick=loadDevices;
load();
`;

const STATUS_PAGE = page("Stream status", "status", STATUS_BODY, STATUS_SCRIPT);
const SETTINGS_PAGE = page("Settings", "settings", SETTINGS_BODY, SETTINGS_SCRIPT);

// ---------- DASHBOARD SERVER ----------
const isLoopback = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "::1";
let boundHost = "127.0.0.1";
let lastGood: { host: string; port: number } | null = null;

function authorized(req: http.IncomingMessage): boolean {
  if (!CONFIG.dashboardPassword) return true;
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Basic ")) return false;
  const given = Buffer.from(h.slice(6), "base64");
  const expected = Buffer.from("admin:" + CONFIG.dashboardPassword);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// When only reachable from this PC, accept only localhost Host headers (blocks DNS rebinding)
function hostAllowed(req: http.IncomingMessage): boolean {
  if (!isLoopback(boundHost)) return true;
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function readBody(req: http.IncomingMessage, limit = 32 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function sendJson(res: http.ServerResponse, code: number, obj: unknown) {
  res.writeHead(code, { "Content-Type": "application/json", ...SEC_HEADERS });
  res.end(JSON.stringify(obj));
}
function sendHtml(res: http.ServerResponse, html: string) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    ...SEC_HEADERS,
  });
  res.end(html);
}

const dashboard = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!authorized(req)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="OtsAV Streamer"' });
      res.end("Login required");
      return;
    }
    const url = (req.url ?? "/").split("?")[0];

    if (req.method === "GET") {
      if (url === "/" || url === "/index.html") return sendHtml(res, STATUS_PAGE);
      if (url === "/settings") return sendHtml(res, SETTINGS_PAGE);
      if (url === "/logo.png" || url === "/favicon.ico") {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": LOGO_PNG.length,
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(LOGO_PNG);
        return;
      }
      if (url === "/api/status") return sendJson(res, 200, snapshot());
      if (url === "/api/logs") return sendJson(res, 200, { lines: logBuf });
      if (url === "/api/config") return sendJson(res, 200, publicConfig());
      if (url === "/api/devices") {
        try {
          return sendJson(res, 200, { devices: await listAudioDevices() });
        } catch (e) {
          return sendJson(res, 200, {
            devices: [],
            error: "Could not run FFmpeg (" + (e as Error).message + "). Install FFmpeg or set its path.",
          });
        }
      }
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    if (req.method === "POST" && url === "/api/config") {
      // custom header + JSON type cannot be sent by other websites without a CORS preflight
      const ct = String(req.headers["content-type"] ?? "");
      if (req.headers["x-requested-with"] !== "otsav" || !ct.startsWith("application/json")) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      let next: Config;
      try {
        next = buildNextConfig(JSON.parse(await readBody(req)));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: (e as Error).message });
      }
      const dashboardMoved =
        next.dashboardPort !== CONFIG.dashboardPort || next.dashboardHost !== CONFIG.dashboardHost;
      try {
        applyConfig(next);
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: "Could not save: " + (e as Error).message });
      }
      return sendJson(res, 200, {
        ok: true,
        message: isConfigured()
          ? "Saved. Servers whose settings changed reconnect in a moment."
          : "Saved, but the streamer still needs a host, source password and at least one audio source.",
        dashboardMoved,
        dashboardUrl: `http://127.0.0.1:${next.dashboardPort}/`,
      });
    }

    if (req.method === "POST" && url === "/api/upload-logo") {
      const ct = String(req.headers["content-type"] ?? "");
      if (req.headers["x-requested-with"] !== "otsav" || !ct.startsWith("application/json")) {
        return sendJson(res, 403, { ok: false, error: "Forbidden" });
      }
      let payload: any;
      try {
        payload = JSON.parse(await readBody(req, 3 * 1024 * 1024));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: (e as Error).message });
      }
      const baseUrl = String(payload.websiteUrl || CONFIG.websiteUrl || "").trim().replace(/\/+$/, "");
      const token = String(payload.websiteToken || CONFIG.websiteToken || "").trim();
      const b64 = String(payload.imageBase64 || "");
      if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
        return sendJson(res, 400, { ok: false, error: "Website URL must start with http:// or https://" });
      }
      if (!token) {
        return sendJson(res, 400, { ok: false, error: "Upload token is required (matches UPLOAD_TOKEN in VPS .env)" });
      }
      const imgBuf = Buffer.from(b64, "base64");
      if (!imgBuf.length || imgBuf.length > 2 * 1024 * 1024) {
        return sendJson(res, 400, { ok: false, error: "Image must be between 1 byte and 2 MB" });
      }
      try {
        const resp = await fetch(baseUrl + "/api/logo", {
          method: "POST",
          headers: { "X-Upload-Token": token, "Content-Type": "application/octet-stream" },
          body: imgBuf,
          signal: AbortSignal.timeout(15000),
        });
        const data: any = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          return sendJson(res, resp.status || 502, {
            ok: false,
            error: data.error || `Website returned HTTP ${resp.status}`,
          });
        }
        log("Uploaded new website logo to", baseUrl);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: "Upload failed: " + (e as Error).message });
      }
    }

    res.writeHead(405);
    res.end("Method not allowed");
  } catch (e) {
    log("Dashboard request failed:", (e as Error).message);
    if (!res.headersSent) res.writeHead(500);
    res.end("Error");
  }
});

dashboard.on("error", (e: NodeJS.ErrnoException) => {
  log("Dashboard error:", e.message);
  if (e.code === "EADDRINUSE") {
    if (!lastGood) {
      log("Port " + CONFIG.dashboardPort + " is in use. Another copy of the streamer is probably running. Exiting.");
      process.exit(1);
    }
    log("That dashboard port is busy; going back to the previous one.");
    CONFIG.dashboardHost = lastGood.host;
    CONFIG.dashboardPort = lastGood.port;
    try { saveConfig(); } catch { /* ignore */ }
    startDashboard();
  }
});

function startDashboard() {
  boundHost = CONFIG.dashboardHost;
  if (!isLoopback(boundHost) && !CONFIG.dashboardPassword) {
    log("Dashboard limited to this PC: set a dashboard password to allow other computers.");
    boundHost = "127.0.0.1";
  }
  dashboard.listen(CONFIG.dashboardPort, boundHost, () => {
    lastGood = { host: CONFIG.dashboardHost, port: CONFIG.dashboardPort };
    log(`Dashboard: http://127.0.0.1:${CONFIG.dashboardPort}/`);
  });
}

function restartDashboard() {
  dashboard.close(() => startDashboard());
  dashboard.closeAllConnections();
}

// ---------- SHUTDOWN ----------
function shutdown() {
  stopping = true;
  stopFfmpeg();
  for (const t of targets) {
    if (t.timer) clearTimeout(t.timer);
    t.sock?.destroy();
  }
  dashboard.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (!LIST_MODE) {
  startDashboard();
  ensureFfmpeg();
  targets.forEach(connectTarget);
}
