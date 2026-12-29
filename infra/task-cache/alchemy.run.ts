import * as AWS from "@alchemy.run/aws";
import { adopt } from "alchemy/AdoptPolicy";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Secrets from "alchemy/Secrets";
import * as Worker from "./src/worker.ts";

export default Alchemy.Stack(
  "T3TaskCache",
  {
    providers: Cloudflare.providers(),
    // Secrets are sealed client-side under infra/state-key's KMS key before they reach the store.
    state: Cloudflare.state().pipe(
      Layer.provide(AWS.stateEncryption({ kmsKeyId: "alias/t3code-alchemy-state" })),
    ),
    secrets: [Secrets.DotEnv(), Secrets.ProcessEnv()],
  },
  Effect.gen(function* () {
    const worker = yield* Worker.Worker;
    return {
      url: worker.url,
      workerName: worker.workerName,
    };
  }).pipe(Effect.provide(Worker.layer), adopt(true)),
);
