# Software Factory

Durable Hub workflows that turn a problem-report Work item in TruSphere project `HUB` into a
fix on `main` and a patch release. Design and behaviour:
[docs/internals/25_problem-reports.md](../../docs/internals/25_problem-reports.md), sections 4–5.

| Workflow                 | Trigger                  | Does                                                    |
| ------------------------ | ------------------------ | ------------------------------------------------------- |
| `software-factory-hook`  | webhook `trusphere-work` | verifies the signature, starts one job per HUB item     |
| `software-factory-sweep` | every 30 minutes         | starts the job for open `problem-report` items it finds |
| `software-factory`       | started by the two above | read → reproduce → fix → merge → release → done         |

`software-factory.ts` is the definitions file; `lib/` holds its helpers (the loader skips
subfolders); `tests/` stays in the repo.

## Hosting

The factory runs on one always-on T3 server, the shared factory server (Ubuntu VM
`tf-hub-factory`, see `docs/internals/27_shared-factory-server.md` on its branch). Its defaults:

| Setting                                | Shared factory server                          |
| -------------------------------------- | ---------------------------------------------- |
| service                                | user `thehub:thehub`, systemd `thehub.service` |
| `T3CODE_HOME`                          | `/var/lib/thehub`                              |
| `T3CODE_WORKFLOWS`                     | `/var/lib/thehub/workflows`                    |
| `SOFTWARE_FACTORY_SECRETS_FILE`        | `/etc/thehub/factory/secrets.json`             |
| `SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE` | `/etc/thehub/factory/github-app.pem`           |
| non-secret env                         | `/var/lib/thehub/service.env`                  |

Nothing in the code names that machine: any T3 server with these settings can host it.

## Install

```sh
sudo T3CODE_WORKFLOWS=/var/lib/thehub/workflows automation/software-factory/install.sh
```

The folder comes from `T3CODE_WORKFLOWS`, else `$T3CODE_HOME/workflows`, else the one argument;
with none it stops. Run as root, it copies as `thehub` (or `$SOFTWARE_FACTORY_USER`). Then turn on
**Settings → Labs → Workflows** on that server.

## Secrets

Never put a secret in a store key, a brief or a commit. Each secret is tried in this order:

1. Environment: `SOFTWARE_FACTORY_TRUSPHERE_KEY__<HOST>` (host upper-cased, other characters `_`,
   e.g. `…__TRUSPHERE_TRULYFREEHOME_COM`) and `SOFTWARE_FACTORY_WEBHOOK_SECRET`.
2. `SOFTWARE_FACTORY_SECRETS_FILE`, JSON
   `{ "trusphere": { "<host>": "<key>" }, "webhookSecret": "whsec_…" }`. It must be owned by the
   server's user and readable by nobody else (`chmod 600`), or the factory refuses it.
3. macOS only: the Keychain, `security add-generic-password -s the-hub-software-factory -a <host> -w`
   and `-s the-hub-software-factory-webhook -w`.

The TruSphere key is the factory's own Work-bound API key (a service account that is a member of
`HUB` only), one per TruSphere host (production and stage), never a person's binding.

### GitHub

The factory acts as the `truly-free-software-factory` GitHub App (contents, pull requests and
actions read/write, checks and metadata read, Actions variables read; no workflows permission).
Set `SOFTWARE_FACTORY_GITHUB_APP_ID`, `SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE` and optionally
`SOFTWARE_FACTORY_GITHUB_INSTALLATION_ID` (looked up from the repository when unset).

- Workflow steps mint a 1-hour installation token for each `gh` call.
- Agents get no token. Their brief tells them to run `lib/gh-token.ts` (it prints a fresh token)
  before each batch of `gh` commands and from a git credential helper when they push, so a long
  turn never holds an expired token and no token reaches a journal or a thread.
- Without the app settings, `gh` and agents use whatever `gh` is already signed in as (for a
  rehearsal before the app exists).
- `pullRequests.wait` uses the T3 server's own GitHub connection for the project.
- A fix that changes `.github/workflows` stops and goes to the project lead: the app cannot push it.

## Webhook

On the hosting server, `t3 workflow hooks` lists `software-factory-hook` / `trusphere-work`. On
the shared factory server it is reached through the Team Relay forwarder
(`/tunnel/hook/<signed-route>`): register the forwarder URL the server's coordinator thread
gives you, not a local address. Then a HUB project admin creates the Work webhook:

```text
work_create_webhook { "workspace": "<HUB's workspace key>", "project": "HUB",
  "name": "Software Factory", "url": "<forwarder URL>",
  "eventTypes": ["item.created", "item.commented"] }
```

It returns the signing secret once: put it in the secrets file as `webhookSecret`. TruSphere
disables a webhook when the key or OAuth grant that created it is revoked, so create it with an
identity that will last. The relay holds
deliveries while the server is offline, so the hook accepts signatures up to 7 days old; a
redelivered event (`X-TruSphere-Event-Id`) and a second event for the same item start nothing
new. The sweep catches any event that never arrives.

## Store keys

Set with `t3 workflow store set <key> '<json>'` on the hosting server.

| Key                    | Default                                 | Meaning                                                                                                            |
| ---------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `factory/project`      | none (a job pauses until it is set)     | the t3code project: its folder on the server or its project id                                                     |
| `factory/mode`         | `"rehearsal"`                           | `"live"`, or `"rehearsal"`: draft PR, no merge, no release                                                         |
| `factory/trusphere`    | `"https://trusphere.trulyfreehome.com"` | TruSphere base; stage is `"https://trusphere-stage.trulyfreehome.com"`                                             |
| `factory/model`        | the project's default model             | `{ "instanceId": …, "model": …, "options"?: [{ "id", "value" }] }` for every agent                                 |
| `factory/release-mode` | `"ask"`                                 | `"ask"` (a person approves each publish), `"auto"`, or `"off"`                                                     |
| `factory/main-frozen`  | `false`                                 | `true` holds merges; set it back and `t3 workflow signal null --workflow software-factory --channel main-unfrozen` |

`factory/release-mode` stays `"ask"` until the stage rehearsal passes; then switch it to
`"auto"`. Either way a release waits only on build → release → publish (no update-path or full
test-suite gate).

Releases ship from `main` only. The release coordinators set the t3code Actions variable
`FACTORY_SHIPPABLE_MAIN_SHA` when `main` is cleared; a job releases once that commit is on
`main` and contains its fix, checking every 6 hours for up to 30 days.

A coordinator who plans a release holds its version with the t3code Actions variable
`HUB_RESERVED_VERSIONS` (versions separated by commas, e.g. `0.5.1`); the factory picks a version
above any reserved one. `gh variable set HUB_RESERVED_VERSIONS -R Truly-Free-Inc/t3code --body 0.5.1`.

## Rehearsal on stage

```sh
t3 workflow store set factory/trusphere '"https://trusphere-stage.trulyfreehome.com"'
t3 workflow store set factory/mode '"rehearsal"'
```

Make a crash report on stage (a dev build, `process.crash()` from DevTools, then Send). The job
comments on the item at each step, opens a draft PR and stops after saying which version it would
release. Nothing merges and nothing is dispatched.

## Things to know

- One factory agent works at a time (pool `factory-agents`), and one release at a time (pool
  `hub-release`). A job waiting on checks or on `FACTORY_SHIPPABLE_MAIN_SHA` holds neither, so
  later reports still get worked on.
- A job is keyed `item/<itemKey>/`, so an item gets one job. To run it again, start one by hand
  with another key: `t3 workflow start software-factory --input '{"itemKey":"HUB-7"}' --key item/HUB-7/2`.
- Each step posts one comment ending in `factory-step:<name>` (a visible code line: Work strips
  HTML comments). A retried step finds it and posts nothing.
- Report logs are saved for agents under `$SOFTWARE_FACTORY_DATA_DIR` (default
  `$T3CODE_HOME/software-factory/<item>/`).
- Tests: `vp test run automation/software-factory/tests`.
