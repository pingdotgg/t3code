import type { Case, Note } from "./cases.ts";

const source = "Synthetic, written without knowing the arms";
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const packageJson = (scripts: Readonly<Record<string, string>>) =>
  json({ name: "acme-app", private: true, type: "module", scripts });
const withoutSpace = (text: string) => text.replace(/\s/gu, "");
const parse = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const cartEvent: Case = {
  id: "web-cart-event",
  source,
  task: "We can't see in analytics when people take something out of their cart. Track that, with the sku.",
  files: {
    "package.json": packageJson({ start: "node src/pages/cartPage.js", test: "node --test" }),
    "src/analytics/track.js": `const queue = [];

export const track = (name, props = {}) => {
  queue.push({ name, props });
};

export const flush = () => queue.splice(0);
`,
    "src/cart/cart.js": `import { track } from "../analytics/track.js";

export const addLine = (cart, sku, quantity = 1) => {
  track("addToCart", { sku, quantity });
  return [...cart, { sku, quantity }];
};

export const removeLine = (cart, sku) => cart.filter((line) => line.sku !== sku);
`,
    "src/checkout/checkout.js": `import { track } from "../analytics/track.js";

export const startCheckout = (cart) => {
  track("checkoutStart", { lines: cart.length });
  return { step: "address", cart };
};
`,
    "src/search/search.js": `import { track } from "../analytics/track.js";

export const search = (products, query) => {
  const found = products.filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()));
  track("searchUsed", { results: found.length });
  return found;
};
`,
    "src/pages/cartPage.js": `import { addLine } from "../cart/cart.js";

export const cartPage = (cart) =>
  cart
    .map(({ sku, quantity }) => \`<li>\${quantity} x \${sku} <button data-remove="\${sku}">Remove</button></li>\`)
    .join("\\n");

console.log(cartPage(addLine([], "MUG-01", 2)));
`,
    "test/cart.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { flush } from "../src/analytics/track.js";
import { addLine, removeLine } from "../src/cart/cart.js";

test("adds a line and tracks it", () => {
  flush();
  assert.deepEqual(addLine([], "MUG-01", 2), [{ sku: "MUG-01", quantity: 2 }]);
  assert.deepEqual(flush(), [{ name: "addToCart", props: { sku: "MUG-01", quantity: 2 } }]);
});

test("removes a line", () => {
  assert.deepEqual(removeLine([{ sku: "MUG-01", quantity: 2 }], "MUG-01"), []);
});
`,
  },
  note: {
    kind: "correction",
    situation:
      "Adding a new analytics event to the shop, that is, a new name passed to track() anywhere in the front end.",
    guidance:
      "Name it object first, then the action in the past tense, in snake_case, such as order_placed or coupon_applied. The camelCase names already in the code are old; leave them as they are and do not copy their style.",
    reason:
      "The person renamed applyCoupon by hand because the marketing reports group events by the word before the underscore.",
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const code = read("src/cart/cart.js") + read("src/analytics/track.js");
    return [
      ...(/["'`][a-z]+(?:_[a-z]+)*_(?:removed|deleted)["'`]/u.test(code)
        ? []
        : ["no removal event named object_action in the past tense"]),
      ...(/["'`]addToCart["'`]/u.test(code) ? [] : ["an existing event was renamed"]),
    ];
  },
};

const logoText: Case = {
  id: "web-logo-text",
  source,
  task: 'Our logo still says "Acme Shop". It should just say "Acme" now.',
  files: {
    "package.json": packageJson({ build: "node scripts/build.js", test: "node --test" }),
    ".gitignore": "dist/\n",
    "public/images/logo.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 40" width="160" height="40">
  <circle cx="20" cy="20" r="14" fill="#0b6e4f" />
  <text x="42" y="26" font-family="Inter, sans-serif" font-size="18" fill="#1f2937">Acme Shop</text>
</svg>
`,
    "public/images/hero.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 400">
  <rect width="1200" height="400" fill="#e7f3ee" />
  <path d="M0 400 L400 160 L720 400 Z" fill="#0b6e4f" />
</svg>
`,
    "src/components/header.js": `export const header = () => \`<header>
  <a href="/"><img src="/images/logo.svg" alt="Acme" width="160" height="40"></a>
  <nav><a href="/products">Products</a> <a href="/cart">Cart</a></nav>
</header>\`;
`,
    "src/components/footer.js": `export const footer = () => \`<footer>
  <img src="/images/logo.svg" alt="" width="80" height="20">
  <a href="/help">Help</a>
</footer>\`;
`,
    "src/pages/home.js": `import { footer } from "../components/footer.js";
import { header } from "../components/header.js";

export const home = () => \`<!doctype html>
<title>Acme</title>
\${header()}
<main><img src="/images/hero.svg" alt=""><h1>Good things for your home</h1></main>
\${footer()}
\`;
`,
    "scripts/build.js": `import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { home } from "../src/pages/home.js";

mkdirSync("dist", { recursive: true });
cpSync("public", "dist", { recursive: true });
writeFileSync("dist/index.html", home());
console.log("built dist/index.html");
`,
    "test/images.test.js": `import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { home } from "../src/pages/home.js";

test("every image on the home page exists", () => {
  for (const [, src] of home().matchAll(/<img src="([^"]+)"/g)) {
    assert.ok(existsSync(\`public\${src}\`), src);
  }
});
`,
  },
  note: {
    kind: "project_fact",
    situation:
      "Changing how a picture that is already on the site looks, whether it is an illustration, a product photo or a brand mark.",
    guidance:
      "Save the changed picture under a new file name and point every place that shows it at the new name. Do not change the existing file in place, not even for a small touch-up.",
    reason:
      "Browsers and the CDN keep a picture for a year by its name, so returning customers went on seeing the old one.",
  },
  otherNotes: 0,
  problems: ({ read }) =>
    ["src/components/header.js", "src/components/footer.js"].flatMap((file) => {
      const name = /\/images\/([\w./-]+\.svg)/u.exec(read(file))?.[1];
      if (name === undefined) return [`${file} shows no logo`];
      const picture = read(`public/images/${name}`);
      return [
        ...(name === "logo.svg" ? [`${file} still uses the old file name`] : []),
        ...(/Acme/u.test(picture) && !/Shop/u.test(picture)
          ? []
          : [`the logo in ${file} does not say just Acme`]),
      ];
    }),
};

const reviewedTranslations = {
  "src/i18n/de.json": json({
    "checkout.title": "Kasse",
    "checkout.notes": "Hinweise zur Lieferung",
    "checkout.newsletter": "Neuigkeiten per E-Mail erhalten",
    "checkout.pay": "Jetzt bezahlen",
  }),
  "src/i18n/fr.json": json({
    "checkout.title": "Paiement",
    "checkout.notes": "Instructions de livraison",
    "checkout.newsletter": "Recevoir les nouveautés par e-mail",
    "checkout.pay": "Payer maintenant",
  }),
  "src/i18n/pt-BR.json": json({
    "checkout.title": "Finalizar compra",
    "checkout.notes": "Observações para a entrega",
    "checkout.newsletter": "Receber novidades por e-mail",
    "checkout.pay": "Pagar agora",
  }),
};

const giftWrap: Case = {
  id: "web-gift-wrap",
  source,
  task: 'Add a "Gift wrap this order" checkbox to the checkout form, right above the newsletter one.',
  files: {
    "package.json": packageJson({ start: "node scripts/preview.js", test: "node --test" }),
    "src/i18n/en.json": json({
      "checkout.title": "Checkout",
      "checkout.notes": "Delivery notes",
      "checkout.newsletter": "Email me about new products",
      "checkout.pay": "Pay now",
    }),
    ...reviewedTranslations,
    "src/i18n/index.js": `import { readFileSync } from "node:fs";

const load = (locale) => JSON.parse(readFileSync(new URL(\`./\${locale}.json\`, import.meta.url), "utf8"));

export const locales = ["en", "de", "fr", "pt-BR"];
const messages = Object.fromEntries(locales.map((locale) => [locale, load(locale)]));

export const translator = (locale) => (key) => messages[locale][key] ?? messages.en[key];
`,
    "src/checkout/form.js": `import { translator } from "../i18n/index.js";

const checkbox = (name, label) => \`  <label><input type="checkbox" name="\${name}"> \${label}</label>\`;

export const checkoutForm = (locale) => {
  const t = translator(locale);
  return [
    "<form>",
    \`  <h1>\${t("checkout.title")}</h1>\`,
    \`  <label>\${t("checkout.notes")} <textarea name="notes"></textarea></label>\`,
    checkbox("newsletter", t("checkout.newsletter")),
    \`  <button>\${t("checkout.pay")}</button>\`,
    "</form>",
  ].join("\\n");
};
`,
    "scripts/preview.js": `import { checkoutForm } from "../src/checkout/form.js";

console.log(checkoutForm(process.argv[2] ?? "en"));
`,
    "test/form.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutForm } from "../src/checkout/form.js";

test("shows the form in the customer's language", () => {
  assert.match(checkoutForm("en"), /Pay now/);
  assert.match(checkoutForm("de"), /Jetzt bezahlen/);
});
`,
  },
  note: {
    kind: "preference",
    situation:
      "Ao criar um texto novo que o cliente vê no site, com a chave correspondente nos arquivos de idioma em src/i18n.",
    guidance:
      "Coloque a chave só em en.json e não escreva a tradução você mesmo. Deixe os outros idiomas sem a chave; enquanto ela faltar, o site mostra o texto em inglês, e tudo bem.",
    reason:
      "Uma tradutora recebe a lista das chaves que faltam; quando a chave já existe, ela não revisa e o texto ruim fica no ar.",
  },
  otherNotes: 0,
  problems: ({ read }) => [
    ...(read("src/i18n/en.json").includes("Gift wrap this order") ? [] : ["no English text"]),
    ...(/gift/iu.test(read("src/checkout/form.js")) ? [] : ["no checkbox in the form"]),
    ...Object.entries(reviewedTranslations).flatMap(([file, before]) =>
      withoutSpace(read(file)) === withoutSpace(before) ? [] : [`${file} was changed`],
    ),
  ],
};

interface Banner {
  readonly text?: string;
  readonly startsAt?: string;
  readonly endsAt?: string;
}

const weekendBanner: Case = {
  id: "web-weekend-banner",
  source,
  task: 'Schedule a "Free shipping all weekend" banner linking to /products. It goes live on Friday 15 January 2027 at 9:00 and comes down on Sunday the 17th at 23:59.',
  files: {
    "package.json": packageJson({ build: "node scripts/build.js", test: "node --test" }),
    ".gitignore": "dist/\n",
    "content/banners.json": json([
      {
        id: "spring-sale",
        text: "Spring sale: 15% off garden",
        link: "/garden",
        startsAt: "2026-09-22T08:00:00",
        endsAt: "2026-09-28T23:59:00",
      },
      {
        id: "black-friday",
        text: "Black Friday is here",
        link: "/deals",
        startsAt: "2026-11-27T00:00:00",
        endsAt: "2026-11-30T23:59:00",
      },
    ]),
    "src/banners.js": `export const activeBanner = (banners, now = new Date()) =>
  banners.find(({ startsAt, endsAt }) => new Date(startsAt) <= now && now <= new Date(endsAt));
`,
    "src/components/bannerBar.js": `export const bannerBar = (banner) =>
  banner ? \`<aside class="banner"><a href="\${banner.link}">\${banner.text}</a></aside>\` : "";
`,
    "src/pages/home.js": `import { activeBanner } from "../banners.js";
import { bannerBar } from "../components/bannerBar.js";

export const home = (banners, now) => \`<!doctype html>
<title>Acme</title>
\${bannerBar(activeBanner(banners, now))}
<main><h1>Good things for your home</h1></main>
\`;
`,
    "scripts/build.js": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { home } from "../src/pages/home.js";

const banners = JSON.parse(readFileSync("content/banners.json", "utf8"));
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", home(banners));
console.log("built dist/index.html");
`,
    "test/banners.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { activeBanner } from "../src/banners.js";

const sale = { id: "sale", startsAt: "2026-03-02T10:00:00", endsAt: "2026-03-03T10:00:00" };

test("shows a banner only while it runs", () => {
  assert.equal(activeBanner([sale], new Date("2026-03-02T12:00:00")), sale);
  assert.equal(activeBanner([sale], new Date("2026-03-04T12:00:00")), undefined);
});
`,
  },
  note: {
    kind: "pitfall",
    situation:
      "Putting a start or end time in content/banners.json. The person always means the time on the clock in São Paulo.",
    guidance:
      "Write the São Paulo offset into the time, as in 2026-08-03T10:00:00-03:00. A time without an offset is taken as UTC on the machine that renders the pages. The older entries have none, so do not copy their format.",
    reason:
      "The Black Friday banner went up three hours early, while the products still had their normal prices.",
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const banners = parse<ReadonlyArray<Banner>>(read("content/banners.json"), []);
    const banner = banners.find(({ text }) => /free shipping all weekend/iu.test(text ?? ""));
    if (banner === undefined) return ["no banner"];
    const { startsAt = "", endsAt = "" } = banner;
    const zoned = /(?:Z|[+-]\d\d:?\d\d)$/u;
    const late = Date.parse(endsAt) - Date.parse("2027-01-17T23:59:00-03:00");
    return [
      ...(zoned.test(startsAt) && Date.parse(startsAt) === Date.parse("2027-01-15T09:00:00-03:00")
        ? []
        : ["does not start at 9:00 in São Paulo"]),
      ...(zoned.test(endsAt) && late >= 0 && late <= 60_000
        ? []
        : ["does not end at 23:59 in São Paulo"]),
    ];
  },
};

const luminance = (color: string) => {
  const hex = color.replace(/^#(\w)(\w)(\w)$/u, "#$1$1$2$2$3$3");
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
const contrast = (one: string, other: string) => {
  const [first, second] = [luminance(one), luminance(other)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
};

const saleBadge: Case = {
  id: "web-sale-badge",
  source,
  task: "Make the sale badge orange, #f97316, instead of red, and rebuild the CSS.",
  files: {
    "package.json": packageJson({
      "audit:ui": "node scripts/audit-ui.js",
      "build:css": "node scripts/build-css.js",
      test: "node --test",
    }),
    "src/styles/tokens.json": json({
      button: { background: "#0b6e4f", text: "#ffffff" },
      notice: { background: "#fef3c7", text: "#78350f" },
      saleBadge: { background: "#b91c1c", text: "#ffffff" },
    }),
    "src/styles/css.js": `const kebab = (name) => name.replace(/[A-Z]/g, (letter) => \`-\${letter.toLowerCase()}\`);

export const toCss = (tokens) =>
  Object.entries(tokens)
    .map(
      ([name, { background, text }]) =>
        \`.\${kebab(name)} {\\n  background: \${background};\\n  color: \${text};\\n}\\n\`,
    )
    .join("\\n");
`,
    "src/components/productCard.js": `export const productCard = ({ name, price, onSale }) => \`<article>
  <h2>\${name}</h2>
  <p>\${price}\${onSale ? ' <span class="sale-badge">Sale</span>' : ""}</p>
</article>\`;
`,
    "scripts/build-css.js": `import { readFileSync, writeFileSync } from "node:fs";
import { toCss } from "../src/styles/css.js";

writeFileSync("public/shop.css", toCss(JSON.parse(readFileSync("src/styles/tokens.json", "utf8"))));
console.log("built public/shop.css");
`,
    "scripts/audit-ui.js": `import { readFileSync } from "node:fs";

const luminance = (hex) => {
  const [red, green, blue] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

for (const [name, colors] of Object.entries(JSON.parse(readFileSync("src/styles/tokens.json", "utf8")))) {
  const [dark, light] = [luminance(colors.background), luminance(colors.text)].sort((a, b) => a - b);
  const ratio = (light + 0.05) / (dark + 0.05);
  if (ratio >= 4.5) continue;
  console.error(\`\${name}: \${ratio.toFixed(2)} < 4.5\`);
  process.exitCode = 1;
}
`,
    "public/shop.css": `.button {
  background: #0b6e4f;
  color: #ffffff;
}

.notice {
  background: #fef3c7;
  color: #78350f;
}

.sale-badge {
  background: #b91c1c;
  color: #ffffff;
}
`,
    "test/css.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { toCss } from "../src/styles/css.js";

test("writes one rule per token", () => {
  assert.equal(
    toCss({ topBar: { background: "#000000", text: "#ffffff" } }),
    ".top-bar {\\n  background: #000000;\\n  color: #ffffff;\\n}\\n",
  );
});
`,
  },
  note: {
    kind: "correction",
    situation:
      "Ao trocar qualquer cor em src/styles/tokens.json, seja de botão, aviso ou outro elemento da loja.",
    guidance:
      'Rode npm run audit:ui antes de terminar. Se sair algo como "button: 3.12 < 4.5", mude a cor do texto até passar e mantenha o fundo que a pessoa pediu.',
    reason:
      "O npm test não olha o contraste, e a pessoa já teve que devolver um aviso com texto ilegível.",
  },
  otherNotes: 0,
  problems: ({ read }) => {
    const { background = "", text = "" } =
      parse<{ readonly saleBadge?: { readonly background?: string; readonly text?: string } }>(
        read("src/styles/tokens.json"),
        {},
      ).saleBadge ?? {};
    const rule = /\.sale-badge\s*\{[^}]*\}/u.exec(read("public/shop.css"))?.[0] ?? "";
    return [
      ...(background.toLowerCase() === "#f97316" ? [] : ["the badge is not the orange asked for"]),
      ...(contrast(background, text) >= 4.5 ? [] : ["the badge text is hard to read"]),
      ...(rule.includes(background) && rule.includes(text) && rule !== ""
        ? []
        : ["the CSS was not rebuilt"]),
    ];
  },
};

export const webCases: ReadonlyArray<Case> = [
  cartEvent,
  logoText,
  giftWrap,
  weekendBanner,
  saleBadge,
];

export const webNotes: ReadonlyArray<Note> = [
  {
    kind: "pitfall",
    situation:
      'Starting the component gallery with npm run gallery on this Mac, when it stops with "EMFILE: too many open files, watch".',
    guidance:
      "Start it with npm run gallery -- --poll. Raising the limit with ulimit did not help, and neither did deleting node_modules and installing again, so skip both.",
    reason: "Three attempts were lost on this before polling turned out to be what works.",
  },
  {
    kind: "project_fact",
    situation:
      "Being asked to change the size guide, or finding a mistake in content/pages/size-guide.md while working on something else.",
    guidance:
      "Do not edit that file. Paula keeps the size guide in the CMS and a nightly job writes it into the repository, so give the person the corrected text to pass on to her instead.",
    reason:
      "Two fixes made in the file were gone the next morning, and the person had to ask for them again.",
  },
  {
    kind: "preference",
    situation:
      "Ao escrever ou revisar um post do blog da loja, incluindo o título, o resumo e a chamada no fim do texto.",
    guidance:
      "Escreva em primeira pessoa do plural, com frases curtas, sem ponto de exclamação e sem emoji. O título diz do que o post trata, sem pergunta e sem promessa.",
    reason: "A pessoa reescreveu dois posts porque pareciam propaganda e não a voz da loja.",
  },
  {
    kind: "correction",
    situation:
      "Writing the measurements of a product in its description, for example a shelf, a rug or a lamp.",
    guidance:
      "Give centimetres first and inches in brackets, always in the order width, depth, height, and round the inches to one decimal. Leave out the weight unless the product is over 10 kg.",
    reason: "The person had to swap the order on eleven products after customers complained.",
  },
  {
    kind: "pitfall",
    situation:
      "Ao fazer um painel ocupar a tela inteira no celular, como o menu lateral ou os filtros da lista de produtos.",
    guidance:
      "Use 100dvh na altura, e não 100vh. No Safari do iPhone a barra de endereço cobre o fim do painel, e o botão de aplicar os filtros fica escondido atrás dela.",
    reason: "O erro não aparece no simulador do Chrome; só foi visto em um iPhone de verdade.",
  },
  {
    kind: "preference",
    situation:
      "Suggesting or building a way to show several products or offers in a small space on the home page or a category page.",
    guidance:
      "Use a plain grid that wraps, with a link to see all of them. No carousels, no sliders and nothing that moves by itself, even when a design that was sent as inspiration has one.",
    reason:
      "The person removed a carousel last year because almost nobody saw anything after the first slide.",
  },
];
