import * as Infisical from "@alchemy.run/infisical";
import * as Secrets from "alchemy/Secrets";

/** Stage secrets from Plana's Infisical EU project under `path`; `.env` overrides locally. */
export const planaStackSecrets = (path: string) => [
  Infisical.Secrets(({ stage }) => ({
    project: "plana-policy-d-yib",
    environment: stage === "prod" || stage === "staging" ? stage : "dev",
    path,
  })),
  Secrets.DotEnv(),
];
