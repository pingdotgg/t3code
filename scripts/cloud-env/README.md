# Project cloud environments

Open **Settings → Project → Cloud environment** on a checkout connected to the
Docker host, or use the cloud button in the Coordinator Hub header. In Settings,
select **Manage**. Edit repository folders, branches and clone depth, choose a
base image and add packages with **+** or Enter. Save the manifest or export it
as `cloud-env.json`.
Use **Reconcile** to create or start the container and sync repositories. The
Docker CLI must be available to the T3 server user. This does not redirect
existing agent sessions, terminals or delegation targets into the container.

The project's root `cloud-env.json` is the desired state. Commit it to a private
Git repository. A separate configuration checkout can also be a T3 project.
The server writes the file before reconciling so failed installs are retryable.
It does not commit or push. On a new machine, check out the manifest, restore
credentials separately and reconcile. Push source changes before moving hosts.
Git cannot restore uncommitted work, caches or local volume data.

## Coordinator updates

Manual changes to the cloud environment, instructions, memory, library and
default delegation target leave a small notice in the most recently updated
active Coordinator thread on the same project and host. No model runs on save.
The next Coordinator turn receives up to 12 recent changes, limited to 240
characters each. **Notify Coordinator** sends a request immediately or queues
it behind an active turn. Without a Coordinator, saving still works.

## Portable CLI

From a T3 Code checkout with dependencies installed, run
`node scripts/cloud-env/main.ts` with the arguments below. To take just the CLI
to another Linux host with Docker and Node (tested with Node 22.24), bundle it
once from the repository root.

```sh
scripts/node_modules/.bin/esbuild scripts/cloud-env/main.ts --bundle --platform=node \
  --format=esm --target=node22 --outfile=cloud-env.mjs \
  --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'
```

Copy the bundle and a reviewed manifest (see [example.json](./example.json))
to the target. Run these commands in the manifest directory, or specify
`--file path/to/cloud-env.json`.

```sh
node cloud-env.mjs provision --dry-run
node cloud-env.mjs provision
node cloud-env.mjs status
node cloud-env.mjs addRepo '{"url":"https://github.com/org/docs","branch":"main","path":"docs","shallow":true}'
node cloud-env.mjs installPackages '{"aptPackages":["cmake"],"npmPackages":[],"pythonPackages":["ruff"]}'
node cloud-env.mjs exec -- sh -c 'cd docs && git status'
node cloud-env.mjs stop
node cloud-env.mjs reconcile
node cloud-env.mjs rebuild
```

- Choose a unique, permanent `projectSlug` per project on each Docker daemon.
  It selects `t3-cloud-<slug>` and by default its `-workspace` volume. Set
  `persistence.volumeName` to choose a different named volume. Changing the
  mount requires **Rebuild**. Previous volumes are kept, without copying files.
  **Rebuild** pulls the image and replaces the container. Only data on the
  named volume survives replacement. Disabling **Persistent workspace** sets
  `persistence.workspace` to `container` and a rebuild then loses all container
  files. Ordinary stops and reboots retain the container filesystem too.
- Use a trusted Debian or Ubuntu image with sh, sleep and apt-get. Installers
  and setup commands run as root inside the container. Commands start in
  `/workspace`. Make them safe to repeat on runtime changes or partial failure.
  A successful runtime fingerprint skips repeat installs. Rebuild to remove
  undeclared packages or change the base image.
- Each GitHub repository has one folder under `/workspace`. Existing clean
  branches update by fast-forward. Dirty, detached and mismatched branches
  are left alone. Removing an entry never deletes a checkout. Resolve conflicts
  or move aside old folders with `exec` before retrying.
- For private repos, supply a short-lived read-only GH_TOKEN through your
  shell's secret manager and use the CLI with `--github-auth` for each sync.
  Only the sync process receives the token. For `exec`, opt in with
  `--forward-env` to pass variables named by `envVarNames`. Never put tokens
  in URLs, commands or JSON. The server does not forward its environment.
- MCP tools `t3_cloud_env_provision`, `t3_cloud_env_add_repo` and
  `t3_cloud_env_add_packages` request interactive approval of the proposed
  manifest. Clients without elicitation get a preview only. Inspect with
  `t3_cloud_env_status`.
