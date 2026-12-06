# L3 Code rebrand: owner decisions

These decisions are final. They override `PLAN.md` wherever the two disagree.

1. **Full rebrand.** Rename everything, including the `@t3tools/*` scope, `T3CODE_*` and `T3_*` env vars, the `t3` CLI, URL schemes, app and bundle IDs, mobile identity, the desktop launcher and the icons. Heavy upstream-merge conflicts are accepted.
2. **Persisted formats are renamed too.** This covers PLAN F1: git refs `refs/t3/*` and `refs/t3code/*` become `refs/l3/*` and `refs/l3code/*`; event types `t3.*` become `l3.*`; theme IDs `t3-*` become `l3-*`; tool names `t3_*` and `mcp__t3_code__*` become `l3_*` and `mcp__l3_code__*`; storage keys `t3.mobile.*` become `l3.mobile.*`. New data is written with the L3 spelling only. Readers keep accepting the legacy T3 spelling so the user's existing checkpoints, databases and T3 in-place mode keep working: refs lookups fall back to the legacy namespace, event and theme parsers map legacy ids, and link parsers accept `[tl]3-` schemes. Migration 095's stored string is matched in both spellings.
3. **Data home.** On first launch with T3 data present, the user chooses: use the T3 data in place, copy it to L3, or start fresh. Copying preserves existing sessions, the environment ID and the server signing key. It drops unused pairing links and codes from the L3 copy and leaves T3 files untouched. The design is in PLAN section C.
4. **Remove every T3-hosted service.** PLAN section B lists them. Connections are local or LAN, Tailscale, and SSH.
5. **SSH remotes stay.** They bootstrap from the fork's GitHub releases. `release.yml` also publishes a linux-x64 CLI archive (PLAN F3).
6. **Marketing and docs sites (`apps/marketing`, `apps/docs`) are rebranded, not deleted.** Nothing is hosted yet; a `luinbytes.dev` subdomain will come later. Don't hard-code a domain; links point to `https://github.com/luinbytes/l3code`.
7. **Mobile push stays, without T3.** The L3 server sends push directly through the Expo Push API using the owner's own EAS project ID and credentials, supplied later through config. There is no relay. Over-the-air updates are removed (PLAN F4, changed).
8. **IDs.** Use `com.l3tools.l3code`, plus `.dev` and `.preview` (PLAN F5).
9. **The repo is already renamed to `luinbytes/l3code`.**
10. **Worktrees in copy mode.** Existing threads keep their `~/.t3/worktrees/...` paths; new worktrees go to `~/.l3/worktrees` (PLAN F7).
11. **Trademark.** Ship a `NOTICE`: "unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc." Show it in the README and the About panel too. Leave `LICENSE` unchanged.
12. **Logo.** Approved; the masters are in `branding/l3/`.
13. **Commits.** No AI or model attribution in commits or PRs.
