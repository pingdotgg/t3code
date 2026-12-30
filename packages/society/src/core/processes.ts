import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import type { T3Bridge } from "../bridge.ts";
import type { SocietyAgent, SocietyProcess, SocietyProject } from "../protocol/index.ts";
import type { SocietyRegistry } from "./registry.ts";

/**
 * The Processes view: what the society's agents (or the society itself) left running.
 *
 * T3 reports the commands, terminals and subagents it knows about; this service enriches them
 * with the society's own addresses and project slugs, adds working specialists T3 has not
 * listed yet, and (optionally, on macOS) scans for detached processes that outlived their chat.
 */

export interface ProcessesServiceOptions {
  /** Scan for detached orphan processes on macOS. Off by default: it shells out to `ps`. */
  readonly enableDetachedDiscovery?: boolean | undefined;
}

const AGENT_PROCESS_PREFIX = "agent:";
const DETACHED_PROCESS_PREFIX = "detached:";
const PS_TIMEOUT_MS = 2000;
const MAX_DETACHED = 50;

interface DetachedCandidate {
  pid: number;
  ppid: number;
  command: string;
  startedAtMs: number | null;
}

/** Parses `ps`'s elapsed time (`[[dd-]hh:]mm:ss`) into seconds, or null when malformed. */
function parseElapsed(value: string): number | null {
  let days = 0;
  let rest = value.trim();
  const dash = rest.indexOf("-");
  if (dash >= 0) {
    days = Number(rest.slice(0, dash));
    rest = rest.slice(dash + 1);
  }
  if (!Number.isFinite(days) || days < 0) return null;
  const parts = rest.split(":").map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
  let seconds = 0;
  if (parts.length === 3) {
    seconds = (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  } else if (parts.length === 2) {
    seconds = (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  } else if (parts.length === 1) {
    seconds = parts[0] ?? 0;
  } else {
    return null;
  }
  return days * 86_400 + seconds;
}

function runPs(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "ps",
      ["-axo", "pid=,ppid=,etime=,command="],
      { timeout: PS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/** Best-effort: orphaned processes (parent 1) on this machine, from `ps`. Never throws. */
async function scanDetached(): Promise<DetachedCandidate[]> {
  let output: string;
  try {
    output = await runPs();
  } catch {
    return [];
  }
  const now = Date.now();
  const rows: DetachedCandidate[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const elapsed = parseElapsed(match[3] ?? "");
    const command = (match[4] ?? "").trim();
    if (!Number.isFinite(pid) || pid <= 1 || !command) continue;
    // Only orphans: a process that reparented to launchd outlived whatever started it.
    if (ppid !== 1) continue;
    if (pid === NodeProcess.pid) continue;
    rows.push({
      pid,
      ppid,
      command,
      startedAtMs: elapsed === null ? null : now - elapsed * 1000,
    });
  }
  return rows;
}

function looksLikeSocietyCommand(command: string, roots: readonly string[]): string | null {
  for (const root of roots) {
    if (!root) continue;
    if (command.includes(root)) return root;
  }
  return null;
}

function labelForCommand(command: string): string {
  const first = command.split(/\s+/)[0] ?? command;
  const base = NodePath.basename(first);
  return base || command.slice(0, 80);
}

export class ProcessesService {
  readonly #bridge: T3Bridge;
  readonly #registry: SocietyRegistry;
  readonly #enableDetachedDiscovery: boolean;

  constructor(bridge: T3Bridge, registry: SocietyRegistry, options?: ProcessesServiceOptions) {
    this.#bridge = bridge;
    this.#registry = registry;
    this.#enableDetachedDiscovery = options?.enableDetachedDiscovery === true;
  }

  async list(): Promise<SocietyProcess[]> {
    const listed = await this.#bridge.listProcesses();
    const agents = this.#registry.listAgents();
    const projects = this.#registry.listProjects();

    const agentByThread = new Map<string, SocietyAgent>();
    for (const agent of agents) {
      if (agent.t3_thread_id) agentByThread.set(agent.t3_thread_id, agent);
    }
    const projectById = new Map<string, SocietyProject>();
    for (const project of projects) projectById.set(project.t3_project_id, project);

    const out: SocietyProcess[] = [];
    const seenThreads = new Set<string>();
    const seenPids = new Set<number>();

    for (const process of listed) {
      if (process.pid !== null) seenPids.add(process.pid);
      if (process.t3_thread_id) seenThreads.add(process.t3_thread_id);
      const agent = process.t3_thread_id ? agentByThread.get(process.t3_thread_id) : undefined;
      const projectId = process.t3_project_id ?? agent?.t3_project_id ?? null;
      const project = projectId ? projectById.get(projectId) : undefined;
      out.push({
        ...process,
        t3_project_id: projectId,
        project_slug: process.project_slug ?? project?.slug ?? null,
        agent_address: process.agent_address ?? agent?.address ?? null,
      });
    }

    // Working specialists the bridge has not reported (for example while their chat is between
    // turns): shown so the user can still see and stop them.
    for (const agent of agents) {
      if (agent.kind !== "specialist") continue;
      if (agent.settled || agent.activity !== "working") continue;
      if (seenThreads.has(agent.t3_thread_id)) continue;
      const project = agent.t3_project_id ? projectById.get(agent.t3_project_id) : undefined;
      out.push({
        id: `${AGENT_PROCESS_PREFIX}${agent.id}`,
        kind: "subagent",
        label: agent.title || agent.address,
        command: agent.address,
        cwd: null,
        t3_project_id: agent.t3_project_id,
        project_slug: project?.slug ?? null,
        t3_thread_id: agent.t3_thread_id,
        agent_address: agent.address,
        pid: null,
        status: "running",
        started_at: agent.created_at,
        can_stop: true,
      });
    }

    if (this.#enableDetachedDiscovery && NodeProcess.platform === "darwin") {
      const roots = projects.map((project) => project.root_path).filter((root) => root.length > 0);
      if (roots.length > 0) {
        const candidates = await scanDetached();
        let added = 0;
        for (const candidate of candidates) {
          if (added >= MAX_DETACHED) break;
          if (seenPids.has(candidate.pid)) continue;
          const root = looksLikeSocietyCommand(candidate.command, roots);
          if (root === null) continue;
          const project = projects.find((p) => p.root_path === root);
          const startedAt =
            candidate.startedAtMs !== null
              ? new Date(candidate.startedAtMs).toISOString()
              : new Date().toISOString();
          out.push({
            id: `${DETACHED_PROCESS_PREFIX}${candidate.pid}`,
            kind: "detached",
            label: labelForCommand(candidate.command),
            command: candidate.command,
            cwd: root,
            t3_project_id: project?.t3_project_id ?? null,
            project_slug: project?.slug ?? null,
            t3_thread_id: null,
            agent_address: null,
            pid: candidate.pid,
            status: "running",
            started_at: startedAt,
            can_stop: true,
          });
          added += 1;
        }
      }
    }

    return out;
  }

  async stop(processId: string): Promise<{ stopped: boolean }> {
    if (processId.startsWith(AGENT_PROCESS_PREFIX)) {
      await this.#registry.stop(processId.slice(AGENT_PROCESS_PREFIX.length));
      return { stopped: true };
    }
    if (processId.startsWith(DETACHED_PROCESS_PREFIX)) {
      const pid = Number(processId.slice(DETACHED_PROCESS_PREFIX.length));
      if (!Number.isInteger(pid) || pid <= 1 || pid === NodeProcess.pid) {
        return { stopped: false };
      }
      try {
        NodeProcess.kill(pid, "SIGTERM");
        return { stopped: true };
      } catch {
        return { stopped: false };
      }
    }
    const stopped = await this.#bridge.stopProcess(processId);
    return { stopped };
  }
}
