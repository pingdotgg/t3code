import {
  SpaceMutationId,
  SpacePageDuplicateInput,
  SpacePageId,
  SpaceId,
  SpaceReceiptEpoch,
} from "@t2code/contracts/spaces";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { pageDuplicateAvailable, pageDuplicateInput } from "./pageCopy";

const capability = (features: { pageDuplicate?: boolean }, version = 2) => ({ version, features });

const decodeInput = Schema.decodeSync(SpacePageDuplicateInput);

it("offers duplicate only when the server advertises pageDuplicate", () => {
  expect(pageDuplicateAvailable(undefined)).toBe(false);
  expect(pageDuplicateAvailable(capability({}))).toBe(false);
  expect(pageDuplicateAvailable(capability({ pageDuplicate: false }))).toBe(false);
  expect(pageDuplicateAvailable(capability({ pageDuplicate: true }, 1))).toBe(false);
  expect(pageDuplicateAvailable(capability({ pageDuplicate: true }))).toBe(true);
});

it("builds the duplicate request, placing a template copy in the chosen space", () => {
  const base = {
    environmentId: EnvironmentId.make("env"),
    mutationId: SpaceMutationId.make("mutation"),
    receiptEpoch: SpaceReceiptEpoch.make("epoch"),
    pageId: SpacePageId.make("page"),
    includeSubpages: true,
    title: "Copy",
  };
  const inPlace = pageDuplicateInput(base);
  expect(inPlace).not.toHaveProperty("destination");
  const placed = pageDuplicateInput({ ...base, destinationSpaceId: SpaceId.make("space") });
  expect(placed.destination).toEqual({ spaceId: "space" });
  expect(placed).not.toHaveProperty("destinationSpaceId");
  expect(() => decodeInput(placed)).not.toThrow();
});
