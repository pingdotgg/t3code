import * as AWS from "@alchemy.run/aws";
import { StorageLensConfiguration, TableBucket } from "@alchemy.run/aws/S3Tables";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as s3tables from "@distilled.cloud/aws/s3tables";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

const { test } = Test.make({ providers: AWS.providers() });

// Only the free basic storage metrics are collected: the advanced categories
// are billed, so no test enables them.
const program = (props: { isEnabled?: boolean; tags?: Record<string, string> }) =>
  Effect.gen(function* () {
    // The engine names the bucket: S3 keeps a deleted table bucket's name
    // blocked for several minutes.
    const bucket = yield* TableBucket("LensBucket");
    const lens = yield* StorageLensConfiguration("Lens", {
      include: { tableBuckets: [bucket.tableBucketArn] },
      ...props,
    });
    return { bucket, lens };
  });

test.provider(
  "storage lens configuration lifecycle",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const created = yield* stack.deploy(program({}));
      expect(created.lens.storageLensArn).toContain(`:storage-lens/${created.lens.storageLensId}`);

      const observed = yield* s3tables.getStorageLensConfiguration({
        storageLensId: created.lens.storageLensId,
      });
      expect(observed.storageLensConfiguration.storageLensArn).toBe(created.lens.storageLensArn);
      expect(observed.storageLensConfiguration.isEnabled).toBe(true);
      expect(observed.storageLensConfiguration.advancedMetricsCategories).toEqual([]);
      expect(observed.storageLensConfiguration.include?.tableBuckets).toEqual([
        created.bucket.tableBucketArn,
      ]);

      const createdTags = yield* s3tables.listTagsForResource({
        resourceArn: created.lens.storageLensArn,
      });
      expect(createdTags.tags?.["alchemy::id"]).toBe("Lens");

      const listed = yield* s3tables.listStorageLensConfigurations({});
      expect(listed.storageLensConfigurations.map((c) => c.id)).toContain(
        created.lens.storageLensId,
      );

      const unchanged = yield* stack.plan(program({}));
      expect(unchanged.resources.Lens?.action).toBe("noop");

      // Update in place: pause the configuration and tag it.
      const updated = yield* stack.deploy(program({ isEnabled: false, tags: { team: "data" } }));
      expect(updated.lens.storageLensArn).toBe(created.lens.storageLensArn);

      const afterUpdate = yield* s3tables.getStorageLensConfiguration({
        storageLensId: updated.lens.storageLensId,
      });
      expect(afterUpdate.storageLensConfiguration.isEnabled).toBe(false);
      // The scope it was created with survives the update.
      expect(afterUpdate.storageLensConfiguration.include?.tableBuckets).toEqual([
        created.bucket.tableBucketArn,
      ]);
      const updatedTags = yield* s3tables.listTagsForResource({
        resourceArn: updated.lens.storageLensArn,
      });
      expect(updatedTags.tags?.team).toBe("data");
      expect(updatedTags.tags?.["alchemy::id"]).toBe("Lens");

      const settled = yield* stack.plan(program({ isEnabled: false, tags: { team: "data" } }));
      expect(settled.resources.Lens?.action).toBe("noop");

      // Removing the tag converges too: put replaces the whole tag set.
      yield* stack.deploy(program({ isEnabled: false }));
      const untagged = yield* s3tables.listTagsForResource({
        resourceArn: created.lens.storageLensArn,
      });
      expect(untagged.tags?.team).toBeUndefined();
      expect(untagged.tags?.["alchemy::id"]).toBe("Lens");

      yield* stack.destroy();

      const gone = yield* s3tables
        .getStorageLensConfiguration({ storageLensId: created.lens.storageLensId })
        .pipe(
          Effect.as("exists" as const),
          Effect.catchTag("NotFoundException", () => Effect.succeed("gone" as const)),
          Effect.repeat({
            schedule: Schedule.spaced("1 second"),
            until: (state) => state === "gone",
            times: 10,
          }),
        );
      expect(gone).toBe("gone");
    }),
  { tags: ["provider:aws", "provider:aws:s3tables", "live"], timeout: 180_000 },
);
