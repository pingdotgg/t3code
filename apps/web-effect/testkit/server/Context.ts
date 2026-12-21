import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";

/** What every area of a fake server shares: its host and its record of defaults that refused. */
export interface ServerContext {
  readonly host: FakeHost;
  /** Prefixes the ids this server mints, so pages a story reopens never see an id twice. */
  readonly idPrefix: string;
  /**
   * Records a default that refused because the story never gave it the data, such as an unknown
   * thread. The story fails unless it asserts the miss by draining `FakeServer.misses`.
   */
  readonly miss: (what: string) => void;
}
