import * as Axiom from "@distilled.cloud/axiom";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// The stack lets provider credentials through by this tag; @alchemy.run/axiom does not add it as
// the Cloudflare, AWS and GitHub packages do, so the Axiom providers' Credentials would not type.
declare module "@distilled.cloud/axiom/Credentials" {
  interface Credentials {
    readonly kind: "Credentials";
  }
}

export interface DeployAnnotationInput {
  readonly stage: string;
  readonly versionId: string | undefined;
  readonly datasets: ReadonlyArray<string>;
}

/**
 * Marks each new Worker version on the relay's Axiom charts. An Action reruns
 * only when its input changes, so keying it on `versionId` adds one marker per
 * upload and none for a deploy that leaves the Worker untouched.
 */
export const AnnotateDeploy = Alchemy.Action(
  "AnnotateDeploy",
  Effect.gen(function* () {
    const create = yield* Axiom.createAnnotation;
    // The checked-out commit, not GITHUB_SHA: a pull_request run deploys the PR head, while
    // GITHUB_SHA names the synthetic merge commit.
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const sha = yield* spawner.string(ChildProcess.make("git", ["rev-parse", "HEAD"])).pipe(
      Effect.map((out) => Option.liftPredicate(out.trim(), (value) => value.length > 0)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const repository = yield* Config.String("GITHUB_REPOSITORY").pipe(Config.option);
    return Effect.fn(function* (input: DeployAnnotationInput) {
      if (input.versionId === undefined) return { id: undefined };
      const commit = Option.getOrUndefined(sha);
      const annotation = yield* create({
        type: "deploy",
        datasets: [...input.datasets],
        title: `Relay ${input.stage}${commit === undefined ? "" : ` @ ${commit.slice(0, 7)}`}`,
        description: `Worker version ${input.versionId}`,
        ...(commit !== undefined && Option.isSome(repository)
          ? { url: `https://github.com/${repository.value}/commit/${commit}` }
          : {}),
      });
      return { id: annotation.id };
    });
  }),
);
