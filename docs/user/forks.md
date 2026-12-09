# Run your own fork

`t3 fork` builds T3 Code from your own Git repository on a machine and runs that build in place of a release. After that, you ship a change with a `git push` to your fork's `main` and an update: each machine builds that commit when you update it.

## Switch a machine to your fork

```sh
t3 fork github.com/you/t3code
```

- Give an HTTPS or SSH URL, the `github.com/you/repo` short form, or the full path of a repository on the machine. Private repositories use your Git credential helper or SSH agent. An HTTPS URL with a login, or any URL with a password, is refused. An SSH user name such as `git@` is accepted.
- `t3` shows the repository and commit, then asks before it builds. The fork's build scripts and its server run as you on that machine, so only use a repository you trust. Pass `--yes` in scripts.
- The machine needs `git`, [Vite+](https://viteplus.dev) (`vp`), and Rust (`cargo`). The fork needs T3 Code's `scripts/build-local-cli.ts`, which every fork of a current `main` has.
- The build runs while the current server keeps working. `t3` switches only after the build passes its checks, including a check that it can read this machine's database.
- Run the command once on each machine that should follow the fork.

The web app that a fork host serves says **T3 Fork** in the sidebar. `t3 fork` with no repository shows what a machine follows and the commit it runs.

## Update to the newest commit

- On the machine: `t3 update`.
- From any client: the **Update** button at the bottom of the sidebar, or **Settings → Environments** on mobile. This needs the [background service](./background-service.md) on the machine. Without it, run `t3 update` there.

Machines that follow the same fork move to the same commit. Clients ask each fork host for its newest commit every few minutes, and again when you click the update button. A build takes about a minute on a fast desktop and longer on a small server.

A fork host never installs a release. An older app can still offer one, and the host refuses it.

## Go back to releases

```sh
t3 fork --reset
```

This installs the newest stable release. If that release cannot read the machine's database, because the fork added schema changes it does not have, the machine stays on the fork and nothing changes.

## Limits

- `t3 fork` covers the `t3` CLI, the background service, and the web app they serve. The desktop and mobile apps stay on releases and can connect to a fork host. To use your fork's interface in the desktop app, load it as a [custom frontend](./custom-frontends.md).
- The desktop app always runs a release for its own local server. Do not use `t3 fork` on a T3 home that the desktop app also serves.
- A machine whose [managed policy](./managed-policy.md) limits updates cannot follow a fork.
- The install script refuses a T3 home that follows a fork. Run `t3 fork --reset` first, or set `T3CODE_HOME` to another folder.
- When a build fails, its output is in `fork-build.log` in the T3 home's logs folder.
