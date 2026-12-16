import { extractDocumentText } from "./documentTextWorker.ts";

try {
  process.stdout.write(await extractDocumentText(process.argv[2]!, process.argv[3]!));
} catch (error) {
  if (error instanceof Error && "code" in error && /^E[A-Z0-9]+$/.test(String(error.code))) {
    throw error;
  }
  process.exitCode = 2;
}
