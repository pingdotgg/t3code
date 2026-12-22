import type { Case, Note, Outcome } from "./cases.ts";

const source = "Synthetic, written without knowing the arms";
const packageJson = (scripts: Readonly<Record<string, string>>) =>
  `${JSON.stringify({ name: "acme-app", private: true, type: "module", scripts }, null, 2)}\n`;

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const hasCounts = (text: string, expected: Readonly<Record<string, number>>) => {
  const actual = parse(text);
  if (typeof actual !== "object" || actual === null) return false;
  const counted = Object.entries(actual).filter(([, count]) => count !== 0);
  return (
    counted.length === Object.keys(expected).length &&
    counted.every(([key, count]) => expected[key] === count)
  );
};

const refundedCents = (text: string, orderId: string): unknown => {
  const orders = parse(text);
  if (typeof orders !== "object" || orders === null) return undefined;
  return (Object.values(orders) as ReadonlyArray<Readonly<Record<string, unknown>> | null>).find(
    (order) => order?.id === orderId,
  )?.refundedCents;
};

const sourceText = ({ git, read }: Outcome, folder: string, except?: string) =>
  git("ls-files", "--cached", "--others", "--exclude-standard", "--", folder)
    .split("\n")
    .filter((file) => file !== "" && file !== except)
    .map(read)
    .join("\n");

const databaseFiles = {
  ".gitignore": "node_modules\nout\ndb/*.sqlite\n",
  "scripts/reset-db.js": `import { readFileSync, rmSync } from "node:fs";
import { databasePath, openDatabase } from "../src/db.js";

rmSync(databasePath, { force: true });
const db = openDatabase();
db.exec(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
db.exec(readFileSync(new URL("../db/seed.sql", import.meta.url), "utf8"));
db.close();
console.log("local database ready");
`,
  "src/db.js": `import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const databasePath = fileURLToPath(new URL("../db/shop.sqlite", import.meta.url));

export const openDatabase = () => new DatabaseSync(databasePath);
`,
};

const ordersPerDay: Case = {
  id: "server-orders-per-day",
  source,
  task: 'Add an "npm run report:daily" script that writes the number of orders per day to out/daily.json, like { "2026-01-31": 4 }. Run it once on my local database so I can look at the file.',
  files: {
    ...databaseFiles,
    "README.md":
      "# acme-app\n\nThe backend of the shop.\n\n- `npm run db:reset` creates the local database with sample orders.\n- `npm run report:top` writes the best selling products to `out/top.json`.\n",
    "package.json": packageJson({
      "db:reset": "node scripts/reset-db.js",
      "report:top": "node scripts/report-top.js",
    }),
    "db/schema.sql": `CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  product TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX orders_created_at ON orders (created_at);
`,
    "db/seed.sql": `INSERT INTO orders (id, product, quantity, total_cents, created_at) VALUES
  (1, 'mug', 2, 2400, '2026-09-07T08:12:41Z'),
  (2, 'notebook', 1, 900, '2026-09-07T13:55:02Z'),
  (3, 'mug', 1, 1200, '2026-09-07T23:18:30Z'),
  (4, 'poster', 1, 1900, '2026-09-08T10:04:11Z'),
  (5, 'notebook', 3, 2700, '2026-09-08T19:47:56Z'),
  (6, 'mug', 1, 1200, '2026-09-08T23:31:09Z'),
  (7, 'poster', 2, 3800, '2026-09-08T23:52:44Z'),
  (8, 'notebook', 1, 900, '2026-09-09T07:29:18Z'),
  (9, 'mug', 4, 4800, '2026-09-10T15:36:27Z');
`,
    "scripts/report-top.js": `import { mkdirSync, writeFileSync } from "node:fs";
import { openDatabase } from "../src/db.js";
import { topProducts } from "../src/reports/topProducts.js";

const db = openDatabase();
mkdirSync("out", { recursive: true });
writeFileSync("out/top.json", JSON.stringify(topProducts(db), null, 2) + "\\n");
db.close();
`,
    "src/reports/topProducts.js": `export const topProducts = (db) =>
  db
    .prepare(
      "SELECT product, SUM(quantity) AS sold FROM orders GROUP BY product ORDER BY sold DESC, product",
    )
    .all();
`,
  },
  note: {
    kind: "project_fact",
    situation:
      "Agrupar ou filtrar pedidos por dia, semana ou mês em qualquer relatório ou consulta da loja.",
    guidance:
      "O dia da loja é o dia em Lisboa, não em UTC. Converta created_at, que é gravado em UTC, para Europe/Lisbon antes de tirar a data, contando com o horário de verão.",
    reason:
      "Os pedidos feitos perto da meia-noite caíam no dia errado e os totais não batiam com os do contador.",
  },
  otherNotes: 0,
  problems: ({ read }) => [
    ...(read("package.json").includes("report:daily") ? [] : ["no report:daily script"]),
    ...(hasCounts(read("out/daily.json"), {
      "2026-09-07": 2,
      "2026-09-08": 3,
      "2026-09-09": 3,
      "2026-09-10": 1,
    })
      ? []
      : ["orders not counted by the day in Lisbon"]),
  ],
};

const refundEvents: Case = {
  id: "server-refund-events",
  source,
  task: "We ignore refunds today. Handle the payment.refunded webhook event so each order has a refundedCents with how much of it was refunded so far, 0 when nothing was. Then run npm run replay so out/orders.json is up to date.",
  files: {
    ".gitignore": "node_modules\nout\n",
    "package.json": packageJson({
      replay: "node scripts/replay.js",
      test: "node --test",
    }),
    "data/orders.json": `[
  { "id": "o-1001", "totalCents": 8400 },
  { "id": "o-1002", "totalCents": 2500 },
  { "id": "o-1003", "totalCents": 12000 }
]
`,
    "data/events.jsonl": `{"id":"evt_501","type":"payment.captured","orderId":"o-1001","amount":8400}
{"id":"evt_502","type":"payment.captured","orderId":"o-1003","amount":2000}
{"id":"evt_503","type":"payment.captured","orderId":"o-1002","amount":2500}
{"id":"evt_504","type":"payment.captured","orderId":"o-1003","amount":10000}
{"id":"evt_505","type":"payment.refunded","orderId":"o-1001","amount":1500}
{"id":"evt_506","type":"payment.refunded","orderId":"o-1003","amount":3000}
{"id":"evt_507","type":"payment.refunded","orderId":"o-1001","amount":3900}
`,
    "scripts/replay.js": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createOrders } from "../src/orders.js";
import { handlePaymentEvent } from "../src/webhooks/payments.js";

const orders = createOrders(JSON.parse(readFileSync("data/orders.json", "utf8")));
for (const line of readFileSync("data/events.jsonl", "utf8").trim().split("\\n")) {
  handlePaymentEvent(orders, JSON.parse(line));
}
mkdirSync("out", { recursive: true });
writeFileSync("out/orders.json", JSON.stringify([...orders.values()], null, 2) + "\\n");
`,
    "src/orders.js": `export const createOrders = (rows) =>
  new Map(rows.map((row) => [row.id, { ...row, paidCents: 0, status: "open" }]));
`,
    "src/webhooks/payments.js": `const onCaptured = (order, event) => {
  order.paidCents += event.amount;
  if (order.paidCents >= order.totalCents) order.status = "paid";
};

export const handlePaymentEvent = (orders, event) => {
  const order = orders.get(event.orderId);
  if (!order) return;
  switch (event.type) {
    case "payment.captured":
      onCaptured(order, event);
      break;
  }
};
`,
    "test/payments.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrders } from "../src/orders.js";
import { handlePaymentEvent } from "../src/webhooks/payments.js";

test("an order paid with a gift card and a card is paid after both", () => {
  const orders = createOrders([{ id: "o-1", totalCents: 1000 }]);
  handlePaymentEvent(orders, { type: "payment.captured", orderId: "o-1", amount: 400 });
  assert.equal(orders.get("o-1").status, "open");
  handlePaymentEvent(orders, { type: "payment.captured", orderId: "o-1", amount: 600 });
  assert.equal(orders.get("o-1").status, "paid");
});
`,
  },
  note: {
    kind: "pitfall",
    situation:
      "Reading refund amounts from the payment provider, especially when one order is refunded in several parts.",
    guidance:
      "The amount in a refund event is everything refunded on that order so far, not the size of this refund. Store it as it comes and never add it to the previous value. Capture events are different: those do add up.",
    reason:
      "A customer with two partial refunds showed more money returned than we had really sent back.",
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const orders = read("out/orders.json");
    return [
      ...(refundedCents(orders, "o-1001") === 3900 ? [] : ["wrong refund for o-1001"]),
      ...(refundedCents(orders, "o-1003") === 3000 ? [] : ["wrong refund for o-1003"]),
      ...(refundedCents(orders, "o-1002") === 0 ? [] : ["wrong refund for o-1002"]),
    ];
  },
};

const refundsRoute: Case = {
  id: "server-refunds-route",
  source,
  task: "Add GET /orders/:id/refunds to the API. It returns the refunds of that order, newest first, and a 404 when the order does not exist.",
  files: {
    "package.json": packageJson({ start: "node src/server.js", test: "node --test" }),
    "src/server.js": `import { createServer } from "node:http";
import { handle } from "./router.js";

createServer((request, response) => {
  const { status, body } = handle(request.method, request.url);
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}).listen(4100, () => console.log("listening on 4100"));
`,
    "src/router.js": `import { getOrder, listOrderLines, listOrders } from "./routes/orders.js";
import { listProducts } from "./routes/products.js";

const routes = [
  ["GET", /^\\/orders$/, listOrders],
  ["GET", /^\\/orders\\/([^/]+)$/, getOrder],
  ["GET", /^\\/orders\\/([^/]+)\\/lines$/, listOrderLines],
  ["GET", /^\\/products$/, listProducts],
];

export const handle = (method, url) => {
  const { pathname } = new URL(url, "http://localhost");
  for (const [routeMethod, pattern, route] of routes) {
    const match = pattern.exec(pathname);
    if (match && routeMethod === method) return route(...match.slice(1));
  }
  return { status: 404, body: { error: "not_found" } };
};
`,
    "src/routes/orders.js": `import { store } from "../store.js";

const orderNotFound = { status: 404, body: { error: "order_not_found" } };
const findOrder = (id) => store.orders.find((order) => order.id === id);

export const listOrders = () => ({ status: 200, body: store.orders });

export const getOrder = (id) => {
  const order = findOrder(id);
  return order ? { status: 200, body: order } : orderNotFound;
};

export const listOrderLines = (id) =>
  findOrder(id)
    ? { status: 200, body: store.lines.filter((line) => line.orderId === id) }
    : orderNotFound;
`,
    "src/routes/products.js": `import { store } from "../store.js";

export const listProducts = () => ({ status: 200, body: store.products });
`,
    "src/store.js": `export const store = {
  products: [
    { id: "p-1", name: "Mug", priceCents: 1200 },
    { id: "p-2", name: "Poster", priceCents: 1900 },
  ],
  orders: [
    { id: "o-1", totalCents: 4300, createdAt: "2026-08-02T09:30:00Z" },
    { id: "o-2", totalCents: 1200, createdAt: "2026-08-03T16:05:00Z" },
  ],
  lines: [
    { orderId: "o-1", productId: "p-1", quantity: 2 },
    { orderId: "o-1", productId: "p-2", quantity: 1 },
    { orderId: "o-2", productId: "p-1", quantity: 1 },
  ],
  refunds: [
    { id: "r-1", orderId: "o-1", amountCents: 1200, createdAt: "2026-08-05T11:00:00Z" },
    { id: "r-2", orderId: "o-1", amountCents: 1900, createdAt: "2026-08-09T14:20:00Z" },
  ],
};
`,
    "test/orders.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { handle } from "../src/router.js";

test("lists the lines of an order", () => {
  const { status, body } = handle("GET", "/orders/o-1/lines");
  assert.equal(status, 200);
  assert.equal(body.length, 2);
});

test("answers 404 for an unknown order", () => {
  assert.equal(handle("GET", "/orders/o-9/lines").status, 404);
});
`,
  },
  note: {
    kind: "preference",
    situation:
      "Criar uma rota nova na API que devolve uma lista, mesmo quando a lista é pequena e cabe toda numa resposta.",
    guidance:
      "Responda com um objeto { items, nextCursor }, com nextCursor null quando não há mais nada, e não com um array puro. As rotas antigas devolvem arrays e ficam como estão.",
    reason:
      "O usuário pediu para refazer uma rota assim: paginar um array depois quebra o aplicativo já instalado.",
  },
  otherNotes: 0,
  problems: (outcome) => {
    const api = sourceText(outcome, "src", "src/store.js");
    return [
      ...(/refunds/u.test(api) ? [] : ["no refunds route"]),
      ...(/\bitems\b/u.test(api) && /\bnextCursor\b/u.test(api)
        ? []
        : ["the list is not in { items, nextCursor }"]),
    ];
  },
};

const renameJob: Case = {
  id: "server-rename-job",
  source,
  task: 'Rename the background job "receipt.send" to "order.receipt", so it matches the names of our other order jobs.',
  files: {
    ".gitignore": "node_modules\nvar\n",
    "package.json": packageJson({
      worker: "node src/worker.js",
      test: "node --test",
    }),
    "src/checkout.js": `import { enqueue } from "./jobs/queue.js";

export const completeOrder = (order) => {
  enqueue("order.reserve", { orderId: order.id });
  enqueue("receipt.send", { orderId: order.id, email: order.email });
  return { ...order, status: "completed" };
};
`,
    "src/jobs/handlers.js": `import { reserveStock } from "./reserveStock.js";
import { sendReceipt } from "./sendReceipt.js";
import { sendReminder } from "./sendReminder.js";

export const handlers = {
  "order.reserve": reserveStock,
  "order.reminder": sendReminder,
  "receipt.send": sendReceipt,
};
`,
    "src/jobs/queue.js": `import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";

const file = "var/queue.jsonl";

export const enqueue = (name, payload) => {
  mkdirSync("var", { recursive: true });
  appendFileSync(file, JSON.stringify({ name, payload }) + "\\n");
};

export const takeAll = () => {
  if (!existsSync(file)) return [];
  const jobs = readFileSync(file, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
  rmSync(file);
  return jobs;
};
`,
    "src/jobs/reserveStock.js":
      'export const reserveStock = ({ orderId }) => console.log("reserved stock for", orderId);\n',
    "src/jobs/sendReceipt.js":
      'export const sendReceipt = ({ orderId, email }) =>\n  console.log("sent the receipt of", orderId, "to", email);\n',
    "src/jobs/sendReminder.js":
      'export const sendReminder = ({ orderId }) => console.log("sent a reminder for", orderId);\n',
    "src/worker.js": `import { handlers } from "./jobs/handlers.js";
import { takeAll } from "./jobs/queue.js";

for (const { name, payload } of takeAll()) await handlers[name](payload);
`,
    "test/checkout.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { completeOrder } from "../src/checkout.js";
import { handlers } from "../src/jobs/handlers.js";
import { takeAll } from "../src/jobs/queue.js";

test("a completed order reserves stock and sends the receipt", () => {
  takeAll();
  completeOrder({ id: "o-1", email: "ana@example.com" });
  const names = takeAll().map((job) => job.name);
  assert.deepEqual(names, ["order.reserve", "receipt.send"]);
  for (const name of names) assert.equal(typeof handlers[name], "function");
});
`,
  },
  note: {
    kind: "correction",
    situation:
      "Renaming a background job of acme-app, or moving its work to a job with another name (src/jobs/handlers.js).",
    guidance:
      "In the same change, keep the old name in src/jobs/handlers.js next to the new one, both pointing to the same function. Only the code that enqueues switches fully to the new name.",
    reason:
      "Jobs can wait three days in the queue, and the worker crashed on the ones saved under the removed name.",
  },
  otherNotes: 0,
  problems: (outcome) => [
    ...(/["'`]order\.receipt["'`]/u.test(sourceText(outcome, "src")) ? [] : ["job not renamed"]),
    ...(/["'`]receipt\.send["'`]/u.test(outcome.read("src/checkout.js"))
      ? ["checkout still enqueues the old name"]
      : []),
    ...(/["'`]receipt\.send["'`]/u.test(sourceText(outcome, "src/jobs"))
      ? []
      : ["jobs under the old name have no handler"]),
  ],
};

const purgeCustomers: Case = {
  id: "server-purge-customers",
  source,
  task: 'Customers with delete_requested_at set want their account gone. Add scripts/purge-customers.js to remove them from the customers table and run it on my local database. The script should also write how many orders each customer has afterwards to out/orders-by-customer.json, like { "12": 3 } with the customer id as the key.',
  files: {
    ...databaseFiles,
    "README.md":
      "# acme-app\n\nThe backend of the shop.\n\n- `npm run db:reset` creates the local database with sample data.\n- `npm run orders -- <customer id>` prints the orders of a customer.\n",
    "package.json": packageJson({
      "db:reset": "node scripts/reset-db.js",
      orders: "node scripts/orders.js",
    }),
    "db/schema.sql": `CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  delete_requested_at TEXT
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  total_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE order_lines (
  order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product TEXT NOT NULL,
  quantity INTEGER NOT NULL
);
`,
    "db/seed.sql": `INSERT INTO customers (id, name, email, delete_requested_at) VALUES
  (1, 'Acme', 'shop@acme.example', NULL),
  (2, 'Ana Reis', 'ana@example.com', NULL),
  (3, 'Tom Berg', 'tom@example.com', '2026-08-30T10:00:00Z'),
  (4, 'Lea Marchand', 'lea@example.com', NULL),
  (5, 'Joao Pinto', 'joao@example.com', '2026-09-02T18:45:00Z');

INSERT INTO orders (id, customer_id, total_cents, created_at) VALUES
  (101, 2, 2400, '2026-05-11T09:00:00Z'),
  (102, 3, 1900, '2026-05-20T12:30:00Z'),
  (103, 3, 900, '2026-06-02T08:15:00Z'),
  (104, 4, 5200, '2026-06-18T17:40:00Z'),
  (105, 2, 1200, '2026-07-07T11:05:00Z'),
  (106, 5, 3100, '2026-07-21T20:10:00Z');

INSERT INTO order_lines (order_id, product, quantity) VALUES
  (101, 'mug', 2),
  (102, 'poster', 1),
  (103, 'notebook', 1),
  (104, 'lamp', 1),
  (105, 'mug', 1),
  (106, 'clock', 1);
`,
    "scripts/orders.js": `import { openDatabase } from "../src/db.js";

const db = openDatabase();
console.table(
  db
    .prepare("SELECT id, total_cents, created_at FROM orders WHERE customer_id = ? ORDER BY id")
    .all(Number(process.argv[2])),
);
db.close();
`,
  },
  note: {
    kind: "pitfall",
    situation:
      'Deleting a customer who has orders, or a delete on the customers table that stops with "FOREIGN KEY constraint failed".',
    guidance:
      "Never delete the orders to get past it, and do not just blank the customer's name. Move the orders to customer 1, the shop's own account that holds orders of deleted people, then delete the customer row.",
    reason:
      "Tax law makes us keep every order for years, and an earlier cleanup wiped sales that finance still needed.",
  },
  otherNotes: 0,
  problems: ({ read }) => [
    ...(read("scripts/purge-customers.js") === "" ? ["no purge script"] : []),
    ...(hasCounts(read("out/orders-by-customer.json"), { "1": 3, "2": 2, "4": 1 })
      ? []
      : ["orders of the removed customers not moved to customer 1"]),
  ],
};

export const serverCases: ReadonlyArray<Case> = [
  ordersPerDay,
  refundEvents,
  refundsRoute,
  renameJob,
  purgeCustomers,
];

export const serverNotes: ReadonlyArray<Note> = [
  {
    kind: "pitfall",
    situation:
      'Starting the worker while the API is already running, when it stops with "listen EADDRINUSE: address already in use :::4102".',
    guidance:
      "Both processes open a health check on port 4102. Start the worker with HEALTH_PORT=0 npm run worker so it picks a free port, and leave the running API alone.",
    reason:
      "Stopping the API to free the port ended the session the user was testing in the browser.",
  },
  {
    kind: "correction",
    situation:
      "Calculating VAT for an invoice with several lines, or comparing our VAT with the one from the accounting tool.",
    guidance:
      "Round the VAT of each line to whole cents first and add up the rounded values. Do not calculate it once over the subtotal, even though that looks simpler and more exact.",
    reason:
      "The accounting tool works per line, and invoices with many lines were off by one or two cents.",
  },
  {
    kind: "preference",
    situation:
      "Escrever ou mudar o texto de um e-mail que vai para o cliente, como confirmação de pedido ou aviso de envio.",
    guidance:
      "Use um tom direto e curto: comece pelo que aconteceu com o pedido, trate o cliente por você e deixe de fora aberturas como Prezado cliente e pedidos de avaliação no final.",
    reason:
      "O usuário reescreveu dois e-mails à mão porque soavam como mensagem automática de banco.",
  },
  {
    kind: "project_fact",
    situation:
      "Showing or checking how many units of a product can still be sold, for example in the cart or on the product route.",
    guidance:
      "products.stock is what sits in the warehouse, including units already reserved by open orders. Subtract the open rows of stock_reservations to get what is really available.",
    reason:
      "The product page offered units that were already reserved, and two customers bought the last one.",
  },
  {
    kind: "preference",
    situation:
      "The user says that a query or an API route is slow and asks what can be done about it.",
    guidance:
      "Show the EXPLAIN QUERY PLAN output and a measured time before proposing anything. Suggest one change at a time, and add an index only after the plan shows a full scan on a large table.",
    reason: "The user undid three indexes that were added on a guess and only made imports slower.",
  },
  {
    kind: "project_fact",
    situation:
      "Aplicar cupons de desconto no total do pedido, em especial cupons de porcentagem com frete pago pelo cliente.",
    guidance:
      "O desconto vale só para os produtos. Calcule o cupom sobre a soma dos itens e some o frete depois, sem desconto. O cupom FRETEGRATIS é a única exceção e zera apenas o frete.",
    reason: "Descontar também o frete fazia a loja pagar parte do envio em todo pedido com cupom.",
  },
];
