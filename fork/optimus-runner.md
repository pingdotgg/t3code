# A runner for amiriteorg/invincible on optimus: design only

Nothing here is built. Ultra's runner (`fork/ultra/runner/`) already gates every commit on main; a runner on optimus would add
capacity for heavy main-branch suites, and is worth having only if it is walled as safely as the forge's own CI jobs are.

## Why optimus isn't Ultra

optimus hosts sovware.io: Forgejo (rootless, behind Coolify's Traefik), Coolify itself, n8n, Twenty, Chibisafe, Buzz, 32
containers on rootful Docker 29.10. Its forgejo-runner is walled by running every job **in a container** on the `forgejo-ci`
Docker network, with raw-table rules (`/usr/local/sbin/forgejo-ci-net`): a job reaches the internet, the host's published 80
and 443 as anyone outside does, and the runner's cache; nothing else.

A GitHub runner runs a job's steps as **host processes** of its user. Ultra's wall (nft by uid, and by cgroup on loopback)
keeps the network out, but a host process still reads the host's world-readable files, connects to local sockets and shares
the kernel. On a build server that is acceptable; on the forge's host it is not.

## Options

1. **A VM per job (recommended).** An Incus VM (KVM: Incus is installed and running, with no instances yet), 8 vCPU,
   16 GB, 80 GB, from Debian 13's cloud image with the GitHub runner installed (checked by its sum) and Ultra's job-started
   hook (main's own commits only); every job also says `if: github.event_name != 'pull_request'`.
   - **One registration per job.** The image is made once and cloud-init is switched off in it
     (`/etc/cloud/cloud-init.disabled`) before the `clean` snapshot is taken, so nothing first-boot runs again. For each job a
     root broker on the host asks GitHub for a just-in-time runner configuration (`generate-jitconfig`: the org's
     `invincible` group, label `invincible-optimus`), starts the VM from `clean` and pushes that configuration in
     (`incus file push`, readable by the runner's user alone). A unit in the image waits for the file and starts the runner
     with it. The runner takes one job and exits once GitHub has the job's result; the VM then powers itself off, the
     broker sees it stop, restores `clean` and starts the next. A job can read the runner's credential, but it is good for
     that one job alone, and nothing the job leaves survives it. No hook interrupts the runner, and one VM takes one job at
     a time.
   - **The broker's own credential:** a GitHub App installed on the org with self-hosted-runner administration only, its key
     root's alone on the host (never in the VM). That key is the one new secret on the forge's host; whoever holds root
     there could already reach everything else.
   - **Walls:** the VM's bridge gets forgejo-ci's rules, matched on the bridge as `table inet gamma` matches its `gt*` taps:
     the internet, the host's published 80 and 443 as from outside, and nothing on the host, the tailnet, private ranges,
     Docker's networks or gamma's. Loaded through `fork/ultra/nft-load.sh`.
   - **Cost to the forge's host:** 16 GB of RAM while a job runs (179 GB free today); its 8 vCPUs pinned to 8 of the host's
     32 cores (`limits.cpu: 24-31`; Incus's `limits.cpu.priority` is for containers only), so the VM can never take more and
     Forgejo keeps the other 24 (load under 0.5 today); about 80 GB of disk plus one
     snapshot (1.6 TB free); job downloads on its network; a VM start per job (tens of seconds); and keeping Incus, the
     image and the broker patched. The escape surface is KVM and QEMU, not the shared kernel.
2. **Jobs in containers through the runner's container hooks** (`ACTIONS_RUNNER_CONTAINER_HOOKS`, the docker hooks of
   actions/runner-container-hooks). The forge's rootful Docker socket would be root on the forge's host, so never that: a
   **rootless** Docker daemon for a user of its own (rootlesskit is installed; pasta, from the `passt` package, is not). All of
   its containers' traffic then leaves through that user's pasta process, so Ultra's nft rules by uid wall it. Cheap (nothing
   reserved), but jobs share the forge's kernel (an escape lands as that walled user), every job must name a container image,
   and rootless Docker is one more daemon to keep current.
3. **Host processes walled by uid and cgroup, as on Ultra.** Cheapest; leaves the forge's files and sockets within every
   job's reach. Not recommended on optimus.

## What option 1 would take

A root setup script, like `fork/ultra/runner/setup.sh`:

- the bridge and its rules;
- the image: Debian 13, the runner checked by its sum, the hook, the unit that waits for a configuration, cloud-init off;
- the `clean` snapshot;
- the broker (a small root service using the App's key for just-in-time configurations);
- a walls probe run from inside a job.

About a day, then a review. It needs the owner's yes for an Incus VM of this size on the forge's host, and for the App.
