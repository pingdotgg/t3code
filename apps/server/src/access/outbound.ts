/**
 * Every way data leaves the server through code this fork added, with what it carries. Upstream's
 * own adapters (providers, T3 Connect, telemetry, source control) live in its modules; this list
 * covers the fork-owned folders, and `outbound.test.ts` fails when a file there starts calling
 * out (HTTP client, fetch, a child process) without being listed here.
 */
export interface Outbound {
  /** Source file under apps/server/src. */
  readonly file: string;
  /** Where the data goes. */
  readonly to: string;
  /** What it carries; ids and content named honestly. */
  readonly carries: string;
}

export const OUTBOUND: ReadonlyArray<Outbound> = [
  {
    file: "cluster/ClusterRegistry.ts",
    to: "gils-hosts registry (T3CODE_CLUSTER_REGISTRY_URL or ~/.gils-hosts/url), with the host token",
    carries:
      "this host's report: projects, working threads with titles, the task text and the latest request (capped), so another host can resume them when this one dies; same trust domain as fleet",
  },
  {
    file: "cluster/ClusterNode.ts",
    to: "local git and the fleet CLI (`fleet ls`), as child processes",
    carries: "git commands in project folders; fleet only reads node state",
  },
  {
    file: "fleet/FleetActivity.ts",
    to: "the fleet CLI (`fleet activity`), as a child process",
    carries: "nothing; reads which jobs run on the fleet",
  },
  {
    file: "fleet/FleetReservations.ts",
    to: "the fleet CLI (`fleet leases`), as a child process",
    carries: "nothing; reads port and phone leases",
  },
  {
    file: "problemAnalytics/ProblemAnalytics.ts",
    to: "gils-voice /v1/analytics (T3CODE_PROBLEM_ANALYTICS_URL), with the host token",
    carries: "problem events of the client, checked against the tracking plan there; no free text",
  },
  {
    file: "voice/VoiceProxy.ts",
    to: "this host's voice service (VoiceLink url, usually 127.0.0.1), with its token",
    carries: "a phone's recordings, job reads and acks, and handover targets (thread ids)",
  },
];
