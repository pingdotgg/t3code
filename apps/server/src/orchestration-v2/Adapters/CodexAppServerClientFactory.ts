import * as Context from "effect/Context";

import type { CodexAppServerClientFactoryShape } from "./CodexAdapter.ts";

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryShape
>()("t3/orchestration-v2/Adapters/CodexAdapter/CodexAppServerClientFactory") {}
