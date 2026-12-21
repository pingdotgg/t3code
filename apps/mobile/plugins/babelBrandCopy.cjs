"use strict";

// Renames upstream's product name in first-party copy (see `brandText`) so the phone app says
// The Hub without editing upstream's strings. It runs on `Program` exit, after GT's plugins hash
// each message from the text as written, so catalog keys still match.

const SKIPPED_FILE =
  /[\\/](?:node_modules|\.repos|\.generated)[\\/]|\.(?:test|spec)\.[cm]?[jt]sx?$/;

let brandText;

function brand(text) {
  brandText ??= require("../../../packages/shared/src/installIdentity.ts").brandText;
  return brandText(text);
}

module.exports = function babelBrandCopy() {
  return {
    name: "t3code:brand-copy",
    visitor: {
      Program: {
        exit(program, state) {
          const filename = state.filename;
          if (!filename || SKIPPED_FILE.test(filename)) return;
          program.traverse({
            StringLiteral({ node }) {
              node.value = brand(node.value);
            },
            JSXText({ node }) {
              node.value = brand(node.value);
            },
            TemplateElement({ node }) {
              node.value.raw = brand(node.value.raw);
              if (node.value.cooked != null) node.value.cooked = brand(node.value.cooked);
            },
          });
        },
      },
    },
  };
};
