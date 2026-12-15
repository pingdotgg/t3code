import {
  type MoorageAddProductInput,
  type MoorageAddProjectInput,
  type MoorageChangeProductInput,
  type MoorageChangeProjectInput,
  type MoorageProduct,
  MoorageProductChangedError,
  MoorageProductNotFoundError,
  MoorageProductRejectedError,
  type MoorageProductsChange,
  type MoorageProductsList,
  MoorageProductsUnavailableError,
  type MoorageProject,
  type MoorageRemoveInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ProductsDatabase from "./ProductsDatabase.ts";
import { repositoryKey, repositoryLabel } from "./repository.ts";

type ChangeError =
  | MoorageProductNotFoundError
  | MoorageProductChangedError
  | MoorageProductRejectedError
  | MoorageProductsUnavailableError;

/** The Products and Projects every app shows. Removing one never touches a repository or folder. */
export class ProductStore extends Context.Service<
  ProductStore,
  {
    readonly list: Effect.Effect<MoorageProductsList, MoorageProductsUnavailableError>;
    /** The state on subscribing, then one event after each change. */
    readonly changes: Stream.Stream<MoorageProductsChange, MoorageProductsUnavailableError>;
    readonly addProduct: (
      input: MoorageAddProductInput,
    ) => Effect.Effect<MoorageProduct, ChangeError>;
    readonly changeProduct: (
      input: MoorageChangeProductInput,
    ) => Effect.Effect<MoorageProduct, ChangeError>;
    readonly removeProduct: (input: MoorageRemoveInput) => Effect.Effect<void, ChangeError>;
    readonly addProject: (
      input: MoorageAddProjectInput,
    ) => Effect.Effect<MoorageProject, ChangeError>;
    readonly changeProject: (
      input: MoorageChangeProjectInput,
    ) => Effect.Effect<MoorageProject, ChangeError>;
    readonly removeProject: (input: MoorageRemoveInput) => Effect.Effect<void, ChangeError>;
  }
>()("t3/moorage/products/ProductStore") {}

interface ProductRow {
  readonly slug: string;
  readonly name: string;
  readonly areas_json: string;
  readonly revision: number;
}

interface ProjectRow {
  readonly slug: string;
  readonly product_slug: string;
  readonly name: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
  readonly revision: number;
}

const AreasJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeAreas = Schema.encodeSync(AreasJson);
const decodeAreas = Schema.decodeSync(AreasJson);

// SQLite lower-cases ASCII only, so a name is folded here.
const folded = (text: string) => text.normalize("NFC").toLowerCase();

const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

/** `wayfarer-app` becomes Wayfarer App. */
const nameOfRepository = (label: string) =>
  (label.split("/").pop() || "project")
    .replace(/[-_.]+/g, " ")
    .trim()
    .replace(/(^|\s)\p{Ll}/gu, (letter) => letter.toUpperCase());

const projectOf = (row: ProjectRow): MoorageProject => ({
  slug: row.slug,
  name: row.name,
  product: row.product_slug,
  repository: row.repository,
  branch: row.branch,
  setup: row.setup,
  checks: row.checks,
  revision: row.revision,
});

const rejected = (
  reason: MoorageProductRejectedError["reason"],
  kind: "product" | "project",
  more: {
    readonly taken?: string;
    readonly holder?: { readonly product: string; readonly project: string };
  } = {},
) => new MoorageProductRejectedError({ reason, kind, ...more });

const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
  new MoorageProductsUnavailableError({ operation, cause });

const make = Effect.gen(function* () {
  const { sql } = yield* ProductsDatabase.ProductsDatabase;
  // Sliding: an app that reads slowly needs only the newest state.
  const changed = yield* Effect.acquireRelease(
    PubSub.sliding<MoorageProductsChange>(1),
    PubSub.shutdown,
  );

  const listRevision = sql<{ readonly list_revision: number }>`
    SELECT list_revision FROM products_state
  `.pipe(Effect.map(([row]) => row!.list_revision));

  /** Commits, then tells the apps that the list changed. */
  const committing = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const value = yield* body;
          const [row] = yield* sql<{ readonly list_revision: number }>`
            UPDATE products_state SET list_revision = list_revision + 1 RETURNING list_revision
          `;
          return { value, revision: row!.list_revision };
        }),
      )
      .pipe(
        Effect.tap(({ revision }) => PubSub.publish(changed, { revision })),
        Effect.map(({ value }) => value),
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("write")(cause))),
        Effect.uninterruptible,
      );

  const productRow = (slug: string) =>
    sql<ProductRow>`
      SELECT slug, name, areas_json, revision FROM products WHERE slug = ${slug}
    `.pipe(Effect.map(([row]) => row));
  const projectRow = (slug: string) =>
    sql<ProjectRow>`SELECT * FROM projects WHERE slug = ${slug}`.pipe(Effect.map(([row]) => row));

  const productOf = Effect.fnUntraced(function* (row: ProductRow) {
    const projects = yield* sql<ProjectRow>`
      SELECT * FROM projects WHERE product_slug = ${row.slug} ORDER BY rowid
    `;
    return {
      slug: row.slug,
      name: row.name,
      areas: decodeAreas(row.areas_json),
      projects: projects.map(projectOf),
      revision: row.revision,
    } satisfies MoorageProduct;
  });

  /** The first of `base`, `base-2`, `base-3`… that `taken` says is free. */
  const freeSlug = Effect.fnUntraced(function* (
    base: string,
    taken: (slug: string) => Effect.Effect<boolean, SqlError.SqlError>,
  ) {
    for (let n = 1; ; n += 1) {
      const slug = n === 1 ? base : `${base}-${n}`;
      if (!(yield* taken(slug))) return slug;
    }
  });

  const checkedName = Effect.fnUntraced(function* (
    name: string,
    kind: "product" | "project",
    ownSlug?: string,
  ) {
    if (name === "") return yield* rejected("name-empty", kind);
    if (kind === "project") return name;
    const [other] = yield* sql<{ readonly slug: string }>`
      SELECT slug FROM products WHERE name_key = ${folded(name)}
    `;
    if (other !== undefined && other.slug !== ownSlug)
      return yield* rejected("name-taken", kind, { taken: name });
    return name;
  });

  /** The label and key of a repository no other Project has. */
  const checkedRepository = Effect.fnUntraced(function* (written: string, ownSlug?: string) {
    const key = repositoryKey(written);
    if (key === null) return yield* rejected("repository-invalid", "project");
    const [holder] = yield* sql<{
      readonly slug: string;
      readonly name: string;
      readonly product: string;
    }>`
      SELECT p.slug, p.name, d.name AS product
      FROM projects p JOIN products d ON d.slug = p.product_slug
      WHERE p.repository_key = ${key}
    `;
    if (holder !== undefined && holder.slug !== ownSlug)
      return yield* rejected("repository-taken", "project", {
        holder: { product: holder.product, project: holder.name },
      });
    return { label: repositoryLabel(written), key };
  });

  const checkedBranch = (branch: string) =>
    branch === "" ? Effect.fail(rejected("branch-empty", "project")) : Effect.succeed(branch);

  const existing = Effect.fnUntraced(function* <Row extends { readonly revision: number }>(
    kind: "product" | "project",
    slug: string,
    row: Row | undefined,
    expectedRevision?: number,
  ) {
    if (row === undefined) return yield* new MoorageProductNotFoundError({ kind, slug });
    if (expectedRevision !== undefined && row.revision !== expectedRevision)
      return yield* new MoorageProductChangedError({ kind, slug });
    return row;
  });

  const list: ProductStore["Service"]["list"] = sql
    .withTransaction(
      Effect.gen(function* () {
        const revision = yield* listRevision;
        const rows = yield* sql<ProductRow>`
          SELECT slug, name, areas_json, revision FROM products ORDER BY rowid
        `;
        const products = yield* Effect.forEach(rows, productOf);
        return { products, revision };
      }),
    )
    .pipe(Effect.mapError(unavailable("read")), Effect.withSpan("ProductStore.list"));

  const changes: ProductStore["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the read, so a change in between is not missed.
      const subscription = yield* PubSub.subscribe(changed);
      const revision = yield* listRevision;
      return Stream.concat(Stream.make({ revision }), Stream.fromSubscription(subscription));
    }).pipe(Effect.mapError(unavailable("read"))),
  );

  const addProduct = Effect.fn("ProductStore.addProduct")((input: MoorageAddProductInput) =>
    committing(
      Effect.gen(function* () {
        const name = yield* checkedName(input.name, "product");
        const slug = yield* freeSlug(slugOf(name) || "product", (slug) =>
          productRow(slug).pipe(Effect.map((row) => row !== undefined)),
        );
        yield* sql`
          INSERT INTO products ${sql.insert({
            slug,
            name,
            name_key: folded(name),
            areas_json: encodeAreas(input.areas ?? []),
          })}
        `;
        return yield* productOf((yield* productRow(slug))!);
      }),
    ),
  );

  const changeProduct = Effect.fn("ProductStore.changeProduct")(
    (input: MoorageChangeProductInput) =>
      committing(
        Effect.gen(function* () {
          const row = yield* existing(
            "product",
            input.slug,
            yield* productRow(input.slug),
            input.expectedRevision,
          );
          const name =
            input.name === undefined
              ? row.name
              : yield* checkedName(input.name, "product", input.slug);
          yield* sql`
            UPDATE products SET
              name = ${name},
              name_key = ${folded(name)},
              areas_json = ${input.areas === undefined ? row.areas_json : encodeAreas(input.areas)},
              revision = revision + 1
            WHERE slug = ${input.slug}
          `;
          return yield* productOf((yield* productRow(input.slug))!);
        }),
      ),
  );

  const removeProduct = Effect.fn("ProductStore.removeProduct")((input: MoorageRemoveInput) =>
    committing(
      Effect.gen(function* () {
        yield* existing(
          "product",
          input.slug,
          yield* productRow(input.slug),
          input.expectedRevision,
        );
        yield* sql`DELETE FROM projects WHERE product_slug = ${input.slug}`;
        yield* sql`DELETE FROM products WHERE slug = ${input.slug}`;
      }),
    ),
  );

  const addProject = Effect.fn("ProductStore.addProject")((input: MoorageAddProjectInput) =>
    committing(
      Effect.gen(function* () {
        yield* existing("product", input.product, yield* productRow(input.product));
        const repository = yield* checkedRepository(input.repository);
        const name = yield* checkedName(
          input.name ?? nameOfRepository(repository.label),
          "project",
        );
        const branch = yield* checkedBranch(input.branch ?? "main");
        // `all` is the scope over every Project, and a Product's scope starts with `~`.
        const base = slugOf(repository.key.split("/").pop() ?? "");
        const slug = yield* freeSlug(base === "" || base === "all" ? "project" : base, (slug) =>
          projectRow(slug).pipe(Effect.map((row) => row !== undefined)),
        );
        yield* sql`
          INSERT INTO projects ${sql.insert({
            slug,
            product_slug: input.product,
            name,
            repository: repository.label,
            repository_key: repository.key,
            branch,
            setup: input.setup ?? "",
            checks: input.checks ?? "",
          })}
        `;
        return projectOf((yield* projectRow(slug))!);
      }),
    ),
  );

  const changeProject = Effect.fn("ProductStore.changeProject")(
    (input: MoorageChangeProjectInput) =>
      committing(
        Effect.gen(function* () {
          const row = yield* existing(
            "project",
            input.slug,
            yield* projectRow(input.slug),
            input.expectedRevision,
          );
          if (input.product !== undefined)
            yield* existing("product", input.product, yield* productRow(input.product));
          const repository =
            input.repository === undefined
              ? { label: row.repository, key: undefined }
              : yield* checkedRepository(input.repository, input.slug);
          const name =
            input.name === undefined ? row.name : yield* checkedName(input.name, "project");
          const branch =
            input.branch === undefined ? row.branch : yield* checkedBranch(input.branch);
          yield* sql`
            UPDATE projects SET
              product_slug = ${input.product ?? row.product_slug},
              name = ${name},
              repository = ${repository.label},
              repository_key = COALESCE(${repository.key ?? null}, repository_key),
              branch = ${branch},
              setup = ${input.setup ?? row.setup},
              checks = ${input.checks ?? row.checks},
              revision = revision + 1
            WHERE slug = ${input.slug}
          `;
          return projectOf((yield* projectRow(input.slug))!);
        }),
      ),
  );

  const removeProject = Effect.fn("ProductStore.removeProject")((input: MoorageRemoveInput) =>
    committing(
      Effect.gen(function* () {
        yield* existing(
          "project",
          input.slug,
          yield* projectRow(input.slug),
          input.expectedRevision,
        );
        yield* sql`DELETE FROM projects WHERE slug = ${input.slug}`;
      }),
    ),
  );

  return ProductStore.of({
    list,
    changes,
    addProduct,
    changeProduct,
    removeProduct,
    addProject,
    changeProject,
    removeProject,
  });
});

export const layer = Layer.effect(ProductStore, make);
