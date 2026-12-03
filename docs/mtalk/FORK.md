# mTalk Fork Manifest

**Upstream:** `https://github.com/pingdotgg/t3code` (`upstream`)
**Fork:** `https://github.com/markwai/t3code` (`origin`)

## Fork Invariants (Enforced by `vp run check:mtalk`)

1. **Zero telemetry or analytics:** No PostHog (`ingest.t3.codes`, `phc_*`), no Axiom/OTLP relay traces (`api.axiom.co`), no `expo-observe`, no Vite+ remote task cache.
   - Note: `apps/server/src/resourceTelemetry/` is **local-only** host CPU/RAM telemetry with zero network egress.
2. **No cloud auth or relay:** No `@clerk/*`, no `infra/relay`, no T3 Connect relay (`relay.t3.codes`), no `apps/marketing`.
3. **No auto-updaters:** No `electron-updater`, no `expo-updates`, no server self-update / npm release checks.
4. **Isolated identity:** `mTalk`, bundle ID `com.markwai.mtalk`, URL scheme `mtalk://`, CLI `mtalk`, default port `4773`, state directory `~/.mtalk`.
5. **Wire compatibility preserved:** Peer link wire IDs (`t3code-peer-link`) stay unchanged so mTalk and T3 Code environments can interoperate cleanly.
6. **Public repository hygiene:** Never commit personal machine names, BigQuery project IDs, or private repository paths.

## Fork-Only Directories (Zero-Conflict Zone)

All new mTalk-specific features live in dedicated directories with minimal 1–3 line registration hooks in upstream files:

- `scripts/mtalk/` — invariant guard, strip/rebrand transforms, automated upstream sync
- `docs/mtalk/` — fork documentation and manifest
- `mtalk/` — `upstream-skips.txt` (opted-out upstream commits) and `HUMAN-DECISIONS.md` (accumulated decision queue)
- `apps/server/src/mtalk/` — mTalk-only server modules (`fleet/FleetIndexDb.ts`, `FleetIndexer.ts`, `FleetService.ts`, `FleetFeedHttp.ts`, `FleetMcpToolkit.ts` using separate `~/.mtalk/userdata/fleet-index.sqlite`, never adding migrations to `statev2.sqlite`)
- `packages/contracts/src/mtalk/fleet.ts` — mTalk-only Fleet RPC, MCP & feed contracts (`mtalk.fleet.*`, `/api/mtalk/fleet/feed`)
- `packages/client-runtime/src/mtalk/fleet.ts` — shared Fleet RPC atoms for Web, Desktop, and Mobile
- `apps/web/src/mtalk/` — `FleetSettingsPanel.tsx` (`Settings → Connections`), `useFleetPaletteGroups.tsx` (Command Palette Fleet Mirror + Fleet Repo Catalog clone-on-demand)
- `apps/mobile/src/mtalk/` — `FleetSearchSection.tsx` (Mobile home search Fleet Mirror hits with asleep/synced badges)

## Intentional Upstream Hook Points

- `apps/server/src/config.ts` — `DEFAULT_PORT = 4773`, `.mtalk` state dir
- `apps/desktop/src/app/DesktopApp.ts` — `DEFAULT_DESKTOP_BACKEND_PORT = 4773`
- `apps/server/src/provider/AntigravityInstallation.ts` — prefer global `agy` / `antigravity` on `PATH` before managed runtime
- `apps/web/src/components/InlineTerminal.tsx` + provider/settings/onboarding hooks — reusable inline PTY terminal
- `apps/server/src/telemetry/AnalyticsService.ts` & `Identify.ts` — no-op stubs
- `apps/desktop/src/updates/DesktopUpdatePolicy.ts` & `ElectronUpdater.ts` — permanently disabled
- `apps/mobile/app.config.ts` & `apps/mobile/src/features/updates/app-updates.ts` — `com.markwai.mtalk`, OTA disabled
- `apps/server/src/mtalk/` registration in server runtime / WS RPC / MCP toolkit
