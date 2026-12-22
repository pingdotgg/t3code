import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

// Replacing the pair invalidates every token it has signed, so prod refuses to plan it.
export const CloudMintKeyPair = Alchemy.KeyPair("CloudMintKeyPair").pipe(
  RemovalPolicy.protect(Effect.map(Alchemy.Stack, ({ stage }) => stage === "prod")),
);
