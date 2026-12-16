#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  changeCloudEnv,
  cloudEnvDiff,
  cloudWorkspaceVolume,
  CloudEnvError,
  CloudRepository,
  CloudPackages,
  serializeCloudEnv,
} from "@t3tools/contracts";
import {
  cloudDocker,
  makeDockerRunner,
  readCloudEnv,
  writeCloudEnv,
} from "@t3tools/shared/cloudProjectEnv";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

const decodeRepository = Schema.decodeUnknownSync(Schema.fromJsonString(CloudRepository), {
  onExcessProperty: "error",
});
const decodePackages = Schema.decodeUnknownSync(Schema.fromJsonString(CloudPackages), {
  onExcessProperty: "error",
});
const command = Command.make(
  "cloud-env",
  {
    action: Argument.Literals("action", [
      "provision",
      "reconcile",
      "rebuild",
      "addRepo",
      "installPackages",
      "status",
      "stop",
      "exec",
    ]),
    args: Argument.String("argument").pipe(Argument.variadic()),
    file: Flag.String("file").pipe(Flag.withDefault("cloud-env.json")),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    githubAuth: Flag.Boolean("github-auth").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Pass GH_TOKEN to repository sync only."),
    ),
    forward: Flag.Boolean("forward-env").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Pass only the declared environment names to exec."),
    ),
  },
  ({ action, args, file, dryRun, forward, githubAuth }) =>
    Effect.gen(function* () {
      const current = yield* readCloudEnv(file);
      if (!current) return yield* new CloudEnvError({ stage: "read" });
      const adding = action === "addRepo" || action === "installPackages";
      if ((adding && args.length !== 1) || (!adding && action !== "exec" && args.length > 0))
        return yield* new CloudEnvError({ stage: "invalid" });
      const spec = adding
        ? yield* Effect.try({
            try: () =>
              changeCloudEnv(
                current,
                action === "addRepo" ? decodeRepository(args[0]) : decodePackages(args[0]),
              ),
            catch: () => new CloudEnvError({ stage: "invalid" }),
          })
        : current;
      const changed = cloudEnvDiff(current, spec);
      if (dryRun) {
        yield* Console.log({
          action,
          changed,
          container: "t3-cloud-" + spec.projectSlug,
          volume: cloudWorkspaceVolume(spec),
        });
        return yield* Console.log(serializeCloudEnv(spec));
      }
      const docker = cloudDocker(yield* makeDockerRunner);
      if (changed.length) yield* writeCloudEnv(file, spec, current);
      if (action === "exec") return yield* docker.control(spec, args, forward);
      if (action === "stop") yield* docker.control(spec);
      else if (action !== "status") yield* docker.reconcile(spec, action === "rebuild", githubAuth);
      const { state, running, repositories } = yield* docker.status(spec);
      yield* Console.log({ state, running, repositories });
    }),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
