<p align="center">
  <img src="./branding/assets/assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Avalon Flow's icon: three interlaced petals around a four-point star" />
</p>

<h1 align="center">Avalon Flow</h1>

Avalon Flow is the place where a team's people and AI agents work together. The owner, teammates and a few agents, one for each part of the business such as engineering, finance or growth, talk in chats the way colleagues do. Around the chats are the team's tasks, docs, clients and money, and the agents keep them current and prepare the next step for a person to confirm.

It runs on your team's own computer, and its agents use your team's own AI subscriptions.

**Avalon Flow is an independent product built on the [T3 Code](https://github.com/pingdotgg/t3code#readme) source code.** It is not an official T3 Code product and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.; T3 Code and its name and marks belong to them. Please don't take Avalon Flow's questions or problems to T3 Code.

## What it does today

- **Chats.** Direct chats with an agent or a person, and group chats where several people and agents talk together. Avalon Flow runs in a browser, in a desktop app and in a phone app.
- **Waiting on you.** One list of what needs you: an agent's question with the default it will take, mail ready to send, a draft to approve.
- **Work.** Tasks, projects and milestones, clients and contacts, deals by stage, and docs with their versions.
- **Money.** Invoices and quotes as PDFs, expenses read from photos or PDFs, bank statements matched row by row, and what is owed or overdue.
- **Mail and social posts.** An agent drafts mail or posts, and nothing goes out until a person confirms it on a card.
- **Memory and follow-up.** Agents remember the team's rules, decisions and commitments as Markdown files in a private git repository, and each change shows on a card with Undo. They come back to something at a set time and check in on a schedule.
- **Code.** An agent hands coding work to T3 Code threads and follows GitHub reviews and issues. Avalon Flow never merges code; a person merges it on GitHub.
- **Limits.** The owner sets a daily limit on the agents' work and can stop every agent at once.

The [user guide](docs/user/kin.md) covers each of these.

## Where it stands

- Early, and changing every day.
- Self-hosted: one Avalon Flow server per team, on a computer you own. The reference setup is an always-on Linux machine.
- No published releases, installers or app store listings. Run it from source.
- Each agent runs on Claude, signed in to your own plan. Every agent reply is a real model turn and costs money.

## Run it

You need [Vite+](https://viteplus.dev/guide/) (`vp`) and [Claude Code](https://claude.com/product/claude-code), signed in. From a clone of this repository (its default branch is `main`):

```sh
vp i
KIN_ENABLED=true T3CODE_DEV_SEED=0 vp run dev --home-dir .t3
```

`--home-dir .t3` keeps this server's data inside the clone, apart from any T3 Code you already use. Open the pairing URL the dev server prints. Then, from another shell, create the first agent with a Claude model:

```sh
KIN_ENABLED=true node apps/server/src/bin.ts kin lead create --base-dir .t3 \
  --person kin-default-owner --name "Tech lead" \
  --model claudeAgent:<model>
```

[Running Avalon Flow locally](docs/kin/KT.md#running-avalon-flow-locally) covers memory, test mail accounts and a way to try it without a model. [The Avalon Flow host](ops/kin/host/README.md) covers installing it on an always-on Linux machine, with updates and backups.

## The repository

The code keeps the product's earlier name, Kin, in its identifiers: the `kin` command, `KIN_*` settings, `kin_*` tools, and folders such as `docs/kin/`. The fork's `main` is Avalon Flow's trunk; `upstream/main` is T3 Code's.

- [docs/kin/KT.md](docs/kin/KT.md) is the handover brief: what exists, where it lives and how to run it. Start there.
- [docs/kin/VISION.md](docs/kin/VISION.md) is the end goal, [DESIGN.md](docs/kin/DESIGN.md) the design, [PLAN.md](docs/kin/PLAN.md) the roadmap, and [specs/](docs/kin/specs/) each area as built.
- Avalon Flow's code is in its own files: [apps/server/src/kin/](apps/server/src/kin/) for the server, [apps/web/src/kin/](apps/web/src/kin/) for web and desktop, [apps/mobile/src/features/chats/](apps/mobile/src/features/chats/) for the phone, and `packages/contracts/src/kin*.ts` and [packages/client-runtime/src/kin/](packages/client-runtime/src/kin/) for what they share.
- T3 Code's files keep T3 Code's text so merges from T3 Code stay clean. [scripts/kin-brand.ts](scripts/kin-brand.ts) applies Avalon Flow's name, icons and app identities at build time, on a copy. [KIN.md](KIN.md) has the branch, branding and sync rules.
- [docs/kin/RULES.md](docs/kin/RULES.md) lists the mistakes the checks refuse, and [CONTRIBUTING.md](CONTRIBUTING.md) says how changes come in.

## Security

Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes, not in a public issue.

## Licence and credit

Avalon Flow is built on T3 Code, the open-source app for running coding agents, made by T3 Tools, Inc. T3 Code's code stays MIT licensed under its own copyright notice in [LICENSE-T3-CODE](LICENSE-T3-CODE). What Avalon Flow adds is source-available under the Functional Source License in [LICENSE](LICENSE): use it, change it and run it for your own company, but don't sell or host it as a competing product; each version becomes MIT after two years. [NOTICE.md](NOTICE.md) says which licence covers what. Neither licence covers T3 Code's name, logos or icons; [TRADEMARK.md](TRADEMARK.md) is T3 Tools' policy for forks, and this fork follows it.
