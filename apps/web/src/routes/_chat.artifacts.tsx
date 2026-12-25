import { ArtifactId } from "@t3tools/contracts/artifacts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { ArtifactLibraryPage } from "../components/artifacts/ArtifactLibraryPage";

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" && value.length <= 256 ? value : undefined;

export const Route = createFileRoute("/_chat/artifacts")({
  validateSearch: (search): { readonly env?: EnvironmentId; readonly id?: ArtifactId } => {
    const env = text(search.env);
    const id = text(search.id);
    return env === undefined || id === undefined || id.length > 64
      ? {}
      : { env: EnvironmentId.make(env), id: ArtifactId.make(id) };
  },
  component: ArtifactLibraryPage,
});
