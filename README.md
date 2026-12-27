# Kepler

**One research project, several AI conversations.**

Kepler is an early, unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is independent of T3 Tools, Inc. and is neither affiliated with nor endorsed by it. This developer preview runs locally in a browser. Some inherited screens and technical labels still refer to the upstream product. There is no Kepler desktop installer yet.

## Start the chat workspace

Use Node.js 26.15.1 and pnpm 12.26.0. In the repository root, install and build once and again after updating the source.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter @t3tools/web build
node kepler/chat.mjs
```

For later sessions run `node kepler/chat.mjs`. Open the private one-time link in the terminal on the same machine. Leave the terminal running. Press Ctrl+C to stop the host. To mint another link while it runs, use `node kepler/start.mjs --pair` in a second terminal.

The launcher creates a local Research folder under `~/.kepler` on first use. You can also add another project folder. Use only material you are allowed to share. Agents can have access to project files and tools. Keep sensitive data, private records and secrets out of the project.

### Connect existing accounts

Open **Settings → Providers**. Use the host’s existing provider sign-in flows. For [Codex](docs/user/providers-codex.md), select sign-in with an eligible ChatGPT account. For [Claude Code](docs/user/providers-claude.md), choose Claude subscription when offered. Check the active account and how usage will be charged before sending. API credentials and provider console billing are separate choices. Kepler does not pool subscriptions, bypass quotas, or turn arbitrary consumer chat plans into API access.

### Work alone or with several models

Start a normal chat for one-on-one work, file attachments and follow-up questions. Use **Research room** in the sidebar for a round across models on the primary host.

1. Choose a project. Enter a question and add up to four models. The picker uses the host’s current catalog. Check the actual model in Providers when an adapter reports only a default.
2. Save citation and page information alongside source excerpts. Check only the excerpts you intend to send. **Find exact quote** searches these excerpts literally. A match does not establish that a conclusion is correct.
3. Choose **Ask**, review the message, then send. Each model gets its own normal chat. Check **Open chat** for permissions, errors, stopping and follow-ups.
4. Select completed replies and choose **Critique** or **Synthesize**. Select the recipients for this round. Review before each send. Earlier answers are snapshots. A later edit to an original chat does not update a selection already made.

Each round creates fresh chats in the same project. This is researcher-directed collaboration. Chats may share files, provider state and tools. They are unsuitable for blinded experiments without separate controls. The message preview shows the user message, not every system instruction or tool result. The host can contact configured services. Source excerpts are saved in this browser’s local storage per project. Removing an excerpt leaves copies in sent chats and provider records. Unsaved room selections are temporary. Keep independent backups.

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

## Storage and limits

- The research view runs on loopback port 4466. Agent mode also uses 4467. Set `KEPLER_HOME` to use a different local profile, including when pairing. The default is `~/.kepler`. Keep this folder outside shared or synced study repositories.
- Kepler stores study data in a local SQLite database. Stored source digests describe the trimmed text, not the original file bytes. Records are not separately encrypted. Explicitly save edits before leaving a view. Exports include saved work only.
- Study deletion removes the local study record. Host history, task inputs, session folders, database remnants, provider records and exported files can persist. Do not enter identifiable patient data, secrets or other confidential information.
- This preview supports one evolving source per study and explicit model selection. Automated PDF extraction into the source library, literature search, OpenDiscovery exchange, formal blinded evaluation, manuscript publishing and packaged desktop or mobile clients are outside this first version.
- Never install a workflow from an untrusted source. Agent mode copies the bundled workflow into the dedicated host profile. If it changes, finish active runs and test the new version in a fresh profile.

## Development

```sh
node --test kepler/test/local.mjs
```

After the host build, stop any running Kepler agent host and run the integration test. It uses a temporary profile, two local simulated ACP readers, the real workflow engine and structured output transport. It does not test a paid provider.

```sh
node --test kepler/test/host.mjs
```

Kepler's research code lives in [kepler/](kepler/). The host is in [apps/server](apps/server) and the existing developer client is in [apps/web](apps/web). The [upstream technical documentation](docs/README.md) describes the inherited code. Its download links, publishing workflows and release instructions belong to the upstream project. Preserve the [MIT license](LICENSE), [third-party notices](docs/user/open-source-licenses.md) and [trademark policy](TRADEMARK.md).
