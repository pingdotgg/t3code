import * as s3tables from "@distilled.cloud/aws/s3tables";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { createInternalTags, diffTags, hasAlchemyTags } from "alchemy/Tags";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { Providers } from "../Providers.ts";

/**
 * The advanced metrics categories of S3 Storage Lens for Tables. Each one is
 * billed; the basic storage metrics are always collected and free.
 */
export type StorageLensMetricsCategory =
  | "StorageMetrics"
  | "ActivityMetrics"
  | "MaintenanceMetrics";

/**
 * The table buckets and Regions a Storage Lens configuration includes or
 * excludes.
 */
export interface StorageLensScope {
  /**
   * ARNs of the table buckets, up to 50.
   */
  tableBuckets?: string[];
  /**
   * Regions, such as `us-east-1`, up to 50. A configuration can report on
   * table buckets in Regions other than its home Region.
   */
  regions?: string[];
}

/**
 * Server-side encryption for exported Storage Lens metrics.
 */
export interface StorageLensEncryption {
  /**
   * Encryption algorithm. `AES256` uses S3-managed keys (SSE-S3); `aws:kms`
   * uses AWS KMS (SSE-KMS) and requires `kmsKeyArn`.
   */
  sseAlgorithm: "AES256" | "aws:kms";
  /**
   * ARN of the KMS key to use when `sseAlgorithm` is `aws:kms`. The key must
   * be in the same Region as the configuration.
   */
  kmsKeyArn?: string;
}

/**
 * A general purpose bucket that S3 Storage Lens exports daily metrics files
 * to. The bucket policy must allow S3 Storage Lens for Tables to write there.
 */
export interface StorageLensBucketDestination {
  /**
   * ARN of the general purpose bucket, such as `arn:aws:s3:::my-metrics`.
   */
  arn: string;
  /**
   * ID of the account that owns the bucket.
   */
  accountId: string;
  /**
   * Format of the export files.
   */
  format: "CSV" | "Parquet";
  /**
   * Schema version of the export files.
   * @default "V_1"
   */
  outputSchemaVersion?: "V_1";
  /**
   * Prefix in the bucket where the export files are delivered.
   */
  prefix?: string;
  /**
   * Server-side encryption for the export files.
   */
  encryption?: StorageLensEncryption;
}

/**
 * Where S3 Storage Lens delivers its daily metrics, besides the dashboard.
 * At least one destination must be set.
 */
export interface StorageLensDataExport {
  /**
   * Publish the metrics to Amazon CloudWatch.
   */
  cloudWatchMetrics?: boolean;
  /**
   * Export daily metrics files to a general purpose bucket.
   */
  s3Bucket?: StorageLensBucketDestination;
  /**
   * Export the metrics to read-only Apache Iceberg tables in the AWS managed
   * table bucket `aws-s3` in your account. Pass `true`, or an encryption
   * configuration for the tables. Their encryption can't change once S3
   * Storage Lens has created them.
   */
  table?: boolean | { encryption?: StorageLensEncryption };
}

export interface StorageLensConfigurationProps {
  /**
   * ID of the Storage Lens configuration: 1-64 letters, numbers, `-`, `_`
   * and `.`. Changing it replaces the configuration.
   * @default a deterministic ID derived from `${app}-${id}-${stage}`
   */
  storageLensId?: string;
  /**
   * Whether the configuration is enabled and collecting metrics.
   * @default true
   */
  isEnabled?: boolean;
  /**
   * The categories to collect advanced metrics for. Advanced metrics are
   * billed. Leave it empty to collect only the free basic storage metrics.
   * @default []
   */
  advancedMetricsCategories?: StorageLensMetricsCategory[];
  /**
   * Report only on these table buckets and Regions. Can't be combined with
   * `exclude`.
   * @default every table bucket in every Region of the account
   */
  include?: StorageLensScope;
  /**
   * Report on everything except these table buckets and Regions. Can't be
   * combined with `include`.
   */
  exclude?: StorageLensScope;
  /**
   * Export the daily metrics to CloudWatch, a general purpose bucket, or
   * tables in the AWS managed table bucket.
   */
  dataExport?: StorageLensDataExport;
  /**
   * ARN of the AWS organization, for an organization-level configuration.
   * Deploy from the organization's management account or a delegated
   * administrator for S3 Storage Lens. An organization-level configuration
   * can't include or exclude specific table buckets.
   */
  awsOrg?: string;
  /**
   * Tags to apply to the configuration, up to 50 with Alchemy's own.
   */
  tags?: Record<string, string>;
}

export interface StorageLensConfiguration extends Resource<
  "AWS.S3Tables.StorageLensConfiguration",
  StorageLensConfigurationProps,
  {
    /**
     * ID of the Storage Lens configuration.
     */
    storageLensId: string;
    /**
     * ARN of the Storage Lens configuration.
     */
    storageLensArn: string;
  },
  never,
  Providers
> {}

/**
 * An Amazon S3 Storage Lens for Tables configuration: daily metrics about how
 * the data in your S3 table buckets is stored, accessed and maintained.
 *
 * The Region the stack deploys to becomes the configuration's home Region,
 * which can't change later. A configuration can still report on table buckets
 * in other Regions. Every configuration collects the free basic storage
 * metrics; `advancedMetricsCategories` adds billed ones.
 *
 * ### Creating a configuration
 * **Example:** Basic metrics for every table bucket
 * ```typescript
 * import * as S3Tables from "@alchemy.run/aws/S3Tables";
 *
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens");
 * ```
 *
 * **Example:** Scope to one table bucket
 * ```typescript
 * const bucket = yield* S3Tables.TableBucket("Analytics");
 *
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   include: { tableBuckets: [bucket.tableBucketArn] },
 * });
 * ```
 *
 * **Example:** Exclude a Region
 * ```typescript
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   exclude: { regions: ["eu-west-1"] },
 * });
 * ```
 *
 * ### Advanced metrics
 * **Example:** Activity and maintenance metrics
 * ```typescript
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   advancedMetricsCategories: ["ActivityMetrics", "MaintenanceMetrics"],
 * });
 * ```
 *
 * ### Exporting metrics
 * **Example:** Export to queryable tables
 * ```typescript
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   dataExport: { table: true },
 * });
 * ```
 *
 * **Example:** Export Parquet files to a bucket and publish to CloudWatch
 * ```typescript
 * const metrics = yield* S3.Bucket("Metrics");
 *
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   dataExport: {
 *     cloudWatchMetrics: true,
 *     s3Bucket: {
 *       arn: metrics.bucketArn,
 *       accountId: metrics.accountId,
 *       format: "Parquet",
 *       prefix: "storage-lens/",
 *     },
 *   },
 * });
 * ```
 *
 * **Example:** Export to KMS-encrypted tables
 * ```typescript
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   dataExport: {
 *     table: { encryption: { sseAlgorithm: "aws:kms", kmsKeyArn: key.keyArn } },
 *   },
 * });
 * ```
 *
 * ### Organization-level configuration
 * **Example:** Aggregate metrics across an organization
 * ```typescript
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   awsOrg: "arn:aws:organizations::111122223333:organization/o-abc123",
 * });
 * ```
 *
 * ### Pausing a configuration
 * **Example:** Disable without deleting
 * ```typescript
 * const lens = yield* S3Tables.StorageLensConfiguration("Lens", {
 *   isEnabled: false,
 * });
 * ```
 *
 * @resource
 */
export const StorageLensConfiguration = Resource<StorageLensConfiguration>(
  "AWS.S3Tables.StorageLensConfiguration",
);

const createStorageLensId = Effect.fn(function* (
  id: string,
  props: Pick<StorageLensConfigurationProps, "storageLensId">,
) {
  // IDs allow [a-zA-Z0-9-_.], 1-64 characters.
  return props.storageLensId ?? (yield* createPhysicalName({ id, maxLength: 64 }));
});

const scopeOf = (scope: StorageLensScope | undefined): s3tables.StorageLensScope | undefined =>
  scope === undefined ? undefined : { tableBuckets: scope.tableBuckets, regions: scope.regions };

const dataExportOf = (
  dataExport: StorageLensDataExport | undefined,
): s3tables.StorageLensDataExport | undefined => {
  if (dataExport === undefined) return undefined;
  const { cloudWatchMetrics, s3Bucket, table } = dataExport;
  return {
    cloudWatchMetrics:
      cloudWatchMetrics === undefined ? undefined : { isEnabled: cloudWatchMetrics },
    s3BucketDestination: s3Bucket && {
      arn: s3Bucket.arn,
      accountId: s3Bucket.accountId,
      format: s3Bucket.format,
      outputSchemaVersion: s3Bucket.outputSchemaVersion ?? "V_1",
      prefix: s3Bucket.prefix,
      encryption: s3Bucket.encryption,
    },
    storageLensTableDestination:
      table === undefined
        ? undefined
        : typeof table === "boolean"
          ? { isEnabled: table }
          : { isEnabled: true, encryption: table.encryption },
  };
};

const desiredConfiguration = (
  storageLensId: string,
  props: StorageLensConfigurationProps,
): s3tables.StorageLensConfiguration => ({
  id: storageLensId,
  isEnabled: props.isEnabled ?? true,
  advancedMetricsCategories: props.advancedMetricsCategories ?? [],
  include: scopeOf(props.include),
  exclude: scopeOf(props.exclude),
  dataExport: dataExportOf(props.dataExport),
  awsOrg: props.awsOrg ? { arn: props.awsOrg } : undefined,
});

const sorted = (values: readonly string[] | undefined) => {
  const copy = [...(values ?? [])].sort();
  return copy.length === 0 ? null : copy;
};

const canonScope = (scope: s3tables.StorageLensScope | undefined) => {
  const tableBuckets = sorted(scope?.tableBuckets);
  const regions = sorted(scope?.regions);
  return tableBuckets === null && regions === null ? null : { tableBuckets, regions };
};

const canonEncryption = (encryption: s3tables.EncryptionConfiguration | undefined) =>
  encryption
    ? { sseAlgorithm: encryption.sseAlgorithm, kmsKeyArn: encryption.kmsKeyArn ?? null }
    : null;

// Canonical form for comparing the observed configuration with the desired
// one: only the members this resource manages, order-insensitive lists, and
// a disabled or absent destination treated alike.
const canon = (cfg: s3tables.StorageLensConfiguration) => {
  const bucket = cfg.dataExport?.s3BucketDestination;
  const table = cfg.dataExport?.storageLensTableDestination;
  return JSON.stringify({
    id: cfg.id,
    isEnabled: cfg.isEnabled,
    advancedMetricsCategories: sorted(cfg.advancedMetricsCategories),
    include: canonScope(cfg.include),
    exclude: canonScope(cfg.exclude),
    cloudWatchMetrics: cfg.dataExport?.cloudWatchMetrics?.isEnabled ?? false,
    s3Bucket: bucket
      ? {
          arn: bucket.arn,
          accountId: bucket.accountId,
          format: bucket.format,
          outputSchemaVersion: bucket.outputSchemaVersion,
          prefix: bucket.prefix ?? null,
          encryption: canonEncryption(bucket.encryption),
        }
      : null,
    table: table?.isEnabled ? { encryption: canonEncryption(table.encryption) } : null,
    awsOrg: cfg.awsOrg?.arn ?? null,
  });
};

const observeConfiguration = (storageLensId: string) =>
  s3tables.getStorageLensConfiguration({ storageLensId }).pipe(
    Effect.map((r) => r.storageLensConfiguration),
    Effect.catchTag("NotFoundException", () => Effect.undefined),
  );

const observeTags = (storageLensArn: string) =>
  s3tables.listTagsForResource({ resourceArn: storageLensArn }).pipe(
    Effect.map((r) => {
      const tags: Record<string, string> = {};
      for (const [key, value] of Object.entries(r.tags ?? {})) {
        if (value !== undefined) tags[key] = value;
      }
      return tags;
    }),
    Effect.catchTag("NotFoundException", () => Effect.succeed({} as Record<string, string>)),
  );

export const StorageLensConfigurationProvider = () =>
  Provider.succeed(StorageLensConfiguration, {
    stables: ["storageLensId", "storageLensArn"],
    // Lists the configurations whose home Region is the ambient Region.
    list: Effect.fn(function* () {
      const summaries = yield* s3tables.listStorageLensConfigurations
        .items({})
        .pipe(Stream.runCollect);
      return Array.from(summaries).map((summary) => ({
        storageLensId: summary.id,
        storageLensArn: summary.storageLensArn,
      }));
    }),
    read: Effect.fn(function* ({ id, olds, output }) {
      const storageLensId = output?.storageLensId ?? (yield* createStorageLensId(id, olds ?? {}));
      const observed = yield* observeConfiguration(storageLensId);
      if (observed?.storageLensArn === undefined) return undefined;
      const attrs = { storageLensId, storageLensArn: observed.storageLensArn };
      const tags = yield* observeTags(observed.storageLensArn);
      return (yield* hasAlchemyTags(id, tags)) ? attrs : Unowned(attrs);
    }),
    diff: Effect.fn(function* ({ id, news = {}, olds = {} }) {
      if (!isResolved(news)) return;
      const oldId = yield* createStorageLensId(id, olds);
      const newId = yield* createStorageLensId(id, news);
      if (oldId !== newId) {
        return { action: "replace" } as const;
      }
      // Everything else converges in place: put replaces the configuration.
    }),
    reconcile: Effect.fn(function* ({ id, news = {}, output, session }) {
      const storageLensId = output?.storageLensId ?? (yield* createStorageLensId(id, news));

      // Observe — cloud state is authoritative; `output` only caches the id.
      const observed = yield* observeConfiguration(storageLensId);
      const observedTags = observed?.storageLensArn
        ? yield* observeTags(observed.storageLensArn)
        : {};

      // Ensure + sync — put creates or replaces the configuration, and its
      // `tags` replace the whole tag set, so one call converges both. Skip
      // it when neither differs from what is deployed.
      const desired = desiredConfiguration(storageLensId, news);
      const desiredTags = { ...news.tags, ...(yield* createInternalTags(id)) };
      const { upsert, removed } = diffTags(observedTags, desiredTags);
      const inSync =
        observed !== undefined &&
        canon(observed) === canon(desired) &&
        upsert.length === 0 &&
        removed.length === 0;

      let storageLensArn = observed?.storageLensArn;
      if (!inSync || storageLensArn === undefined) {
        const put = yield* s3tables
          .putStorageLensConfiguration({
            storageLensId,
            storageLensConfiguration: desired,
            tags: desiredTags,
          })
          .pipe(
            // A concurrent write to the same configuration is retryable.
            Effect.retry({
              while: (e) => e._tag === "ConflictException",
              schedule: Schedule.max([Schedule.exponential(500), Schedule.recurs(6)]),
            }),
          );
        storageLensArn = put.arn;
      }

      yield* session.note(storageLensArn);
      return { storageLensId, storageLensArn };
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* s3tables
        .deleteStorageLensConfiguration({ storageLensId: output.storageLensId })
        .pipe(Effect.catchTag("NotFoundException", () => Effect.void));
    }),
  });
