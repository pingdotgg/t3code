import * as s3tables from "@distilled.cloud/aws/s3tables";
import * as Layer from "effect/Layer";
import { makeS3TablesTableHttpBinding } from "./BindingHttp.ts";
import { PutRows } from "./PutRows.ts";

export const PutRowsHttp = Layer.effect(
  PutRows,
  makeS3TablesTableHttpBinding({
    tag: "AWS.S3Tables.PutRows",
    operation: s3tables.putRows,
    by: "arn",
    actions: [
      "s3tables:GetTableData",
      "s3tables:PutTableData",
      "s3tables:GetTableMetadataLocation",
      "s3tables:UpdateTableMetadataLocation",
    ],
  }),
);
