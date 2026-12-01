# Multi-host cluster (fork)

Every machine in our fleet runs a T3 server. They share one host registry (`gils-hosts`, see gils-studio/home#290) for heartbeats and leases. A server joins the cluster when it finds both of these:

- `T3CODE_CLUSTER_REGISTRY_URL`, or the file `~/.gils-hosts/url`
- `T3CODE_CLUSTER_REGISTRY_TOKEN`, or the file `~/.gils-hosts/token`

Dev servers (`vp run dev`) never join, even when both are set. They run on copies of real threads.

## What a member does

Every 30 seconds it posts a heartbeat to `t3:<environmentId>`. The heartbeat carries a `ClusterHostReport` (`packages/contracts/src/cluster.ts`): load, score, the repositories the host has, its threads, recent failovers, and where the next thread would land. Dashboards read the cluster from the registry, so a machine that went down still shows its last state.

When the registry stops seeing a host (120 s), survivors resume that host's working threads:

- **Who resumes:** the best-scored survivor that has the thread's repository goes first. The other survivors step in only after 180 s.
- **Where it starts:** a fresh worktree from the pushed branch, or from `HEAD` if the branch was never pushed.
- **What the agent is told:** where the thread came from, its pull request, and its task.

## Double resume

A thread must never be resumed twice. The registry's leases expire after at most an hour but stay listed, so the lease alone is not enough:

- The resumer takes the lease `resume:<threadId>`. It skips the thread if the state blob of the same name already exists, writes that blob with its fence after the launch, and holds both for good.
- A host that comes back interrupts any of its own working threads only when another holder has the lease **and** the state blob exists. Losing the network for a while must not leave two agents on one branch.

## Thread copies

Each member keeps a copy of the open threads (the report's thread list) of every host it has a link to (`apps/server/src/cluster/ThreadCopies.ts`). It reads them through the link, the same way a client reads a linked thread. It follows working threads live, and it fetches idle ones again whenever their `updatedAt` changes. The copies are files under `<stateDir>/thread-copies/`, not database rows, so fork code never needs a migration.

When a client reads a linked thread and the owner does not answer, the server sends its copy instead. The snapshot is marked with `copy.copiedAt`, and clients show a banner saying it is a copy. The server keeps checking the owner and switches back to live once it answers. A copy holds only what was in the owner's snapshot window. Older history needs the owner.

A copy is deleted 3 days after its owner, while answering, stopped listing the thread (settled, archived or deleted). Copies of a host that is no longer in the registry at all are deleted after 30 days.

## Fleet reservations

`fleet leases --json` on the controller shows the RAM the fleet has reserved. Hosts report it as `fleetReservedMemoryBytes`, and load balancing subtracts it. A whole-node lease counts as all of that node's RAM. The node name comes from `T3CODE_FLEET_NODE`, else the controller's `~/.fleet/config.json`, else the hostname when a fleet root exists.

## Linux hosts

On Linux the server runs as a systemd user service, with the variables above set in the unit's environment and lingering enabled. That way it survives logouts and comes back after a reboot, which is how a lost host rejoins. The PC follows the same setup once it moves to Linux Mint (gils-studio/home#383).
