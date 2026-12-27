import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/persistence/auth-schema.ts", "./src/persistence/schema.ts"],
  out: "./migrations",
});
