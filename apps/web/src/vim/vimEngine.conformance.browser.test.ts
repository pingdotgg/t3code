import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { splitBlock } from "@tiptap/pm/commands";
import { expect, it } from "vite-plus/test";
import "~/index.css";

import { createComposerVimController } from "../composer-vim-controller";
import {
  blocksComposerVimTextInput,
  ComposerVimExtension,
  type ComposerVimHooks,
} from "../composer-vim";
import { enterVimNormalMode, Vim, VimHost } from "./vimEngine";

// The engine's own suite, run against the composer's vim buffer. Each name below is a case the
// composer does not support or handles on purpose like the composer rather than like vim.
const KNOWN_DIFFERENCES = new Set<string>([
  // Visual block mode.
  "vim_c_visual_block",
  "vim_c_visual_block_replay",
  "vim_I_visual_block_replay",
  "vim_visual_block_backwards",
  "vim_d_visual_block",
  "vim_D_visual_block",
  "vim_s_visual_block",
  "vim_g?",
  "vim_visual_block_~",
  "vim_._swapCase_visualBlock",
  "vim_._delete_visualBlock",
  "vim_><visualblock",
  "vim_Yy_blockwise",
  "vim_A_visual_block",
  "vim_I_visual_block",
  "vim_r_visual_block",
  "vim_R_visual",
  "vim_visual_block_move_to_eol",
  "vim_visual_block_different_line_lengths",
  "vim_visual_block_truncate_on_short_line",
  "vim_visual_block_corners",
  "vim_visual_block_mode_switch",
  "vim_visual_block_crossing_short_line",
  "vim_visual_block_curPos_on_exit",
  "vim_reselect_visual_block",
  "vim_o_visual_block",
  "vim_changeCase_visual_block",
  "vim_blockwise_paste",
  "vim_blockwise_paste_long/short_line",
  "vim_blockwise_paste_cut_paste",
  "vim_blockwise_paste_from_register",
  "vim_blockwise_paste_last_line",
  "vim_yank_visual_block",
  "vim_ex_imap",
  "vim_langmap_visual_block",
  "vim_langmap_visual_block_no_ctrl_remap",
  // Folding, syntax tokens, and HTML tags.
  "vim_j_with_folding",
  "vim_k_with_folding",
  "vim_%_seek_skip",
  "vim_%_skip_string",
  "vim_%_skip_comment",
  "vim_gcc",
  "vim_=",
  "vim_dat_open_tag",
  "vim_dat_inside_tag",
  "vim_dat_close_tag",
  "vim_dit_open_tag",
  "vim_dit_inside_tag",
  "vim_dit_close_tag",
  'vim_ci" for two strings',
  "vim_ex_set_filetype",
  "vim_ex_set_filetype_null",
  // Window scrolling and screen lines, which the composer's height decides.
  "vim_gj_gk",
  "vim_g0_g$",
  "vim_page_motions",
  "vim_HML",
  "vim_zb_to_bottom",
  "vim_zt_to_top",
  "vim_zb<zz",
  "vim_zz<zt",
  "vim_scrollMotion",
  "vim_gq_and_gw",
  "vim_rendered_cursor_position_cm6",
  // Insert mode Ctrl keys and editing keys, which stay with the app and the browser.
  "vim_insert_ctrl_o",
  "vim_insert_ctrl_u",
  "vim_insert_ctrl_w",
  "vim_i_repeat_delete",
  "vim_insert",
  "vim_i_backspace",
  "vim_i_overwrite_backspace",
  "vim_i_forward_delete",
  "vim_._insert",
  "vim_._insert_o_indent",
  "vim_._delete",
  "vim_._delete_repeat",
  "vim_i_indent_right",
  "vim_i_indent_left",
  "vim_<C-c>copy",
  "vim_<C-r>_insert_mode",
  // Tab indentation and smart indent.
  "vim_]p_with_tab_indents",
  "vim_]p_with_spaces_translated_to_tabs",
  // Confirmed substitution prompts.
  "vim_ex_global_confirm",
  "vim_ex_substitute_confirm_accept",
  "vim_ex_substitute_confirm_random_keys",
  "vim_ex_substitute_confirm_some",
  "vim_ex_substitute_confirm_all",
  "vim_ex_substitute_confirm_accept_then_all",
  "vim_ex_substitute_confirm_quit",
  "vim_ex_substitute_confirm_last",
  "vim_ex_substitute_confirm_oneline",
  "vim_ex_substitute_confirm_range_accept",
  "vim_ex_substitute_confirm_range_some",
  "vim_ex_substitute_confirm_range_all",
  "vim_ex_substitute_confirm_range_last",
  // macOS keyboard input.
  "vim_option_key_on_mac",
  // Mapped keys the composer keeps for itself (Escape in normal mode, Ctrl+Enter).
  "vim_ex_api_test",
  "vim_map <Esc> in normal mode",
  // Context-limited mapclear.
  "vim_mapclear",
]);

// Cases whose own assertions run unawaited and would fail after the suite returns.
const NOT_RUN = new Set(["vim_on_mode_change"]);

const HOOKS: ComposerVimHooks = {
  dismiss: () => false,
  send: () => {},
  history: () => false,
  isAppShortcut: () => false,
  indentList: () => false,
};

function paragraphs(value: string) {
  return {
    type: "doc",
    content: value.split("\n").map((line) => ({
      type: "paragraph",
      ...(line ? { content: [{ type: "text", text: line }] } : {}),
    })),
  };
}

function createEditor(place: HTMLElement, options: { value?: string }) {
  const element = document.createElement("div");
  place.append(element);
  let controller: ReturnType<typeof createComposerVimController> | null = null;
  const editor = new Editor({
    element,
    extensions: [StarterKit.configure({ undoRedo: { newGroupDelay: 0 } }), ComposerVimExtension],
    content: paragraphs(options.value ?? ""),
    editorProps: {
      handleKeyDown: (_view, event) => {
        if (!controller?.handleKeyDown(event, HOOKS)) return false;
        event.preventDefault();
        return true;
      },
      handleTextInput: (view) => blocksComposerVimTextInput(view.state),
    },
  });
  const panel = document.createElement("div");
  element.append(panel);
  controller = createComposerVimController(editor, {
    panel,
    richText: false,
    parseMarkdown: () => [],
    vimrc: "",
  });
  const { host } = controller;
  // The suite types text by calling this on the focused element.
  Object.assign(editor.view.dom, {
    _handleInputEventForTest(text: string) {
      const { view } = editor;
      if (blocksComposerVimTextInput(view.state)) return;
      if (text === "\n") {
        splitBlock(view.state, view.dispatch);
        return;
      }
      view.dispatch(view.state.tr.insertText(text));
    },
  });
  enterVimNormalMode(host);
  host.setCursor(0, 0);
  return host;
}

type SuiteCase = { name: string; run: () => Promise<void>; expectedFail: boolean };

it("passes the vim engine's own suite", async () => {
  const { vimTests } = await import("@replit/codemirror-vim-core/test/vim_test.js");
  const place = document.createElement("div");
  place.id = "testground";
  document.body.append(place);
  const CodeMirror = Object.assign(
    (target: HTMLElement, options: { value?: string }) => createEditor(target, options),
    VimHost,
    { Vim, Pos: VimHost.Pos, isMac: VimHost.isMac, version: "composer" },
  );
  const cases: SuiteCase[] = [];
  vimTests(CodeMirror, (name, run, expectedFail) => {
    cases.push({ name, run, expectedFail: expectedFail === true });
  });
  const failures: string[] = [];
  for (const test of cases) {
    if (test.expectedFail || NOT_RUN.has(test.name)) continue;
    try {
      await test.run();
    } catch {
      failures.push(test.name);
    }
    place.replaceChildren();
  }
  place.remove();
  const unexpected = failures.filter((name) => !KNOWN_DIFFERENCES.has(name));
  const fixed = [...KNOWN_DIFFERENCES].filter((name) => !failures.includes(name));
  expect({ total: cases.length, unexpected, fixed }).toEqual({
    total: cases.length,
    unexpected: [],
    fixed: [],
  });
});
