#!/usr/bin/env node
// PWA Installability Auditor — zero-dependency Node 18+ script.
// Live installability verification against Chrome's criteria: fetches the
// page, follows the manifest link, parses the manifest, then verifies every
// claim against the live server — each icon URL must return 200 and its
// actual PNG dimensions (read from the IHDR header) must match the declared
// sizes, a maskable icon must exist, start_url must sit inside scope and
// load, display must be installable, and the service-worker script must be
// reachable with a fetch handler. Scored /100 with a published formula.
//
// Usage:
//   node scripts/audit.mjs <page-url | local-dir> [options]
// Options:
//   --json [path]     Write JSON evidence to path (or print JSON to stdout if no path)
//   --origin <url>    Origin for local-dir mode (default https://example.test)
//   --timeout <ms>    Per-fetch timeout (default 20000)
//   --help            Show this help
// Exit codes: 0 = INSTALLABLE (no blockers), 1 = NOT INSTALLABLE (blocker
// found), 2 = usage error.

import { readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";

const VERSION = "1.0.0";
const UA = `PWAInstallabilityAuditor/${VERSION} (zero-dep Node script; single polite fetches)`;
const MAX_FINDINGS_STORED_PER_CLASS = 50;
const MAX_EXAMPLES_IN_REPORT = 10;
const MAX_SCRIPT_SCANS = 5;
const MAX_SW_IMPORTS = 3;
const INSTALLABLE_DISPLAYS = new Set(["standalone", "minimal-ui", "fullscreen", "window-controls-overlay"]);
const KNOWN_DISPLAYS = new Set(["browser", "standalone", "minimal-ui", "fullscreen", "window-controls-overlay"]);

// Published scoring formula: start at 100, deduct per finding, capped per
// class. "blocker" classes are Chrome installability criteria failures (any
// one of them makes the verdict NOT INSTALLABLE); warnings degrade the
// install experience; info items are recorded at 0.
const SCORING = {
  page_fetch_failed:            { per: 25, cap: 25, severity: "blocker", label: "Page could not be fetched (non-200 or network error)" },
  not_https:                    { per: 20, cap: 20, severity: "blocker", label: "Origin is not HTTPS (Chrome requires a secure context)" },
  manifest_link_missing:        { per: 25, cap: 25, severity: "blocker", label: "No <link rel=\"manifest\"> in the page HTML" },
  manifest_fetch_failed:        { per: 25, cap: 25, severity: "blocker", label: "Manifest could not be fetched (non-200 or network error)" },
  manifest_invalid_json:        { per: 25, cap: 25, severity: "blocker", label: "Manifest is not valid JSON" },
  manifest_missing_name:        { per: 15, cap: 15, severity: "blocker", label: "Manifest has neither name nor short_name" },
  manifest_missing_start_url:   { per: 15, cap: 15, severity: "blocker", label: "Manifest has no start_url" },
  start_url_out_of_scope:       { per: 15, cap: 15, severity: "blocker", label: "start_url is outside the manifest scope" },
  start_url_unreachable:        { per: 15, cap: 15, severity: "blocker", label: "start_url does not load (fetch did not return 200)" },
  display_not_installable:      { per: 15, cap: 15, severity: "blocker", label: "display is not installable (needs standalone, minimal-ui, or fullscreen)" },
  icons_missing_192:            { per: 15, cap: 15, severity: "blocker", label: "No icon actually provides 192×192" },
  icons_missing_512:            { per: 15, cap: 15, severity: "blocker", label: "No icon actually provides 512×512" },
  icon_fetch_failed:            { per: 8,  cap: 24, severity: "blocker", label: "Icon URL does not return 200" },
  icon_size_mismatch:           { per: 8,  cap: 24, severity: "blocker", label: "Icon's actual PNG size differs from its declared sizes" },
  maskable_icon_missing:        { per: 10, cap: 10, severity: "blocker", label: "No maskable icon (purpose includes \"maskable\")" },
  service_worker_missing:       { per: 20, cap: 20, severity: "blocker", label: "No serviceWorker.register() found in the page or its scripts" },
  service_worker_unreachable:   { per: 15, cap: 15, severity: "blocker", label: "Service-worker script could not be fetched (non-200)" },
  service_worker_no_fetch_handler: { per: 15, cap: 15, severity: "blocker", label: "Service worker has no fetch event handler" },
  prefer_related_applications:  { per: 10, cap: 10, severity: "blocker", label: "prefer_related_applications is true (Chrome prefers the native app)" },
  theme_color_missing:          { per: 3,  cap: 3,  severity: "warning", label: "Manifest theme_color missing" },
  background_color_missing:     { per: 3,  cap: 3,  severity: "warning", label: "Manifest background_color missing" },
  meta_theme_color_missing:     { per: 2,  cap: 2,  severity: "warning", label: "No <meta name=\"theme-color\"> in the page HTML" },
  apple_touch_icon_missing:     { per: 3,  cap: 3,  severity: "warning", label: "No apple-touch-icon link (iOS home-screen icon)" },
  manifest_content_type:        { per: 3,  cap: 3,  severity: "warning", label: "Manifest served with a non-JSON Content-Type" },
  icon_sizes_missing:           { per: 3,  cap: 12, severity: "warning", label: "Icon entry has no sizes member" },
  icon_not_square:              { per: 2,  cap: 8,  severity: "warning", label: "Icon is not square" },
  icon_invalid_image:           { per: 5,  cap: 15, severity: "warning", label: "Icon returned 200 but is not a readable PNG (bad signature/IHDR)" },
  maskable_icon_small:          { per: 3,  cap: 3,  severity: "warning", label: "Maskable icon is smaller than 512×512" },
  service_worker_url_unknown:   { per: 5,  cap: 5,  severity: "warning", label: "serviceWorker.register() found but its URL is not a string literal" },
  icon_dimensions_unverified:   { per: 0,  cap: 0,  severity: "info",    label: "Non-PNG icon: dimensions taken from declared sizes (not byte-verified)" },
  manifest_id_missing:          { per: 0,  cap: 0, severity: "info",    label: "Manifest id missing (defaults to start_url; explicit id recommended)" },
  manifest_description_missing: { per: 0,  cap: 0, severity: "info",    label: "Manifest description missing" },
  screenshots_missing:          { per: 0,  cap: 0, severity: "info",    label: "No screenshots (richer install UI unavailable)" },
  scope_defaulted:              { per: 0,  cap: 0, severity: "info",    label: "scope missing — defaulted from start_url" },
};

const FIX_HINTS = {
  not_https: "Serve the app over HTTPS (or test on localhost, which Chrome treats as a secure context).",
  manifest_link_missing: "Add <link rel=\"manifest\" href=\"/manifest.webmanifest\"> to the page <head>.",
  manifest_fetch_failed: "The manifest URL must return 200. Check the path, redirects, and server rules.",
  manifest_invalid_json: "Fix the JSON syntax — Chrome discards a manifest it cannot parse.",
  manifest_missing_name: "Add \"name\" (full app name) and \"short_name\" (home-screen label) to the manifest.",
  manifest_missing_start_url: "Add \"start_url\" pointing at the app entry page (e.g. \"/\" or \"/app/\").",
  start_url_out_of_scope: "start_url must be inside scope. Widen scope or move start_url under it.",
  start_url_unreachable: "start_url must load with HTTP 200. Fix the route or point start_url at a page that exists.",
  display_not_installable: "Set \"display\": \"standalone\" (or minimal-ui/fullscreen). \"browser\" and a missing display are not installable.",
  icons_missing_192: "Ship a real 192×192 PNG icon and declare it in the manifest icons array.",
  icons_missing_512: "Ship a real 512×512 PNG icon (needed for the splash screen and install UI).",
  icon_fetch_failed: "Every icon src must resolve with HTTP 200 — fix the path or upload the file.",
  icon_size_mismatch: "Declared sizes must equal the file's real pixel size. Regenerate the icon at the declared size or correct the sizes member.",
  maskable_icon_missing: "Add a 512×512 icon with \"purpose\": \"maskable\" (keep artwork inside the safe zone) so Android adaptive icons do not letterbox it.",
  service_worker_missing: "Register a service worker: navigator.serviceWorker.register('/sw.js').",
  service_worker_unreachable: "The registered service-worker script must return 200 at its URL.",
  service_worker_no_fetch_handler: "Add a fetch handler (self.addEventListener('fetch', ...)) — Chrome requires one for installability.",
  prefer_related_applications: "Remove \"prefer_related_applications\": true (or set it false) if you want Chrome to offer the PWA install.",
  theme_color_missing: "Add \"theme_color\" to the manifest so the installed app's chrome matches your brand.",
  background_color_missing: "Add \"background_color\" to the manifest for the splash screen background.",
  meta_theme_color_missing: "Add <meta name=\"theme-color\" content=\"#...\"> so browser chrome is themed before the manifest loads.",
  apple_touch_icon_missing: "Add <link rel=\"apple-touch-icon\" href=\"/icon-192.png\"> for iOS home-screen installs.",
  manifest_content_type: "Serve the manifest as application/manifest+json (or application/json).",
  icon_sizes_missing: "Declare \"sizes\": \"192x192\" (etc.) on every icon entry.",
  icon_not_square: "Use square icons — Chrome crops or pads non-square artwork.",
  icon_invalid_image: "The icon URL returned bytes that are not a valid PNG. Re-export the file as PNG.",
  maskable_icon_small: "Make the maskable icon 512×512 so adaptive-icon masks stay sharp.",
};

// ---------- argument parsing ----------

function parseArgs(argv) {
  const opts = { target: null, json: undefined, origin: null, timeout: 20000, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { opts.json = next; i++; } else opts.json = "-";
    } else if (a === "--origin") opts.origin = argv[++i];
    else if (a === "--timeout") opts.timeout = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
    else if (!opts.target) opts.target = a;
    else throw new Error(`Unexpected extra argument: ${a}`);
  }
  return opts;
}

// ---------- fetching / reading ----------

async function fetchBytes(url, timeoutMs, accept) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: accept || "*/*" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      finalUrl: res.url,
      contentType: res.headers.get("content-type"),
      bytes: buf,
      byteLength: buf.length,
      error: null,
      fetch_ms: Date.now() - started,
    };
  } catch (e) {
    return { ok: false, status: null, finalUrl: url, contentType: null, bytes: null, byteLength: 0, error: String(e && e.message ? e.message : e), fetch_ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function readLocalBytes(path) {
  try {
    const buf = readFileSync(path);
    return { ok: true, status: null, finalUrl: path, contentType: null, bytes: buf, byteLength: buf.length, error: null, fetch_ms: null };
  } catch (e) {
    return { ok: false, status: null, finalUrl: path, contentType: null, bytes: null, byteLength: 0, error: String(e && e.message ? e.message : e), fetch_ms: null };
  }
}

// ---------- findings bookkeeping ----------

class Auditor {
  constructor() {
    this.counts = {};
    this.findings = [];
    this.storedPerClass = {};
    for (const k of Object.keys(SCORING)) { this.counts[k] = 0; this.storedPerClass[k] = 0; }
  }
  add(cls, subject, message) {
    this.counts[cls]++;
    if (this.storedPerClass[cls] < MAX_FINDINGS_STORED_PER_CLASS) {
      this.findings.push({ class: cls, severity: SCORING[cls].severity, subject: subject ?? null, message });
      this.storedPerClass[cls]++;
    }
  }
  score() {
    const deductions = [];
    let total = 0;
    for (const [cls, spec] of Object.entries(SCORING)) {
      const count = this.counts[cls];
      const deducted = Math.min(spec.cap, count * spec.per);
      if (count > 0) deductions.push({ class: cls, label: spec.label, count, per_unit: spec.per, cap: spec.cap, deducted });
      total += deducted;
    }
    return { value: Math.max(0, 100 - total), max: 100, total_deducted: total, deductions };
  }
  blockers() {
    return this.findings.filter((f) => f.severity === "blocker");
  }
  hasBlocker() {
    return Object.entries(this.counts).some(([cls, c]) => c > 0 && SCORING[cls].severity === "blocker");
  }
  countBySeverity(sev) {
    return Object.entries(this.counts).filter(([c, n]) => n > 0 && SCORING[c].severity === sev).reduce((s, [, n]) => s + n, 0);
  }
}

// ---------- HTML scanning (regex-level, deliberate and documented) ----------

function parseAttrs(tagInner) {
  const attrs = {};
  const re = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tagInner)) !== null) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  return attrs;
}

function findLinks(html) {
  const links = [];
  const re = /<link\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) links.push(parseAttrs(m[0]));
  return links;
}

function findMetaThemeColor(html) {
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = parseAttrs(m[0]);
    if ((attrs.name || "").toLowerCase() === "theme-color") return attrs.content ?? "";
  }
  return null;
}

function findScriptSrcs(html) {
  const srcs = [];
  const re = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = re.exec(html)) !== null) srcs.push(m[1] ?? m[2]);
  return srcs;
}

// Returns { found: bool, url: string|null } — url null means a register()
// call exists but its argument is not a string literal.
function findSwRegister(text) {
  const literal = /serviceWorker\s*\.\s*register\s*\(\s*['"`]([^'"`]+)['"`]/.exec(text);
  if (literal) return { found: true, url: literal[1] };
  if (/serviceWorker\s*\.\s*register\s*\(/.test(text)) return { found: true, url: null };
  return { found: false, url: null };
}

function hasFetchHandler(swText) {
  return /addEventListener\(\s*['"]fetch['"]/.test(swText) || /\bonfetch\s*=/.test(swText);
}

function findImportScripts(swText) {
  const urls = [];
  const re = /importScripts\(\s*['"`]([^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(swText)) !== null) urls.push(m[1]);
  return urls;
}

// ---------- PNG IHDR ----------

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function parsePngDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIG[i]) return null;
  const ihdrType = buf.toString("ascii", 12, 16);
  if (ihdrType !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

function looksLikePng(buf) {
  if (!buf || buf.length < 8) return false;
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIG[i]) return false;
  return true;
}

// ---------- manifest helpers ----------

function parseSizes(sizes) {
  if (typeof sizes !== "string") return { list: [], any: false, missing: true };
  const tokens = sizes.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = [];
  let any = false;
  for (const t of tokens) {
    if (t === "any") any = true;
    else {
      const m = /^(\d+)x(\d+)$/.exec(t);
      if (m) list.push({ w: Number(m[1]), h: Number(m[2]), label: t });
    }
  }
  return { list, any, missing: tokens.length === 0 };
}

function defaultScope(startUrl) {
  const u = new URL(startUrl.href);
  const idx = u.pathname.lastIndexOf("/");
  u.pathname = idx >= 0 ? u.pathname.slice(0, idx + 1) : "/";
  u.search = "";
  u.hash = "";
  return u;
}

function isLocalhostHost(host) {
  const h = host.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h.endsWith(".localhost");
}

// ---------- local-mode file mapping ----------

function localPathFor(dir, urlPathname) {
  let p;
  try { p = decodeURIComponent(urlPathname); } catch { p = urlPathname; }
  const rel = p.replace(/^\/+/, "");
  const candidates = [];
  if (rel === "" || rel.endsWith("/")) candidates.push(join(dir, rel, "index.html"));
  else {
    candidates.push(join(dir, rel));
    candidates.push(join(dir, rel, "index.html"));
    if (!/\.[a-z0-9]+$/i.test(rel)) candidates.push(join(dir, `${rel}.html`));
  }
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return { path: c, exists: true };
  }
  return { path: candidates[0], exists: false };
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.target) {
    console.log(`PWA Installability Auditor v${VERSION}\n\nUsage: node scripts/audit.mjs <page-url | local-dir> [options]\n  --json [path]     JSON evidence (to path, or stdout if no path)\n  --origin <url>    Origin for local-dir mode (default https://example.test)\n  --timeout <ms>    Per-fetch timeout (default 20000)\nExit: 0 INSTALLABLE, 1 NOT INSTALLABLE (blocker found), 2 usage error.`);
    process.exit(opts.help ? 0 : 2);
  }
  const auditor = new Auditor();
  const notes = [];

  const isLive = /^https?:\/\//i.test(opts.target);
  let mode, origin, pageUrl, localDir = null, localHtmlRel = "index.html";

  if (isLive) {
    mode = "live";
    const u = new URL(opts.target);
    origin = u.origin;
    pageUrl = u.href;
  } else {
    mode = "local";
    const p = resolve(opts.target);
    if (!existsSync(p)) { console.error(`Target not found: ${opts.target}`); process.exit(2); }
    if (statSync(p).isDirectory()) {
      localDir = p;
      localHtmlRel = "index.html";
    } else {
      localDir = dirname(p);
      localHtmlRel = basename(p);
    }
    origin = opts.origin ? new URL(opts.origin).origin : "https://example.test";
    pageUrl = `${origin}/${localHtmlRel}`;
    if (!opts.origin) notes.push(`Local mode: origin assumed ${origin} (pass --origin to audit a specific production origin). A missing local file is reported as the equivalent of an HTTP 404.`);
  }
  const originUrl = new URL(origin);
  // Base for resolving relative references found in the page: the final URL
  // after redirects in live mode, the pseudo page URL in local mode.
  let pageBaseUrl = pageUrl;

  // Resource loader: live fetch or local file read, same shape either way.
  async function loadResource(absUrl, accept) {
    if (mode === "live") return fetchBytes(absUrl, opts.timeout, accept);
    const u = new URL(absUrl);
    if (u.origin !== origin) {
      return { ok: false, status: null, finalUrl: absUrl, contentType: null, bytes: null, byteLength: 0, error: "cross-origin resource not present in local directory", fetch_ms: null };
    }
    const mapped = localPathFor(localDir, u.pathname);
    if (!mapped.exists) {
      return { ok: false, status: null, finalUrl: mapped.path, contentType: null, bytes: null, byteLength: 0, error: `local file not found: ${mapped.path}`, fetch_ms: null };
    }
    return readLocalBytes(mapped.path);
  }

  // --- HTTPS / secure context ---
  const secureContext = originUrl.protocol === "https:" || isLocalhostHost(originUrl.host);
  if (!secureContext) {
    auditor.add("not_https", origin, `Origin ${origin} is plain HTTP and not localhost — Chrome requires HTTPS for installability`);
  } else if (originUrl.protocol !== "https:") {
    notes.push(`Origin ${origin} is HTTP on localhost — Chrome treats localhost as a secure context, so the HTTPS criterion passes.`);
  }

  // --- page fetch ---
  let page;
  if (mode === "live") {
    page = await fetchBytes(pageUrl, opts.timeout, "text/html, */*");
  } else {
    const mapped = localPathFor(localDir, `/${localHtmlRel}`);
    page = mapped.exists
      ? readLocalBytes(mapped.path)
      : { ok: false, status: null, finalUrl: mapped.path, contentType: null, bytes: null, byteLength: 0, error: `local file not found: ${mapped.path}`, fetch_ms: null };
  }
  const pageRecord = {
    url: pageUrl,
    status: page.status,
    final_url: page.finalUrl,
    bytes: page.byteLength,
    fetch_ms: page.fetch_ms,
    fetch_error: page.error,
    manifest_href: null,
    theme_color_meta: null,
    apple_touch_icon: null,
  };
  let html = "";
  if (mode === "live" && page.finalUrl) pageBaseUrl = page.finalUrl;
  if (!page.ok || !page.bytes) {
    auditor.add("page_fetch_failed", pageUrl, mode === "live"
      ? `Page fetch failed (status ${page.status ?? "network error"}${page.error ? `: ${page.error}` : ""})`
      : `Page file not readable (${page.error ?? "missing"})`);
  } else {
    html = page.bytes.toString("utf8");
  }

  // --- HTML-level checks ---
  let manifestHref = null;
  if (html) {
    const links = findLinks(html);
    for (const link of links) {
      const relTokens = (link.rel || "").toLowerCase().split(/\s+/);
      if (relTokens.includes("manifest") && link.href) manifestHref = link.href;
      if (relTokens.includes("apple-touch-icon") && link.href) pageRecord.apple_touch_icon = link.href;
    }
    pageRecord.manifest_href = manifestHref;
    pageRecord.theme_color_meta = findMetaThemeColor(html);
    if (pageRecord.theme_color_meta === null) {
      auditor.add("meta_theme_color_missing", pageUrl, "Page has no <meta name=\"theme-color\">");
    }
    if (!pageRecord.apple_touch_icon) {
      auditor.add("apple_touch_icon_missing", pageUrl, "Page has no <link rel=\"apple-touch-icon\">");
    }
    if (!manifestHref) {
      auditor.add("manifest_link_missing", pageUrl, "Page HTML contains no <link rel=\"manifest\"> — Chrome cannot discover a manifest");
    }
  }

  // --- manifest fetch + parse ---
  const manifestRecord = {
    url: null, status: null, final_url: null, content_type: null, bytes: 0,
    fetch_ms: null, fetch_error: null, valid_json: false, parse_error: null, members: null,
  };
  let manifest = null;
  let manifestUrl = null;
  if (manifestHref) {
    manifestUrl = new URL(manifestHref, pageBaseUrl).href;
    manifestRecord.url = manifestUrl;
    const mf = await loadResource(manifestUrl, "application/manifest+json, application/json, */*");
    manifestRecord.status = mf.status;
    manifestRecord.final_url = mf.finalUrl;
    manifestRecord.content_type = mf.contentType;
    manifestRecord.bytes = mf.byteLength;
    manifestRecord.fetch_ms = mf.fetch_ms;
    manifestRecord.fetch_error = mf.error;
    if (!mf.ok || !mf.bytes) {
      auditor.add("manifest_fetch_failed", manifestUrl, mode === "live"
        ? `Manifest fetch failed (status ${mf.status ?? "network error"}${mf.error ? `: ${mf.error}` : ""})`
        : `Manifest file not readable (${mf.error ?? "missing"}) — equivalent of HTTP 404`);
    } else {
      if (mode === "live" && mf.contentType && !/(json|manifest|text\/plain|octet-stream)/i.test(mf.contentType)) {
        auditor.add("manifest_content_type", manifestUrl, `Manifest served as "${mf.contentType}" — expected application/manifest+json or application/json`);
      }
      try {
        manifest = JSON.parse(mf.bytes.toString("utf8"));
        if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("manifest JSON is not an object");
        manifestRecord.valid_json = true;
        manifestUrl = mf.finalUrl && /^https?:\/\//i.test(mf.finalUrl) ? mf.finalUrl : manifestUrl;
      } catch (e) {
        manifestRecord.parse_error = String(e.message || e);
        auditor.add("manifest_invalid_json", manifestUrl, `Manifest JSON parse failed: ${manifestRecord.parse_error}`);
        manifest = null;
      }
    }
  }

  // --- manifest member checks ---
  const iconRecords = [];
  let startUrlRecord = { raw: null, resolved: null, scope: null, scope_defaulted: false, in_scope: null, status: null, final_url: null, fetch_ms: null, fetch_error: null };
  let effectiveDisplay = null;

  if (manifest) {
    const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
    const shortName = typeof manifest.short_name === "string" ? manifest.short_name.trim() : "";
    manifestRecord.members = {
      name: manifest.name ?? null,
      short_name: manifest.short_name ?? null,
      id: manifest.id ?? null,
      start_url: manifest.start_url ?? null,
      scope: manifest.scope ?? null,
      display: manifest.display ?? null,
      display_override: manifest.display_override ?? null,
      theme_color: manifest.theme_color ?? null,
      background_color: manifest.background_color ?? null,
      description: manifest.description ?? null,
      prefer_related_applications: manifest.prefer_related_applications ?? null,
      icon_count: Array.isArray(manifest.icons) ? manifest.icons.length : 0,
      screenshot_count: Array.isArray(manifest.screenshots) ? manifest.screenshots.length : 0,
    };
    if (!name && !shortName) {
      auditor.add("manifest_missing_name", manifestUrl, "Manifest has neither a non-empty name nor short_name");
    }
    if (manifest.prefer_related_applications === true) {
      auditor.add("prefer_related_applications", manifestUrl, "prefer_related_applications is true — Chrome will prefer the related native app over offering the PWA install");
    }
    if (typeof manifest.theme_color !== "string" || !manifest.theme_color.trim()) {
      auditor.add("theme_color_missing", manifestUrl, "Manifest has no theme_color");
    }
    if (typeof manifest.background_color !== "string" || !manifest.background_color.trim()) {
      auditor.add("background_color_missing", manifestUrl, "Manifest has no background_color");
    }
    if (typeof manifest.id !== "string" || !manifest.id.trim()) {
      auditor.add("manifest_id_missing", manifestUrl, "Manifest has no id member (Chrome defaults the identity to start_url)");
    }
    if (typeof manifest.description !== "string" || !manifest.description.trim()) {
      auditor.add("manifest_description_missing", manifestUrl, "Manifest has no description");
    }
    if (!Array.isArray(manifest.screenshots) || manifest.screenshots.length === 0) {
      auditor.add("screenshots_missing", manifestUrl, "Manifest has no screenshots — Chrome's richer install UI cannot show app previews");
    }

    // display (display_override wins when it names a display Chrome knows)
    let displaySource = "display";
    if (Array.isArray(manifest.display_override)) {
      const override = manifest.display_override.find((d) => typeof d === "string" && KNOWN_DISPLAYS.has(d.toLowerCase()));
      if (override) { effectiveDisplay = override.toLowerCase(); displaySource = "display_override"; }
    }
    if (!effectiveDisplay) {
      effectiveDisplay = typeof manifest.display === "string" ? manifest.display.toLowerCase() : null;
    }
    manifestRecord.members.effective_display = effectiveDisplay;
    if (!effectiveDisplay || !INSTALLABLE_DISPLAYS.has(effectiveDisplay)) {
      auditor.add("display_not_installable", manifestUrl, effectiveDisplay
        ? `Effective display "${effectiveDisplay}" (from ${displaySource}) is not installable — Chrome needs standalone, minimal-ui, or fullscreen`
        : "Manifest has no usable display member — Chrome falls back to \"browser\", which is not installable");
    }

    // start_url + scope
    const startRaw = typeof manifest.start_url === "string" ? manifest.start_url.trim() : "";
    if (!startRaw) {
      auditor.add("manifest_missing_start_url", manifestUrl, "Manifest has no start_url");
    } else {
      const resolvedStart = new URL(startRaw, manifestUrl);
      startUrlRecord.raw = startRaw;
      startUrlRecord.resolved = resolvedStart.href;
      let scopeUrl;
      if (typeof manifest.scope === "string" && manifest.scope.trim()) {
        scopeUrl = new URL(manifest.scope.trim(), manifestUrl);
      } else {
        scopeUrl = defaultScope(resolvedStart);
        startUrlRecord.scope_defaulted = true;
        auditor.add("scope_defaulted", manifestUrl, `No scope member — scope defaults to ${scopeUrl.href} (derived from start_url)`);
      }
      startUrlRecord.scope = scopeUrl.href;
      const inScope = resolvedStart.origin === scopeUrl.origin && resolvedStart.pathname.startsWith(scopeUrl.pathname);
      startUrlRecord.in_scope = inScope;
      if (!inScope) {
        auditor.add("start_url_out_of_scope", resolvedStart.href, `start_url ${resolvedStart.href} is outside scope ${scopeUrl.href}`);
      }
      const sf = await loadResource(resolvedStart.href, "text/html, */*");
      startUrlRecord.status = sf.status;
      startUrlRecord.final_url = sf.finalUrl;
      startUrlRecord.fetch_ms = sf.fetch_ms;
      startUrlRecord.fetch_error = sf.error;
      if (!sf.ok) {
        auditor.add("start_url_unreachable", resolvedStart.href, mode === "live"
          ? `start_url fetch did not return 200 (status ${sf.status ?? "network error"}${sf.error ? `: ${sf.error}` : ""})`
          : `start_url maps to no local file (${sf.error ?? "missing"}) — equivalent of HTTP 404`);
      }
    }

    // icons
    const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
    let provides192 = false;
    let provides512 = false;
    let maskableBest = 0;
    let maskablePresent = false;
    for (const icon of icons) {
      const src = typeof icon?.src === "string" ? icon.src : "";
      const purposeTokens = typeof icon?.purpose === "string" ? icon.purpose.toLowerCase().split(/\s+/).filter(Boolean) : ["any"];
      const declared = parseSizes(icon?.sizes);
      const rec = {
        src: src || null,
        resolved_url: null,
        status: null,
        final_url: null,
        bytes: 0,
        fetch_ms: null,
        fetch_error: null,
        declared_sizes: typeof icon?.sizes === "string" ? icon.sizes : null,
        type: typeof icon?.type === "string" ? icon.type : null,
        purpose: purposeTokens,
        format: null,
        actual_width: null,
        actual_height: null,
        dimensions_verified: false,
        fetched_ok: false,
      };
      iconRecords.push(rec);
      if (!src) {
        auditor.add("icon_fetch_failed", "(icon without src)", "Icon entry has no src — it cannot be fetched");
        continue;
      }
      const resolved = new URL(src, manifestUrl).href;
      rec.resolved_url = resolved;
      if (declared.missing) {
        auditor.add("icon_sizes_missing", resolved, `Icon ${src} declares no sizes member`);
      }
      const fetched = await loadResource(resolved, "image/png, image/*, */*");
      rec.status = fetched.status;
      rec.final_url = fetched.finalUrl;
      rec.bytes = fetched.byteLength;
      rec.fetch_ms = fetched.fetch_ms;
      rec.fetch_error = fetched.error;
      rec.fetched_ok = fetched.ok;
      if (!fetched.ok || !fetched.bytes) {
        auditor.add("icon_fetch_failed", resolved, mode === "live"
          ? `Icon fetch failed (status ${fetched.status ?? "network error"}${fetched.error ? `: ${fetched.error}` : ""})`
          : `Icon file not readable (${fetched.error ?? "missing"}) — equivalent of HTTP 404`);
        continue;
      }
      const isPngType = (rec.type || "").toLowerCase().includes("png");
      const pngDims = parsePngDimensions(fetched.bytes);
      if (pngDims) {
        rec.format = "png";
        rec.actual_width = pngDims.width;
        rec.actual_height = pngDims.height;
        rec.dimensions_verified = true;
        const actualLabel = `${pngDims.width}x${pngDims.height}`;
        const declaredLabels = declared.list.map((s) => s.label);
        if (declared.any) {
          auditor.add("icon_size_mismatch", resolved, `Icon ${src} declares sizes "any" but is a PNG with actual size ${actualLabel} — "any" is only valid for scalable formats`);
        } else if (!declared.missing && !declaredLabels.includes(actualLabel)) {
          auditor.add("icon_size_mismatch", resolved, `Icon ${src} declares ${declaredLabels.join(" ") || "(none)"} but its PNG IHDR says ${actualLabel}`);
        }
        if (pngDims.width !== pngDims.height) {
          auditor.add("icon_not_square", resolved, `Icon ${src} is ${actualLabel} — PWA icons should be square`);
        }
        const minSide = Math.min(pngDims.width, pngDims.height);
        if (minSide >= 192) provides192 = true;
        if (minSide >= 512) provides512 = true;
        if (purposeTokens.includes("maskable")) {
          maskablePresent = true;
          if (minSide > maskableBest) maskableBest = minSide;
        }
      } else {
        if (isPngType || looksLikePng(fetched.bytes) || /\.png($|\?)/i.test(src)) {
          rec.format = "png-unreadable";
          auditor.add("icon_invalid_image", resolved, `Icon ${src} returned 200 but its bytes are not a readable PNG (signature/IHDR check failed)`);
        } else {
          rec.format = (rec.type || "unknown").toLowerCase();
          auditor.add("icon_dimensions_unverified", resolved, `Icon ${src} is ${rec.format} — dimensions taken from declared sizes, not byte-verified (only PNG IHDR is measured)`);
        }
        // Presence falls back to declared sizes for non-PNG icons.
        if (declared.any) {
          provides192 = true;
          provides512 = true;
          if (purposeTokens.includes("maskable")) { maskablePresent = true; maskableBest = Math.max(maskableBest, 512); }
        } else {
          for (const s of declared.list) {
            const minSide = Math.min(s.w, s.h);
            if (minSide >= 192) provides192 = true;
            if (minSide >= 512) provides512 = true;
            if (purposeTokens.includes("maskable")) { maskablePresent = true; if (minSide > maskableBest) maskableBest = minSide; }
          }
        }
      }
    }
    if (!provides192) {
      auditor.add("icons_missing_192", manifestUrl, icons.length === 0
        ? "Manifest has no icons array entries — no 192×192 icon"
        : "No fetched icon actually provides 192×192 (measured from PNG IHDR where available)");
    }
    if (!provides512) {
      auditor.add("icons_missing_512", manifestUrl, icons.length === 0
        ? "Manifest has no icons array entries — no 512×512 icon"
        : "No fetched icon actually provides 512×512 (measured from PNG IHDR where available)");
    }
    if (!maskablePresent) {
      auditor.add("maskable_icon_missing", manifestUrl, "No fetched icon declares purpose \"maskable\"");
    } else if (maskableBest > 0 && maskableBest < 512) {
      auditor.add("maskable_icon_small", manifestUrl, `Largest maskable icon provides ${maskableBest}px — 512×512 recommended`);
    }
    manifestRecord.members.provides_192 = provides192;
    manifestRecord.members.provides_512 = provides512;
    manifestRecord.members.maskable_present = maskablePresent;
    manifestRecord.members.maskable_best_px = maskableBest || null;
  } else if (manifestHref) {
    notes.push("Manifest member checks (name, display, start_url, icons) were skipped because no valid manifest could be parsed — the manifest blocker above is the root cause to fix first.");
  } else if (html) {
    notes.push("Manifest member checks (name, display, start_url, icons) were skipped because the page links no manifest.");
  }

  // --- service worker ---
  const swRecord = {
    registration_found: false,
    registration_source: null,
    script_url: null,
    status: null,
    final_url: null,
    bytes: 0,
    fetch_ms: null,
    fetch_error: null,
    fetch_handler: null,
    scripts_scanned: 0,
    imports_checked: [],
  };
  if (html) {
    let reg = findSwRegister(html);
    if (reg.found) swRecord.registration_source = "inline HTML";
    if (!reg.found) {
      const srcs = findScriptSrcs(html);
      for (const src of srcs.slice(0, MAX_SCRIPT_SCANS)) {
        let scriptUrl;
        try { scriptUrl = new URL(src, pageBaseUrl).href; } catch { continue; }
        if (mode === "live" && new URL(scriptUrl).origin !== origin) continue; // same-origin scripts only
        const sf = await loadResource(scriptUrl, "text/javascript, */*");
        swRecord.scripts_scanned++;
        if (!sf.ok || !sf.bytes) continue;
        const found = findSwRegister(sf.bytes.toString("utf8"));
        if (found.found) {
          reg = found;
          swRecord.registration_source = scriptUrl;
          break;
        }
      }
      if (srcs.length > MAX_SCRIPT_SCANS) notes.push(`Service-worker registration search scanned the HTML plus the first ${MAX_SCRIPT_SCANS} same-origin scripts (${srcs.length} script tags present).`);
    }
    swRecord.registration_found = reg.found;
    if (!reg.found) {
      auditor.add("service_worker_missing", pageUrl, "No serviceWorker.register() call found in the page HTML or its same-origin scripts");
    } else if (!reg.url) {
      auditor.add("service_worker_url_unknown", swRecord.registration_source, "serviceWorker.register() was found but its URL argument is not a string literal, so the worker script could not be fetched and verified");
    } else {
      const swUrl = new URL(reg.url, pageBaseUrl).href;
      swRecord.script_url = swUrl;
      const swf = await loadResource(swUrl, "text/javascript, */*");
      swRecord.status = swf.status;
      swRecord.final_url = swf.finalUrl;
      swRecord.bytes = swf.byteLength;
      swRecord.fetch_ms = swf.fetch_ms;
      swRecord.fetch_error = swf.error;
      if (!swf.ok || !swf.bytes) {
        auditor.add("service_worker_unreachable", swUrl, mode === "live"
          ? `Service-worker script fetch failed (status ${swf.status ?? "network error"}${swf.error ? `: ${swf.error}` : ""})`
          : `Service-worker file not readable (${swf.error ?? "missing"}) — equivalent of HTTP 404`);
      } else {
        const swText = swf.bytes.toString("utf8");
        let handler = hasFetchHandler(swText);
        if (!handler) {
          for (const imp of findImportScripts(swText).slice(0, MAX_SW_IMPORTS)) {
            let impUrl;
            try { impUrl = new URL(imp, swUrl).href; } catch { continue; }
            if (new URL(impUrl).origin !== origin) continue; // same-origin imports only
            const impf = await loadResource(impUrl, "text/javascript, */*");
            swRecord.imports_checked.push(impUrl);
            if (impf.ok && impf.bytes && hasFetchHandler(impf.bytes.toString("utf8"))) { handler = true; break; }
          }
        }
        swRecord.fetch_handler = handler;
        if (!handler) {
          auditor.add("service_worker_no_fetch_handler", swUrl, "Service-worker script contains no fetch event handler (addEventListener('fetch', ...) or onfetch)");
        }
      }
    }
  }

  const score = auditor.score();
  const installable = !auditor.hasBlocker();
  const blockerCount = auditor.countBySeverity("blocker");
  const warningCount = auditor.countBySeverity("warning");
  const infoCount = auditor.countBySeverity("info");

  const summary = {
    score: score.value,
    verdict: installable ? "INSTALLABLE" : "NOT INSTALLABLE",
    blocker_findings: blockerCount,
    warning_findings: warningCount,
    info_findings: infoCount,
    secure_context: secureContext,
    page_status: pageRecord.status,
    manifest_found: Boolean(manifestHref),
    manifest_valid_json: manifestRecord.valid_json,
    manifest_status: manifestRecord.status,
    effective_display: effectiveDisplay,
    start_url: startUrlRecord.resolved,
    start_url_in_scope: startUrlRecord.in_scope,
    start_url_status: startUrlRecord.status,
    icon_count: iconRecords.length,
    icons_fetched_ok: iconRecords.filter((i) => i.fetched_ok).length,
    icons_dimensions_verified: iconRecords.filter((i) => i.dimensions_verified).length,
    provides_192: manifestRecord.members?.provides_192 ?? null,
    provides_512: manifestRecord.members?.provides_512 ?? null,
    maskable_present: manifestRecord.members?.maskable_present ?? null,
    service_worker_registered: swRecord.registration_found,
    service_worker_fetch_handler: swRecord.fetch_handler,
  };

  const evidence = {
    tool: "pwa-installability-auditor",
    version: VERSION,
    generated_at: new Date().toISOString(),
    target: { input: opts.target, mode, origin, page_url: pageUrl },
    page: pageRecord,
    manifest: manifestRecord,
    start_url_check: startUrlRecord,
    icons: iconRecords,
    service_worker: swRecord,
    findings: auditor.findings,
    blockers: auditor.blockers(),
    counts_by_class: auditor.counts,
    score,
    summary,
    notes,
    exit_code: installable ? 0 : 1,
  };

  const report = renderReport(evidence);
  if (opts.json === "-") {
    console.log(JSON.stringify(evidence, null, 2));
  } else {
    console.log(report);
    if (opts.json) {
      writeFileSync(opts.json, JSON.stringify(evidence, null, 2) + "\n", "utf8");
      console.error(`JSON evidence written to ${opts.json}`);
    }
  }
  process.exit(evidence.exit_code);
}

function renderReport(ev) {
  const s = ev.summary;
  const L = [];
  L.push(`PWA INSTALLABILITY AUDIT — ${ev.target.page_url}`);
  L.push(`Mode: ${ev.target.mode} | Origin: ${ev.target.origin} | Auditor v${ev.version}`);
  L.push("");
  L.push(`SCORE: ${s.score}/100`);
  L.push(`VERDICT: ${s.verdict}`);
  L.push(`Findings: ${s.blocker_findings} blocker, ${s.warning_findings} warning, ${s.info_findings} info`);
  L.push("");
  L.push("BLOCKERS (each one alone stops Chrome offering install)");
  if (ev.blockers.length === 0) L.push("  None.");
  for (const b of ev.blockers) L.push(`  - [${b.class}] ${b.message}`);
  L.push("");
  L.push("PAGE & MANIFEST");
  L.push(`  Page: ${ev.page.final_url || ev.page.url}${ev.page.status ? ` (HTTP ${ev.page.status})` : ""}${ev.page.fetch_ms !== null && ev.page.fetch_ms !== undefined ? `, fetched in ${ev.page.fetch_ms} ms` : ""}`);
  L.push(`  Secure context (HTTPS or localhost): ${s.secure_context ? "yes" : "NO"}`);
  L.push(`  Manifest link: ${ev.page.manifest_href ?? "MISSING"}`);
  if (ev.manifest.url) {
    L.push(`  Manifest: ${ev.manifest.url}${ev.manifest.status ? ` (HTTP ${ev.manifest.status})` : ""}, valid JSON: ${ev.manifest.valid_json ? "yes" : "NO"}${ev.manifest.content_type ? `, Content-Type: ${ev.manifest.content_type}` : ""}`);
  }
  if (ev.manifest.members) {
    const m = ev.manifest.members;
    L.push(`  name: ${m.name ?? "(missing)"} | short_name: ${m.short_name ?? "(missing)"}`);
    L.push(`  display: ${m.display ?? "(missing)"} → effective: ${m.effective_display ?? "(none)"}`);
    L.push(`  theme_color: ${m.theme_color ?? "(missing)"} | background_color: ${m.background_color ?? "(missing)"}`);
    L.push(`  Icons declared: ${m.icon_count} | provides 192: ${m.provides_192 ? "yes" : "NO"} | provides 512: ${m.provides_512 ? "yes" : "NO"} | maskable: ${m.maskable_present ? `yes (${m.maskable_best_px}px)` : "NO"}`);
  }
  const su = ev.start_url_check;
  if (su.resolved) {
    L.push(`  start_url: ${su.resolved} | scope: ${su.scope}${su.scope_defaulted ? " (defaulted)" : ""} | in scope: ${su.in_scope ? "yes" : "NO"} | loads: ${su.status ? `HTTP ${su.status}` : su.final_url ? "yes (local file)" : "NO"}`);
  }
  L.push("");
  L.push("ICONS (declared vs measured)");
  if (ev.icons.length === 0) L.push("  None declared.");
  for (const icon of ev.icons) {
    const measured = icon.dimensions_verified ? `${icon.actual_width}x${icon.actual_height} (IHDR)` : icon.fetched_ok ? "not byte-verified" : "NOT FETCHED";
    L.push(`  - ${icon.resolved_url ?? icon.src ?? "(no src)"}: declared ${icon.declared_sizes ?? "(no sizes)"}, purpose ${icon.purpose.join(" ")}, measured ${measured}${icon.status ? `, HTTP ${icon.status}` : ""}, ${icon.bytes} bytes`);
  }
  L.push("");
  L.push("SERVICE WORKER");
  const sw = ev.service_worker;
  L.push(`  Registration found: ${sw.registration_found ? `yes (${sw.registration_source})` : "NO"}`);
  if (sw.script_url) L.push(`  Script: ${sw.script_url}${sw.status ? ` (HTTP ${sw.status})` : ""}, ${sw.bytes} bytes`);
  if (sw.fetch_handler !== null) L.push(`  Fetch handler: ${sw.fetch_handler ? "yes" : "NO"}`);
  if (sw.scripts_scanned > 0) L.push(`  Same-origin scripts scanned for registration: ${sw.scripts_scanned}`);
  L.push("");
  L.push("FINDINGS");
  const byClass = new Map();
  for (const f of ev.findings) {
    if (!byClass.has(f.class)) byClass.set(f.class, []);
    byClass.get(f.class).push(f);
  }
  const sevOrder = { blocker: 0, warning: 1, info: 2 };
  const classes = [...byClass.keys()].sort((a, b) => sevOrder[SCORING[a].severity] - sevOrder[SCORING[b].severity]);
  if (classes.length === 0) L.push("  None. Clean audit.");
  for (const cls of classes) {
    const spec = SCORING[cls];
    const count = ev.counts_by_class[cls];
    L.push(`  [${spec.severity.toUpperCase()}] ${spec.label} — count ${count}`);
    const items = byClass.get(cls);
    for (const f of items.slice(0, MAX_EXAMPLES_IN_REPORT)) L.push(`      ${f.subject ? `${f.subject} — ` : ""}${f.message}`);
    if (count > Math.min(items.length, MAX_EXAMPLES_IN_REPORT)) L.push(`      … and ${count - Math.min(items.length, MAX_EXAMPLES_IN_REPORT)} more (full list in JSON evidence)`);
    if (FIX_HINTS[cls]) L.push(`      Fix: ${FIX_HINTS[cls]}`);
  }
  L.push("");
  L.push("SCORE BREAKDOWN (start 100, per-finding deductions capped per class)");
  if (ev.score.deductions.length === 0) L.push("  No deductions.");
  for (const d of ev.score.deductions) L.push(`  -${d.deducted}  ${d.label} (${d.count} × ${d.per_unit}, cap ${d.cap})`);
  L.push(`  Total deducted: ${ev.score.total_deducted} → Score ${s.score}/100`);
  if (ev.notes.length > 0) {
    L.push("");
    L.push("NOTES");
    for (const n of ev.notes) L.push(`  - ${n}`);
  }
  L.push("");
  L.push(s.verdict === "INSTALLABLE"
    ? "VERDICT: INSTALLABLE (exit 0). No Chrome installability blockers found — address warnings to polish the install experience."
    : `VERDICT: NOT INSTALLABLE (exit 1). ${s.blocker_findings} blocker(s) stop Chrome offering install — fix them in the order listed above.`);
  return L.join("\n");
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(2); });
