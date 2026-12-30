import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DpopSigner from "../src/authorization/dpopSigner.ts";

export interface RecordedDpopProof {
  readonly proof: string;
  readonly method: string;
  readonly url: string;
  readonly accessToken: string | undefined;
}

export interface FakeDpopSigner {
  readonly thumbprint: string;
  readonly proofs: Array<RecordedDpopProof>;
  readonly layer: Layer.Layer<DpopSigner.DpopSigner>;
}

export const makeFakeDpopSigner = (thumbprint = "thumbprint-1"): FakeDpopSigner => {
  const proofs: Array<RecordedDpopProof> = [];
  let counter = 0;
  const service = DpopSigner.DpopSigner.of({
    thumbprint: Effect.succeed(thumbprint),
    createProof: (input) =>
      Effect.sync(() => {
        const proof = `dpop-proof-${++counter}:${input.method}:${new URL(input.url).pathname}`;
        proofs.push({
          proof,
          method: input.method,
          url: input.url,
          accessToken: input.accessToken,
        });
        return proof;
      }),
  });
  return { thumbprint, proofs, layer: Layer.succeed(DpopSigner.DpopSigner, service) };
};
