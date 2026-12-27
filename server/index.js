// zcode-web server — zero-dependency Node 24 HTTP server.
// Serves the static UI from ./public and a small JSON + SSE API that drives
// the ZCode CLI headless (see server/zcode.js).

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { JobManager, cliStatus, cliRuntimeStatus, config, uploadsDir, retryTargetDirectory } from "./zcode.js";
import { readSettings, writeSettings, regenerateAgentProviderConfig } from "./settings.mjs";
import { resolveBuiltinProviderPath } from "./agent-host.mjs";
import { ContentSearchIndex, renameSession } from "./sessions.js";
import { SessionStore } from "./sessions.js";
import { githubCapability, fetchIssue, fetchComments, validOwner, validRepo } from "./github.js";
import { ShellManager, shellCapability } from "./shell.js";
import { defaultReasoningLevel, isSolModel } from "./reasoning-default.mjs";
import { canonicalPermissionMode, modeFields, parseModeFields } from "./permission-mode.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
// ZWUI-003: modern UI (built Vite app) is the default surface; the legacy
// vanilla UI remains as an explicit rollback (ZCODE_UI=legacy).
const UI_MODE = (process.env.ZCODE_UI || "modern").trim(); // modern | legacy
const WEB_DIST = join(ROOT, "web", "dist");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const TOKEN = (process.env.ZCODE_WEB_TOKEN || "").trim();
const WORKSPACE_ROOT = resolve(process.env.ZCODE_WORKSPACE_ROOT || join(homedir(), "Workspace"));
// Additional browsable roots (colon-separated), e.g. the desktop app's own
// workspace dir in host-share mode. The workspace root is always allowed.
const ALLOWED_ROOTS = [
  ...new Set(
    [WORKSPACE_ROOT, ...(process.env.ZCODE_ALLOWED_ROOTS || "").split(":")]
      .map((r) => r && r.trim() && resolve(r))
      .filter(Boolean)
  ),
];

const jobs = new JobManager();
// ZWUI-105: per-project interactive shells (user PTY, not agent evidence)
const shells = new ShellManager({ auditDir: join(config.zcodeHome, "web") });
const store = new SessionStore(cliStatus().dbPath);
// prompt attachments per message — enforced here and advertised to the
// composer so over-limit files are rejected at pick time, not at send
const MAX_ATTACHMENTS = 5;
// sidecar FTS index for message-content search — our own file, the CLI's
// session DB is never written
const contentIndex = new ContentSearchIndex(
  join(config.zcodeHome, "web", "search-index.sqlite"),
  cliStatus().dbPath,
);
const TERMINAL_STATUS = new Set(["succeeded", "failed", "cancelled", "timeout"]);

// THE one session-activity resolver (detail, list, and recent all use it —
// a session must not read idle in detail while its sidebar row pulses).
// The store's heuristic reads the newest message's time.completed: a turn
// cancelled/failed mid-stream leaves that null and looks busy until the
// recency window expires. The job registry's terminal verdict overrides it
// when the run finished at/after the newest message started. Known limit:
// the timestamp comparison cannot prove message OWNERSHIP — a different
// writer starting a turn just before this run finished could be suppressed;
// fixing that needs turn identity in the protocol, not timestamps.
function sessionRunState(sessionId, storeRunInfo) {
  if (!storeRunInfo.active) return storeRunInfo;
  const lastJob = jobs.lastJobForSession(sessionId);
  if (lastJob && TERMINAL_STATUS.has(lastJob.status) && lastJob.finishedAt && (storeRunInfo.startedAt ?? 0) <= lastJob.finishedAt) {
    return { active: false, startedAt: null };
  }
  return storeRunInfo;
}

// Short-lived tickets let EventSource connect without putting the long-lived
// bearer token in the URL (which leaks into proxy logs / history). A ticket
// is bound to one job and expires with it.
const sseTickets = new Map(); // ticket -> { jobId, exp }
function issueSseTicket(jobId) {
  for (const [t, v] of sseTickets) if (v.exp < Date.now()) sseTickets.delete(t);
  const ticket = randomBytes(24).toString("hex");
  sseTickets.set(ticket, { jobId, exp: Date.now() + config.jobTimeoutMs + 60_000 });
  return ticket;
}
// ZWUI-061: a ticket is a short-lived connection credential, not a session
// token — it is consumed on first successful use. A replayed ticket gets the
// explicit ticket-expired marker (not a bare 401) so a reconnecting client
// rotates cleanly instead of retrying a dead credential.
function consumeSseTicket(ticket, jobId) {
  const key = String(ticket || "");
  const v = sseTickets.get(key);
  if (v && v.jobId === jobId && v.exp > Date.now()) {
    sseTickets.delete(key);
    return true;
  }
  return false;
}

mkdirSync(WORKSPACE_ROOT, { recursive: true });

// ---------- helpers ----------

// ZWUI-060: lexical checks cannot see symlinks — a path that resolves inside
// a root on paper may point anywhere on disk. Policy: resolve the REAL path
// of the deepest existing ancestor, rejoin the not-yet-existing remainder,
// and require containment against the equally-realified roots. Symlinked
// directories (or files) that escape a root are rejected even when their
// lexical spelling is inside.
function realpathOf(p) {
  let abs = resolve(String(p));
  const trail = [];
  for (;;) {
    try {
      return join(realpathSync(abs), ...trail.reverse());
    } catch (err) {
      if (err.code !== "ENOENT") return abs; // EACCES etc: lexical fallback
      const parent = dirname(abs);
      if (parent === abs) return abs; // reached the filesystem root
      trail.push(basename(abs));
      abs = parent;
    }
  }
}

function insideRoot(abs, root) {
  return abs === root || abs.startsWith(root + sep);
}

// Roots are realpathified once at startup (e.g. macOS /tmp → /private/tmp)
// so every containment check compares real path to real root.
const REAL_ROOTS = ALLOWED_ROOTS.map(realpathOf);
const insideAllowedRoots = (abs) => REAL_ROOTS.some((root) => insideRoot(abs, root));

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

// ZWUI-061: the promise settles exactly once — an oversize body no longer
// leaves the promise pending when 'end' arrives after the 413 rejection, and
// listeners are removed once settled so aborted requests cannot resolve a
// promise nobody awaits anymore.
function readBody(req, limit = 512 * 1024) {
  return new Promise((resolveBody, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      if (err) reject(err);
      else resolveBody(value);
    };
    const onData = (c) => {
      size += c.length;
      if (size > limit) {
        // drain so the 413 response can still be written; Node closes the
        // connection after the response ends
        req.resume();
        finish(Object.assign(new Error("body too large"), { status: 413 }));
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks).toString("utf8"));
    const onError = (err) => finish(err);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function isAuthorized(req) {
  if (!TOKEN) return true;
  const header = req.headers.authorization || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(bearer);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ZWUI-105 / Dot round2 P1: the project shell is a full user shell, so it
// is FAIL-CLOSED — unlike the rest of the API it never inherits the
// "no token configured = authorized" local-dev posture. Without a
// configured ZCODE_WEB_TOKEN there is no shell at all (the server bind
// defaults to a network-facing address, so an unconfigured install must
// not expose host authority); with one, every shell operation and stream
// requires it (stream tickets are only issued to authorized callers).
function shellAuthOk(req) {
  return Boolean(TOKEN) && isAuthorized(req);
}
function shellCapabilityView() {
  const cap = shellCapability();
  return { ...cap, available: cap.available && Boolean(TOKEN), authRequired: true };
}

// Resolve and validate a project directory: must be an absolute path inside
// one of the allowed roots, or a relative name resolved under the primary
// workspace root. ZWUI-060: the containment verdict uses the REAL path, so a
// symlink that leaves the roots is rejected even though its spelling is inside.
function safeCwd(input) {
  if (!input || !String(input).trim()) return WORKSPACE_ROOT;
  const dir = resolve(String(input));
  if (ALLOWED_ROOTS.some((root) => dir === root || dir.startsWith(root + sep))) {
    if (!insideAllowedRoots(realpathOf(dir))) {
      throw Object.assign(new Error("cwd must be inside an allowed root: " + ALLOWED_ROOTS.join(", ")), { status: 400 });
    }
    return dir;
  }
  const rel = resolve(WORKSPACE_ROOT, "." + sep + dir.replace(/^\/+/, ""));
  if (ALLOWED_ROOTS.some((root) => rel === root || rel.startsWith(root + sep))) {
    if (!insideAllowedRoots(realpathOf(rel))) {
      throw Object.assign(new Error("cwd must be inside an allowed root: " + ALLOWED_ROOTS.join(", ")), { status: 400 });
    }
    return rel;
  }
  throw Object.assign(new Error("cwd must be inside an allowed root: " + ALLOWED_ROOTS.join(", ")), { status: 400 });
}


// ZWUI-105: shell cwd is stricter than chat cwd — an absolute, existing
// directory inside an allowed root (realpath-checked). The chat safeCwd
// relative-name fallback must never reinterpret "/etc" as a project name
// for a real shell.
function safeShellCwd(input) {
  const raw = String(input || "").trim();
  if (!raw.startsWith("/")) throw Object.assign(new Error("cwd must be an absolute project path"), { status: 400 });
  const dir = resolve(raw);
  if (!insideAllowedRoots(realpathOf(dir))) {
    throw Object.assign(new Error("cwd must be inside an allowed root: " + ALLOWED_ROOTS.join(", ")), { status: 400 });
  }
  let st;
  try { st = statSync(dir); } catch { throw Object.assign(new Error("cwd does not exist"), { status: 400 }); }
  if (!st.isDirectory()) throw Object.assign(new Error("cwd is not a directory"), { status: 400 });
  return dir;
}

function gitApiCwd(input) {
  if (input?.includes("\0")) throw Object.assign(new Error("cwd must not contain NUL"), { status: 400 });
  return safeCwd(input);
}

function readOnlyGit(cwd, args, allowedExit = 0) {
  return new Promise((resolveGit, rejectGit) => {
    execFile("git", ["--literal-pathspecs", "--no-optional-locks", ...args], {
      cwd, maxBuffer: 4 * 1024 * 1024, timeout: 5000, killSignal: "SIGKILL",
    }, (err, stdout, stderr) => {
      if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return rejectGit(Object.assign(new Error("Git output exceeds 4 MiB"), { status: 413 }));
      }
      if (err && err.code !== allowedExit) {
        return rejectGit(Object.assign(new Error(err.killed ? "Git command timed out" : stderr.trim() || err.message), { status: 422 }));
      }
      resolveGit({ stdout, stderr, code: err?.code ?? 0 });
    });
  });
}

const escapesDirectory = (rel) => isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
const isGitMetadata = (rel) => rel.split(sep).includes(".git");

function checkDiffParent(cwd, abs) {
  // Check the real parent, not the final component: symlinks themselves
  // are diffable. A tracked deletion may have missing parent directories.
  for (let dir = dirname(abs); ; dir = dirname(dir)) {
    let realDir;
    try { realDir = realpathSync(dir); }
    catch (err) {
      if (dir !== cwd && err.code === "ENOTDIR") continue;
      if (dir !== cwd && err.code === "ENOENT" && !lstatSync(dir, { throwIfNoEntry: false })) continue;
      throw Object.assign(new Error("cannot resolve the diff directory"), { status: 400 });
    }
    const rel = relative(cwd, realDir);
    if (escapesDirectory(rel) || isGitMetadata(rel)) {
      throw Object.assign(new Error("diff directory is outside the project or inside Git metadata"), { status: 400 });
    }
    return;
  }
}

function untrackedLinkPatch(rel, abs) {
  // --no-index can follow a symlink *to a directory* when it pairs the
  // operands (looking for <link>/null). Diff only the link text ourselves.
  const quote = (p) => '"' + Array.from(Buffer.from(p), (b) =>
    b < 32 || b > 126 || b === 34 || b === 92 ? "\\" + b.toString(8).padStart(3, "0") : String.fromCharCode(b)
  ).join("") + '"';
  const from = quote(`a/${rel}`), to = quote(`b/${rel}`);
  const heading = `diff --git ${from} ${to}\nnew file mode 120000\n`;
  const bytes = readlinkSync(abs, { encoding: "buffer" });
  const target = bytes.toString("utf8");
  if (!Buffer.from(target).equals(bytes)) return heading + `Binary files /dev/null and ${to} differ\n`;
  const newline = target.endsWith("\n");
  const lines = (newline ? target.slice(0, -1) : target).split("\n");
  return heading + `--- /dev/null\n+++ ${to}\n@@ -0,0 +1,${lines.length} @@\n`
    + lines.map((line) => `+${line}\n`).join("") + (newline ? "" : "\\ No newline at end of file\n");
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv",
  ".log": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

// ZWUI-088: which UI surface is on the wire. Resolved per call, never cached
// at boot — serveStatic re-checks the build on every request, so a verdict
// frozen at startup would stop describing the wire as soon as web/dist
// appears or disappears (the server picks that up without a restart).
function uiStatus() {
  const buildPresent = existsSync(join(WEB_DIST, "index.html"));
  const serving = UI_MODE === "modern" && buildPresent ? "modern" : "legacy";
  let warning = null;
  if (UI_MODE !== "modern" && UI_MODE !== "legacy") {
    warning = `unknown ZCODE_UI "${UI_MODE}" — serving the legacy UI (expected "modern" or "legacy")`;
  } else if (UI_MODE === "modern" && !buildPresent) {
    warning = `web/dist not found at ${WEB_DIST} — serving the LEGACY UI instead of the modern one. `
      + `Build it: npm --prefix web run build (picked up on the next request; no restart needed)`;
  }
  return { requested: UI_MODE, serving, buildPresent, warning };
}

function serveStatic(res, pathname) {
  const serveFile = (file, cache = "no-store") => {
    res.writeHead(200, {
      "content-type": MIME[extname(file)] || "application/octet-stream",
      // no-store: UI updates must be picked up on a normal refresh
      "cache-control": cache,
    });
    res.end(readFileSync(file));
  };

  if (uiStatus().serving === "modern") {
    // hashed Vite assets are content-addressed → immutable caching
    const assetsDir = join(WEB_DIST, "assets");
    if (pathname.startsWith("/assets/")) {
      const asset = normalize(join(assetsDir, pathname.slice("/assets/".length)));
      if (asset.startsWith(assetsDir + sep) && existsSync(asset)) {
        return serveFile(asset, "public, max-age=31536000, immutable");
      }
      return sendJson(res, 404, { error: "not found" });
    }
    // public/ files copied verbatim by Vite (fonts, icons) — served with a
    // name-spaced denylist so nothing under WEB_DIST but outside public
    // intent can be requested
    if (pathname.startsWith("/fonts/")) {
      const font = normalize(join(WEB_DIST, "fonts", pathname.slice("/fonts/".length)));
      if (font.startsWith(join(WEB_DIST, "fonts") + sep) && existsSync(font)) {
        return serveFile(font, "public, max-age=86400");
      }
      return sendJson(res, 404, { error: "not found" });
    }
    for (const rel of ["/vite.svg", "/favicon.ico"]) {
      if (pathname === rel && existsSync(join(WEB_DIST, rel.slice(1)))) {
        return serveFile(join(WEB_DIST, rel.slice(1)), "public, max-age=3600");
      }
    }
    // SPA fallback: every app route serves index.html (route identity is
    // client-side; deep links like /w/x/s/sess_y must survive refresh)
    return serveFile(join(WEB_DIST, "index.html"));
  }

  // legacy vanilla UI (rollback surface)
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = normalize(join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + sep) && file !== join(PUBLIC_DIR, "index.html")) {
    return sendJson(res, 404, { error: "not found" });
  }
  if (!existsSync(file) || extname(file) === "") {
    return sendJson(res, 404, { error: "not found" });
  }
  serveFile(file);
}

// Parse a git remote URL into a GitHub identity: https or scp-style,
// github.com or an enterprise host. Returns null when it is not one.
function parseGitRemote(url) {
  try {
    let host = null;
    let path = url;
    if (url.startsWith("http://") || url.startsWith("https://")) {
      const u = new URL(url);
      host = u.host;
      path = u.pathname;
    } else if (/^[^@]+@[^:]+:.+/.test(url)) {
      const at = url.indexOf("@");
      const colon = url.indexOf(":", at);
      host = url.slice(at + 1, colon);
      path = url.slice(colon + 1);
    } else {
      return null;
    }
    const segs = path.replace(/^\/+/, "").replace(/\.git\/?$/, "").split("/").filter(Boolean);
    if (segs.length < 2) return null;
    const [owner, repo] = segs.slice(-2);
    if (!validOwner(owner) || !validRepo(repo)) return null;
    return { host, owner, repo };
  } catch {
    return null;
  }
}

function providerConfigured() {  try {
    const cfg = JSON.parse(readFileSync(cliStatus().configPath, "utf8"));
    return Boolean(cfg?.model?.main || typeof cfg?.model === "string");
  } catch {
    return false;
  }
}

// Reasoning levels per model, derived the way the CLI registry does it:
// builtin zcode-builtin.json modelMatch rules (later rules layer over
// earlier; exact provider/model rules override patterns), with the legacy
// config's per-model reasoning.variants as the final personal override.
// Cached on the builtin file's mtime.
const reasoningCache = { mtime: 0, rules: null };
function builtinReasoningRules() {
  const path = resolveBuiltinProviderPath(config.cliEntry);
  if (!path) return [];
  try {
    const mtime = statSync(path).mtimeMs;
    if (reasoningCache.rules && reasoningCache.mtime === mtime) return reasoningCache.rules;
    const doc = JSON.parse(readFileSync(path, "utf8"));
    const rules = doc?.config?.modelConfigRules || {};
    const parsed = [];
    // order mirrors the registry's rule array: modelRules first, exact
    // builtin provider rules last (they win)
    for (const r of rules.modelRules || []) {
      if (r?.modelMatch) parsed.push({ match: r.modelMatch, values: r.config?.optionSpecs?.reasoningLevel?.values });
    }
    for (const r of rules.builtinProviderModelRules || []) {
      if (r?.providerId && r?.modelId) parsed.push({ provider: r.providerId, model: r.modelId, values: r.config?.optionSpecs?.reasoningLevel?.values });
    }
    reasoningCache.mtime = mtime;
    reasoningCache.rules = parsed;
    return parsed;
  } catch {
    return [];
  }
}

function deriveReasoningLevels(providerId, modelId, legacyModelCfg) {
  let levels = null;
  for (const rule of builtinReasoningRules()) {
    // the registry matches model ids CASE-INSENSITIVELY (matchesRule with
    // ignoreCase=true) — "GLM-5.3" must hit the lowercase glm-5.3 rules
    const matches = rule.provider
      ? rule.provider === providerId && rule.model === modelId
      : (() => { try { return new RegExp(`^(?:${rule.match})$`, "i").test(modelId); } catch { return false; } })();
    if (matches && Array.isArray(rule.values) && rule.values.length) levels = rule.values;
  }
  const variants = legacyModelCfg?.reasoning?.variants;
  if (Array.isArray(variants) && variants.length) levels = variants.map(String);
  // Desktop parity (Rizky 2026-12-19): GPT/Gemini/Grok expose effort levels,
  // not just disabled/enabled.
  if ((!levels || levels.join() === "disabled,enabled") && /(gpt|gemini|grok|o[0-9])/i.test(modelId)) {
    levels = ["low", "medium", "high", "xhigh", "max"];
  }
  return levels && levels.length ? levels : null;
}

// Enumerate provider/model pairs from the CLI's user config, for the UI
// selector. Internal entries carry the provider apiKey (server-side only —
// never send to the client). Returns [] when unconfigured.
function listModels({ withKeys = false } = {}) {
  // Desktop parity (ZWUI-097): list from the desktop app's
  // v2/provider_config.json when present — same providers, order, names,
  // models and reasoning levels as desktop. Legacy cli/config.json is the
  // fallback only.
  try {
    const desktopPath = join(config.zcodeHome, "v2", "provider_config.json");
    if (existsSync(desktopPath)) {
      const doc = JSON.parse(readFileSync(desktopPath, "utf8"));
      const cfg = doc?.config || {};
      const rules = cfg.providerConfigRules?.providerRules || [];
      const order = Array.isArray(cfg.providerOrder) ? cfg.providerOrder : [];
      const sorted = [...rules].sort((a, b) => {
        const ia = order.indexOf(a.providerId); const ib = order.indexOf(b.providerId);
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
      });
      const modelRules = cfg.modelConfigRules?.providerModelRules || [];
      const levelsFor = (pid, mid) => {
        const r = modelRules.find((x) => x.providerId === pid && x.modelId === mid);
        const values = r?.config?.optionSpecs?.reasoningLevel?.values;
        return Array.isArray(values) && values.length ? values.map(String) : deriveReasoningLevels(pid, mid, null);
      };
      const def = cfg.defaultModelSelection;
      const main = def?.providerId && def?.modelId ? `${def.providerId}/${def.modelId}` : null;
      const out = [];
      for (const rule of sorted) {
        const pid = rule.providerId; if (!pid) continue;
        const c = rule.config || {};
        const ids = [...new Set([...(c.personalModelIds || []), ...(c.modelOrder || [])])];
        for (const modelId of ids) {
          const ref = `${pid}/${modelId}`;
          const levels = levelsFor(pid, modelId);
          out.push({
            ref, provider: pid, providerName: rule.providerName || (pid === "account:zai-individual-coding-plan" ? "Z.ai Coding Plan" : pid),
            model: modelId, displayName: modelId, isDefault: ref === main,
            ...(levels ? { reasoningLevels: levels, defaultReasoningLevel: defaultReasoningLevel(modelId, levels) } : {}),
            ...(withKeys ? { apiKey: c.access?.apiKey || null, baseURL: c.api?.baseUrl || null } : {}),
          });
        }
      }
      if (out.length) return out;
    }
  } catch { /* fall through to legacy */ }
  try {
    const cfg = JSON.parse(readFileSync(cliStatus().configPath, "utf8"));
    const providers = cfg.provider || {};
    const main = cfg.model?.main || (typeof cfg.model === "string" ? cfg.model : null);
    const out = [];
    for (const [id, p] of Object.entries(providers)) {
      const models = p?.models || {};
      for (const modelId of Object.keys(models)) {
        const ref = `${id}/${modelId}`;
        const modelConfig = models[modelId];
        const displayName = typeof modelConfig === "object" && modelConfig?.name
          ? String(modelConfig.name)
          : modelId;
        const levels = deriveReasoningLevels(id, modelId, modelConfig);
        out.push({
          ref,
          provider: id,
          providerName: p.name || id,
          model: modelId,
          displayName,
          isDefault: ref === main,
          ...(levels ? { reasoningLevels: levels, defaultReasoningLevel: defaultReasoningLevel(modelId, levels) } : {}),
          ...(withKeys
            ? { apiKey: p.options?.apiKey || null, baseURL: p.options?.baseURL || null }
            : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}


// Skills come from the CLI's own registry (user dirs + plugins). First
// occurrence wins on duplicate names — the CLI lists user scopes before
// plugin caches, so the user's own skill shadows same-named plugin ones.
const skillsCache = { at: 0, value: null };
function listSkills() {
  return new Promise((resolve) => {
    const cli = cliStatus();
    if (!cli.present) return resolve([]);
    const proc = spawn(config.cliNode, [cli.entry, "skills", "list", "--json"], {
      timeout: 10_000,
    });
    let out = "";
    proc.stdout.on("data", (c) => { out += c; });
    proc.on("error", () => resolve(skillsCache.value || []));
    proc.on("close", (code) => {
      if (code !== 0) return resolve(skillsCache.value || []);
      try {
        const parsed = JSON.parse(out);
        const seen = new Set();
        const skills = [];
        for (const s of parsed.skills || []) {
          if (seen.has(s.name)) continue;
          seen.add(s.name);
          skills.push({
            name: String(s.name || ""),
            description: String(s.description || "").slice(0, 500),
            scope: String(s.scope || ""),
          });
        }
        resolve(skills);
      } catch {
        resolve(skillsCache.value || []);
      }
    });
  });
}

// Custom slash commands come from the CLI's own registry — .zcode/commands
// discovered for a workspace (--cwd is the run cwd, so commands are per
// project). The CLI expands them itself when a run prompt starts with "/",
// so the web only needs names + descriptions for the palette.
const commandsCache = new Map(); // cwd → { at, value }
function listCommands(cwd) {
  return new Promise((resolve) => {
    const cached = commandsCache.get(cwd);
    const cli = cliStatus();
    if (!cli.present || !cwd) return resolve([]);
    if (cached && Date.now() - cached.at < 60_000) return resolve(cached.value);
    const proc = spawn(config.cliNode, [cli.entry, "commands", "list", "--json"], {
      timeout: 10_000,
      cwd,
    });
    let out = "";
    proc.stdout.on("data", (c) => { out += c; });
    proc.on("error", () => resolve(cached?.value || []));
    proc.on("close", (code) => {
      if (code !== 0) return resolve(cached?.value || []);
      try {
        const parsed = JSON.parse(out);
        const seen = new Set();
        const commands = [];
        for (const c of parsed.commands || []) {
          if (seen.has(c.name)) continue;
          seen.add(c.name);
          commands.push({
            name: String(c.name || ""),
            description: String(c.description || "").slice(0, 500),
            scope: String(c.scope || ""),
          });
        }
        commandsCache.set(cwd, { at: Date.now(), value: commands });
        resolve(commands);
      } catch {
        resolve(cached?.value || []);
      }
    });
  });
}

// ---- ZWUI-035 snapshot builder (threat-model compliant) ----
const PREVIEW_BUDGET_BYTES = 8 * 1024 * 1024;
const PREVIEW_MAX_FILES = 400;
const PREVIEW_ALLOWED_EXT = new Set([".html", ".css", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".txt", ".md", ".json"]);

function previewEnabled() {
  return process.env.ZCODE_ENABLE_PREVIEW === "1" && Boolean((process.env.ZCODE_PREVIEW_ORIGIN || "").trim());
}

// ZWUI-072d: remove ACTIVE content from snapshot HTML. Regexes are defense
// in depth only — the separate preview origin (and this `sandbox` CSP) are
// the actual boundary; this pass just avoids handing active markup to it.
function stripActiveHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*>/gi, "") // unclosed script tag (malformed HTML)
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, "")
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, "") // unquoted inline handler
    .replace(/\ssrcdoc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "") // nested documents bypass nothing, but carry no value in a preview
    .replace(/(href|src|action)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "$1=$2#$2")
    .replace(/(href|src|action)\s*=\s*javascript:[^\s>]+/gi, '$1="#"');
}

function buildSnapshot(cwd) {
  const warnings = [];
  const files = [];
  let totalBytes = 0;
  const walk = (dir) => {
    if (files.length >= PREVIEW_MAX_FILES) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= PREVIEW_MAX_FILES) return;
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) { warnings.push(`skipped symlink: ${full}`); continue; }
      if (ent.isDirectory()) {
        if (!ent.name.startsWith(".")) walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      if (!PREVIEW_ALLOWED_EXT.has(ext)) continue;
      const stat = statSync(full);
      if (totalBytes + stat.size > PREVIEW_BUDGET_BYTES) {
        warnings.push("budget exceeded — snapshot truncated");
        return;
      }
      files.push({ full, rel: full.slice(cwd.length + 1), size: stat.size });
      totalBytes += stat.size;
    }
  };
  walk(cwd);
  const htmlFiles = files.filter((f) => f.rel.endsWith(".html"));
  const index = htmlFiles.find((f) => f.rel === "index.html") || htmlFiles[0];
  if (!index) {
    throw Object.assign(new Error("no HTML entry file found for snapshot"), { status: 422 });
  }
  // ZWUI-072d: the snapshot id is a hash of the CONTENT (path + exact bytes
  // of every file). The old cwd:totalBytes:fileCount id served STALE
  // snapshots after same-size edits and differed for identical content.
  const hash = crypto.createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
    hash.update(f.rel);
    hash.update("\0");
    hash.update(readFileSync(f.full));
    hash.update("\0");
  }
  const id = hash.digest("hex").slice(0, 16);
  const dir = join(uploadsDir(), "..", "previews", id);
  if (existsSync(join(dir, ".meta.json"))) {
    // identical content already snapshotted — snapshots are immutable
    return { id, fileCount: files.length, totalBytes, warnings, reused: true };
  }
  mkdirSync(dir, { recursive: true });
  for (const f of files) {
    let buf = readFileSync(f.full);
    if (f.rel.endsWith(".html")) {
      buf = Buffer.from(stripActiveHtml(buf.toString("utf8")), "utf8");
    }
    const dest = join(dir, f.rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, buf);
  }
  writeFileSync(join(dir, ".meta.json"), JSON.stringify({ cwd, builtAt: Date.now(), files: files.length, bytes: totalBytes }));
  return { id, fileCount: files.length, totalBytes, warnings };
}


// ---------- API ----------

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (route === "/api/health") {
    const cli = cliStatus();
    const runtime = cliRuntimeStatus();
    return sendJson(res, 200, {
      ok: true,
      // boot identity (test harnesses verify readiness against THIS build,
      // not whichever stale listener happens to hold the port)
      instance: process.env.ZCODE_INSTANCE_ID ?? null,
      cli: { entry: cli.entry, engine: cli.engine, present: cli.present },
      cliRuntime: { ...runtime, warning: runtime.present ? null : "ZCODE_CLI_NODE not found — job spawns will fail" },
      db: { path: cli.dbPath, present: cli.dbPresent },
      providerConfigured: providerConfigured(),
      workspaceRoot: WORKSPACE_ROOT,
      activeJobs: jobs.activeCount,
      maxJobs: config.maxJobs,
      authRequired: Boolean(TOKEN),
      // ZWUI-088: which UI surface is actually served — a default-mode server
      // with no web/dist falls back to the legacy page, and that substitution
      // must be visible to an operator, not inferred from the page they get
      ui: uiStatus(),
    });
  }

  if (route === "/api/config") {
    return sendJson(res, 200, {
      authRequired: Boolean(TOKEN),
      workspaceRoot: WORKSPACE_ROOT,
      allowedRoots: ALLOWED_ROOTS,
      modes: config.allowedModes,
      defaultMode: "plan",
      cliPresent: cliStatus().present,
      providerConfigured: providerConfigured(),
      // composer preflight limits — the client rejects over-limit attachments
      // at pick time instead of after a full base64 round trip
      maxUploadBytes: config.maxUploadBytes,
      maxAttachments: MAX_ATTACHMENTS,
      // ZWUI-105: project shell capability (python3 PTY helper on server);
      // fail-closed without a configured token (Dot round2 P1)
      shell: shellCapabilityView(),
    });
  }

  if (route === "/api/projects" && req.method === "GET") {
    const roots = ALLOWED_ROOTS.map((root) => {
      let projects = [];
      try {
        projects = readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith("."))
          .map((d) => d.name)
          .sort();
      } catch {
        // root may not exist yet
      }
      return { path: root, projects };
    });
    return sendJson(res, 200, { roots });
  }

  if (route === "/api/projects" && req.method === "POST") {
    const body = JSON.parse(await readBody(req));
    const name = String(body.name || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      return sendJson(res, 400, { error: "invalid project name" });
    }
    const rootIdx = Number.isInteger(body.rootIndex) ? body.rootIndex : 0;
    const root = ALLOWED_ROOTS[rootIdx] || WORKSPACE_ROOT;
    const dir = join(root, name);
    if (existsSync(dir)) return sendJson(res, 409, { error: "project already exists" });
    mkdirSync(dir, { recursive: true });
    return sendJson(res, 201, { name, directory: dir });
  }

  if (route === "/api/sessions" && req.method === "GET") {
    let dir = WORKSPACE_ROOT;
    try {
      dir = safeCwd(url.searchParams.get("cwd"));
    } catch {
      return sendJson(res, 400, { error: "cwd outside workspace root" });
    }
    try {
      // ZWUI-082: per-row live flag from the shared store — the sidebar's
      // working loader must reflect ANY writer (desktop/CLI/web)
      const sessions = store.list(dir).map((s) => ({ ...s, active: sessionRunState(s.id, store.runInfo(s.id)).active, queueCount: jobs.queueForSession(s.id).length }));
      return sendJson(res, 200, { cwd: dir, sessions });
    } catch (e) {
      // ZWUI-018: real DB failures are 5xx with the reason — never an empty list
      const status = e.code === "DB_MISSING" || e.code === "DB_BUSY" ? 503 : 500;
      return sendJson(res, status, { error: e.message, code: e.code });
    }
  }

  const sessionMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)$/);
  if (sessionMatch && req.method === "GET") {
    let session;
    let page;
    let runInfo = { active: false, startedAt: null };
    let workedMs = 0;
    let todos = [];
    try {
      // DB_MISSING must not preempt the job-backed branches below: a web-only
      // session whose CLI never wrote the store still deserves its run's
      // detail answer instead of a 503
      try {
        session = store.get(sessionMatch[1]);
      } catch (e) {
        if (e.code !== "DB_MISSING") throw e;
        session = undefined;
      }
      // A fresh CLI turn can announce its session before the CLI has committed
      // the session row. Keep a reload in that short window on the live job
      // instead of returning 404 and losing the run's stream identity.
      const liveJob = jobs.activeJobForSession(sessionMatch[1]);
      const lastJob = jobs.lastJobForSession(sessionMatch[1]);
      const webOnly = !session;
      if (!session && liveJob) {
        session = {
          id: sessionMatch[1],
          title: String(liveJob.text || "New chat").slice(0, 200),
          directory: liveJob.cwd,
          createdAt: liveJob.createdAt,
          updatedAt: liveJob.createdAt,
          goal: null,
        };
        page = { turns: [], total: 0, hasMore: false, tokensTotal: null, contextTokens: null };
        runInfo = { active: true, startedAt: liveJob.startedAt || liveJob.createdAt };
      } else if (!session && lastJob && TERMINAL_STATUS.has(lastJob.status)) {
        // A web-only session whose run just ended: the store never saw a row
        // (the CLI owns store writes). Answer with the run's own record so
        // the browser can settle to idle — a 404 here would leave the
        // pre-cancel runActive=true stuck on the client. The entry may be a
        // full Job OR the compact terminal record; both carry the session
        // descriptor (text/cwd/createdAt), which is all this path may use.
        // In-memory only: a server restart loses this evidence for web runs
        // and desktop runs alike — an incomplete persisted assistant row
        // then falls back to the store's recency heuristic.
        session = {
          id: sessionMatch[1],
          title: String(lastJob.text || "New chat").slice(0, 200),
          directory: lastJob.cwd,
          createdAt: lastJob.createdAt,
          updatedAt: lastJob.finishedAt ?? lastJob.createdAt,
          goal: null,
        };
        page = { turns: [], total: 0, hasMore: false, tokensTotal: null, contextTokens: null };
        runInfo = { active: false, startedAt: null };
      } else {
        if (!session) return sendJson(res, 404, { error: "session not found" });
        // ZWUI-060: containment verdict on the REAL path (symlink-aware)
        if (!insideAllowedRoots(realpathOf(session.directory))) {
          return sendJson(res, 403, { error: "session outside allowed roots" });
        }
        session.goal = store.goal(session.id);
        session.lastModel = store.lastModel(session.id);
        session.subagents = store.subagents(session.id);
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 5, 1), 400);
        const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
        page = store.transcript(session.id, { limit, offset });
        runInfo = sessionRunState(session.id, store.runInfo(session.id));
        workedMs = store.workedMs(session.id);
        todos = store.todos(session.id);
      }
      const webJob = liveJob ?? lastJob;
      // A replacement job can be indexed under the old queue owner as well.
      // Its permission mode belongs only to the session where it ran.
      const webMode = webOnly && webJob?.sessionId === session.id ? webJob.mode : null;
      Object.assign(session, modeFields(session.mode ?? canonicalPermissionMode(session.lastModel?.mode) ?? webMode ?? null));
    } catch (e) {
      const status = e.code === "DB_MISSING" || e.code === "DB_BUSY" ? 503 : 500;
      return sendJson(res, status, { error: e.message, code: e.code });
    }
    return sendJson(res, 200, {
      session,
      transcript: page.turns,
      total: page.total,
      hasMore: page.hasMore,
      // session-wide token sum, independent of transcript pagination
      tokensTotal: page.tokensTotal ?? null,
      // latest step usage ≈ the current context window the next call re-feeds
      contextTokens: page.contextTokens ?? null,
      // a turn is running from ANY writer (desktop/CLI/web) — the UI shows
      // progress and blocks sending while this is true
      runActive: runInfo.active,
      runStartedAt: runInfo.startedAt,
      // ZWUI-075: if the running turn was spawned by THIS server instance,
      // report its job id so a reloaded browser can adopt the live stream
      // instead of degrading to store polling.
      activeJobId: jobs.activeJobForSession(session.id)?.id ?? null,
      // ZWUI-101: server-side queued sends (refresh-persistent chips)
      queue: jobs.queueForSession(session.id),
      // Dot round4 P2: SESSION_REPLACED failed prompt cards for this session
      failedQueue: jobs.failedForSession(session.id),
      // completed-turn working time (the desktop's "Worked for …" figure);
      // the live turn's elapsed time is added client-side
      workedMs,
      // the agent's todo checklist for this session — the desktop's Progress
      // list (empty for sessions that never created todos)
      todos,
    });
  }

  if (route === "/api/models" && req.method === "GET") {
    return sendJson(res, 200, { models: listModels() });
  }

  // Provider settings: manage the CLI's own config.json from the UI (the
  // upstream web app's settings surface, adapted to our single-file config).
  // Keys never leave the server; PUT accepts new keys per provider.
  if (route === "/api/settings" && req.method === "GET") {
    return sendJson(res, 200, readSettings(cliStatus().configPath));
  }
  if (route === "/api/settings" && req.method === "PUT") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "invalid JSON body" });
    }
    const configPath = cliStatus().configPath;
    const result = writeSettings(configPath, body);
    if (result.error) return sendJson(res, result.error.status || 400, { error: result.error.message });
    if (config.bridgeEngine === "agent") {
      // keep the translated registry config in lockstep — the agent host
      // itself only regenerates at spawn; a live host's registry polls the
      // file, so provider edits apply without a restart
      regenerateAgentProviderConfig(config.zcodeHome);
    }
    return sendJson(res, 200, { ok: true, models: listModels() });
  }

  // Real ZCode skills, listed by the CLI itself (`skills list --json`).
  // Deduped by name (the CLI lists the same skill once per scope); spawn
  // runs on the approved CLI runtime with a hard timeout, results cached
  // for 60s — skills rarely change and the spawn is not cheap.
  if (route === "/api/skills" && req.method === "GET") {
    const now = Date.now();
    if (!skillsCache.value || now - skillsCache.at > 60_000) {
      skillsCache.value = await listSkills();
      skillsCache.at = now;
    }
    return sendJson(res, 200, { skills: skillsCache.value });
  }

  // Custom slash commands for a workspace (the composer's "/" palette).
  // cwd optional — without it the server's own workspace is listed.
  if (route === "/api/commands" && req.method === "GET") {
    const rawCwd = url.searchParams.get("cwd") || "";
    let cwd = "";
    if (rawCwd) {
      cwd = resolve(decodeURIComponent(rawCwd));
      const inside = ALLOWED_ROOTS.some((root) => cwd === root || cwd.startsWith(root + sep));
      if (!inside) return sendJson(res, 403, { error: "cwd outside allowed roots" });
    }
    const commands = await listCommands(cwd || undefined);
    return sendJson(res, 200, { commands });
  }

  // Upload a file (base64 JSON body) for use as a prompt attachment. Files
  // land in <ZCODE_HOME>/uploads and are passed to the CLI via --attach.
  if (route === "/api/upload" && req.method === "POST") {
    // base64 expands payloads by ~33%, plus a small JSON envelope
    const body = JSON.parse(await readBody(req, Math.ceil(config.maxUploadBytes * 1.34) + 64 * 1024));
    const rawName = String(body.name || "file");
    const safeName = rawName.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "_").slice(0, 120);
    const b64 = String(body.data || "").replace(/^data:[^;]*;base64,/, "");
    // strict validation: Buffer.from("base64") silently ignores invalid
    // characters and would persist corrupted files
    if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return sendJson(res, 400, { error: "invalid base64 payload" });
    }
    const data = Buffer.from(b64, "base64");
    if (!data.length) return sendJson(res, 400, { error: "empty file" });
    if (data.length < Math.floor((b64.length * 3) / 4) - 2) {
      return sendJson(res, 400, { error: "corrupt base64 payload" });
    }
    if (data.length > config.maxUploadBytes) return sendJson(res, 413, { error: "file too large" });
    const dir = uploadsDir();
    mkdirSync(dir, { recursive: true });
    // collision-resistant name: same-millisecond uploads must not overwrite
    // each other (ZWUI-072)
    const fname = `${Date.now()}-${randomBytes(4).toString("hex")}-${safeName}`;
    const fpath = join(dir, fname);
    writeFileSync(fpath, data);
    return sendJson(res, 201, { path: fpath, name: fname, size: data.length });
  }

  // Serve an uploaded file (images render inline in the chat).
  const uploadMatch = route.match(/^\/api\/uploads\/([A-Za-z0-9._-]+)$/);
  if (uploadMatch && (req.method === "GET" || req.method === "HEAD")) {
    const dir = uploadsDir();
    const file = normalize(join(dir, uploadMatch[1]));
    // ZWUI-060: realpath check — a symlink inside the uploads dir must not
    // serve anything outside it
    if (!file.startsWith(dir + sep) || !existsSync(file) || !insideRoot(realpathOf(file), realpathOf(dir))) {
      return sendJson(res, 404, { error: "not found" });
    }
    res.writeHead(200, {
      "content-type": MIME[extname(file)] || "application/octet-stream",
      "cache-control": "private, max-age=3600",
    });
    if (req.method === "HEAD") return res.end();
    return res.end(readFileSync(file));
  }

  // Serve a desktop artifact (tool outputs saved by the CLI: screenshots,
  // PDFs, text) so transcripts can render their attached media. Addressed by
  // session id + the artifact suffix from the zcode-artifact:// URL; the file
  // is resolved inside the session's artifact dir only. Content type is
  // sniffed from magic bytes — artifact filenames are .txt regardless of
  // their true payload.
  const artifactMatch = route.match(/^\/api\/artifacts\/(sess_[A-Za-z0-9_-]+)\/([A-Za-z0-9-]+)$/);
  if (artifactMatch && (req.method === "GET" || req.method === "HEAD")) {
    const [, artifactSess, artifactUuid] = artifactMatch;
    if (artifactSess.length > 80 || artifactUuid.length > 80) return sendJson(res, 404, { error: "not found" });
    try {
      const sess = store.get(artifactSess);
      if (sess) {
        // ZWUI-060: symlink-aware containment; a missing session row keeps
        // the artifact path checks below as the only gate (desktop parity:
        // artifacts are addressed by session id, not the sessions table)
        if (!insideAllowedRoots(realpathOf(sess.directory))) {
          return sendJson(res, 403, { error: "session outside allowed roots" });
        }
      }
    } catch {}
    const artifactsBase = join(config.zcodeHome, "cli", "artifacts");
    const dir = normalize(join(artifactsBase, artifactSess));
    if (!dir.startsWith(artifactsBase + sep) || !insideRoot(realpathOf(dir), realpathOf(artifactsBase))) {
      return sendJson(res, 404, { error: "not found" });
    }
    let file = null;
    if (existsSync(dir)) {
      const needle = `tool-result-${artifactUuid}`;
      const hit = readdirSync(dir).find((f) => f.includes(needle));
      if (hit) file = normalize(join(dir, hit));
    }
    if (!file || !file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) {
      return sendJson(res, 404, { error: "not found" });
    }
    const buf = readFileSync(file);
    let contentType = "application/octet-stream";
    if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) contentType = "image/png";
    else if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) contentType = "image/jpeg";
    else if (buf.subarray(0, 3).toString("latin1") === "GIF") contentType = "image/gif";
    else if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") contentType = "image/webp";
    else if (buf.subarray(0, 5).toString("latin1") === "%PDF-") contentType = "application/pdf";
    else if (!buf.subarray(0, 8192).includes(0)) contentType = "text/plain; charset=utf-8";
    res.writeHead(200, { "content-type": contentType, "cache-control": "private, max-age=3600" });
    if (req.method === "HEAD") return res.end();
    return res.end(buf);
  }

  // Session rename — writes only the session row's title (same fields the
  // CLI's own rename sets: title + title_source='user').
  const renameMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/rename$/);
  if (renameMatch && req.method === "POST") {
    const body = JSON.parse(await readBody(req, 8192));
    const title = String(body.title || "").trim();
    if (!title) return sendJson(res, 400, { error: "title is required" });
    if (!cliStatus().dbPresent) return sendJson(res, 503, { error: "session database not found", code: "DB_MISSING" });
    try {
      const sess = store.get(renameMatch[1]);
      if (sess) {
        // ZWUI-060: symlink-aware containment before the write
        if (!insideAllowedRoots(realpathOf(sess.directory))) {
          return sendJson(res, 403, { error: "session outside allowed roots" });
        }
      }
      const ok = renameSession(cliStatus().dbPath, renameMatch[1], title);
      if (!ok) return sendJson(res, 404, { error: "session not found" });
      return sendJson(res, 200, { ok: true, title: title.slice(0, 200) });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // Session compact — context maintenance (history summarized into a
  // checkpoint). Engine-aware: under the agent bridge it is a protocol call
  // that blocks until the summarization turn completes; under the prompt
  // engine it launches a regular /compact job (caller follows via SSE).
  const compactMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/compact$/);
  if (compactMatch && req.method === "POST") {
    let instructions = "";
    try {
      const body = JSON.parse(await readBody(req, 8192));
      instructions = typeof body.instructions === "string" ? body.instructions.trim().slice(0, 2000) : "";
    } catch {
      instructions = ""; // empty body is fine — default compaction
    }
    let sess;
    try {
      sess = store.get(compactMatch[1]);
    } catch (e) {
      if (e.code !== "DB_MISSING") return sendJson(res, 500, { error: e.message });
    }
    const cwd = sess?.directory;
    if (!cwd || !insideAllowedRoots(realpathOf(cwd))) {
      return sendJson(res, 404, { error: "session not found (or outside allowed roots)" });
    }
    try {
      const result = await jobs.compactSession({ sessionId: compactMatch[1], cwd, instructions });
      if (result.engine === "prompt") {
        return sendJson(res, 202, { engine: "prompt", jobId: result.jobId });
      }
      return sendJson(res, 200, {
        engine: "agent",
        state: result.result?.compact?.state ?? "completed",
        response: typeof result.result?.response === "string" ? result.result.response.slice(0, 4000) : "",
      });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  // Session fork — branch a session at a message boundary (agent engine
  // only: protocol session/fork). The CLI persists the child session in the
  // parent's directory, so it appears in the sidebar through normal listing.
  const forkMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/fork$/);
  if (forkMatch && req.method === "POST") {
    let messageId = "";
    try {
      const body = JSON.parse(await readBody(req, 8192));
      messageId = typeof body.messageId === "string" ? body.messageId.trim().slice(0, 128) : "";
    } catch {
      messageId = ""; // empty body = fork from the latest checkpoint
    }
    let sess;
    try {
      sess = store.get(forkMatch[1]);
    } catch (e) {
      if (e.code !== "DB_MISSING") return sendJson(res, 500, { error: e.message });
    }
    const cwd = sess?.directory;
    if (!cwd || !insideAllowedRoots(realpathOf(cwd))) {
      return sendJson(res, 404, { error: "session not found (or outside allowed roots)" });
    }
    try {
      const result = await jobs.forkSession({ sessionId: forkMatch[1], cwd, messageId });
      const fork = result.result || {};
      return sendJson(res, 200, {
        engine: "agent",
        forkedSessionId: typeof fork.forkedSessionId === "string" ? fork.forkedSessionId : null,
        parentSessionId: typeof fork.parentSessionId === "string" ? fork.parentSessionId : forkMatch[1],
        response: typeof fork.response === "string" ? fork.response.slice(0, 4000) : "",
      });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  // Held-permission answer path (agent engine). The request itself reaches
  // the browser as permission.request stream lines; this resolves it by
  // echoing the chosen option's response — legacy-desktop semantics. The
  // requestId goes into a host-side map lookup, never a path.
  const permResolveMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/permissions\/([A-Za-z0-9_.:-]{1,128})$/);
  if (permResolveMatch && req.method === "POST") {
    let optionId = "";
    try {
      const body = JSON.parse(await readBody(req, 4096));
      optionId = typeof body.optionId === "string" ? body.optionId.trim().slice(0, 128) : "";
    } catch {
      optionId = "";
    }
    if (!optionId) {
      return sendJson(res, 400, { error: "optionId is required", code: "BAD_REQUEST" });
    }
    let sess;
    try {
      sess = store.get(permResolveMatch[1]);
    } catch (e) {
      if (e.code !== "DB_MISSING") return sendJson(res, 500, { error: e.message });
    }
    const cwd = sess?.directory;
    if (!cwd || !insideAllowedRoots(realpathOf(cwd))) {
      return sendJson(res, 404, { error: "session not found (or outside allowed roots)" });
    }
    try {
      const result = await jobs.resolvePermission({ sessionId: permResolveMatch[1], requestId: permResolveMatch[2], optionId });
      return sendJson(res, 200, { ok: true, decision: result.decision });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  // Held AskUserQuestion answer path (agent engine). Same shape as the
  // permission resolve route; accept carries {answers} keyed by question.
  const userInputMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/user-input\/([A-Za-z0-9_.:-]{1,128})$/);
  if (userInputMatch && req.method === "POST") {
    let action = "";
    let answers = null;
    try {
      const body = JSON.parse(await readBody(req, 131_072));
      action = typeof body.action === "string" ? body.action.trim().slice(0, 16) : "";
      if (body.answers && typeof body.answers === "object" && !Array.isArray(body.answers)) {
        answers = {};
        for (const [k, v] of Object.entries(body.answers).slice(0, 8)) {
          answers[String(k).slice(0, 500)] = String(v ?? "").slice(0, 2000);
        }
      }
    } catch {
      action = "";
    }
    if (action !== "accept" && action !== "decline" && action !== "cancel") {
      return sendJson(res, 400, { error: "action must be accept, decline, or cancel", code: "BAD_REQUEST" });
    }
    let sess;
    try {
      sess = store.get(userInputMatch[1]);
    } catch (e) {
      if (e.code !== "DB_MISSING") return sendJson(res, 500, { error: e.message });
    }
    const cwd = sess?.directory;
    if (!cwd || !insideAllowedRoots(realpathOf(cwd))) {
      return sendJson(res, 404, { error: "session not found (or outside allowed roots)" });
    }
    try {
      const result = await jobs.resolveUserInput({ sessionId: userInputMatch[1], requestId: userInputMatch[2], action, answers, cwd });
      return sendJson(res, 200, { ok: true, action: result.action });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  // Dynamic-workflow artifacts (agent engine only): journal-backed read
  // faces behind REST. Ids go into protocol params, never paths — the CLI
  // resolves them against its own journal, so a hostile id can only miss.
  const wfRunsMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/workflow-runs$/);
  const wfArtifactsMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/workflow-runs\/([^/]+)\/artifacts$/);
  const wfArtifactMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/workflow-runs\/([^/]+)\/artifacts\/([^/]+)$/);
  const wfIdOk = (id) => typeof id === "string" && id.length >= 1 && id.length <= 64 && !/[\/\\\u0000-\u001f]/.test(id);
  if ((wfRunsMatch || wfArtifactsMatch || wfArtifactMatch) && req.method === "GET") {
    const sessionId = (wfRunsMatch || wfArtifactsMatch || wfArtifactMatch)[1];
    const runId = wfArtifactsMatch ? decodeURIComponent(wfArtifactsMatch[2]) : wfArtifactMatch ? decodeURIComponent(wfArtifactMatch[2]) : null;
    const artifactId = wfArtifactMatch ? decodeURIComponent(wfArtifactMatch[3]) : null;
    if ((runId && !wfIdOk(runId)) || (artifactId && !wfIdOk(artifactId))) {
      return sendJson(res, 400, { error: "invalid run or artifact id" });
    }
    let sess;
    try {
      sess = store.get(sessionId);
    } catch (e) {
      if (e.code !== "DB_MISSING") return sendJson(res, 500, { error: e.message });
    }
    const cwd = sess?.directory;
    if (!cwd || !insideAllowedRoots(realpathOf(cwd))) {
      return sendJson(res, 404, { error: "session not found (or outside allowed roots)" });
    }
    try {
      if (wfRunsMatch) {
        const result = await jobs.workflowRuns({ sessionId, cwd });
        return sendJson(res, 200, result);
      }
      if (wfArtifactsMatch) {
        const result = await jobs.workflowRunArtifacts({ sessionId, cwd, runId });
        return sendJson(res, 200, result);
      }
      // one artifact: ?version= content bytes | ?afterSequence= board items
      const url = new URL(req.url, "http://localhost");
      if (url.searchParams.has("afterSequence") || url.searchParams.get("view") === "data") {
        const afterRaw = url.searchParams.get("afterSequence");
        const afterSequence = afterRaw != null && /^\d+$/.test(afterRaw) ? Number(afterRaw) : undefined;
        const result = await jobs.workflowArtifactData({ sessionId, cwd, runId, artifactId, afterSequence });
        return sendJson(res, 200, result);
      }
      const versionRaw = url.searchParams.get("version");
      const version = versionRaw && /^\d+$/.test(versionRaw) ? Number(versionRaw) : null;
      if (!version) return sendJson(res, 400, { error: "version query param is required for content reads" });
      const { data, mediaType, totalBytes } = await jobs.readWorkflowArtifact({ sessionId, cwd, runId, artifactId, version });
      res.writeHead(200, {
        "content-type": mediaType || "application/octet-stream",
        "content-length": String(data.length),
        "x-artifact-total-bytes": String(totalBytes),
        "cache-control": "no-store",
      });
      return res.end(data);
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  if (route === "/api/chat" && req.method === "POST") {
    const body = JSON.parse(await readBody(req, 1024 * 1024));
    if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { error: "expected a JSON object" });
    const { mode, error: modeError } = parseModeFields(body, config.allowedModes, { defaultToPlan: true });
    if (modeError) return sendJson(res, 400, modeError);
    let text = String(body.text || "").trim();
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!text && hasAttachments) text = "Analyze the attached file(s).";
    if (!text) return sendJson(res, 400, { error: "text is required" });
    let cwd;
    try {
      cwd = safeCwd(body.cwd);
      mkdirSync(cwd, { recursive: true });
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    const sessionId = body.sessionId && /^sess_[A-Za-z0-9_-]+$/.test(body.sessionId) ? body.sessionId : null;
    if (sessionId) {
      let session = null;
      try {
        session = store.get(sessionId);
      } catch (e) {
        if (e.code === "DB_MISSING") {
          // session DB not present; proceed if allowed by environment
        }
      }
      if (session) {
        // ZWUI-060: compare REAL paths — a symlinked spelling of the same
        // directory still matches its session, a symlink to elsewhere doesn't
        if (!insideAllowedRoots(realpathOf(session.directory))) {
          return sendJson(res, 403, { error: "session directory outside allowed roots", code: "SESSION_ROOT_FORBIDDEN" });
        }
        if (realpathOf(session.directory) !== realpathOf(cwd)) {
          return sendJson(res, 409, {
            error: "session directory mismatch",
            code: "SESSION_CONTEXT_MISMATCH",
            canonicalDirectory: session.directory,
          });
        }
      }
    }

    const modelEntry = listModels({ withKeys: true }).find((m) => m.ref === body.model) || null;
    // ZWUI-101: an explicit model choice that does not resolve is an error,
    // never a silent fall-back to the session's previous model
    if (body.model && !modelEntry) {
      return sendJson(res, 400, {
        error: `model "${body.model}" is not available on this host — pick a model from /api/models`,
        code: "BAD_MODEL",
      });
    }
    // reasoning level: optional per-send choice, validated against the
    // model's derived levels (builtin rules or the user's variants)
    let reasoningLevel = typeof body.reasoningLevel === "string" ? body.reasoningLevel.trim() : "";
    if (reasoningLevel) {
      if (!modelEntry?.reasoningLevels?.includes(reasoningLevel)) {
        return sendJson(res, 400, {
          error: `reasoningLevel "${reasoningLevel}" is not one of ${modelEntry?.ref ?? body.model}'s levels`,
          levels: modelEntry?.reasoningLevels ?? [],
        });
      }
    } else if (modelEntry?.defaultReasoningLevel === "max" && isSolModel(modelEntry.model)) {
      // Dot R1 P2: fill the Sol max default at the send endpoint so BOTH
      // launch paths carry it — AgentHost (no attachment) and the CLI
      // prompt path (attachments, ZCODE_MODEL=model$max). An explicit
      // choice above always wins; other models keep the omitted behavior.
      // Dot R2 P2: this check must precede the single-level clear below —
      // a max-only Sol variant list (["max"]) otherwise cleared the level
      // and the attachment path launched ZCODE_MODEL without $max.
      reasoningLevel = "max";
    } else if (modelEntry?.reasoningLevels?.length === 1) {
      // single-level models resolve without an explicit choice
      reasoningLevel = "";
    }
    const attachments = [];
    // attachments must be files previously uploaded to the uploads dir
    const upDir = uploadsDir();
    const requested = (Array.isArray(body.attachments) ? body.attachments : [])
      .map((p) => resolve(String(p)));
    // ZWUI-072: an explicit error, never a silent drop — a caller that sent
    // six files must know the fifth onward were not analyzed
    if (requested.length > MAX_ATTACHMENTS) {
      return sendJson(res, 400, { error: `too many attachments (max ${MAX_ATTACHMENTS})`, rejected: requested.slice(MAX_ATTACHMENTS) });
    }
    const bad = requested.filter((p) => !p.startsWith(upDir + sep) || !existsSync(p));
    if (bad.length) {
      return sendJson(res, 400, { error: "attachments must be uploaded via /api/upload first", rejected: bad });
    }
    attachments.push(...requested);

    // ZWUI-007: idempotent submission — same X-Request-Id returns the same job
    const requestId =
      (typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].slice(0, 100)) ||
      (typeof body.requestId === "string" && body.requestId.slice(0, 100)) ||
      null;
    try {
      const existing = jobs.findByIdempotencyKey(requestId, {
        text,
        sessionId,
        cwd,
        mode,
        model: modelEntry?.ref || null,
        attachments,
        reasoningLevel,
        // Dot round3 P2: consent is payload identity on BOTH idempotency
        // paths (this lookup and JobManager.start) — same key + changed
        // consent conflicts instead of replaying the unconfirmed job
        confirmNewSession: body.confirmNewSession === true,
      });
      if (existing) {
        return sendJson(res, 200, {
          jobId: existing.id, sessionId: existing.sessionId, cwd: existing.cwd,
          ...modeFields(existing.mode), model: existing.modelRef || null, replayed: true,
          status: existing.status, queued: existing.status === "queued",
        });
      }
    } catch (e) {
      return sendJson(res, e.status || 409, { error: e.message, code: e.code });
    }

    try {
      const { job, replayed, queued, position } = jobs.start({
        text,
        sessionId,
        cwd,
        mode,
        model: modelEntry?.ref || null,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        modelApiKey: modelEntry?.apiKey || null,
        modelBaseUrl: modelEntry?.baseURL || null,
        attachments,
        requestId,
        confirmNewSession: body.confirmNewSession === true,
      });
      job.modelRef = modelEntry?.ref || null;
      return sendJson(res, replayed ? 200 : 202, {
        jobId: job.id, sessionId: job.sessionId, cwd, ...modeFields(job.mode), model: modelEntry?.ref || null, replayed,
        // ZWUI-101: confirm queued vs started so senders can show it
        status: job.status, queued: !!queued, ...(queued ? { position } : {}),
      });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  // ZWUI-007: immutable job status snapshot
  const statusMatch = route.match(/^\/api\/jobs\/([0-9a-f-]+)$/);
  if (statusMatch && req.method === "GET") {
    const job = jobs.get(statusMatch[1]);
    if (!job) return sendJson(res, 404, { error: "job not found" });
    return sendJson(res, 200, {
      jobId: job.id,
      status: job.status,
      sessionId: job.sessionId,
      cwd: job.cwd,
      ...modeFields(job.mode),
      model: job.modelRef || null,
      reasoningLevel: job.reasoningLevel || null,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
      timedOut: job.timedOut,
    });
  }

  // ZWUI-101: queued sends for one session (lightweight chip polling)
  const queueMatch = route.match(/^\/api\/sessions\/(sess_[A-Za-z0-9_-]+)\/queue$/);
  if (queueMatch && req.method === "GET") {
    return sendJson(res, 200, {
      sessionId: queueMatch[1],
      activeJobId: jobs.activeJobForSession(queueMatch[1])?.id ?? null,
      queue: jobs.queueForSession(queueMatch[1]),
      failedQueue: jobs.failedForSession(queueMatch[1]),
    });
  }

  // Recent sessions under a root (directory LIKE root%), bounded — powers the
  // sidebar "Sessions" view. Same scoping rules as search (ZWUI-029).
  if (route === "/api/sessions/recent" && req.method === "GET") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 30, 1), 100);
    const rootParam = url.searchParams.get("root");
    try {
      if (!rootParam) {
        // no root → latest across every allowed root (search dialog's
        // "latest 50 sessions" empty state)
        // ZWUI-082: active flag per row — any writer (desktop/CLI/web)
        const sessions = store.recent(ALLOWED_ROOTS, limit).map((s) => ({ ...s, active: sessionRunState(s.id, store.runInfo(s.id)).active, queueCount: jobs.queueForSession(s.id).length }));
        return sendJson(res, 200, { sessions });
      }
      const abs = resolve(rootParam);
      if (!ALLOWED_ROOTS.some((r) => abs === r || abs.startsWith(r + sep))) {
        return sendJson(res, 403, { error: "root outside allowed roots" });
      }
      const sessions = store.recentUnder(abs, limit).map((s) => ({ ...s, active: sessionRunState(s.id, store.runInfo(s.id)).active, queueCount: jobs.queueForSession(s.id).length }));
      return sendJson(res, 200, { sessions });
    } catch (e) {
      const status = e.code === "DB_MISSING" || e.code === "DB_BUSY" ? 503 : 500;
      return sendJson(res, status, { error: e.message, code: e.code });
    }
  }

  // ---- ZWUI-029: bounded authorized session search ----
  // LIKE-based title search across the sessions table, bounded (LIMIT 20),
  // scoped to the allowed roots by directory prefix matching. Longer queries
  // additionally search message CONTENT through the sidecar FTS index, which
  // is built incrementally (bounded chunk per call) — results merge.
  // Workspace analytics from the CLI's own records (read-only aggregates).
  // ZWUI-043 contract: 202 while the first build for this root set runs on
  // the analytics worker; 503 when a build failed and no snapshot exists;
  // 200 otherwise with `stale` + `generatedAt` (as-of) honesty flags.
  if (route === "/api/analytics" && req.method === "GET") {
    try {
      const days = Math.max(1, Math.min(Number(url.searchParams.get("days")) || 14, 60));
      const snap = store.requestAnalytics(ALLOWED_ROOTS, days);
      if (!snap.data) {
        if (snap.error) return sendJson(res, 503, { error: snap.error });
        return sendJson(res, 202, { pending: true });
      }
      return sendJson(res, 200, { ...snap.data, generatedAt: snap.generatedAt, stale: snap.stale });
    } catch (e) {
      return sendJson(res, e.code === "DB_MISSING" ? 503 : 500, { error: e.message });
    }
  }
  // ---- ZWUI-051: read-only GitHub issue reading (backend-owned credentials;
  // requests go only to the configured API base — never an arbitrary proxy) ----
  if (route === "/api/github/capability" && req.method === "GET") {
    return sendJson(res, 200, githubCapability());
  }

  const ghIssueMatch = route.match(/^\/api\/github\/issues\/([^/]+)\/([^/]+)\/(\d+)$/);
  if (ghIssueMatch && req.method === "GET") {
    if (!githubCapability().enabled) {
      return sendJson(res, 403, { error: "GitHub reading is disabled on this deployment", code: "GITHUB_DISABLED" });
    }
    const owner = decodeURIComponent(ghIssueMatch[1]);
    const repo = decodeURIComponent(ghIssueMatch[2]);
    try {
      const out = await fetchIssue(owner, repo, ghIssueMatch[3], { refresh: url.searchParams.get("refresh") === "1" });
      return sendJson(res, 200, out);
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code, retryAfter: e.retryAfter ?? null });
    }
  }

  const ghCommentsMatch = route.match(/^\/api\/github\/issues\/([^/]+)\/([^/]+)\/(\d+)\/comments$/);
  if (ghCommentsMatch && req.method === "GET") {
    if (!githubCapability().enabled) {
      return sendJson(res, 403, { error: "GitHub reading is disabled on this deployment", code: "GITHUB_DISABLED" });
    }
    try {
      const out = await fetchComments(
        decodeURIComponent(ghCommentsMatch[1]),
        decodeURIComponent(ghCommentsMatch[2]),
        ghCommentsMatch[3],
        { page: Number(url.searchParams.get("page")) || 1 }
      );
      return sendJson(res, 200, out);
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message, code: e.code });
    }
  }

  if (route === "/api/search" && req.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    if (q.length < 2) return sendJson(res, 200, { results: [] });
    try {
      const results = store.searchSessions(q, ALLOWED_ROOTS, 20);
      const seen = new Set(results.map((r) => r.id));
      if (q.length >= 3) {
        // ZWUI-059: an index failure must not take the whole search route
        // down — title hits still return, the failure is reported honestly
        let progress = { indexedThrough: 0, total: 0 };
        let contentHits = [];
        let indexError = null;
        try {
          progress = contentIndex.indexChunk(ALLOWED_ROOTS);
          contentHits = contentIndex.search(q, ALLOWED_ROOTS, 20).filter((r) => !seen.has(r.id));
        } catch (e) {
          indexError = e.message;
        }
        return sendJson(res, 200, {
          results: [...results, ...contentHits].slice(0, 20),
          index: { through: progress.indexedThrough, total: progress.total, error: indexError },
        });
      }
      return sendJson(res, 200, { results });
    } catch (e) {
      const status = e.code === "DB_MISSING" || e.code === "DB_BUSY" ? 503 : 500;
      return sendJson(res, status, { error: e.message, code: e.code });
    }
  }

  // ---- ZWUI-030: capability-gated read-only project file API ----
  // Explicitly opt-in: ZCODE_ENABLE_FILES=1. Serves text files under the
  // allowed roots only; binary/image types are rejected (no byte exposure);
  // size-capped; traversal-proof.
  if (route === "/api/files/capability" && req.method === "GET") {
    return sendJson(res, 200, {
      enabled: process.env.ZCODE_ENABLE_FILES === "1",
      maxBytes: Math.min(config.maxUploadBytes, 512 * 1024),
    });
  }

  // Read-only directory listing for the Code inspector. EXACT route — it
  // must be matched before the /api/files/:path catch-all below, or a
  // listing request reads a file literally named "list".
  if (route === "/api/files/list" && req.method === "GET") {
    if (process.env.ZCODE_ENABLE_FILES !== "1") {
      return sendJson(res, 403, { error: "file API disabled (set ZCODE_ENABLE_FILES=1)" });
    }
    let dir;
    try { dir = safeCwd(url.searchParams.get("dir")); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return sendJson(res, 404, { error: "not found" });
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((d) => !d.name.startsWith(".") && d.name !== "node_modules")
      .map((d) => ({ name: d.name, dir: d.isDirectory() }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    return sendJson(res, 200, { dir, entries });
  }

  const filesMatch = route.match(/^\/api\/files\/(.+)$/);
  if (filesMatch && req.method === "GET") {
    if (process.env.ZCODE_ENABLE_FILES !== "1") {
      return sendJson(res, 403, { error: "file API disabled (set ZCODE_ENABLE_FILES=1)" });
    }
    const rel = decodeURIComponent(filesMatch[1]);
    const abs = resolve(String(rel));
    const pasteRoot = resolve(join(config.zcodeHome, "tmp", "paste-attachments"));
    // transcript attachments pasted into the CLI/desktop live under the
    // shared zcode home — previewable like workspace files, without adding
    // the CLI's internals to the browsable allowed roots.
    // ZWUI-060: the verdict is on the REAL path — a symlink inside a root
    // that points outside is rejected.
    const realAbs = realpathOf(abs);
    const inside = insideAllowedRoots(realAbs)
      || insideRoot(realAbs, realpathOf(pasteRoot));
    if (!inside) return sendJson(res, 403, { error: "path outside allowed roots" });
    if (!existsSync(abs) || !statSync(abs).isFile()) return sendJson(res, 404, { error: "not found" });
    const stat = statSync(abs);
    const maxBytes = Math.min(config.maxUploadBytes, 512 * 1024);
    if (stat.size > maxBytes) {
      return sendJson(res, 413, { error: `file exceeds ${maxBytes} bytes` });
    }
    const buf = readFileSync(abs);
    // text sniff: reject NUL bytes in the first 8KB
    if (buf.subarray(0, 8192).includes(0)) {
      return sendJson(res, 415, { error: "binary files are not served" });
    }
    return sendJson(res, 200, {
      path: abs,
      size: stat.size,
      encoding: "utf-8",
      content: buf.toString("utf8"),
    });
  }

  // ---- ZWUI-035: isolated static snapshot preview service ----
  // Contract: docs/baseline/preview-threat-model.md. Double opt-in
  // (ZCODE_ENABLE_PREVIEW=1 + ZCODE_PREVIEW_ORIGIN), script-stripped static
  // snapshots under a content-hash id, budget-bounded, traversal-proof.

  if (route === "/api/preview/capability" && req.method === "GET") {
    return sendJson(res, 200, {
      enabled: previewEnabled(),
      budgetBytes: PREVIEW_BUDGET_BYTES,
      maxFiles: PREVIEW_MAX_FILES,
      origin: previewEnabled() ? process.env.ZCODE_PREVIEW_ORIGIN || null : null,
    });
  }

  if (route === "/api/preview/build" && req.method === "POST") {
    if (!previewEnabled()) {
      return sendJson(res, 403, { error: "preview disabled (set ZCODE_ENABLE_PREVIEW=1 and ZCODE_PREVIEW_ORIGIN)" });
    }
    (async () => {
      try {
        const body = JSON.parse(await readBody(req, 64 * 1024));
        const cwd = safeCwd(body.cwd);
        const snapshot = buildSnapshot(cwd);
        return sendJson(res, 202, {
          snapshotId: snapshot.id,
          files: snapshot.fileCount,
          bytes: snapshot.totalBytes,
          warnings: snapshot.warnings,
        });
      } catch (e) {
        return sendJson(res, e.status || 400, { error: e.message });
      }
    })();
    return;
  }

  const previewAsset = route.match(/^\/api\/preview\/([0-9a-f]{16})\/(.+)$/);
  if (previewAsset && req.method === "GET") {
    if (!previewEnabled()) return sendJson(res, 403, { error: "preview disabled" });
    const dir = normalize(join(uploadsDir(), "..", "previews", previewAsset[1]));
    const rel = decodeURIComponent(previewAsset[2]);
    const file = normalize(join(dir, rel));
    if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) {
      return sendJson(res, 404, { error: "not found" });
    }
    res.writeHead(200, {
      "content-type": MIME[extname(file)] || "application/octet-stream",
      "content-security-policy": "sandbox", // never run scripts even if one slipped in
      "cache-control": "private, max-age=600",
    });
    return res.end(readFileSync(file));
  }

  // Capability discovery (parity slice): clients ask ONCE whether the
  // read-only git API is enabled instead of polling /api/git/status into
  // a 403 every tick on deployments without ZCODE_ENABLE_GIT=1.
  if (route === "/api/git/capability" && req.method === "GET") {
    return sendJson(res, 200, { enabled: process.env.ZCODE_ENABLE_GIT === "1" });
  }

  // Opt-in via ZCODE_ENABLE_GIT=1; executes `git status --porcelain` /
  // `git diff` in an allowed-root cwd. No staging, no checkout, no writes.
  if (route === "/api/git/status" && req.method === "GET") {
    if (process.env.ZCODE_ENABLE_GIT !== "1") {
      return sendJson(res, 403, { error: "git API disabled (set ZCODE_ENABLE_GIT=1)" });
    }
    const cwd = gitApiCwd(url.searchParams.get("cwd"));
    const git = (args) => readOnlyGit(cwd, args);
    const [{ stdout }, { stdout: prefix }] = await Promise.all([
      git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]),
      git(["rev-parse", "--show-prefix"]),
    ]);
    // Porcelain paths are root-relative even from a subdirectory. Return
    // paths relative to the requested cwd so a click can pass them back.
    const prefixLength = prefix.slice(0, -1).length;
    const records = stdout.split("\0");
    const entries = [];
    for (let i = 0; i < records.length - 1; i++) {
      const status = records[i].slice(0, 2);
      const path = records[i].slice(3 + prefixLength);
      // With -z the destination comes first, followed by a separate source.
      const origPath = /[RC]/.test(status) ? records[++i].slice(prefixLength) : undefined;
      entries.push(origPath === undefined ? { status, path } : { status, path, origPath });
    }
    // ZWUI-106: sum the staged and unstaged tracked line counts as before.
    const numstat = async (...args) => {
      const result = await git(["diff", "--relative", "--no-ext-diff", "--no-textconv", "--numstat", ...args]).catch(() => null);
      if (!result) return null;
      let insertions = 0, deletions = 0;
      for (const line of result.stdout.split("\n")) {
        const [add, del] = line.split("\t");
        insertions += Number(add) || 0;
        deletions += Number(del) || 0;
      }
      return { insertions, deletions };
    };
    const [unstaged, staged, branch, remote] = await Promise.all([
      numstat(), numstat("--cached"),
      git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null),
      git(["remote", "get-url", "origin"]).catch(() => null),
    ]);
    const stats = unstaged && staged
      ? { insertions: unstaged.insertions + staged.insertions, deletions: unstaged.deletions + staged.deletions }
      : null;
    return sendJson(res, 200, {
      cwd, entries, stats, branch: branch?.stdout.trim() ?? null,
      remote: remote ? parseGitRemote(remote.stdout.trim()) : null,
    });
  }
  if (route === "/api/git/diff" && req.method === "GET") {
    if (process.env.ZCODE_ENABLE_GIT !== "1") {
      return sendJson(res, 403, { error: "git API disabled (set ZCODE_ENABLE_GIT=1)" });
    }
    // Await Git here so the HTTP handler's try/catch handles both child
    // process errors and synchronous failures (no detached rejection).
    const cwd = gitApiCwd(url.searchParams.get("cwd"));
    const file = url.searchParams.get("path");
    const kind = url.searchParams.get("kind");
    if ((kind !== null && kind !== "tracked" && kind !== "untracked") || (kind === "untracked" && file === null)) {
      return sendJson(res, 400, { error: "invalid diff kind (untracked requires a path)" });
    }
    const rel = file === null ? null : normalize(file).replace(/\/+$/, "");
    if (file?.includes("\0") || rel === "" || rel === "." || (rel && (escapesDirectory(rel) || isGitMetadata(rel)))) {
      return sendJson(res, 400, { error: "path must be a non-empty relative path inside the project, outside Git metadata" });
    }
    let realCwd;
    try { realCwd = realpathSync(cwd); }
    catch { return sendJson(res, 400, { error: "cannot resolve the project directory" }); }
    if (!insideAllowedRoots(realCwd)) return sendJson(res, 400, { error: "invalid project directory" });
    const abs = rel === null ? null : join(realCwd, rel);
    if (abs) checkDiffParent(realCwd, abs);

    const worktree = await readOnlyGit(realCwd, ["rev-parse", "--show-toplevel"]);
    const root = worktree.stdout.slice(0, -1); // drop the output delimiter, not whitespace in the path
    const prefix = relative(root, realCwd);
    if (!isAbsolute(root) || escapesDirectory(prefix) || isGitMetadata(prefix)) {
      return sendJson(res, 422, { error: "not inside a Git worktree" });
    }
    // Select only paths inside cwd, but emit repo-relative patch headers so
    // git apply can never mistake sub/a.txt for a.txt at the root.
    const git = (args, allowedExit) => readOnlyGit(root, args, allowedExit);
    const scope = prefix ? [prefix + sep] : [];
    const repoPath = rel === null ? null : join(prefix, rel);
    const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1);
    let base = head.stdout.trim();
    if (head.code === 1) {
      // A missing checked-out branch is unborn; a broken ref or missing
      // object is not. Do not turn arbitrary Git errors into untracked reads.
      const ref = (await git(["symbolic-ref", "HEAD"])).stdout.trim();
      const existing = await git(["for-each-ref", "--format=%(refname)", "--", ref]);
      if (existing.stdout || existing.stderr) return sendJson(res, 422, { error: "cannot resolve Git HEAD" });
      base = (await git(["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
    }

    const options = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
    const net = ["diff", ...options, "--no-relative", "-M", base];
    const paths = repoPath === null ? scope : [repoPath];
    let diff = "";
    if (kind !== "untracked") {
      if (repoPath !== null && head.code === 0) {
        // Detect renames before narrowing to one file. If the destination
        // was deleted in the worktree, only the staged layer pairs the names.
        const renameSource = async (...args) => {
          const { stdout } = await git([...net, ...args, "--name-status", "--diff-filter=R", "-z", "--", ...scope]);
          const pairs = stdout.split("\0");
          for (let i = 0; i < pairs.length - 1; i += 3) {
            if (pairs[i + 2] === repoPath) return pairs[i + 1];
          }
          return null;
        };
        const from = await renameSource() ?? await renameSource("--cached");
        if (from) paths.push(from);
      }
      ({ stdout: diff } = await git([...net, "--patch", "--", ...paths]));
    }
    if (!diff && repoPath !== null) {
      const listed = async (...args) => (await git(["ls-files", "-z", ...args, "--", repoPath])).stdout.split("\0").includes(repoPath);
      if (kind !== "tracked" && await listed("--others", "--exclude-standard")) {
        checkDiffParent(realCwd, abs);
        const stat = lstatSync(abs, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) diff = untrackedLinkPatch(repoPath, abs);
        else if (stat?.isFile()) {
          // A bare '-' is stdin even after '--' in no-index mode.
          const ni = await git(["diff", "--no-index", ...options, "--no-relative", "--patch", "--", "/dev/null", repoPath === "-" ? "./-" : repoPath], 1);
          if (ni.stderr && !ni.stdout) return sendJson(res, 422, { error: ni.stderr.trim() });
          diff = ni.stdout;
          if (repoPath === "-") {
            // Git apply rejects './-' paths. Correct only patch metadata, not added lines.
            const hunkStart = diff.indexOf("\n@@ ");
            const end = hunkStart < 0 ? diff.length : hunkStart;
            diff = diff.slice(0, end).replaceAll("/./-", "/-") + diff.slice(end);
          }
        } else return sendJson(res, 404, { error: "untracked path is not a file" });
      } else if (kind !== "untracked" && await listed("--cached")) {
        if (head.code === 0) {
          const [staged, unstaged] = await Promise.all([
            git(["diff", ...options, "--quiet", "--cached", base, "--", ...paths], 1),
            git(["diff", ...options, "--quiet", "--", ...paths], 1),
          ]);
          if (staged.code === 1 && unstaged.code === 1) diff = `zcode-no-net-diff ${JSON.stringify(rel)}\n`;
        }
      } else return sendJson(res, 404, { error: "path is not tracked or is not an unignored file" });
    }
    return sendJson(res, 200, { cwd, path: file, diff });
  }

  const cancelMatch = route.match(/^\/api\/jobs\/([0-9a-f-]+)\/cancel$/);
  if (cancelMatch && req.method === "POST") {
    const canceled = jobs.cancel(cancelMatch[1]);
    return sendJson(res, canceled ? 200 : 404, canceled ? { canceled: true } : { error: "job not found or already finished" });
  }

  // ZWUI-104: edit a still-queued send from the queue panel
  const queuedEditMatch = route.match(/^\/api\/jobs\/([0-9a-f-]+)\/queued$/);
  if (queuedEditMatch && req.method === "PATCH") {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: "invalid JSON body" }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { error: "expected a JSON object" });
    const { mode, error: modeError } = parseModeFields(body, config.allowedModes);
    if (modeError) return sendJson(res, 400, modeError);
    const text = body.text === undefined ? undefined : String(body.text || "").trim();
    if (text === "") return sendJson(res, 400, { error: "text required when supplied" });
    if (text === undefined && mode === undefined) return sendJson(res, 400, { error: "text, mode, or permissionMode is required" });
    const queue = jobs.editQueued(queuedEditMatch[1], { text, mode });
    if (!queue) return sendJson(res, 404, { error: "queued job not found" });
    return sendJson(res, 200, { ok: true, queue });
  }

  // Dot round4 P2: explicit user decision on a SESSION_REPLACED failed
  // prompt card (restored to composer / dismissed) clears it for viewers
  const failedDismissMatch = route.match(/^\/api\/jobs\/([0-9a-f-]+)\/failed-queued$/);
  if (failedDismissMatch && req.method === "DELETE") {
    const dismissed = jobs.dismissFailedQueued(failedDismissMatch[1]);
    return sendJson(res, dismissed ? 200 : 404, dismissed ? { ok: true } : { error: "failed queued card not found" });
  }

  // Dot round5 P2: idempotent retry of a failed card per failed-job
  // identity (double-click / two viewers = one turn). Attachments are
  // re-authorized against the uploads dir; a vanished file is an
  // explicit reattach error, never a silent text-only retry. The card
  // stays until the retry job terminally succeeds.
  const failedRetryMatch = route.match(/^\/api\/jobs\/([0-9a-f-]+)\/failed-queued\/retry$/);
  if (failedRetryMatch && req.method === "POST") {
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch { return sendJson(res, 400, { error: "invalid JSON body" }); }
    const card = jobs.findFailedCard(failedRetryMatch[1]);
    if (!card) return sendJson(res, 404, { error: "failed queued card not found" });
    // Dot round7 P2: replay an active attempt BEFORE validation — a
    // second viewer's request can neither clear it nor dispatch twice.
    const active = jobs.activeRetryFor(failedRetryMatch[1]);
    if (active) return sendJson(res, 200, { jobId: active.job.id, sessionId: active.job.sessionId, status: active.job.status, queued: active.job.status === "queued", replayed: true, card: active.card });
    const upDir = uploadsDir();
    const missing = (card.attachments || []).filter((a) => !resolve(String(a)).startsWith(upDir + sep) || !existsSync(resolve(String(a))));
    if (missing.length) {
      // Dot round6 P2: rejection surfaces on the card (broadcast to all
      // viewers), draft/card retained, NO job started pre-accept.
      const msg = "attachment no longer available — reattach the file(s) and resend";
      const kept = jobs.noteFailedCardRejection(failedRetryMatch[1], "rejected", msg);
      return sendJson(res, 400, { error: msg, code: "ATTACHMENT_MISSING", rejected: missing, card: kept });
    }
    const modelEntry = card.model ? listModels({ withKeys: true }).find((m) => m.ref === card.model) || null : null;
    if (card.model && !modelEntry) return sendJson(res, 400, { error: `model "${card.model}" is not available on this host`, code: "BAD_MODEL" });
    // Dot round6+8 P2: retry cwd is bound to the CANONICAL directory of
    // the server-resolved replacement session, never client-supplied.
    // The stored directory must validate as-is (non-blank, existing,
    // canonical inside allowed roots) — safeCwd must NOT reinterpret
    // an outside stored path as a workspace-relative name. Rejection
    // is recorded on the card, retained, no job started. A client cwd
    // that disagrees also fails pre-dispatch, card retained.
    let cwd;
    try { cwd = retryTargetDirectory(card, store, REAL_ROOTS); } catch (e) {
      const kept = jobs.noteFailedCardRejection(failedRetryMatch[1], "rejected", e.message);
      return sendJson(res, e.status || 409, { error: e.message, code: e.code, card: kept });
    }
    if (body.cwd && realpathOf(resolve(String(body.cwd))) !== realpathOf(cwd)) {
      const msg = "retry cwd does not match the replacement session directory";
      const kept = jobs.noteFailedCardRejection(failedRetryMatch[1], "rejected", msg);
      return sendJson(res, 409, { error: msg, code: "SESSION_CONTEXT_MISMATCH", canonicalDirectory: cwd, card: kept });
    }
    try {
      const r = jobs.retryFailedQueued(failedRetryMatch[1], {
        cwd, mode: card.mode, model: modelEntry?.ref || null,
        reasoningLevel: card.reasoningLevel || undefined,
        modelApiKey: modelEntry?.apiKey || null, modelBaseUrl: modelEntry?.baseURL || null,
      });
      return sendJson(res, r.replayed ? 200 : 202, {
        jobId: r.job.id, sessionId: r.job.sessionId, status: r.job.status,
        queued: !!r.queued, replayed: r.replayed, card: r.card,
      });
    } catch (e) { return sendJson(res, e.status || 500, { error: e.message, code: e.code }); }
  }


  // ZWUI-105 (#63): per-project interactive shell. FAIL-CLOSED auth
  // (Dot round2 P1): a configured token is required for EVERY shell
  // operation and stream — token unset means no shell, never the
  // shared gate's authorized-by-default. SSE additionally accepts a
  // single-use ticket, but tickets are only issued below to callers
  // that already passed shellAuthOk. cwd is confined to allowed roots.
  const isShellRoute = route === "/api/shells" || route === "/api/shell-ticket" || /^\/api\/shells\/[0-9a-f-]{16,64}(?:\/(?:input|resize|restart|stream))?$/.test(route);
  if (isShellRoute && !shellAuthOk(req)) {
    // the stream may still authenticate with its single-use ticket
    const streamTicket = route.endsWith("/stream") ? url.searchParams.get("ticket") : null;
    if (!(TOKEN && streamTicket)) {
      return sendJson(res, 401, {
        error: TOKEN ? "unauthorized" : "project shell requires ZCODE_WEB_TOKEN to be configured",
        code: "SHELL_AUTH_REQUIRED",
      });
    }
  }
  if (route === "/api/shells" && req.method === "GET") {
    let dir;
    try { dir = safeShellCwd(url.searchParams.get("cwd")); }
    catch { return sendJson(res, 400, { error: "cwd outside workspace root" }); }
    return sendJson(res, 200, { cwd: dir, shells: shells.list(dir), capability: shellCapabilityView() });
  }
  if (route === "/api/shells" && req.method === "POST") {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: "invalid JSON body" }); }
    let dir;
    try { dir = safeShellCwd(body.cwd); }
    catch { return sendJson(res, 400, { error: "cwd outside workspace root" }); }
    try {
      return sendJson(res, 201, { shell: shells.create(dir, { cols: body.cols, rows: body.rows }) });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message });
    }
  }
  const shellMatch = route.match(/^\/api\/shells\/([0-9a-f-]{16,64})(?:\/(input|resize|restart|stream))?$/);
  if (shellMatch) {
    const [, shellId, action] = shellMatch;
    const shell = shells.get(shellId);
    if (!action && req.method === "DELETE") {
      if (!shell) return sendJson(res, 404, { error: "shell not found" });
      return sendJson(res, 200, shells.kill(shellId));
    }
    if (action === "stream" && req.method === "GET") {
      const ticket = url.searchParams.get("ticket");
      const bearerOk = shellAuthOk(req);
      const ticketOk = Boolean(TOKEN) && !bearerOk && consumeSseTicket(ticket, shellId);
      if (!bearerOk && !ticketOk) {
        if (ticket) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
          res.write(`data: ${JSON.stringify({ kind: "ticket-expired", shellId })}\n\n`);
          return res.end();
        }
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "unauthorized" }));
      }
      if (!shell) return sendJson(res, 404, { error: "shell not found" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
      const write = (event) => {
        if (event.seq) res.write(`id: ${event.seq}\n`);
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      let cursor = Number(url.searchParams.get("lastSeq")) || 0;
      const lastIdHeader = req.headers["last-event-id"];
      if (lastIdHeader && Number(lastIdHeader) > cursor) cursor = Number(lastIdHeader);
      // scrollback replay first (refresh persistence), then live output
      for (const event of shells.replay(shell, cursor)) write(event);
      write({ kind: "hello", shell: shells.view(shell), latest: shell.seq });
      if (shell.status !== "running") {
        write({ kind: "exit", exitCode: shell.exitCode, reason: shell.exitReason });
        return res.end();
      }
      shell.subscribers.add(write);
      const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
      req.on("close", () => { clearInterval(heartbeat); shell.subscribers.delete(write); });
      return;
    }
    if (!shell) return sendJson(res, 404, { error: "shell not found" });
    if (action === "restart" && req.method === "POST") {
      return sendJson(res, 200, { shell: shells.restart(shellId) });
    }
    if ((action === "input" || action === "resize") && req.method === "POST") {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: "invalid JSON body" }); }
      try {
        const view = action === "input"
          ? shells.input(shellId, body.data)
          : shells.resize(shellId, body.cols, body.rows);
        return sendJson(res, 200, { shell: view });
      } catch (e) {
        return sendJson(res, e.status || 500, { error: e.message });
      }
    }
  }
  if (route === "/api/shell-ticket" && req.method === "POST") {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: "invalid JSON body" }); }
    const shellId = String(body.shellId || "");
    if (!shells.get(shellId)) return sendJson(res, 404, { error: "shell not found" });
    return sendJson(res, 200, { ticket: issueSseTicket(shellId) });
  }

  // ZWUI-104: realtime ticket (same single-use ticket discipline as the
  // per-job SSE; scope key is the literal "realtime")
  if (route === "/api/realtime-ticket" && req.method === "POST") {
    return sendJson(res, 200, { ticket: issueSseTicket("realtime") });
  }

  // ZWUI-104: the single realtime channel. Replay from the client's
  // cursor first (gap -> explicit resync marker), then live events.
  // Auth: bearer or single-use ?ticket= (EventSource cannot set headers).
  if (route === "/api/realtime" && req.method === "GET") {
    const ticket = url.searchParams.get("ticket");
    const bearerOk = isAuthorized(req);
    const ticketOk = !bearerOk && consumeSseTicket(ticket, "realtime");
    if (!bearerOk && !ticketOk) {
      if (ticket) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
        res.write(`data: ${JSON.stringify({ kind: "ticket-expired" })}\n\n`);
        return res.end();
      }
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    let cursor = Number(url.searchParams.get("lastEventId")) || 0;
    const lastIdHeader = req.headers["last-event-id"];
    if (lastIdHeader && Number(lastIdHeader) > cursor) cursor = Number(lastIdHeader);
    const write = (event) => {
      res.write(`id: ${event.seq}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const { events, gap, latest } = jobs.realtime.replay(cursor);
    if (gap) res.write(`data: ${JSON.stringify({ kind: "resync", latest })}\n\n`);
    for (const event of events) write(event);
    res.write(`data: ${JSON.stringify({ kind: "hello", latest })}\n\n`);
    const unsubscribe = jobs.realtime.subscribe(write);
    // Seed the shared-store signature NOW (not on the 5s mtime tick): a
    // desktop write landing before the first tick would otherwise be
    // absorbed into the seed signature and never published live.
    checkStoreChanged();
    // data ping (not just a comment) so the client can show last-event age
    const heartbeat = setInterval(() => {
      try { res.write(`data: ${JSON.stringify({ kind: "ping", at: Date.now() })}\n\n`); } catch {}
    }, 15_000);
    req.on("close", () => { clearInterval(heartbeat); unsubscribe(); });
    return;
  }

  // SSE ticket: the browser exchanges its bearer token for a short-lived,
  // job-scoped ticket so EventSource never carries the token in a URL.
  if (route === "/api/sse-ticket" && req.method === "POST") {
    const body = JSON.parse(await readBody(req));
    const jobId = String(body.jobId || "");
    if (!/^[0-9a-f-]{16,64}$/.test(jobId) || !jobs.get(jobId)) {
      return sendJson(res, 404, { error: "job not found" });
    }
    return sendJson(res, 200, { ticket: issueSseTicket(jobId) });
  }

  // SSE: stream job events. Auth: bearer header or ?ticket= from /api/sse-ticket
  // (EventSource cannot set headers; the ticket avoids URL token leakage and
  // ZWUI-061 makes it single-use — reconnects fetch a fresh one).
  // ZWUI-008 v2: numbered events, Last-Event-ID replay, explicit ticket-expiry
  // and terminal `done` re-delivery.
  const eventsMatch = route.match(/^\/api\/events\/([0-9a-f-]+)$/);
  if (eventsMatch && req.method === "GET") {
    const jobId = eventsMatch[1];
    const ticket = url.searchParams.get("ticket");
    const bearerOk = isAuthorized(req);
    // consume on first use — a replayed/expired/foreign ticket is invalid
    const ticketOk = !bearerOk && consumeSseTicket(ticket, jobId);
    if (!bearerOk && !ticketOk) {
      if (ticket) {
        // distinguishable from missing auth so clients can rotate: a stale,
        // used, or wrong-job ticket gets a ticket-expired event, then the
        // stream ends (the client fetches a fresh ticket and reconnects)
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write(`data: ${JSON.stringify({ kind: "ticket-expired", jobId })}\n\n`);
        return res.end();
      }
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    const job = jobs.get(jobId);
    if (!job) return sendJson(res, 404, { error: "job not found" });

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let cursor = Number(url.searchParams.get("lastEventId")) || 0;
    const lastIdHeader = req.headers["last-event-id"];
    if (lastIdHeader && Number(lastIdHeader) > cursor) cursor = Number(lastIdHeader);

    const write = (event) => {
      if (event.id) res.write(`id: ${event.id}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    // replay from the client's cursor (bounded by the job's buffer)
    if (cursor > 0) {
      for (const event of jobs.replay(jobId, cursor) || []) write(event);
    } else {
      for (const event of job.lines) write(event);
    }

    const terminal = job.status && TERMINAL_STATUS.has(job.status);
    if (terminal) {
      // ensure `done` is always the last event on a completed stream — with
      // the same authoritative contract as the live terminal event
      if (!job.lines.some((e) => e.kind === "done")) {
        write({
          kind: "done", exitCode: job.exitCode, error: job.error, sessionId: job.sessionId,
          status: job.status, timedOut: job.timedOut, cancelRequested: job.cancelRequested, killSignal: job.killSignal,
        });
      }
      return res.end();
    }
    job.subscribers.add(write);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
    const drop = () => {
      clearInterval(heartbeat);
      job.subscribers.delete(write);
    };
    req.on("close", drop);
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

// ---------- server ----------

const server = createServer(async (req, res) => {
  let url;
  try {
    // URL construction is INSIDE the guarded path: a malformed request
    // target or Host header throws here, and a throw escaping this callback
    // is an uncaught exception that takes the whole process down — before
    // authentication is even reached. Answer 400 instead.
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    return sendJson(res, 400, { error: "malformed request" });
  }
  try {
    if (url.pathname.startsWith("/api/")) {
      if (url.pathname === "/api/bootstrap" && req.method === "GET") {
        return sendJson(res, 200, {
          authRequired: Boolean(TOKEN),
          serverVersion: "0.1.0",
        });
      }
      // SSE authenticates inside handleApi (bearer OR short-lived ticket)
      const isSse = (/^\/api\/events\/[0-9a-f-]+$/.test(url.pathname) || url.pathname === "/api/realtime" || /^\/api\/shells\/[0-9a-f-]+\/stream$/.test(url.pathname)) && req.method === "GET";
      if (!isSse && !isAuthorized(req)) return sendJson(res, 401, { error: "unauthorized" });
      return await handleApi(req, res, url);
    }
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    return serveStatic(res, url.pathname);
  } catch (e) {
    sendJson(res, e.status || 500, { error: e.message || "internal error" });
  }
});

// ZWUI-104: shared-store watcher — a desktop-started turn, rename, or new
// session changes the recent signature; publish it so open web views
// refresh the sidebar/transcript live instead of on the 10-30s polls.
let storeSignature = null;
let storeMtime = 0;
let storeSeedFailed = false; // a seed attempt failed: recovery must publish
let storeRetryTimer = null;
function scheduleStoreRetry() {
  if (storeRetryTimer) return;
  // async retry off the request path: the DB read itself is tight-bound
  // (DB_BUSY_TIMEOUT_MS), so retrying here never blocks the event loop
  storeRetryTimer = setTimeout(() => { storeRetryTimer = null; checkStoreChanged(); }, 250);
  storeRetryTimer.unref();
}
function checkStoreChanged() {
  if (!jobs.realtime.subscriberCount) { storeSignature = null; storeSeedFailed = false; return; }
  let rows;
  try {
    rows = store.recent(ALLOWED_ROOTS, 50);
  } catch {
    // DB missing/locked: fail fast (tight bound), retry asynchronously —
    // a failed SEED must not absorb the first live update on recovery
    if (!storeSignature) storeSeedFailed = true;
    scheduleStoreRetry();
    return;
  }
  const signature = new Map(rows.map((r) => [r.id, `${r.updatedAt}|${r.title || ""}`]));
  if (storeSignature) {
    const changed = [];
    for (const [id, sig] of signature) if (storeSignature.get(id) !== sig) changed.push(id);
    for (const id of storeSignature.keys()) if (!signature.has(id)) changed.push(id);
    if (changed.length) {
      jobs.realtime.publish("session.updated", { sessionIds: changed });
    }
  } else if (storeSeedFailed) {
    // seed recovered after a failure: whatever changed while we were
    // blind is the first live update — publish it, don't absorb it
    storeSeedFailed = false;
    if (signature.size) jobs.realtime.publish("session.updated", { sessionIds: [...signature.keys()] });
  }
  storeSignature = signature;
}
// Event-driven, not a tight poll: a 2s DB read loop collided with other
// writers ("database is locked" in rollback-journal mode). fs.watch +
// 400ms debounce queries only after a write burst settles; a slow mtime
// fallback covers filesystems where watch events get dropped.
let storeDebounce = null;
const scheduleStoreCheck = () => {
  if (storeDebounce) clearTimeout(storeDebounce);
  storeDebounce = setTimeout(() => { storeDebounce = null; checkStoreChanged(); }, 400);
  storeDebounce.unref();
};
try {
  const dbPath = cliStatus().dbPath;
  const watcher = watch(dirname(dbPath), (_event, filename) => {
    if (!filename || String(filename).startsWith(basename(dbPath))) scheduleStoreCheck();
  });
  watcher.unref();
} catch { /* DB dir may not exist yet — mtime fallback below still runs */ }
const storeWatcher = setInterval(() => {
  if (!jobs.realtime.subscriberCount) { storeSignature = null; storeMtime = 0; return; }
  try {
    const dbPath = cliStatus().dbPath;
    const mtime = Math.max(
      statSync(dbPath).mtimeMs,
      existsSync(dbPath + "-wal") ? statSync(dbPath + "-wal").mtimeMs : 0,
    );
    if (mtime !== storeMtime) { storeMtime = mtime; scheduleStoreCheck(); }
    else if (!storeSignature) checkStoreChanged(); // first subscriber: seed signature
  } catch { /* DB not created yet */ }
}, Number(process.env.ZCODE_STORE_WATCH_MS || 5000));
storeWatcher.unref();

server.listen(PORT, HOST, () => {
  const cli = cliStatus();
  const runtime = cliRuntimeStatus();
  console.log(`zcode-web listening on http://${HOST}:${PORT}`);
  console.log(`  cli entry : ${cli.entry} (${cli.present ? "found" : "MISSING"})`);
  console.log(`  cli runtime: ${runtime.executable} (${runtime.present ? "found" : "MISSING"}${runtime.isExplicit ? ", explicit ZCODE_CLI_NODE" : ", inherited"})`);
  console.log(`  zcode home: ${config.zcodeHome}`);
  console.log(`  sessions db: ${cli.dbPath} (${cli.dbPresent ? "found" : "not yet created"})`);
  console.log(`  workspace : ${WORKSPACE_ROOT}`);
  // ZWUI-088: name the UI surface actually served — a default-mode server
  // with no web/dist used to fall back to the legacy page with nothing logged
  const ui = uiStatus();
  console.log(`  ui        : ${ui.serving}${ui.serving === "modern" ? ` (${WEB_DIST})` : ""}`);
  if (ui.warning) console.log(`  WARNING   : ${ui.warning}`);
  console.log(`  auth      : ${TOKEN ? "bearer token required" : "OPEN (set ZCODE_WEB_TOKEN!)"}`);
});
