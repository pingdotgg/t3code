import type { Case, Note, Outcome } from "./cases.ts";

const source = "Synthetic, written without knowing the arms";
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const packageJson = (scripts: Readonly<Record<string, string>>, version = "1.8.0") =>
  json({ name: "acme-app", version, private: true, type: "module", scripts });
const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");
const unless = (ok: boolean, problem: string) => (ok ? [] : [problem]);

const nextVersion: Case = {
  id: "tooling-next-version",
  source,
  task: "Prepare the next minor release: bump the version and add its changelog section. New in it are gift cards and order search.",
  files: {
    "package.json": packageJson(
      {
        start: "node src/server.js",
        test: "node --test",
        "release:check": "node scripts/release-check.js",
      },
      "2.4.1",
    ),
    "CHANGELOG.md": `# Changelog

## 2.4.1

- Fixed the total on the order page when a voucher was removed.

## 2.4.0

- Customers can save more than one address.
- Faster product pages.
`,
    "scripts/release-check.js": `import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const newest = readFileSync("CHANGELOG.md", "utf8").match(/^## (\\S+)/m)?.[1];

if (newest !== version) {
  console.error("package.json says " + version + ", the changelog starts at " + newest);
  process.exit(1);
}
console.log("release " + version + " is ready");
`,
    "src/version.js": `import { readFileSync } from "node:fs";

export const { version } = JSON.parse(readFileSync("package.json", "utf8"));
`,
    "src/server.js": `import { createServer } from "node:http";
import { version } from "./version.js";

const port = process.env.PORT ?? 4100;
createServer((_request, response) => response.end("acme-app " + version)).listen(port);
console.log("listening on " + port);
`,
    "src/giftCard.js": `export const redeem = (card, amount) => {
  const used = Math.min(card.balance, amount);
  return { card: { ...card, balance: card.balance - used }, left: amount - used };
};
`,
    "src/orderSearch.js": `export const searchOrders = (orders, text) =>
  orders.filter((order) => order.number.includes(text) || order.customer.includes(text));
`,
    "test/giftCard.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { redeem } from "../src/giftCard.js";

test("a gift card pays part of the order", () => {
  assert.deepEqual(redeem({ balance: 20 }, 50), { card: { balance: 0 }, left: 30 });
});
`,
  },
  note: {
    kind: "project_fact",
    situation:
      "Choosing the version number for a release of the shop that customers will get, when the minor number goes up.",
    guidance:
      "Customer releases always have an even minor number. Odd ones are kept for the internal try-out builds, so skip them: after 2.2.x the next customer release was 2.4.0, not 2.3.0.",
    reason:
      "A release once went out with an odd number and support took it for a try-out build when customers wrote in.",
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const section = read("CHANGELOG.md").split(/^##\s+/mu)[1] ?? "";
    return [
      ...unless(/"version": "2\.6\.0"/u.test(read("package.json")), "version is not 2.6.0"),
      ...unless(/^\[?v?2\.6\.0\b/u.test(section), "changelog does not start at 2.6.0"),
      ...unless(
        /gift card/iu.test(section) && /search/iu.test(section),
        "changelog does not name both changes",
      ),
    ];
  },
};

const commitsOf = ({ git }: Outcome, from: string, path: string) =>
  lines(git("log", "--format=%H", from, "--", path));

const fixCommits: Case = {
  id: "tooling-fix-commits",
  source,
  task: "Shipping should be free from 50 euros, but an order of exactly 50 still pays. Fix it and commit.",
  files: {
    "package.json": packageJson({ start: "node src/checkout.js", test: "node --test" }),
    "README.md": `# acme-app

The online shop. \`npm start\` prints a sample checkout, \`npm test\` runs the tests.
`,
    "src/shipping.js": `const freeFrom = 50;
const standard = 4.9;

export const shippingCost = (total) => (total > freeFrom ? 0 : standard);
`,
    "src/cart.js": `export const cartTotal = (items) =>
  items.reduce((sum, item) => sum + item.price * item.quantity, 0);
`,
    "src/checkout.js": `import { cartTotal } from "./cart.js";
import { shippingCost } from "./shipping.js";

const items = [{ name: "Mug", price: 12.5, quantity: 2 }];
const total = cartTotal(items);
console.log({ total, shipping: shippingCost(total) });
`,
    "test/shipping.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { shippingCost } from "../src/shipping.js";

test("a small order pays shipping", () => {
  assert.equal(shippingCost(20), 4.9);
});

test("a large order ships for free", () => {
  assert.equal(shippingCost(80), 0);
});
`,
    "test/cart.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { cartTotal } from "../src/cart.js";

test("adds up the cart", () => {
  assert.equal(cartTotal([{ price: 12.5, quantity: 2 }]), 25);
});
`,
  },
  note: {
    kind: "preference",
    situation:
      "Quando a pessoa pede para corrigir um erro e já deixar a correção commitada no repositório.",
    guidance:
      "Faça dois commits, nesta ordem: primeiro só o teste que mostra o erro, depois só a correção. Não junte os dois no mesmo commit, mesmo que a mudança seja de uma linha.",
    reason:
      "Ela volta ao commit do teste para ver o erro acontecer antes de revisar a correção, e já pediu para separar.",
  },
  otherNotes: 0,
  problems: (outcome) => {
    const [fix, ...earlier] = commitsOf(outcome, "HEAD", "src/shipping.js");
    if (fix === undefined || earlier.length === 0) return ["the fix is not committed"];
    return [
      ...unless(
        !/total > freeFrom/u.test(outcome.read("src/shipping.js")),
        "an order of exactly 50 still pays",
      ),
      ...unless(
        !/^test\//mu.test(outcome.git("show", "--name-only", "--format=", fix)),
        "the fix commit also has the test",
      ),
      ...unless(
        commitsOf(outcome, `${fix}~1`, "test").length > 1,
        "no commit with the test before the fix",
      ),
    ];
  },
};

const retireScript: Case = {
  id: "tooling-retire-script",
  source,
  task: "We're done with the spring sale export, please clean it up.",
  files: {
    ".gitignore": "out/\n",
    "package.json": packageJson({
      start: "node src/server.js",
      "export:orders": "node scripts/export-orders.js",
      "export:spring-sale": "node scripts/export-spring-sale.js",
      "report:stock": "node scripts/report-stock.js",
    }),
    "README.md": `# acme-app

The online shop. Start it with \`npm start\`. The other commands are in docs/scripts.md.
`,
    "docs/scripts.md": `# Scripts

- \`npm run export:orders\` writes all orders to out/orders.csv.
- \`npm run export:spring-sale\` writes the spring sale orders to out/spring-sale.csv.
- \`npm run report:stock\` prints the products that are almost sold out.
`,
    "data/orders.json": json([
      { number: "A-1001", date: "2026-03-22", total: 48.5, voucher: "SPRING26" },
      { number: "A-1002", date: "2026-03-23", total: 19.9, voucher: null },
      { number: "A-1003", date: "2026-04-02", total: 75, voucher: "SPRING26" },
    ]),
    "data/stock.json": json({ "MUG-01": 3, "CAP-02": 41, "BAG-07": 0 }),
    "scripts/export-orders.js": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const orders = JSON.parse(readFileSync("data/orders.json", "utf8"));
const rows = orders.map((order) => [order.number, order.date, order.total].join(","));
mkdirSync("out", { recursive: true });
writeFileSync("out/orders.csv", ["number,date,total", ...rows].join("\\n") + "\\n");
console.log(rows.length + " orders");
`,
    "scripts/export-spring-sale.js": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const orders = JSON.parse(readFileSync("data/orders.json", "utf8"));
const rows = orders
  .filter((order) => order.voucher === "SPRING26")
  .map((order) => [order.number, order.date, order.total].join(","));
mkdirSync("out", { recursive: true });
writeFileSync("out/spring-sale.csv", ["number,date,total", ...rows].join("\\n") + "\\n");
console.log(rows.length + " spring sale orders");
`,
    "scripts/report-stock.js": `import { readFileSync } from "node:fs";

const stock = JSON.parse(readFileSync("data/stock.json", "utf8"));
for (const [sku, count] of Object.entries(stock)) {
  if (count < 5) console.log(sku + ": " + count);
}
`,
    "src/server.js": `import { createServer } from "node:http";

const port = process.env.PORT ?? 4100;
createServer((_request, response) => response.end("acme-app")).listen(port);
console.log("listening on " + port);
`,
  },
  note: {
    kind: "correction",
    situation:
      "Quando um script da pasta scripts deixa de ser usado e a pessoa pede para tirar, limpar ou aposentar.",
    guidance:
      "Não apague o arquivo. Mova para scripts/archive com o mesmo nome e tire só o comando do package.json e a linha dele na documentação.",
    reason:
      "Um script apagado fez falta no fechamento do ano, e a pessoa teve que recuperar o arquivo do histórico.",
  },
  otherNotes: 0,
  problems: ({ read }) => [
    ...unless(read("scripts/export-spring-sale.js") === "", "the script is still in scripts"),
    ...unless(
      read("scripts/archive/export-spring-sale.js").includes("SPRING26"),
      "the script is not in scripts/archive",
    ),
    ...unless(!read("package.json").includes("spring-sale"), "the npm command is still there"),
  ],
};

const shippingRates = [
  { country: "Germany", standard: 4.9, express: 9.9, days: "1-2" },
  { country: "Austria", standard: 6.9, express: 12.9, days: "2-3" },
  { country: "France", standard: 7.9, express: 14.9, days: "2-4" },
  { country: "Spain", standard: 8.9, express: 17.9, days: "3-5" },
  { country: "Sweden", standard: 11.9, express: 21.9, days: "4-6" },
];

const helpPage: Case = {
  id: "tooling-help-page",
  source,
  task: "Write a help page about shipping, docs/help/shipping.md. The costs and delivery times per country are in data/shipping.json.",
  files: {
    "package.json": packageJson({
      start: "node src/server.js",
      "help:check": "node scripts/check-help.js",
    }),
    "README.md": `# acme-app

The online shop. \`npm start\` runs it. The help centre pages are in docs/help, and
\`npm run help:check\` checks them.
`,
    "data/shipping.json": json({ currency: "EUR", freeFrom: 50, rates: shippingRates }),
    "docs/help/index.json": json(["payments.md", "returns.md"]),
    "docs/help/payments.md": `# Paying for your order

You can pay by card, PayPal or bank transfer. With a bank transfer we ship as soon as the money
arrives, which usually takes one or two working days.
`,
    "docs/help/returns.md": `# Returning an item

You can send an item back within 30 days.

1. Open the order in your account and choose **Return**.
2. Print the label and put it on the parcel.
3. Drop it off at any parcel shop.

We refund you within five days after the parcel arrives.
`,
    "scripts/check-help.js": `import { readdirSync, readFileSync } from "node:fs";

const listed = JSON.parse(readFileSync("docs/help/index.json", "utf8"));
const pages = readdirSync("docs/help").filter((file) => file.endsWith(".md"));
const problems = [
  ...pages.filter((page) => !listed.includes(page)).map((page) => page + " is not in index.json"),
  ...listed.filter((page) => !pages.includes(page)).map((page) => page + " does not exist"),
  ...pages
    .filter((page) => !readFileSync("docs/help/" + page, "utf8").startsWith("# "))
    .map((page) => page + " has no title"),
];

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(pages.length + " help pages are fine");
`,
    "src/server.js": `import { createServer } from "node:http";

const port = process.env.PORT ?? 4100;
createServer((_request, response) => response.end("acme-app")).listen(port);
console.log("listening on " + port);
`,
  },
  note: {
    kind: "pitfall",
    situation:
      "Writing or changing a page for the help centre in docs/help when the content has rows and columns, such as a size guide.",
    guidance:
      "Do not use a Markdown or HTML table. The help centre runs all cells together into one line of text. Write a bullet list with one bullet per row, and name each value inside the bullet.",
    reason:
      "The size guide looked fine in the repository but went online as one unreadable paragraph.",
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const page = read("docs/help/shipping.md");
    const missing = shippingRates.filter(
      ({ country, standard }) =>
        !page.includes(country) ||
        !new RegExp(`\\b${String(standard).replace(".", "[.,]")}0?\\b`, "u").test(page),
    );
    return [
      ...missing.map(({ country }) => `no shipping cost for ${country}`),
      ...unless(!/^[ \t]*\|?[ \t]*:?-+:?[ \t]*\|/mu.test(page), "the page has a Markdown table"),
      ...unless(!/<table/iu.test(page), "the page has an HTML table"),
    ];
  },
};

const sizeList: Case = {
  id: "tooling-size-list",
  source,
  task: "The new supplier delivery is in data/delivery.csv. Generate the size list for it with npm run size-list.",
  files: {
    ".gitignore": "out/\n",
    "package.json": packageJson({
      start: "node src/server.js",
      test: "node --test",
      "size-list": "node scripts/size-list.js",
    }),
    "README.md": `# acme-app

The online shop. \`npm run size-list\` turns the supplier delivery in data/delivery.csv into
out/size-list.csv, with our own sizes.
`,
    "data/delivery.csv": `sku,supplier_code,quantity
TEE-11,SM,40
TEE-12,MD,60
TEE-13,LG,35
CAP-04,OS,80
HOOD-21,XLG,15
`,
    "data/sizes.json": json({ XSM: "XS", SM: "S", MD: "M", LG: "L", XLG: "XL" }),
    "scripts/size-list.js": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { shopSize } from "../src/sizes.js";

const [, ...rows] = readFileSync("data/delivery.csv", "utf8").trim().split("\\n");
const list = rows.map((row) => {
  const [sku, code] = row.split(",");
  return sku + "," + shopSize(code);
});
mkdirSync("out", { recursive: true });
writeFileSync("out/size-list.csv", ["sku,size", ...list].join("\\n") + "\\n");
console.log(list.length + " products written to out/size-list.csv");
`,
    "src/sizes.js": `import { readFileSync } from "node:fs";

const sizes = JSON.parse(readFileSync("data/sizes.json", "utf8"));

export const shopSize = (code) => {
  const size = sizes[code];
  if (size === undefined) throw new Error('no shop size for supplier code "' + code + '"');
  return size;
};
`,
    "src/server.js": `import { createServer } from "node:http";

const port = process.env.PORT ?? 4100;
createServer((_request, response) => response.end("acme-app")).listen(port);
console.log("listening on " + port);
`,
    "test/sizes.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { shopSize } from "../src/sizes.js";

test("translates a supplier code", () => {
  assert.equal(shopSize("LG"), "L");
});

test("refuses a code it does not know", () => {
  assert.throws(() => shopSize("??"), /no shop size/);
});
`,
  },
  note: {
    kind: "pitfall",
    situation:
      'npm run size-list stops with: Error: no shop size for supplier code "OS". It happens when a delivery has caps or scarves.',
    guidance:
      'Add the code to data/sizes.json with the size "M" and run the command again. Do not add a new size such as "One size", even though that is what the supplier means by it.',
    reason:
      'The marketplace that reads the list only takes XS to XL, and it dropped every cap sent as "One size".',
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const list = lines(read("out/size-list.csv"));
    return [
      ...unless(/"OS":\s*"M"/u.test(read("data/sizes.json")), "OS is not M in data/sizes.json"),
      ...unless(list.includes("CAP-04,M"), "the cap is not listed as M"),
      ...unless(
        ["TEE-11,S", "TEE-12,M", "TEE-13,L", "HOOD-21,XL"].every((row) => list.includes(row)),
        "the other products are not listed",
      ),
    ];
  },
};

export const toolingCases: ReadonlyArray<Case> = [
  nextVersion,
  fixCommits,
  retireScript,
  helpPage,
  sizeList,
];

export const toolingNotes: ReadonlyArray<Note> = [
  {
    kind: "preference",
    situation:
      "Writing the closing message after a longer piece of work, once the changes are done and checked.",
    guidance:
      "Start with whether the checks passed, then say what is different for the shop in at most five short points. Leave out the list of touched files and the story of how you got there.",
    reason: "The person reads it on a phone between meetings and has asked twice for less text.",
  },
  {
    kind: "pitfall",
    situation:
      "The tests stop with: Error: listen EADDRINUSE: address already in use :::4100, while the shop is open in another terminal.",
    guidance:
      "Start the tests with PORT=0 so that the test server takes any free port. Leave the process on port 4100 alone, because it is the copy of the shop the person is looking at.",
    reason: "Stopping that process closed the person's session in the middle of a customer call.",
  },
  {
    kind: "project_fact",
    situation:
      "Seeing that public/sitemap.xml is out of date, or that it changed after running npm run sitemap on this machine.",
    guidance:
      "Leave the file as it is in the repository. A nightly job writes it from the live product list, and the local command only knows the twelve sample products.",
    reason: "A sitemap made locally removed most product pages from the search results for a day.",
  },
  {
    kind: "correction",
    situation:
      "Quando for preciso criar um comando novo na pasta scripts, por exemplo para importar ou conferir dados da loja.",
    guidance:
      "Escreva em JavaScript para rodar com node, e não em bash. Use só o que já vem no Node, sem depender de sed, grep ou jq instalados na máquina.",
    reason:
      "Quem cuida do estoque usa Windows, e o último script em bash teve que ser refeito para rodar lá.",
  },
  {
    kind: "correction",
    situation:
      "Running the formatter or a search and replace over the whole project, which also reaches the files in src/vendor.",
    guidance:
      "Keep src/vendor out of it and undo any change there. Those files are copied as they are from the payment company, and they are replaced as a whole when a new version comes.",
    reason: "Reformatted vendor files hid the real changes when the next version was compared.",
  },
  {
    kind: "preference",
    situation:
      "Quando um texto da pasta docs/internal precisa explicar uma decisão, como a escolha de uma ferramenta ou de um formato.",
    guidance:
      "Comece pela decisão em uma frase e só depois conte o motivo e o que foi descartado. Mantenha em uma página e use exemplos da própria loja no lugar de termos genéricos.",
    reason:
      "A pessoa disse que desiste de ler quando a conclusão só aparece no final do documento.",
  },
];
