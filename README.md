# pwa-installability-auditor

![logo](logo.png)

## Install

```sh
gh skill install masboyalexandria/pwa-installability-auditor
npx skills add masboyalexandria/pwa-installability-auditor
```

Or copy `skills/pwa-installability-auditor/` into your agent's skills folder.

## Real proof (real subjects, measured)

Chrome never tells you why the install prompt didn't appear — it just silently withholds it when one manifest claim is false. PWA Installability Auditor fetches your live page and manifest, then verifies every claim against the real server: each icon URL must return 200 and its actual PNG dimensions, read from the IHDR header, must match the declared sizes. It checks name/short_name, display mode, start_url inside scope and loading, the 192/512 icon pair, a maskable icon, and a service worker with a fetch handler — scored /100 with a published per-class deduction table, an INSTALLABLE / NOT INSTALLABLE verdict, JSON evidence, and a CI-friendly exit code (1 on any blocker).

Real runs shipped with the skill:

- **Planted broken fixture — 22/100, NOT INSTALLABLE.** 6 blockers, every planted defect caught: display "browser", start_url outside scope, an icon declaring 512×512 that measures 192×192 in its IHDR (caught as both a size mismatch and a missing 512), no maskable icon, and a service worker with no fetch handler.
- **Positive-control fixture — 100/100, INSTALLABLE.** Zero findings: honest 192/512 icons, a 512 maskable, standalone display, in-scope start_url, fetch handler present.
- **masboyalexandria.hashnode.dev (live) — 50/100, NOT INSTALLABLE.** No manifest link and no service worker (2 blockers), no theme-color meta or apple-touch-icon (2 warnings).
- **www.agensi.io (live) — 25/100, NOT INSTALLABLE.** The silent-failure case: Agensi has a manifest with standalone display and theme colors, but its only icons measure 32×32 and 180×180 — a favicon manifest, not an app manifest — plus no start_url, no maskable icon, and no service worker (5 blockers).
- **airhorner.com (live, Google's PWA demo) — 100/100, INSTALLABLE.** All 12 icons fetched and IHDR-verified with declared sizes matching measured pixels, start_url in scope and loading, service worker with a fetch handler.
- **squoosh.app (live) — 80/100, NOT INSTALLABLE by static scan.** Shipped as the documented honest limit: Squoosh is genuinely installable, but its service-worker registration lives in a dynamically loaded bundle that a static scan cannot see — the one false-negative class, disclosed rather than hidden.

Local mode audits a directory of files for pre-deploy/CI checks, `--origin` pins the production origin, and a missing local file is reported as the equivalent of an HTTP 404. Honest limits: static scan (no JavaScript execution), Chrome's engagement heuristics are not script-checkable, icon dimensions are byte-verified for PNG only, and the 192+512 pair plus maskable icon are enforced as blockers because they drive the splash screen and install UI.

## Get it on Agensi

**→ [Mas Boy's creator profile on Agensi](https://www.agensi.io/r/MASBOY?to=/creators/masboyalexandria)** — this skill is free; the direct listing link replaces this line the moment it goes live.

## Pair it with

Pairs with **Accessibility Auditor** (make the installed app usable by everyone: contrast, labels, focus order, keyboard paths on the real pages) and **Landing Page Builder** (build the page that earns the install: pitch, proof, and call to action). Run the trio in order: Landing Page Builder (earn the visit) → PWA Installability Auditor (earn the install) → Accessibility Auditor (serve every user).

---

Disclosure: links to Agensi on this page are affiliate links — if you sign up through them, Mas Boy may earn a commission at no extra cost to you.
