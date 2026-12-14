// Replaces the product name in the mobile app's compiled strings for J4 Code releases. It runs on
// Program exit, after GT's precomputeMessages has hashed every message from its English text, so
// translation lookups still find their catalog entries.
const OLD_NAME = "T3 Code";
const NEW_NAME = "J4 Code";

module.exports = function rebrandProductName() {
  const swap = (value) => (value.includes(OLD_NAME) ? value.replaceAll(OLD_NAME, NEW_NAME) : value);
  return {
    name: "j4-rebrand-product-name",
    visitor: {
      Program: {
        exit(program) {
          program.traverse({
            StringLiteral(path) {
              const next = swap(path.node.value);
              if (next !== path.node.value) {
                path.node.value = next;
                delete path.node.extra;
              }
            },
            TemplateElement(path) {
              const { raw, cooked } = path.node.value;
              if (raw.includes(OLD_NAME)) {
                path.node.value = {
                  raw: swap(raw),
                  cooked: cooked == null ? cooked : swap(cooked),
                };
              }
            },
            JSXText(path) {
              const next = swap(path.node.value);
              if (next !== path.node.value) {
                path.node.value = next;
                delete path.node.extra;
              }
            },
          });
        },
      },
    },
  };
};
