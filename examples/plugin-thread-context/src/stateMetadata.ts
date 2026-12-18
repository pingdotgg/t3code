import type { FeatureStateDeclaration } from "@t3tools/plugin-api/feature-state";

export const initializeThreadContextState = {
  id: "initialize-project-label",
  checksum: "7d1283eced59cc6b310c7030092a1446c79c6c4158ce9cec14b7bd32233ae53b",
  fromVersion: 0,
  toVersion: 1,
} as const;

export const addThreadLabel = {
  id: "add-thread-label",
  checksum: "98486d792af39583935a4f311467233ee7b1aa4e76071796a8804e00bc285d17",
  fromVersion: 1,
  toVersion: 2,
} as const;

export const threadContextStateV1Declaration = {
  scope: "environment",
  namespace: "thread-context",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [initializeThreadContextState],
} as const satisfies FeatureStateDeclaration;

export const threadContextStateDeclaration = {
  ...threadContextStateV1Declaration,
  schemaVersion: 2,
  migrations: [initializeThreadContextState, addThreadLabel],
} as const satisfies FeatureStateDeclaration;
