// Metro's Babel step with the fork's wording applied to our own sources first, as the Vite plugin does for the other
// builds (fork/rebrand.ts). Lines keep their numbers: no rule adds or removes one.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const mobile = path.resolve(__dirname, "../../apps/mobile");
const upstream = require(
  require.resolve("@expo/metro-config/babel-transformer", {
    paths: [mobile, path.dirname(require.resolve("expo/package.json", { paths: [mobile] }))],
  }),
);
const { isRebranded } = require("../rebrand.ts");
const { phoneWords } = require("./words.cjs");

const wording = crypto
  .createHash("sha256")
  .update(
    ["rebrand.ts", "ids.ts", "mobile/words.cjs", "mobile/transformer.cjs"]
      .map((file) => fs.readFileSync(path.join(__dirname, "..", file)))
      .join("\n"),
  )
  .digest("hex");

module.exports = {
  ...upstream,
  getCacheKey: (...args) => `${upstream.getCacheKey?.(...args) ?? ""}:${wording}`,
  transform(props) {
    const file = path.resolve(props.options?.projectRoot ?? mobile, props.filename);
    return upstream.transform({
      ...props,
      src: isRebranded(file) ? phoneWords(props.src, file) : props.src,
    });
  },
};
