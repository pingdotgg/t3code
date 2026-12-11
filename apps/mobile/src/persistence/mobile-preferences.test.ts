import { expect, it, vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

import { sanitizePreferences, type Preferences } from "./mobile-preferences";

const parse = (value: unknown) => sanitizePreferences(value as Preferences);

it("keeps valid Spaces review decisions and row run targets", () => {
  const review = {
    run: "t:2:3",
    kept: ["b1"],
    rejected: [{ revision: 4, blockIds: ["b2"] }],
    done: false,
  };
  const parsed = parse({
    spacesAgentReviews: { page: review },
    spacesRowRunTargets: { "env-a": { kind: "new", projectId: "p1" } },
  });
  expect(parsed.spacesAgentReviews).toEqual({ page: review });
  expect(parsed.spacesRowRunTargets).toEqual({ "env-a": { kind: "new", projectId: "p1" } });
});

it("drops Spaces review entries and row run targets that do not decode", () => {
  const parsed = parse({
    spacesAgentReviews: {
      good: { run: "r", kept: [], rejected: [], done: true },
      bad: { run: 3, kept: "x" },
    },
    spacesRowRunTargets: { "env-a": { kind: "thread" } },
  });
  expect(Object.keys(parsed.spacesAgentReviews ?? {})).toEqual(["good"]);
  expect(parsed.spacesRowRunTargets).toBeUndefined();
});
