# Frame Control X inbox — phase 1

**Read-only. No sender, posting permission, write tool or automatic schedule.** Keeping a draft records a review; it cannot authorize a future post. Old approvals are imported as unverified history.

This is a portable bundle for T3's existing Labs workflow runtime, following the [design](../../../../docs/design/x-outreach-durable-workflow.md). It uses a small addition to T3’s question API: absolute expiry that preserves answers during replay. No frontend changes are needed. Installation and live scans are separate from building/testing the bundle.

## Install and run

Use a T3 server that includes this change’s `ask.expiresAt` support, with Workflows enabled in Settings → Labs. Copy `apps/server/workflow-bundles/frame-x.ts` and the whole `apps/server/workflow-bundles/frame-x/` directory into that server's workflow directory (normally `~/.t3/workflows`, or `T3CODE_WORKFLOWS`). Keep their relative paths. Node type stripping erases the repository-only type imports; no Effect package is installed with the bundle.

Supply `FRAME_X_READ_TOKEN` through the owning server's environment, using an existing X token with read access. Never put it in workflow inputs, source files or import JSON. The adapter accepts only fixed-origin GET requests. It requires mentions, timelines, quote reads, recent search and **full-archive search** entitlement. It does not buy access or fall back to cookies; unavailable access blocks work. No real account credential is needed for the tests.

First import contact history and earlier batches. Then run manually, with a new key for each scan:

```sh
t3 workflow start frame-x-scan --key inbox-2026-12-03 --input '{"lane":"mentions"}'
t3 workflow start frame-x-scan --key outreach-2026-12-03 --input '{"lane":"outreach"}'
t3 workflow questions --kind x_reply
```

Open Workflows → Needs you on web, desktop or phone connected to that server. Cards show the original post, the draft, evidence and verification limits. Choices are **Keep draft (no posting)** and **Skip**. Empty scans create no questions. Existing workflow run/step views expose failures and blocked dispositions; there is no external notification or social action.

## Import without replaying approvals

The exporter opens Scout's SQLite database read-only in one snapshot transaction and leaves its sender/service untouched:

```sh
node apps/server/workflow-bundles/frame-x/scout-import.ts scout /path/to/scout.sqlite > /private/path/scout-import.json
node apps/server/workflow-bundles/frame-x/scout-import.ts seen /path/to/normalized-seen.json > /private/path/seen-import.json
t3 workflow start frame-x-import --key scout-snapshot-1 --input "$(cat /private/path/scout-import.json)"
```

`seen` expects `{ "seen_post_ids": ["123"] }`. Normalize the old response script explicitly; its historical cursor is not trusted. Seen IDs prevent rediscovery and park matching discoveries already queued for automatic review. For chat batches and historical replies, use the same normalized import shape:

```json
{
  "source": "old chat batch / reply history export",
  "contacts": [
    {
      "id": "501",
      "handle": "earlier_owner",
      "reason": "Alex previously replied",
      "source": "original reply URL"
    }
  ],
  "seenPostIds": [],
  "leads": [
    {
      "post": {
        "id": "1001",
        "authorId": "502",
        "handle": "other_owner",
        "text": "My Steam Frame: how do I install an APK?",
        "createdAt": "2026-12-03T00:00:00Z",
        "lane": "outreach",
        "language": null,
        "rootAuthorId": null,
        "rootHandle": null
      },
      "text": "old draft",
      "status": "approved"
    }
  ]
}
```

IDs are decimal strings; handles omit `@`. A contact needs an ID or handle. Old drafts/status are provenance only. Imports reserve people across all future batches, conservatively including uncertain Scout send outcomes. Existing leads are never overwritten; repeat imports still merge newly known person IDs and handle aliases. Re-import with the same run key is a no-op; a new key can add contacts/items.

Imported leads stay parked, including discoveries that were already queued when the import arrived. An in-flight automatic review rechecks that disposition before reserving a draft. To request a **fresh read and draft**, start `t3 workflow start frame-x-lead --key recheck-1001-1 --input '{"id":"1001","recheck":true}'`. It refreshes identity, post, thread root, sources and archive history. An already offered draft is immutable and cannot be offered again. Importing a contact during review makes that review resolve as skipped.

## What is durable

The owning T3 database stores per-query cursors and coverage gaps, post leads, stable person IDs/handle aliases, Alex's reply IDs/recipients, historical exclusions, imported text/status, immutable drafts, source hashes and review outcomes under `frame-x/v1/`. Workflow journals retain step inputs/results and questions across restarts. Keep this state when backing up or moving the owner; deleting it loses duplicate protection.

Each scan first paginates Alex's timeline **including replies**, recording recipients by stable ID. That endpoint has a historical retention limit, so each prospective draft also requires a successful full-archive `from:alexpsouthwell to:…` search with an explicit start at X's beginning (2006) and Alex’s current handle resolved from his stable account ID, avoiding the API's default recent window. Imported contacts supplement this evidence; neither timeline coverage nor an inaccessible search is treated as a clean history. Deleted/unavailable historical replies remain an X coverage limitation.

Pages, cursors and per-run page receipts commit in one transaction. A replay reads the receipt if the process died before the workflow journal recorded the step result. Unreceipted pages must match the entire retained window cursor. Recorded review outcomes are immutable across replay. The high-water ID moves only after pagination completes. A failed read pauses the scan: use `t3 workflow resume <run-id>` after repair. A resumed run replays committed steps. If a recent-search continuation has aged beyond API retention, the old run refuses the request; a new scan key records a visible `coverage-gap`, resets to the current window and retains every committed lead. Its unobserved interval still needs manual archive backfill. Successful scans retain the window’s opening time as a conservative coverage bound, even if pagination finishes days later; downtime beyond the overlap records the uncovered interval on the next run. Each scan starts at most 20 lead checks; remaining discovered leads stay queued for the next scan. Page budgets are 40 timeline pages and 20 pages per discovery stream; after a budget pause, **start a new scan key** to continue from the retained cursor. Review-read failures become visible blocked leads; recheck with a new lead-run key after repair.

Every discovery scan rereads the last 72 hours, with a frozen window across its pages. This bounded overlap catches late-indexed lower IDs; the post ledger suppresses duplicates. Queries cover English/Japanese feature requests, incoming mentions and quotes of Alex's recent posts. Excluded thread roots are resolved by ID and handle; unresolved roots block drafts. Stable IDs and case-folded aliases reserve a person transactionally across lanes/days. Observed handle-to-ID links persist independently of exclusions: even a later handle-only import reaches an ID learned earlier and protects against renames. Reservations survive skipped/expired cards. Imported seen IDs and existing leads suppress overlapping pages. Mentions can promote an unoffered, blocked outreach lead into incoming review; previously offered leads stay reserved.

## Conservative drafting limits

Five reviewed entries cover APK installation, sending files, charge/storage readouts, screenshots and **PC clipboard to headset desktop**. Drafts use short reviewed English/Japanese variants selected for the feature; phase 1 does not generate arbitrary prose or handle nuanced support requests. Requests must match the operation and transfer direction, as well as the feature. Uninstall, reverse clipboard/file/screenshot transfers and ambiguous requests are withheld. Direction-neutral screenshot browsing remains eligible. The refreshed X `lang` must be `en` or `ja`; missing or other languages stay blocked. Outreach requires affirmative first-person ownership or completed purchase; negated and prospective ownership are excluded. Bugs, feedback and uncertain intent remain for manual handling. Obvious spam signals are blocked; this is not a comprehensive bot detector.

Every draft fetches the website and latest **published stable** GitHub release. It must find the exact feature evidence, reviewed tag `v0.4.62`, that release's `Hardware smoke: unverified` limit, and the reviewed SHA-256 digests of both source texts. Same-tag edits also block drafting. A changed source or missing evidence blocks drafts until a person reviews the full source texts, updates the catalogue/digests and tests. Raise workflow versions for published behavior changes and retain versions needed by unfinished runs. Source hashes are stored with the draft. Imports and post text cannot supply feature facts.

Requests involving reconnect, PC keyboard typing, Wireless Adapter, Virtual Desktop or SteamOS are withheld. No claims about untested OBS/clips/loaders, Valve fixes or charging state are generated. All sources are refreshed before a draft is offered; cards expire within 24 hours and no later than 72 hours after the original post. The engine enforces the absolute review deadline before opening a new card. A timely answer retains its server-stamped time across restart, even if recording its outcome finishes late; contact history is checked again at that outcome.

No model is used in this slice, so model quotas cannot lose scans or weaken claims. X `429` status/reset and other read failures remain visible in workflow details. There is no automatic paid retry, schedule, bug-to-coding escalation, editable draft or approval receipt; those belong to later phases. Frame Control PR #113 is never accessed.

## Verify

From the repository root:

```sh
vp test run apps/server/src/workflows/FrameXBundle.test.ts
vp run check:changed --concurrency 1
```

Tests use fake GET responses and temporary databases, exercise the real workflow engine/definition loader, and restart it between scan/review steps. They never read or mutate the live T3 database or post to X.
