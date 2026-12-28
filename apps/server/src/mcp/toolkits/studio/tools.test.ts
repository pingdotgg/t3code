import { expect, it } from "@effect/vitest";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Context from "effect/Context";
import * as Tool from "effect/ai/Tool";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { StudioToolkit } from "./tools.ts";

const tools = Object.values(StudioToolkit.tools);

it("exports strict top-level object schemas with every property described", () => {
  expect(tools).toHaveLength(6);
  for (const tool of tools) {
    const schema = advertisedJsonSchema(tool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<Record<string, { readonly description?: unknown }>>;
      readonly anyOf?: unknown;
      readonly oneOf?: unknown;
      readonly additionalProperties?: unknown;
    };
    expect(schema.type, `${tool.name} must export a top-level object schema`).toBe("object");
    expect(schema.anyOf, `${tool.name} must not export a root anyOf`).toBeUndefined();
    expect(schema.oneOf, `${tool.name} must not export a root oneOf`).toBeUndefined();
    expect(schema.additionalProperties, `${tool.name} must reject unknown keys`).toBe(false);
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      expect(typeof property.description, `${tool.name}.${name} needs a description`).toBe(
        "string",
      );
    }
  }
});

it("names, titles and annotates every tool (REVIEW-09 snapshot)", () => {
  const definitions = tools.map((tool) => {
    expect(tool.name).toMatch(/^studio_[a-z]+_[a-z]+$/);
    return {
      name: tool.name,
      title: Context.getOrUndefined(tool.annotations, Tool.Title),
      readOnly: Context.get(tool.annotations, Tool.Readonly),
      destructive: Context.get(tool.annotations, Tool.Destructive),
      idempotent: Context.get(tool.annotations, Tool.Idempotent),
      openWorld: Context.get(tool.annotations, Tool.OpenWorld),
      descriptionSha256: bytesToHex(
        sha256(new TextEncoder().encode(Tool.getDescription(tool) ?? "")),
      ),
    };
  });
  expect(definitions).toMatchInlineSnapshot(`
    [
      {
        "descriptionSha256": "67c59c9dd4e8777076a667c410c5d91c5ea5adedfc4b79de3afa95e445a8d833",
        "destructive": true,
        "idempotent": false,
        "name": "studio_open_app",
        "openWorld": false,
        "readOnly": false,
        "title": "Open Studio app",
      },
      {
        "descriptionSha256": "3a62c7415b2af918831183a846b21132db51f8d759b6ed94d17b4092813fe328",
        "destructive": false,
        "idempotent": true,
        "name": "studio_get_status",
        "openWorld": false,
        "readOnly": true,
        "title": "Get Studio status",
      },
      {
        "descriptionSha256": "3067407c8a0476ba911b534e7ee7241862c1aa8bf790c0029ed7610608f42b58",
        "destructive": false,
        "idempotent": true,
        "name": "studio_list_commands",
        "openWorld": false,
        "readOnly": true,
        "title": "Find Studio commands",
      },
      {
        "descriptionSha256": "ba7c4c5d6caa9f7e838e6ff9890be5853c9158e175f86659329910a05045b87c",
        "destructive": false,
        "idempotent": true,
        "name": "studio_list_packs",
        "openWorld": false,
        "readOnly": true,
        "title": "List Studio instrument packs",
      },
      {
        "descriptionSha256": "d47524eae5c97388289f32d3ea156951448bb315c5562703af51c6cfe34b4dd6",
        "destructive": true,
        "idempotent": false,
        "name": "studio_run_command",
        "openWorld": false,
        "readOnly": false,
        "title": "Run Studio command",
      },
      {
        "descriptionSha256": "a8f71abb358d7c69c4353401e784bc4f88362698d6281d483625a06f8ffe0c4d",
        "destructive": false,
        "idempotent": true,
        "name": "studio_inspect_app",
        "openWorld": false,
        "readOnly": true,
        "title": "Inspect Studio app",
      },
    ]
  `);
});
