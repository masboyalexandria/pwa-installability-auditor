---
name: pwa-installability-auditor
description: Audit whether Chrome will actually offer to install a PWA — live-fetch the page and manifest, verify every icon really resolves at its declared size (PNG IHDR measurement), check start_url scope and reachability, display mode, maskable icon, and the service-worker fetch handler, scored /100 with an INSTALLABLE / NOT INSTALLABLE verdict and JSON evidence. Use when someone asks why their PWA install prompt never appears, wants a manifest or service-worker check, or is debugging PWA installability.
---

# PWA Installability Auditor

Chrome never tells you why the install prompt didn't appear. It just silently withholds it — because one manifest claim was false: the "512×512" icon is really 192×192, `start_url` sits outside `scope`, `display` is `browser`, or the service worker has no fetch handler. Each file looks fine on its own; the failure only exists between what the manifest *claims* and what the server *actually serves*. This skill audits that gap, live: it fetches the real page, follows the manifest link, parses the manifest, then verifies every claim against the live server — each icon URL must return 200 and its actual PNG dimensions, read from the IHDR header, must match the declared sizes — and scores the result /100 with a published formula, an INSTALLABLE / NOT INSTALLABLE verdict, and a JSON evidence file you can diff after fixing.

The audit is done deterministically by `scripts/audit.mjs` (zero dependencies, Node 18+). Your job as the agent is the judgment around it: get the right target, run the script, explain each blocker in install terms, and give the user the fix order — never pronounce a PWA installable from memory of what its manifest "probably" contains.

## Method

### 1. Intake — one input, two modes

- **Live mode (default)**: the page URL, e.g. `https://example.com` or a deep app URL like `https://example.com/app/`. The script fetches that page, finds `<link rel="manifest">`, fetches the manifest, then fetches only the assets the page and manifest reference: the icons, `start_url`, and the service-worker script. Single polite fetches only — it never crawls the site.
- **Local mode**: a directory containing `index.html`, the manifest, icons, and the service worker (pre-deploy checks, staging exports, CI fixtures). Pass `--origin https://example.com` to audit against a specific production origin; the default is `https://example.test`. A missing local file is reported as the equivalent of an HTTP 404, and the report says so.

If a live fetch fails (network error, bot wall), relay that honestly and ask for the files locally instead; a failed fetch is reported as a finding, never silently treated as "probably fine".

### 2. Run the audit

```sh
node scripts/audit.mjs https://example.com --json evidence.json
node scripts/audit.mjs ./dist --origin https://example.com --json evidence.json
```

Exit code **0** means INSTALLABLE (no blockers), **1** means NOT INSTALLABLE (at least one blocker), **2** means usage error. The human report prints to stdout; `--json <path>` writes the full evidence (every fetch URL, status, and timing; every icon's declared vs measured size; the score breakdown; the blocker list).

### 3. What it checks

**Page & transport**: page loads (HTTP 200), origin is a secure context (HTTPS, or localhost which Chrome treats as secure), `<link rel="manifest">` present, `<meta name="theme-color">` and `apple-touch-icon` noted.

**Manifest**: fetchable (200), valid JSON, served with a JSON-ish Content-Type, `name`/`short_name` present, `prefer_related_applications` not true, `theme_color`/`background_color` present, `id`/`description`/`screenshots` noted.

**Display**: effective display mode — `display_override` wins when it names a display Chrome knows, otherwise `display` — must be `standalone`, `minimal-ui`, `fullscreen`, or `window-controls-overlay`. `browser` or a missing display is a blocker.

**start_url & scope**: `start_url` present, resolved against the manifest URL, inside `scope` (scope defaults to the `start_url` directory when absent), and actually loading — fetched live and required to return 200.

**Icons (the measured part)**: every icon URL is fetched. For PNGs the script reads the real width/height from the IHDR header and compares them with the declared `sizes` — a manifest that declares 512×512 for a 192×192 file is caught as a size mismatch, and presence of the 192 and 512 sizes is judged by *measured* pixels, not declarations. A maskable icon (purpose includes `maskable`) must exist and be fetched successfully; 512×512 maskable is recommended. Non-PNG icons (SVG etc.) fall back to declared sizes and are flagged as not byte-verified.

**Service worker**: `serviceWorker.register()` is located in the page HTML or in up to 5 same-origin scripts the page references; the worker script is fetched and checked for a fetch handler (`addEventListener('fetch', ...)` or `onfetch`), following same-origin `importScripts` one level when the handler is not in the main file.

### 4. Scoring formula (published, no black box)

Start at 100. Each finding deducts per occurrence, capped per class so no single defect type can dominate. **Blocker** classes are Chrome installability failures — any one of them makes the verdict NOT INSTALLABLE regardless of score. Warnings degrade the install experience; info items are recorded at 0. A PWA can be INSTALLABLE with a score below 100 (warnings only), and NOT INSTALLABLE with a high score (one blocker) — always report the verdict and the blockers first, the score second.

| Class | Severity | Per finding | Cap |
|---|---|---|---|
| `page_fetch_failed` | blocker | −25 | −25 |
| `not_https` | blocker | −20 | −20 |
| `manifest_link_missing` | blocker | −25 | −25 |
| `manifest_fetch_failed` | blocker | −25 | −25 |
| `manifest_invalid_json` | blocker | −25 | −25 |
| `manifest_missing_name` | blocker | −15 | −15 |
| `manifest_missing_start_url` | blocker | −15 | −15 |
| `start_url_out_of_scope` | blocker | −15 | −15 |
| `start_url_unreachable` | blocker | −15 | −15 |
| `display_not_installable` | blocker | −15 | −15 |
| `icons_missing_192` | blocker | −15 | −15 |
| `icons_missing_512` | blocker | −15 | −15 |
| `icon_fetch_failed` | blocker | −8 | −24 |
| `icon_size_mismatch` | blocker | −8 | −24 |
| `maskable_icon_missing` | blocker | −10 | −10 |
| `service_worker_missing` | blocker | −20 | −20 |
| `service_worker_unreachable` | blocker | −15 | −15 |
| `service_worker_no_fetch_handler` | blocker | −15 | −15 |
| `prefer_related_applications` | blocker | −10 | −10 |
| `theme_color_missing` | warning | −3 | −3 |
| `background_color_missing` | warning | −3 | −3 |
| `meta_theme_color_missing` | warning | −2 | −2 |
| `apple_touch_icon_missing` | warning | −3 | −3 |
| `manifest_content_type` | warning | −3 | −3 |
| `icon_sizes_missing` | warning | −3 | −12 |
| `icon_not_square` | warning | −2 | −8 |
| `icon_invalid_image` | warning | −5 | −15 |
| `maskable_icon_small` | warning | −3 | −3 |
| `service_worker_url_unknown` | warning | −5 | −5 |
| `icon_dimensions_unverified` | info | 0 | 0 |
| `manifest_id_missing` | info | 0 | 0 |
| `manifest_description_missing` | info | 0 | 0 |
| `screenshots_missing` | info | 0 | 0 |
| `scope_defaulted` | info | 0 | 0 |

Classes stack (a lying 512 icon carries both `icon_size_mismatch` and `icons_missing_512`). Score floors at 0. Fetch latency is recorded in the evidence (`fetch_ms`) but not scored. When no manifest can be parsed, manifest-member checks are skipped and the report says so — the manifest blocker is the root cause to fix first, and the score reflects only defects actually observed.

### 5. Present findings in fix order

Lead with the verdict and the blockers, each with its install consequence in one line:

1. **No manifest / manifest unfetchable or invalid JSON** — Chrome cannot discover or parse the app identity; nothing else matters until this is fixed.
2. **Icon lies and missing sizes** — a declared 512 that measures 192 means the splash screen and install UI have no real 512 asset. Regenerate icons at honest sizes; add a 512 maskable.
3. **start_url outside scope or not loading** — the installed app would launch outside its own scope or into a dead page.
4. **display not installable** — `browser` means Chrome treats the site as a website, not an app.
5. **Service worker missing / unreachable / no fetch handler** — register a worker that intercepts fetch; without it Chrome withholds install.
6. **Warnings** (theme/background colors, apple-touch-icon, Content-Type) — install-experience polish once blockers are gone.

Give the user the JSON evidence file alongside the report, and tell them to re-run after fixing: the before/after verdict and score delta is the proof the fixes landed.

### 6. Honest limits — say these out loud

- **Static scan, not a browser.** The auditor fetches files; it does not execute JavaScript. A service worker registered from a dynamically loaded bundle chunk can be missed: our own proof run below scores Squoosh — a genuinely installable PWA — 80/100 NOT INSTALLABLE because its registration lives inside a custom module loader's bundle graph that no static scan of the HTML and its first scripts can see. If the report says `service_worker_missing` on an app you know registers one, check DevTools → Application before believing the negative.
- **Engagement heuristics are not checkable.** Chrome also requires user-engagement signals before showing the install prompt. A clean INSTALLABLE verdict means every *technical* criterion passes; it cannot guarantee the prompt's timing.
- **Icon measurement is PNG-only.** PNG dimensions are byte-verified via IHDR. SVG/WebP/JPEG icons are judged by declared sizes and flagged `icon_dimensions_unverified`.
- **192/512 enforced as a pair.** Chrome's hard floor is one icon of at least 144px; this auditor treats the 192×192 + 512×512 pair as blockers because the 512 is what the splash screen and richer install UI actually use, and its absence is the most common silent install failure. A site with only a 180px icon will be flagged here even though Chrome's minimum-size check alone would pass it.
- **Maskable treated as a blocker.** Chrome will still offer install without a maskable icon, but Android adaptive-icon surfaces letterbox or crop a non-maskable icon. This auditor counts it as a blocker so the installed icon looks right, and says so in the finding.
- **One page, one manifest.** The auditor checks the page you give it. A site whose app shell lives on a different path needs that path audited directly.
- **Live results are a point in time.** Servers and manifests change; re-run before treating a fetch failure as permanent.

## Proof runs (real subjects, numbers from the shipped evidence JSON)

All runs ship in `demo-evidence/`; re-running the documented commands reproduces them (live sites may have changed since).

**Planted broken fixture** (`examples/fixture-pwa/`, defects listed in its `EXPECTED.md`) — score **22/100**, NOT INSTALLABLE, exit 1: 6 blockers, every planted defect caught — `display: browser`, `start_url` `/app/` outside scope `/other/`, an icon declaring 512×512 whose IHDR measures 192×192 (caught as both size mismatch and missing 512), no maskable icon, and a service worker with install/activate handlers but no fetch handler. Everything else in the fixture is deliberately clean, so the arithmetic is exact: 78 deducted.

**Positive-control fixture** (`examples/fixture-good/`) — score **100/100**, INSTALLABLE, exit 0: honest 192/512 icons, a 512 maskable, standalone display, in-scope loading `start_url`, service worker with a fetch handler, zero findings of any severity.

**Live: masboyalexandria.hashnode.dev** (the author's own blog) — score **50/100**, NOT INSTALLABLE, exit 1: page loads in 1,634 ms but links no manifest and registers no service worker (2 blockers), plus no theme-color meta and no apple-touch-icon (2 warnings). A plain blog is not a PWA, and the report says exactly which pieces are absent.

**Live: www.agensi.io** — score **25/100**, NOT INSTALLABLE, exit 1: the interesting failure. Agensi *has* a manifest (`/site.webmanifest`, HTTP 200, valid JSON, `display: standalone`, theme colors set) — but it is a favicon manifest, not an app manifest: its only icons measure **32×32** (827 bytes) and **180×180** (5,643 bytes), both IHDR-verified as honestly declared yet far below installable sizes. Add no `start_url`, no maskable icon, and no service worker: 5 blockers. This is the exact silent-failure class the skill exists to surface — the manifest looks PWA-shaped until you measure it.

**Live: airhorner.com** (Google's classic PWA demo) — score **100/100**, INSTALLABLE, exit 0: all **12 icons** fetched and IHDR-verified (48→512 in both `any` and `maskable` sets, declared equals measured every time), `start_url` `/?homescreen=1` inside scope and loading, service worker (1,505 bytes) with a fetch handler. The single info finding: no manifest `id`.

**Live: squoosh.app** — score **80/100**, NOT INSTALLABLE by static scan, exit 1: the honest-limit case. Squoosh's manifest is exemplary (both icons measure a true 1024×1024, maskable included, `start_url` in scope and loading), but its service-worker registration is buried in a dynamically loaded bundle, so the static scan reports `service_worker_missing`. Squoosh *is* installable in a real browser; this run is shipped as the documented false-negative class, not hidden.

## Review ask

If this caught a real install blocker on your site — a lying icon size, a `start_url` outside scope, a favicon manifest masquerading as an app manifest — a review helps other PWA builders find it. And if it scored your app INSTALLABLE, that clean bill is worth a mention too.

## Pairs well with

This auditor checks that Chrome will *offer* the install. **Accessibility Auditor** checks that everyone can actually *use* what gets installed — contrast, labels, focus order, and keyboard paths on the real pages. **Landing Page Builder** builds the page that earns the install in the first place — the pitch, proof, and call to action that turn a visitor into an installed user. Run the three together: Landing Page Builder (earn the visit) → PWA Installability Auditor (earn the install) → Accessibility Auditor (serve every user).
