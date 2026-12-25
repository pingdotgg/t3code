import { ArtifactError, type ArtifactFailure } from "@t3tools/contracts/artifacts";

export const artifactError = (reason: ArtifactFailure, message: string) =>
  new ArtifactError({ reason, message });
