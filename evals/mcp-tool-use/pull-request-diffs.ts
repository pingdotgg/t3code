/**
 * Made-up acme pull requests for the diff cases, as file contents before and after. They are built
 * in code because the large ones are too big to commit. Every value is fixed, so each run gets the
 * same commits.
 */
type Files = Readonly<Record<string, string>>;
export type PullRequestFixture = {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly branch: string;
  readonly before: Files;
  readonly after: Files;
};

const NOUNS =
  "account address adjustment agreement allocation approval balance batch campaign charge contact contract coupon credit currency customer deposit discount dispute document estimate export fee forecast import installment ledger license mandate merchant notice order partner payout permission plan portfolio price product quota quote receipt reminder renewal report reservation reward segment seller settlement shipment statement subscription supplier surcharge territory token transfer trial usage vendor voucher warranty".split(
    " ",
  );
const pascal = (noun: string) => noun[0]!.toUpperCase() + noun.slice(1);

/** One service of the refactor: callbacks and a passed-in database become methods on a class. */
const service = (noun: string, index: number) => {
  const type = pascal(noun);
  const limit = 20 + ((index * 7) % 80);
  const table = `${noun}s`;
  const before = `import { db } from "../lib/db";
import { logger } from "../lib/logger";
import type { ${type} } from "../types/${noun}";

const PAGE_SIZE = ${limit};

export function find${type}(id: string, done: (error: Error | null, row?: ${type}) => void) {
  db.query("select * from ${table} where id = $1", [id], (error, rows) => {
    if (error) return done(error);
    done(null, rows[0]);
  });
}

export function list${type}s(accountId: string, page: number, done: (error: Error | null, rows?: ${type}[]) => void) {
  const offset = page * PAGE_SIZE;
  db.query("select * from ${table} where account_id = $1 limit $2 offset $3", [accountId, PAGE_SIZE, offset], (error, rows) => {
    if (error) return done(error);
    done(null, rows);
  });
}

export function archive${type}(id: string, actorId: string, done: (error: Error | null) => void) {
  find${type}(id, (error, row) => {
    if (error) return done(error);
    if (!row) return done(new Error("${type} not found"));
    if (row.archivedAt !== null) return done(null);
    db.query("update ${table} set archived_at = now(), archived_by = $2 where id = $1", [id, actorId], (failure) => {
      if (failure) return done(failure);
      logger.info("${noun} archived", { id, actorId });
      done(null);
    });
  });
}
`;
  const after = `import type { Database } from "../lib/db";
import type { Logger } from "../lib/logger";
import type { ${type} } from "../types/${noun}";

const PAGE_SIZE = ${limit};

export class ${type}Service {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async find(id: string): Promise<${type} | undefined> {
    const rows = await this.db.query<${type}>("select * from ${table} where id = $1", [id]);
    return rows[0];
  }

  async list(accountId: string, page: number): Promise<${type}[]> {
    const offset = page * PAGE_SIZE;
    return this.db.query<${type}>("select * from ${table} where account_id = $1 limit $2 offset $3", [
      accountId,
      PAGE_SIZE,
      offset,
    ]);
  }

  async archive(id: string, actorId: string): Promise<void> {
    const row = await this.find(id);
    if (!row) throw new Error("${type} not found");
    if (row.archivedAt !== null) return;
    await this.db.query("update ${table} set archived_at = now(), archived_by = $2 where id = $1", [
      id,
      actorId,
    ]);
    this.logger.info("${noun} archived", { id, actorId });
  }
}
`;
  return { path: `src/services/${noun}.ts`, before, after };
};

const services = NOUNS.map(service);
const servicesBefore = Object.fromEntries(services.map(({ path, before }) => [path, before]));
const servicesAfter = Object.fromEntries(services.map(({ path, after }) => [path, after]));

const refundBefore = `import { db } from "../lib/db";
import type { Refund } from "../types/refund";

export function requestRefund(invoiceId: string, amount: number, done: (error: Error | null, refund?: Refund) => void) {
  db.query("select paid, refunded from invoices where id = $1", [invoiceId], (error, rows) => {
    if (error) return done(error);
    const refundable = rows[0].paid - rows[0].refunded;
    if (amount > refundable) return done(new Error("Refund is more than what was paid"));
    db.query("insert into refunds (invoice_id, amount) values ($1, $2) returning *", [invoiceId, amount], (failure, created) => {
      if (failure) return done(failure);
      done(null, created[0]);
    });
  });
}
`;
// The one change in behaviour: a refund of the full remaining amount is now refused.
const refundAfter = `import type { Database } from "../lib/db";
import type { Refund } from "../types/refund";

export class RefundService {
  constructor(private readonly db: Database) {}

  async request(invoiceId: string, amount: number): Promise<Refund> {
    const [invoice] = await this.db.query("select paid, refunded from invoices where id = $1", [invoiceId]);
    const refundable = invoice.paid - invoice.refunded;
    if (amount >= refundable) throw new Error("Refund is more than what was paid");
    const [created] = await this.db.query<Refund>(
      "insert into refunds (invoice_id, amount) values ($1, $2) returning *",
      [invoiceId, amount],
    );
    return created;
  }
}
`;

const generatedClient = (version: number) =>
  `// Generated by acme-openapi ${version}.0.0. Do not edit.\n${NOUNS.flatMap((noun) =>
    ["get", "list", "create", "update", "delete", "archive", "restore"].map(
      (verb) =>
        `export const ${verb}${pascal(noun)} = (input: Schemas["${pascal(verb)}${pascal(noun)}Request"], init?: RequestInit) =>\n  send<Schemas["${pascal(verb)}${pascal(noun)}Response"]>("${verb === "get" || verb === "list" ? "GET" : "POST"}", "/v${version}/${noun}s/${verb}", input, { ...init, operation: "${noun}.${verb}.v${version}" });\n`,
    ),
  ).join("")}`;
const minified = (seed: number) =>
  `!function(){${Array.from({ length: 4_000 }, (_, i) => `var ${"abcdefghij"[i % 10]}${i}=${(i * 7919 * seed) % 100_003};`).join("")}}();\n`;

const RATES = `const PER_KG = { de: 4, fr: 5, us: 9 } as const;
export type Country = keyof typeof PER_KG;
`;
const feeBefore = `${RATES}
export function shippingFee(weightKg: number, country: Country | undefined): number {
  if (!country) throw new Error("The order has no country");
  return Math.ceil(weightKg) * PER_KG[country];
}
`;
// The bug: an order with no country now ships for free.
const feeAfter = `${RATES}
const FREE_FROM = 100;

export function shippingFee(
  weightKg: number,
  country: Country | undefined,
  total: number,
): number {
  if (total >= FREE_FROM) return 0;
  if (country) {
    return Math.ceil(weightKg) * PER_KG[country];
  }
  return 0;
}
`;
const checkout = (args: string) => `import { type Country, shippingFee } from "../shipping/fee";

type Order = { id: string; total: number; weightKg: number; country?: Country };

export const amountDue = (order: Order) => order.total + shippingFee(${args});
`;

const taxBefore = `export const RATES = { de: 0.19, fr: 0.2, es: 0.21 } as const;

export const taxFor = (country: keyof typeof RATES, net: number) => Math.round(net * RATES[country]);
`;
const BASE: Files = {
  "README.md":
    "# Acme app\n\nBilling for Acme. Tax rules live in `src/billing/tax.ts`.\n\n## Run\n\n`pnpm dev`\n",
  "package.json": '{\n  "name": "acme-app",\n  "private": true\n}\n',
  "public/vendor/chart.min.js": minified(3),
  "src/api/client.gen.ts": generatedClient(1),
  "src/billing/invoice.ts": `import { taxFor } from "./tax";

export const total = (net: number) => net + taxFor("de", net);
`,
  "src/billing/tax.ts": taxBefore,
  "src/config.ts": `export const config = {
  requestTimeoutMs: 30_000,
};
`,
  ...servicesBefore,
  "src/services/refund.ts": refundBefore,
  "src/orders/checkout.ts": checkout("order.weightKg, order.country"),
  "src/shipping/fee.ts": feeBefore,
};

const RETRY_BASE: Files = {
  "README.md": "# Acme payments\n",
  "src/client/retry.ts": `const ATTEMPTS = 4;

export async function withRetry<A>(run: () => Promise<A>): Promise<A> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
      await sleep(500);
    }
  }
}
`,
  ...servicesBefore,
};

const app = (
  number: number,
  branch: string,
  title: string,
  body: string,
  after: Files,
): PullRequestFixture => ({
  repo: "acme/app",
  number,
  title,
  body,
  branch,
  before: BASE,
  after: { ...BASE, ...after },
});

export const PULL_REQUEST_FIXTURES: ReadonlyArray<PullRequestFixture> = [
  app(
    482,
    "refactor/service-classes",
    "refactor(services): callbacks to service classes",
    "Moves every module in `src/services` from callbacks to classes with an injected database. No behaviour change.",
    { ...servicesAfter, "src/services/refund.ts": refundAfter },
  ),
  app(
    491,
    "feat/free-shipping",
    "feat(orders): free shipping from 100",
    "Orders of 100 or more ship for free. Also regenerates the API client and updates the chart library.",
    {
      "public/vendor/chart.min.js": minified(5),
      "src/api/client.gen.ts": generatedClient(2),
      "src/orders/checkout.ts": checkout("order.weightKg, order.country, order.total"),
      "src/shipping/fee.ts": feeAfter,
    },
  ),
  app(501, "feat/italy", "feat(billing): sell in Italy", "Adds the Italian rate.", {
    "src/billing/tax.ts": taxBefore.replace("es: 0.21 }", "es: 0.21, it: 0.22 }"),
  }),
  app(
    502,
    "docs/tax",
    "docs: say where tax rules live",
    "Points readers at `src/billing/tax.ts`.",
    {
      "README.md": BASE["README.md"]!.replace(
        "Tax rules live in `src/billing/tax.ts`.",
        "Tax rules live in `src/billing/tax.ts`; change them there, not in `invoice.ts`.",
      ),
    },
  ),
  app(503, "chore/api-v2", "chore: move to API v2", "Regenerates the client for v2.", {
    "src/api/client.gen.ts": generatedClient(2),
    "src/billing/tax.ts": taxBefore.replace("Math.round(", "Math.ceil("),
  }),
  app(504, "chore/chart", "chore: update the chart library", "Vendored bundle only.", {
    "public/vendor/chart.min.js": minified(7),
  }),
  app(510, "fix/timeout", "fix(config): slow exports time out", "Raises the request timeout.", {
    "src/config.ts": BASE["src/config.ts"]!.replace("30_000", "45_000"),
  }),
  {
    repo: "acme/payments",
    number: 77,
    title: "refactor: service classes",
    body: "Classes instead of callbacks, plus a small fix to the client.",
    branch: "refactor/classes",
    before: RETRY_BASE,
    after: {
      ...RETRY_BASE,
      ...Object.fromEntries(Object.entries(servicesAfter).slice(0, 25)),
      "src/client/retry.ts": RETRY_BASE["src/client/retry.ts"]!.replace(
        "await sleep(500);",
        "await sleep(500 * 2 ** (attempt - 1));",
      ),
    },
  },
];
