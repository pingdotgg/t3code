type Environment = Readonly<Record<string, string | undefined>>;

export interface ForkWebRouting {
  readonly routerUrl: string;
  readonly latestDomain: string;
  readonly nightlyDomain: string;
}

export function planForkWebRelease(options: {
  readonly github: unknown;
  readonly context: unknown;
  readonly tag: string;
  readonly expectedSha: string | undefined;
  readonly env: Environment;
}): Promise<
  ForkWebRouting & {
    readonly sha: string;
    readonly version: string;
    readonly channel: "latest" | "nightly";
  }
>;
