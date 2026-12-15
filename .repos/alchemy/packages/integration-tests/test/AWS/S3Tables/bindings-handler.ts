import * as Lambda from "@alchemy.run/aws/Lambda";
import * as S3Tables from "@alchemy.run/aws/S3Tables";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import path from "pathe";

const main = path.resolve(import.meta.dirname, "bindings-handler.ts");

export class S3TablesBindingsFunction extends Lambda.Function<Lambda.Function>()(
  "S3TablesBindingsFunction",
) {}

export default S3TablesBindingsFunction.make(
  {
    main,
    functionUrl: true,
  },
  Effect.gen(function* () {
    // The engine names the bucket: S3 keeps the name of a deleted bucket that
    // PutRows wrote to for several minutes, so a fixed one fails the next run.
    const bucket = yield* S3Tables.TableBucket("BindingsTableBucket", {});
    const namespace = yield* S3Tables.Namespace("BindingsNamespace", {
      tableBucket: bucket.tableBucketArn,
      namespace: "bindings",
    });
    const table = yield* S3Tables.Table("BindingsTable", {
      tableBucket: bucket.tableBucketArn,
      namespace: namespace.namespace,
      name: "events",
      schema: {
        fields: [
          { name: "id", type: "long", required: true },
          { name: "payload", type: "string" },
        ],
      },
    });

    const listNamespaces = yield* S3Tables.ListNamespaces(bucket);
    const listTables = yield* S3Tables.ListTables(bucket);
    const getTable = yield* S3Tables.GetTable(table);
    const getTableMetadataLocation = yield* S3Tables.GetTableMetadataLocation(table);
    const updateTableMetadataLocation = yield* S3Tables.UpdateTableMetadataLocation(table);
    const getTableMaintenanceJobStatus = yield* S3Tables.GetTableMaintenanceJobStatus(table);
    const putRows = yield* S3Tables.PutRows(table);
    const getChannel = yield* S3Tables.GetChannel(table);

    const bound = {
      listNamespaces,
      listTables,
      getTable,
      getTableMetadataLocation,
      updateTableMetadataLocation,
      getTableMaintenanceJobStatus,
      putRows,
      getChannel,
    };

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.originalUrl);
        const pathname = url.pathname;

        if (request.method === "GET" && pathname === "/bindings") {
          return yield* HttpServerResponse.json({
            bound: Object.keys(bound),
          });
        }

        if (request.method === "GET" && pathname === "/namespaces") {
          // tableBucketARN injection scopes the listing to the bound bucket.
          const response = yield* listNamespaces();
          return yield* HttpServerResponse.json({
            names: response.namespaces.map((ns) => ns.namespace[0]),
          });
        }

        if (request.method === "GET" && pathname === "/tables") {
          const response = yield* listTables({ namespace: "bindings" });
          return yield* HttpServerResponse.json({
            names: response.tables.map((t) => t.name),
          });
        }

        if (request.method === "GET" && pathname === "/table") {
          const response = yield* getTable();
          return yield* HttpServerResponse.json({
            name: response.name,
            format: response.format,
            versionToken: response.versionToken,
            warehouseLocation: response.warehouseLocation,
          });
        }

        if (request.method === "GET" && pathname === "/metadata-location") {
          const response = yield* getTableMetadataLocation();
          return yield* HttpServerResponse.json({
            versionToken: response.versionToken,
            metadataLocation: response.metadataLocation ?? null,
            warehouseLocation: response.warehouseLocation,
          });
        }

        if (request.method === "POST" && pathname === "/metadata-location/commit") {
          // The Iceberg commit protocol round-trip: read the current version
          // token, then commit a metadata pointer with it. The fixture
          // doesn't write a real Iceberg metadata file, so the service may
          // reject the pointer with a typed BadRequestException — either
          // outcome proves the grant and identifier injection end-to-end (an
          // IAM gap would surface AccessDeniedException as a 500 instead).
          const current = yield* getTableMetadataLocation();
          const result = yield* updateTableMetadataLocation({
            versionToken: current.versionToken,
            metadataLocation: `${current.warehouseLocation}/metadata/00001-alchemy-bindings-test.metadata.json`,
          }).pipe(
            Effect.map((r) => ({
              committed: true,
              errorTag: null as string | null,
              versionTokenChanged: r.versionToken !== current.versionToken,
            })),
            Effect.catchTag(
              ["BadRequestException", "ConflictException", "NotFoundException"],
              (e) =>
                Effect.succeed({
                  committed: false,
                  errorTag: e._tag as string | null,
                  versionTokenChanged: false,
                }),
            ),
          );
          return yield* HttpServerResponse.json(result);
        }

        if (request.method === "GET" && pathname === "/maintenance-jobs") {
          const response = yield* getTableMaintenanceJobStatus();
          return yield* HttpServerResponse.json({
            tableArn: response.tableARN,
            jobs: Object.keys(response.status),
          });
        }

        if (request.method === "POST" && pathname === "/rows") {
          const response = yield* putRows({
            payloadFormat: "JSON",
            payload: new TextEncoder().encode(
              [
                { id: 1, payload: "first" },
                { id: 2, payload: "second" },
              ]
                .map((row) => JSON.stringify(row))
                .join("\n"),
            ),
          });
          return yield* HttpServerResponse.json({ acceptedRows: response.acceptedRows });
        }

        if (request.method === "GET" && pathname === "/channel") {
          const response = yield* getChannel();
          return yield* HttpServerResponse.json({
            state: response.state,
            buffered: response.approximateNumberOfBufferedRows,
          });
        }

        return yield* HttpServerResponse.json(
          { error: "Not found", method: request.method, pathname },
          { status: 404 },
        );
      }).pipe(Effect.orDie),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        S3Tables.ListNamespacesHttp,
        S3Tables.ListTablesHttp,
        S3Tables.GetTableHttp,
        S3Tables.GetTableMetadataLocationHttp,
        S3Tables.UpdateTableMetadataLocationHttp,
        S3Tables.GetTableMaintenanceJobStatusHttp,
        S3Tables.PutRowsHttp,
        S3Tables.GetChannelHttp,
      ),
    ),
  ),
);
