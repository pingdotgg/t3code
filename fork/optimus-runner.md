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

1. **A VM, reset after every job (recommended).** An Incus VM (KVM: Incus is installed and running, with no instances yet),
   8 vCPU, 16 GB, 80 GB, from Debian 13's cloud image. Inside it, the GitHub runner as an unprivileged user, registered once
   to the org's `invincible` group with the label `invincible-optimus`, with Ultra's job-started hook (main's own commits
   only) and `if: github.event_name != 'pull_request'` on every job. After registration the VM is snapshotted (`clean`); a
   root unit on the host restores that snapshot after every job (the runner's job-completed hook powers the VM off; the unit
   restores and starts it), so nothing a job leaves survives it. No org credential lives on the host: the runner's own
   registration lives in the VM's snapshot.
   - **Walls:** the VM's bridge gets forgejo-ci's rules, matched on the bridge as `table inet gamma` matches its `gt*` taps:
     the internet, the host's published 80 and 443 as from outside, and nothing on the host, the tailnet, private ranges,
     Docker's networks or gamma's. Loaded through `fork/ultra/nft-load.sh` (no rule may match root or a whole slice).
   - **Cost to the forge's host:** 16 GB of RAM reserved (179 GB free today); 8 vCPUs capped with `limits.cpu` and a low
     `limits.cpu.priority`, so Forgejo keeps the CPU (32 cores, load under 0.5 today); about 80 GB of disk plus one snapshot
     (1.6 TB free); job downloads on its network; and one more thing to keep patched (Incus, the VM image). The escape surface
     is KVM and QEMU, not the shared kernel.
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
- the VM, via cloud-init: a user, the runner checked by its sum, the hook;
- registration with a one-hour token read on stdin and never printed;
- the `clean` snapshot;
- the restore unit;
- a walls probe run from inside a job.

About half a day, then a review. It needs the owner's yes for an Incus VM of this size on the forge's host.
