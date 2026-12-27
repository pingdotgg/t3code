# Maintaining Kepler

For people who build, package or update the fork. The [user guide](../user/kepler.md) covers the Research room.

## Maintaining the fork

Keep researcher-facing behavior in [the web module](../../apps/web/src/kepler/), [shared research logic](../../packages/client-runtime/src/kepler/), [desktop identity](../../apps/desktop/src/kepler/) and [local launchers](../../kepler/). The web module calls the existing supervised thread service through a single launch hook. It still depends on T3 for provider accounts, projects, routing, chat state and permissions. Preserve the existing storage keys and the public research-room export when updating T3.

[Check T3 updates](https://github.com/KAVentures/Kepler/actions/workflows/kepler-t3-sync.yml) runs daily. It merges T3's newest commits into a test copy, runs Kepler's tests, type checks, web build and host start, and opens a pull request when they pass. It never merges into `main`. A conflict or failed check leaves the repository unchanged and marks the run failed, with the reason in its summary. Choose **Create a merge commit** for these pull requests, since a squash makes the next update conflict.

T3 often edits its own GitHub workflows, which GitHub's built-in token may not push. To let those updates through, create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for this repository only, with write access to Contents, Pull requests and Workflows. Save it under **Settings → Secrets and variables → Actions** as `KEPLER_SYNC_TOKEN`.

After merging upstream, run `vp test run apps/web/src/kepler/ packages/client-runtime/src/kepler/ apps/web/src/components/ChatView.browser.test.tsx` and check desktop startup. Review the small integration changes in onboarding, home navigation, provider controls, branding, server startup and packaging. Generated translation catalogs also change with interface copy.

## Native desktop preview

[Desktop workflow and temporary artifacts](https://github.com/KAVentures/Kepler/actions/workflows/kepler-electron.yml) target Linux x64, Windows x64 and Apple Silicon. Only successful builds have artifacts. These unsigned test builds use the inherited Electron shell, a separate profile under `~/.kepler/desktop` for backend state and manual updates. The Linux native package replaces the browser launcher. On Linux after dependency installation run `vp run build:desktop:bundle`, then `(cd apps/desktop && node scripts/ensure-electron-runtime.mjs)` and `node kepler/package.mjs dist/native --electron`.

## Browser launcher packages

The desktop launcher starts a loopback host and opens the research workspace in your default browser. It includes Node and the built client and host. Configure eligible provider sign-ins on that computer. Keep the profile private. Closing a tab leaves the host running. **Stop Kepler** interrupts active work. On macOS use the stop command inside the app's Contents/MacOS folder.

Build on the target operating system after the web build above. Use the pinned Node distribution with its matching LICENSE file. Set KEPLER_NODE_LICENSE to that file if it is outside the distribution directory.

```sh
(cd apps/server && node --run build:bundle)
node kepler/package.mjs dist/kepler
```

The build produces a Debian package with dpkg-deb, a macOS package with pkgbuild or a Windows installer with NSIS on PATH. Changes to launcher or installer code trigger native build checks on GitHub. Run **Build Kepler installers** manually to retain test artifacts for seven days. These are unsigned previews. Validate on each native OS, review third-party licenses and sign packages before general distribution.

Test an extracted Debian installation on a machine with port 4467 free.

```sh
dest=$(mktemp -d)
dpkg-deb -x dist/kepler/*.deb "$dest"
KEPLER_BUNDLE="$dest/opt/kepler" node --test kepler/test/desktop.mjs
```

## Optional study checker

The original paired-data checker is a separate tool. Its assignment cap applies only to its own launches. It shares the agent host profile and port with chat mode. Stop chat mode before using the checker with agents.

To run the offline example without installing dependencies, run

```sh
node kepler/start.mjs
```

Open the **private local link** printed in the terminal. Keep it private, as it grants access to the workspace. No package installation, provider sign-in, GitHub account or model calls are needed for this mode. Stop the process with Ctrl+C.

**Try the example.** The 24 cases and both readings are simulated. The question asks whether a second review reduced errors by 75%. Click **New errors** to find C07 and C19. Six of eight initial errors were corrected, but two new ones left four errors in total. The net decrease was 50%.

1. Choose **Review wording** and save a draft.
2. Open **Evidence**, change `C19,0,1` to `C19,0,0` and save a new revision.
3. Kepler recalculates the relative decrease as 62.5% and flags the older draft. Inspect both revisions, update the draft, then export Markdown or the full study JSON.

Use **New study** for your own public or synthetic example. Paste text or load a UTF-8 text file up to 40,000 characters after trimming. The paired CSV tool accepts the exact header `id,initialError,finalError` and up to 1,000 unique IDs with two binary flags. A 1 means an error. Use simple unquoted IDs with letters, digits, underscores, dots or hyphens, beginning with a letter, digit or underscore. For other material, use plain text. Calculations are descriptive. A matched quote only confirms that the words appear in the source.

### Connect agents to the optional checker

This is a developer preview. The optional mode uses the fork's own workflow engine, local provider settings, supervised threads and structured results. It requires the host dependencies and the web build. In the repository root, use the pinned Node version and pnpm 12.26.0.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter @t3tools/web build
node kepler/start.mjs --agents
```

Open the new private link. Select **Agents → Print setup link**. Kepler prints the one-time pairing URL in the terminal running the workspace. You can also generate a link from another terminal in the same checkout.

```sh
node kepler/start.mjs --pair
```

Open the one-time pairing URL locally. Use **Settings → Providers** there for provider setup and sign-in. Use your own authorized account. Review each provider's terms, effective billing method and available models. The host can contact external services and probe installed agents. It has separate application storage, but provider accounts and tools can still use existing machine settings.

In Kepler, select **Agents** and choose an approach.

| Approach | Work                                                        |
| -------- | ----------------------------------------------------------- |
| Ask      | One reader assesses the supplied material.                  |
| Compare  | Two fresh threads assess the same question and source.      |
| Split    | An analyst and a critic work in parallel on the same input. |

Click **Reload list** after setup. Choose an available provider and model for each role. A provider with an incomplete catalog may allow a manual model ID. The default option lets the provider choose the underlying model. Check the account in the host before sending, especially when login status is unknown.

**Preview assignment** shows the destinations, source revision and full input. Kepler rechecks the host catalog before launch. If an instance becomes unavailable or its reported routing changes, reload and review the selection again. Kepler cannot detect every account change behind an instance. Usage windows are cached where available. Always verify billing with your provider. Subscription coverage is not guaranteed.

**Set limit** sets a total assignment limit for this study across source revisions. Ask uses one slot and Compare or Split use two. Failed, interrupted and cancelled dispatches count. Zero blocks new launches and a blank limit removes the cap. The sample readings are excluded. The limit does not control tokens, retries or charges.

Use **Refresh** to retrieve the latest results and **Stop run** to cancel active work. Use the host's **Workflows** view to inspect a thread, respond to a tool request or resume a paused step. A recorded failure remains visible. Inspect an uncertain launch in the host before starting any replacement. Use only a trusted machine and non-sensitive inputs. Separate working directories and prompts do not establish blinding or sandbox isolation.

## Website

[The site](https://kaventures.github.io/Kepler/) is the plain HTML in [kepler/site](../../kepler/site/). A push to `main` that changes it publishes it, once **Settings → Pages → Source** is set to **GitHub Actions**. The README uses the same screenshots. Their answers and papers are made up for the demo, so keep that label when you replace them.

## Storage and limits

- The optional study checker runs on loopback port 4466. The research room and agent mode use 4467. Set `KEPLER_HOME` to use a different local profile, including when pairing. The default is `~/.kepler`. Keep this folder outside shared or synced study repositories.
- Kepler stores study data in a local SQLite database. Stored source digests describe the trimmed text, not the original file bytes. Records are not separately encrypted. Explicitly save edits before leaving a view. Exports include saved work only.
- Study deletion removes the local study record. Host history, task inputs, session folders, database remnants, provider records and exported files can persist. Do not enter identifiable patient data, secrets or other confidential information.
- Only the optional study checker is limited to one evolving source per study. The research room is for the local web client. The inherited mobile clients do not include it. OpenDiscovery exchange, blinded evaluation and manuscript publishing are outside this preview.
- Never install a workflow from an untrusted source. Agent mode copies the bundled workflow into the dedicated host profile. If it changes, finish active runs and test the new version in a fresh profile.

## Development

```sh
node --test kepler/test/local.mjs
```

After the host build, stop any running Kepler agent host and run the integration test. It uses a temporary profile, two local simulated ACP readers, the real workflow engine and structured output transport. It does not test a paid provider.

```sh
node --test kepler/test/host.mjs
```

Kepler’s [research room](../../apps/web/src/kepler/ResearchRoom.tsx) uses [shared prompt handling](../../packages/client-runtime/src/kepler/researchRoom.ts). The [launcher and study checker](../../kepler/) are separate from the [web components](../../apps/web/src/components/). The host is in [apps/server](../../apps/server) and the existing developer client is in [apps/web](../../apps/web). The [upstream technical documentation](../README.md) describes the inherited code. Its download links, publishing workflows and release instructions belong to the upstream project. Preserve the [MIT license](../../LICENSE), [third-party notices](../user/open-source-licenses.md) and [trademark policy](../../TRADEMARK.md).
