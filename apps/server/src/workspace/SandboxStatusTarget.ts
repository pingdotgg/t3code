export interface SandboxStatusTarget {
  readonly binary: string;
  readonly profile: string;
  readonly provider: "e2b" | "darwin_vm";
}
