import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { sealPreviews, SealedPreviews, unsealPreviews } from "./inboxPreviewStorage";

it("restores encrypted inbox previews only for the account and environment that saved them", async () => {
  const entries = [
    {
      key: "example",
      version: "revision",
      preview: {
        partial: false,
        patch: "+private change",
        comments: [
          {
            id: "1",
            body: "private review",
            author: "alex",
            createdAt: "2026-01-01T00:00:00Z",
            path: null,
          },
        ],
      },
    },
  ];
  const sealed = await sealPreviews("local:account", entries);
  if (!sealed) throw new Error("Expected browser encryption");
  const codec = Schema.fromJsonString(SealedPreviews);
  const persisted = Schema.encodeSync(codec)(sealed);
  expect(persisted).not.toMatch(/private change|private review/);
  const restored = Schema.decodeSync(codec)(persisted);
  await expect(unsealPreviews("local:account", restored)).resolves.toEqual(entries);
  await expect(unsealPreviews("local:other", restored)).rejects.toThrow();
  await expect(unsealPreviews("remote:account", restored)).rejects.toThrow();
});
