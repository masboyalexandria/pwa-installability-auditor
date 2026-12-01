# Broken PWA fixture — planted defects (the auditor must catch every one)

Run the fixture audit in local mode (origin defaults to
`https://example.test`, so the HTTPS criterion passes as it would in
production):

```sh
node scripts/audit.mjs examples/fixture-pwa --json demo-evidence/fixture.json
```

## Planted defects

| # | Planted defect | Where | Expected class |
|---|---|---|---|
| 1 | `display: "browser"` — not installable | `manifest.webmanifest` | `display_not_installable` = 1 |
| 2 | `start_url: "/app/"` outside `scope: "/other/"` | `manifest.webmanifest` | `start_url_out_of_scope` = 1 |
| 3 | Icon declares `512x512` but the PNG IHDR measures 192×192 | `icon-512.png` (real size 192×192) | `icon_size_mismatch` = 1 |
| 4 | Consequence of #3: no icon actually provides 512×512 | icons array | `icons_missing_512` = 1 |
| 5 | No maskable icon (both icons are `purpose: "any"`) | icons array | `maskable_icon_missing` = 1 |
| 6 | Service worker has install/activate handlers but no fetch handler | `sw.js` | `service_worker_no_fetch_handler` = 1 |

Everything else is deliberately clean so the score arithmetic is exact:
name/short_name present, `start_url` loads (`app/index.html` exists),
192×192 icon honest, theme/background colors present, theme-color meta
and apple-touch-icon present, service worker registered and reachable.

Expected score: **22/100**, verdict **NOT INSTALLABLE**, exit code 1.
Deductions: display 15 + start_url scope 15 + size mismatch 8 +
missing 512 15 + maskable 10 + no fetch handler 15 = 78 deducted.
6 blocker findings, 0 warnings, 1 info (no screenshots).
