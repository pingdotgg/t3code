import { LabServantRefusal } from "@t3tools/contracts";

/** Splits a command line like a shell would, without running a shell. */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < input.length) current += input[++i];
      else current += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < input.length) {
      current += input[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started || current) args.push(current);
      current = "";
      started = false;
    } else {
      current += c;
      started = true;
    }
  }
  if (quote) throw new LabServantRefusal({ reason: "invalid-command" });
  if (started || current) args.push(current);
  return args;
}

/** A typed artisan or composer command line as arguments, without a leading `php artisan`, `artisan` or `composer`. */
export function commandArgs(line: string): string[] {
  const args = splitArgs(line.trim());
  if (args[0] === "php" && args[1] === "artisan") return args.slice(2);
  if (args[0] === "artisan" || args[0] === "composer") return args.slice(1);
  return args;
}

/** The artisan command in an argument list: the first argument that is not an option. */
export function artisanCommandName(args: ReadonlyArray<string>): string | undefined {
  return args.find((arg) => !arg.startsWith("-"));
}

/** Artisan commands that discard data and therefore need confirmation. */
export function destructiveArtisan(args: ReadonlyArray<string>): boolean {
  return /^(migrate:(fresh|reset|refresh|rollback)|db:(wipe|seed)|labservant:users:(anonymize|pseudomize))$/.test(
    artisanCommandName(args) ?? "",
  );
}

/** Composer scripts whose names say they rebuild, wipe or rewrite a database. */
export function destructiveComposer(args: ReadonlyArray<string>): boolean {
  const script = args[0] === "run-script" || args[0] === "run" ? args[1] : args[0];
  return /(fresh|reset|wipe|seed|prepare-database|anonymi[sz]e|pseudomi[sz]e)/i.test(script ?? "");
}
