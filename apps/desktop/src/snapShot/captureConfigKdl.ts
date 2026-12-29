import * as Schema from "effect/Schema";

const decodeString = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

const HORIZONTAL_WHITESPACE_RE = /[\t \r\uFEFF\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/y;
const LINE_CONTINUATION_RE = /\\[\t \r\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]*\n/y;
const RAW_STRING_PREFIX_RE = /r(#{0,32})"/y;
const BARE_TOKEN_RE = /(?:[^\s{};="()/]|\/(?![/*-]))+/y;

type Token = { value: string; start: number; end: number; quoted: boolean };
export type KdlNode = {
  name: string;
  header: Token[];
  children: KdlNode[];
  start: number;
  end: number;
  close: number | undefined;
  kept?: string;
};

export function readKdlNodes(source: string): KdlNode[] {
  const tokens: Token[] = [];
  const comments: Token[] = [];
  let offset = 0;
  const length = source.length;
  const invalid = () =>
    new Error("Couldn't read this Niri config. Use Advanced to configure it manually.");
  while (offset < length) {
    const start = offset;
    const ch = source.charCodeAt(offset);
    if (ch === 32 || ch === 9 || ch === 13) {
      offset++;
      while (offset < length) {
        const next = source.charCodeAt(offset);
        if (next === 32 || next === 9 || next === 13) offset++;
        else break;
      }
      continue;
    }
    if (ch >= 128) {
      HORIZONTAL_WHITESPACE_RE.lastIndex = offset;
      if (HORIZONTAL_WHITESPACE_RE.test(source)) {
        offset = HORIZONTAL_WHITESPACE_RE.lastIndex;
        continue;
      }
    }
    if (ch === 47) {
      const next = source.charCodeAt(offset + 1);
      if (next === 47) {
        const end = source.indexOf("\n", offset);
        offset = end < 0 ? length : end;
        continue;
      }
      if (next === 42) {
        offset += 2;
        let depth = 1;
        while (depth && offset < length) {
          const code = source.charCodeAt(offset);
          if (code === 47 && source.charCodeAt(offset + 1) === 42) {
            depth++;
            offset += 2;
          } else if (code === 42 && source.charCodeAt(offset + 1) === 47) {
            depth--;
            offset += 2;
          } else offset++;
        }
        if (depth) throw invalid();
        comments.push({ value: source.slice(start, offset), start, end: offset, quoted: false });
        continue;
      }
      if (next === 45) {
        offset += 2;
        tokens.push({ value: "/-", start, end: offset, quoted: false });
        continue;
      }
    }
    if (ch === 92) {
      LINE_CONTINUATION_RE.lastIndex = offset;
      if (LINE_CONTINUATION_RE.test(source)) {
        offset = LINE_CONTINUATION_RE.lastIndex;
        continue;
      }
    }
    if (ch === 114) {
      const next = source.charCodeAt(offset + 1);
      if (next === 34 || next === 35) {
        RAW_STRING_PREFIX_RE.lastIndex = offset;
        const raw = RAW_STRING_PREFIX_RE.exec(source);
        if (raw) {
          const contentStart = RAW_STRING_PREFIX_RE.lastIndex;
          const terminator = `"${raw[1]}`;
          const end = source.indexOf(terminator, contentStart);
          if (end < 0) throw invalid();
          offset = end + terminator.length;
          tokens.push({
            value: source.slice(contentStart, end),
            start,
            end: offset,
            quoted: true,
          });
          continue;
        }
      }
    }
    if (ch === 34) {
      offset++;
      while (offset < length) {
        const code = source.charCodeAt(offset);
        if (code === 34) break;
        if (code === 92) offset++;
        offset++;
      }
      if (offset >= length) throw invalid();
      offset++;
      // KDL's unicode escapes differ from JSON; names needing those stay on the manual path.
      let value: string;
      try {
        value = decodeString(source.slice(start, offset));
      } catch {
        throw invalid();
      }
      tokens.push({ value, start, end: offset, quoted: true });
      continue;
    }
    if (ch === 123 || ch === 125 || ch === 59 || ch === 10 || ch === 61 || ch === 40 || ch === 41) {
      offset++;
      tokens.push({ value: source[start]!, start, end: offset, quoted: false });
      continue;
    }
    BARE_TOKEN_RE.lastIndex = offset;
    if (!BARE_TOKEN_RE.test(source)) throw invalid();
    offset = BARE_TOKEN_RE.lastIndex;
    tokens.push({ value: source.slice(start, offset), start, end: offset, quoted: false });
  }
  let cursor = 0;
  let seenComments = 0;
  const is = (token: Token | undefined, value: string) =>
    token && !token.quoted && token.value === value;
  const isStop = (token: Token) =>
    ["{", "}", ";", "\n", "=", "(", ")", "/-"].some((stop) => is(token, stop));
  const skipNewlines = () => {
    while (is(tokens[cursor], "\n")) cursor++;
  };
  const skipValue = () => {
    if (is(tokens[cursor], "(")) while (cursor < tokens.length && !is(tokens[cursor++], ")"));
    const value = tokens[cursor++];
    if (!value || isStop(value)) throw invalid();
  };
  const readChildren = () => {
    const children = nodes(true);
    const close = tokens[cursor++];
    if (!is(close, "}")) throw invalid();
    return { children, close: close! };
  };
  const nodes = (nested: boolean): KdlNode[] => {
    const result: KdlNode[] = [];
    while (cursor < tokens.length) {
      if (is(tokens[cursor], "\n") || is(tokens[cursor], ";")) {
        cursor++;
        continue;
      }
      if (is(tokens[cursor], "}")) {
        if (!nested) throw invalid();
        return result;
      }
      const disabled = is(tokens[cursor], "/-");
      if (disabled) {
        cursor++;
        skipNewlines();
      }
      const name = tokens[cursor++];
      if (!name || isStop(name)) throw invalid();
      const node: KdlNode = {
        name: name.value,
        header: [name],
        children: [],
        start: name.start,
        end: name.end,
        close: undefined,
      };
      let sawChildren = false;
      while (
        cursor < tokens.length &&
        !is(tokens[cursor], "\n") &&
        !is(tokens[cursor], ";") &&
        !is(tokens[cursor], "}")
      ) {
        const token = tokens[cursor++]!;
        if (is(token, "/-")) {
          skipNewlines();
          if (is(tokens[cursor], "{")) {
            cursor++;
            node.end = readChildren().close.end;
            sawChildren = true;
            continue;
          }
          if (sawChildren) throw invalid();
          skipValue();
          if (is(tokens[cursor], "=")) {
            cursor++;
            skipValue();
          }
          node.end = tokens[cursor - 1]!.end;
          continue;
        }
        if (is(token, "{")) {
          if (node.close !== undefined) throw invalid();
          const { children, close } = readChildren();
          node.children = children;
          node.close = close.start;
          node.end = close.end;
          sawChildren = true;
          continue;
        }
        if (sawChildren) throw invalid();
        node.header.push(token);
        node.end = token.end;
      }
      const terminator = tokens[cursor];
      if (terminator?.value === ";" && !terminator.quoted) {
        const gap: string[] = [];
        while (seenComments < comments.length && comments[seenComments]!.end <= terminator.start) {
          const comment = comments[seenComments++]!;
          if (comment.start >= node.end) gap.push(comment.value);
        }
        node.kept = gap.join(" ");
        node.end = terminator.end;
      }
      if (!disabled) result.push(node);
    }
    if (nested) throw invalid();
    return result;
  };
  return nodes(false);
}
