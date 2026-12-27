# Kepler guide

How to use the Research room. For installation and common questions, start with the [README](../../README.md).

## First visit

Use **Start with papers and notes** to work before connecting AI. Choose **Open research room** when available or select a dedicated study folder. In **Sources**, you can search by topic, look up an identifier, index a local PDF or save a passage with its page number. Only checked passages join the next chat. In the studio, attach sources to the manuscript separately.

## Connect existing accounts

Open **Settings → Providers**. Use the host’s existing provider sign-in flows. For [Codex](providers-codex.md), select sign-in with an eligible ChatGPT account. For [Claude Code](providers-claude.md), choose Claude subscription when offered. Check the active account and how usage will be charged before sending. API credentials and provider console billing are separate choices. Kepler does not pool subscriptions, bypass quotas, or turn arbitrary consumer chat plans into API access.

## Work with a team

1. Choose a study in **Research room**. **Ask AI** opens your conversations, **Sources** keeps your references, and **Manuscript studio** guides you through drafting, review and export. **Show developer tools** reveals Git, issues, pull request and terminal controls if you need them. Hiding controls does not restrict agent permissions.
2. Select up to four models. **Group chat** sends your question to each in its own supervised chat. Review the recipients, workspace and user message before every send. Look for approvals or errors under **Open chat**.
3. On a follow-up, all selected recipients see the earlier group questions and completed answers, even if a model just joined. They do not see private follow-ups from individual chats unless you include them. Pending replies block review unless you explicitly skip them. Changing the context during review requires a fresh review. Every round is started by you. There is no background model loop.
   Use **Add files** or drop files on the question to send them to every selected model. Any file type can be attached. What an assistant can read depends on its own tools, so data files from SPSS, Stata or R may need Python or R on this computer. Files stay attached for follow-ups until you remove them. The host clears uploads after a day, so add them again for a later round.
4. **Independent answers** starts a round without group history. For **Critique** or **Synthesize**, check the replies to share in Project conversations. **Verify** also requires checked evidence and asks the selected models to assess each claim against it. These actions create separate chats.
5. The 80,000-character limit covers the entire outgoing message. Keep just the latest exchange to shorten an ongoing discussion. **New discussion** clears the local group transcript and keeps the individual chats.

## Where your research is saved

Everything you write lives in a `Kepler` folder inside the study folder, so your normal backups cover it and every browser connected to this host sees the same study.

- `Main.docx` is the main manuscript. Edit it in Word whenever you like. Kepler notices and offers **Bring in Word edits**. It never writes over a Main.docx that changed since Kepler last wrote or read it.
- `Versions/` holds numbered Word copies. **Save version** adds one without touching Main.docx. **Open** returns to an older one and first keeps the draft you had.
- `data/` holds sources, the group discussion, the draft and each review as JSON. Leave these files to Kepler. Each can hold up to 1 MB.

Kepler brings in the text, headings, lists, tables and footnotes of a Word file, with tracked changes accepted. Pictures, comments and page layout stay in the Word file, which is kept as a version. Unsent questions and the PDF index stay in the browser. A study saved by an earlier version moves into the folder the first time you open it. The old browser copy is left in place.

## Connectors

Open **Settings → Tools** to add an MCP server for a service such as a reference manager or cloud drive. Every assistant in Kepler can then use it. See [tools](tools.md). Assistants can also read and edit files in the study folder, with your approval.

Treat model responses as untrusted. Shared project files and provider tools can expose material outside the preview. This setup cannot guarantee blinded conditions.

## Collect and check evidence

- **Find papers** sends only the typed search to Crossref or Europe PMC. Look up a DOI, title or topic. Open the publisher record, save an abstract, or bookmark a citation with no abstract. A bookmark cannot be selected as evidence.
- **Search local PDFs** extracts text from every page into this browser's project index. Search for words together on a page. Expand the paper and save a relevant page as an excerpt. Check the original for multi-column text, table layout, formulas and page numbering. The displayed number is the PDF page position. Scans require separate OCR. Encrypted files, files over 64 MB, over 2,000 pages or over 12 million extracted characters are unsupported.
- **Add excerpt** accepts a citation and pasted text. Select excerpts to include them. **Find exact quote** highlights literal text. Sending a page shares extracted text. The PDF index itself stays in this browser.
- **Citation review** compares the first 100 bracketed source references such as [S1] with the excerpts in the sent message. It shows a nearby claim and the sentence with the most overlapping words. It flags unknown identifiers, weak overlap, missing numbers, quotation mismatches and possible changes of direction or negation. The direction checks target English. This can miss unsupported statements, omit uncited claims and flag correct paraphrases. Verify the source yourself.
- Each source keeps one permanent number, so [S3] means the same source in every round and in the manuscript. A removed source's number is never reused. Discussions from before this change are marked as using earlier numbers. Removing a local excerpt or index leaves sent copies, saved excerpts, earlier transcript content and provider records intact. Browser data is subject to storage quotas and eviction. Keep your own originals.

## Manuscript studio

Open a dedicated project folder, then **Research room → Manuscript studio**. The project is accessible to provider tools. Keep confidential files elsewhere.

1. Import a Word file, text PDF, Markdown or plain text. Pick a structure or paste an example into the outline field, extract its headings and inspect them before replacing a draft. Journal starters and short CONSORT, STROBE and PRISMA prompts are incomplete aids. Check current instructions independently.
2. In **Sources**, search papers or import public metadata from arXiv, Zenodo, Crossref, OpenAlex, Semantic Scholar, PubMed, ORCID or GitHub. Enter the identifier first, even for saved API responses. Some services restrict browser requests or rate-limit users. Zenodo file lists and GitHub commit references identify artifacts without downloading them. Attach saved sources in the studio. Cite them by the number shown next to each one, such as [S1].
3. Pick a workflow and reviewers. Preview exactly what goes to each provider before launching. Swarm uses at least two provider drivers in separate chats. The drivers can still share underlying models, tools and project context. Open each chat for any approval requests. Record completed reports before starting another study.
4. Consolidate and verify in separate supervised stages. Check the original source for each claim. Automatic flags cover up to 100 S markers. Exact quotation matching cannot determine support. Respond to each report, with a source quote if it helps, review the checklist and record a local sign-off. You can edit the draft after a review. The sign-off covers the exact text at that moment, so later edits need a new sign-off but not a new review. This record is editable local data, not a digital signature.
5. Export the private working ZIP regularly. It includes prior drafts and reports. The exact messages stay in their chats. Only send individually reviewed files to journals or archives. The Zenodo plan is local. There are no remote writes. Reproduction computes descriptive summaries for simple CSV files and requests a model audit. Other analyses need a separate execution environment.
