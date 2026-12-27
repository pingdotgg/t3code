# Kepler

**One research project, several AI conversations.**

Kepler is an early, unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is independent of T3 Tools, Inc. and is neither affiliated with nor endorsed by it. This developer preview runs locally in a browser. Some inherited screens and technical labels still refer to the upstream product. Desktop preview packages launch this same workspace.

## Start the chat workspace

Use Node.js 26.15.1 and pnpm 12.26.0. In the repository root, install and build once and again after updating the source.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter @t3tools/web build
node kepler/chat.mjs
```

For later sessions run `node kepler/chat.mjs`. Open the private one-time link in the terminal on the same machine. Leave the terminal running. Press Ctrl+C to stop the host. To mint another link while it runs, use `node kepler/start.mjs --pair` in a second terminal.

The launcher creates a local Research folder under `~/.kepler` on first use. You can also add another project folder. Use only material you are allowed to share. Agents can have access to project files and tools. Keep sensitive data, private records and secrets out of the project.

### First visit

Use **Start with papers and notes** to work before connecting AI. Choose **Open research room** when available or select a dedicated study folder. In **Sources**, you can search by topic, look up an identifier, index a local PDF or save a passage with its page number. Only checked passages join the next chat. In the studio, attach sources to the manuscript separately.

### Connect existing accounts

Open **Settings → Providers**. Use the host’s existing provider sign-in flows. For [Codex](docs/user/providers-codex.md), select sign-in with an eligible ChatGPT account. For [Claude Code](docs/user/providers-claude.md), choose Claude subscription when offered. Check the active account and how usage will be charged before sending. API credentials and provider console billing are separate choices. Kepler does not pool subscriptions, bypass quotas, or turn arbitrary consumer chat plans into API access.

### Work with a team

1. Choose a study in **Research room**. **Ask AI** opens your conversations, **Sources** keeps your references, and **Manuscript studio** guides you through drafting, review and export. **Show developer tools** reveals Git, issues, pull request and terminal controls if you need them. Hiding controls does not restrict agent permissions.
2. Select up to four models. **Group chat** sends your question to each in its own supervised chat. Review the recipients, workspace and user message before every send. Look for approvals or errors under **Open chat**.
3. On a follow-up, all selected recipients see the earlier group questions and completed answers, even if a model just joined. They do not see private follow-ups from individual chats unless you include them. Pending replies block review unless you explicitly skip them. Changing the context during review requires a fresh review. Every round is started by you. There is no background model loop.
   Use **Add files** or drop files on the question to send them to every selected model. Any file type can be attached. What an assistant can read depends on its own tools, so data files from SPSS, Stata or R may need Python or R on this computer. Files stay attached for follow-ups until you remove them. The host clears uploads after a day, so add them again for a later round.
4. **Independent answers** starts a round without group history. For **Critique** or **Synthesize**, check the replies to share in Project conversations. **Verify** also requires checked evidence and asks the selected models to assess each claim against it. These actions create separate chats.
5. The 80,000-character limit covers the entire outgoing message. Keep just the latest exchange to shorten an ongoing discussion. **New discussion** clears the local group transcript and keeps the individual chats.

### Where your research is saved

Everything you write lives in a `Kepler` folder inside the study folder, so your normal backups cover it and every browser connected to this host sees the same study.

- `Main.docx` is the main manuscript. Edit it in Word whenever you like. Kepler notices and offers **Bring in Word edits**. It never writes over a Main.docx that changed since Kepler last wrote or read it.
- `Versions/` holds numbered Word copies. **Save version** adds one without touching Main.docx. **Open** returns to an older one and first keeps the draft you had.
- `data/` holds sources, the group discussion, the draft and each review as JSON. Leave these files to Kepler. Each can hold up to 1 MB.

Kepler brings in the text, headings, lists, tables and footnotes of a Word file, with tracked changes accepted. Pictures, comments and page layout stay in the Word file, which is kept as a version. Unsent questions and the PDF index stay in the browser. A study saved by an earlier version moves into the folder the first time you open it. The old browser copy is left in place.

### Connectors

Open **Settings → Tools** to add an MCP server for a service such as a reference manager or cloud drive. Every assistant in Kepler can then use it. See [tools](docs/user/tools.md). Assistants can also read and edit files in the study folder, with your approval.

Treat model responses as untrusted. Shared project files and provider tools can expose material outside the preview. This setup cannot guarantee blinded conditions.

### Collect and check evidence

- **Find papers** sends only the typed search to Crossref or Europe PMC. Look up a DOI, title or topic. Open the publisher record, save an abstract, or bookmark a citation with no abstract. A bookmark cannot be selected as evidence.
- **Search local PDFs** extracts text from every page into this browser's project index. Search for words together on a page. Expand the paper and save a relevant page as an excerpt. Check the original for multi-column text, table layout, formulas and page numbering. The displayed number is the PDF page position. Scans require separate OCR. Encrypted files, files over 64 MB, over 2,000 pages or over 12 million extracted characters are unsupported.
- **Add excerpt** accepts a citation and pasted text. Select excerpts to include them. **Find exact quote** highlights literal text. Sending a page shares extracted text. The PDF index itself stays in this browser.
- **Citation review** compares the first 100 bracketed source references such as [S1] with the excerpts in the sent message. It shows a nearby claim and the sentence with the most overlapping words. It flags unknown identifiers, weak overlap, missing numbers, quotation mismatches and possible changes of direction or negation. The direction checks target English. This can miss unsupported statements, omit uncited claims and flag correct paraphrases. Verify the source yourself.
- Each source keeps one permanent number, so [S3] means the same source in every round and in the manuscript. A removed source's number is never reused. Discussions from before this change are marked as using earlier numbers. Removing a local excerpt or index leaves sent copies, saved excerpts, earlier transcript content and provider records intact. Browser data is subject to storage quotas and eviction. Keep your own originals.

### Manuscript studio

Open a dedicated project folder, then **Research room → Manuscript studio**. The project is accessible to provider tools. Keep confidential files elsewhere.

1. Import a Word file, text PDF, Markdown or plain text. Pick a structure or paste an example into the outline field, extract its headings and inspect them before replacing a draft. Journal starters and short CONSORT, STROBE and PRISMA prompts are incomplete aids. Check current instructions independently.
2. In **Sources**, search papers or import public metadata from arXiv, Zenodo, Crossref, OpenAlex, Semantic Scholar, PubMed, ORCID or GitHub. Enter the identifier first, even for saved API responses. Some services restrict browser requests or rate-limit users. Zenodo file lists and GitHub commit references identify artifacts without downloading them. Attach saved sources in the studio. Cite them by the number shown next to each one, such as [S1].
3. Pick a workflow and reviewers. Preview exactly what goes to each provider before launching. Swarm uses at least two provider drivers in separate chats. The drivers can still share underlying models, tools and project context. Open each chat for any approval requests. Record completed reports before starting another study.
4. Consolidate and verify in separate supervised stages. Check the original source for each claim. Automatic flags cover up to 100 S markers. Exact quotation matching cannot determine support. Respond to each report, with a source quote if it helps, review the checklist and record a local sign-off. You can edit the draft after a review. The sign-off covers the exact text at that moment, so later edits need a new sign-off but not a new review. This record is editable local data, not a digital signature.
5. Export the private working ZIP regularly. It includes prior drafts and reports. The exact messages stay in their chats. Only send individually reviewed files to journals or archives. The Zenodo plan is local. There are no remote writes. Reproduction computes descriptive summaries for simple CSV files and requests a model audit. Other analyses need a separate execution environment.

### Maintaining the fork

Keep researcher-facing behavior in [the web module](apps/web/src/kepler/), [shared research logic](packages/client-runtime/src/kepler/), [desktop identity](apps/desktop/src/kepler/) and [local launchers](kepler/). The web module calls the existing supervised thread service through a single launch hook. It still depends on T3 for provider accounts, projects, routing, chat state and permissions. Preserve the existing storage keys and the public research-room export when updating T3.

[Check T3 updates](https://github.com/KAVentures/Kepler/actions/workflows/kepler-t3-sync.yml) runs daily. It merges T3's newest commits into a test copy, runs Kepler's tests, type checks, web build and host start, and opens a pull request when they pass. It never merges into `main`. A conflict or failed check leaves the repository unchanged and marks the run failed, with the reason in its summary. Choose **Create a merge commit** for these pull requests, since a squash makes the next update conflict.

T3 often edits its own GitHub workflows, which GitHub's built-in token may not push. To let those updates through, create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for this repository only, with write access to Contents, Pull requests and Workflows. Save it under **Settings → Secrets and variables → Actions** as `KEPLER_SYNC_TOKEN`.

After merging upstream, run `vp test run apps/web/src/kepler/ packages/client-runtime/src/kepler/ apps/web/src/components/ChatView.browser.test.tsx` and check desktop startup. Review the small integration changes in onboarding, home navigation, provider controls, branding, server startup and packaging. Generated translation catalogs also change with interface copy.

### Native desktop preview

[Desktop workflow and temporary artifacts](https://github.com/KAVentures/Kepler/actions/workflows/kepler-electron.yml) target Linux x64, Windows x64 and Apple Silicon. Only successful builds have artifacts. These unsigned test builds use the inherited Electron shell, a separate profile under `~/.kepler/desktop` for backend state and manual updates. The Linux native package replaces the browser launcher. On Linux after dependency installation run `vp run build:desktop:bundle`, then `(cd apps/desktop && node scripts/ensure-electron-runtime.mjs)` and `node kepler/package.mjs dist/native --electron`.

### Browser launcher packages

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

Kepler’s [research room](apps/web/src/components/ResearchRoom.tsx) uses [shared prompt handling](packages/client-runtime/src/researchRoom.ts). The [launcher and study checker](kepler/) are separate from the [web components](apps/web/src/components/). The host is in [apps/server](apps/server) and the existing developer client is in [apps/web](apps/web). The [upstream technical documentation](docs/README.md) describes the inherited code. Its download links, publishing workflows and release instructions belong to the upstream project. Preserve the [MIT license](LICENSE), [third-party notices](docs/user/open-source-licenses.md) and [trademark policy](TRADEMARK.md).
