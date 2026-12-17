import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

export function fileHeaderMimeType(bytes: Uint8Array): string | undefined {
  const imageMimeType = imageMimeTypeFromBytes(bytes);
  if (imageMimeType) return imageMimeType;
  const startsWith = (signature: readonly number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0x50, 0x4b, 0x03, 0x04]) || startsWith([0x50, 0x4b, 0x05, 0x06]))
    return "application/zip";
  const header = new TextDecoder().decode(bytes);
  if (header.startsWith("%PDF-")) return "application/pdf";
  if (header.startsWith("SQLite format 3\0")) return "application/vnd.sqlite3";
  // A CRLF checkout must not make the line-ending carriage return part of the interpreter name.
  const firstLine = header.split(/\r?\n/, 1)[0] ?? "";
  const shebang = /^#![ \t]*([^ \t]+)(.*)/s.exec(firstLine);
  if (!shebang) return undefined;
  const [, command = "", args = ""] = shebang;
  const executable = command.slice(command.lastIndexOf("/") + 1);
  let interpreter = executable;
  if (executable === "env") {
    // env runs its first operand; options (some with a separate value) and NAME=value come before it.
    // `-S`/`--split-string=` values hold more words, split at unquoted whitespace.
    const words = (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) =>
      word.replace(/["']/g, ""),
    );
    let index = 0;
    while (index < words.length) {
      const word = words[index]!;
      const splitString = /^(?:-S|--split-string=)(.+)$/.exec(word)?.[1];
      if (splitString) words[index] = splitString;
      else if (word.startsWith("-") || word.includes("="))
        index += /^(?:-[iv0]*[uaCP]|--argv0|--unset|--chdir)$/.test(word) ? 2 : 1;
      else break;
    }
    const program = words[index] ?? "";
    interpreter = program.slice(program.lastIndexOf("/") + 1);
  }
  if (/\bpython[\d.]*\b/.test(interpreter)) return "text/x-python";
  if (/\b(?:node|nodejs)\b/.test(interpreter) || /^(?:bun|deno)$/.test(interpreter))
    return "text/javascript";
  if (/\bruby\b/.test(interpreter)) return "text/x-ruby";
  if (/\b(?:sh|bash|zsh|fish)\b|^(?:ash|dash|ksh(?:88|93)?|mksh)$/.test(interpreter))
    return "text/x-shellscript";
  return undefined;
}
