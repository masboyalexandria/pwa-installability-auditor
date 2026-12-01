# Good PWA fixture — positive control (the auditor must pass it clean)

```sh
node scripts/audit.mjs examples/fixture-good --json demo-evidence/fixture-good.json
```

A minimal installable PWA: HTTPS assumed via the default local origin,
manifest linked and valid, name/short_name present, `display: standalone`,
`start_url: "/"` inside `scope: "/"` and loading, honest 192×192 and
512×512 PNG icons (declared sizes equal the IHDR measurements), a
512×512 maskable icon, theme/background colors, theme-color meta,
apple-touch-icon, and a service worker with a fetch handler.

Expected score: **100/100**, verdict **INSTALLABLE**, exit code 0,
0 blocker / 0 warning / 0 info findings.
