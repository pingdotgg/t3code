declare module "@replit/codemirror-vim-core/test/vim_test.js" {
  /** Registers the engine's own cases, given a CodeMirror 5 style constructor. */
  export function vimTests(
    codeMirror: unknown,
    test: (name: string, run: () => Promise<void>, expectedFail?: boolean) => void,
  ): void;
}
