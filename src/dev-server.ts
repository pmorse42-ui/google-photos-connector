import { existsSync, readFileSync } from "node:fs";
import { serve } from "@hono/node-server";

function loadDotEnv(): void {
  if (!existsSync(".env")) return;
  const text = readFileSync(".env", "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

const { default: app } = await import("./index.js");
const port = Number(process.env.PORT ?? 3000);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Google Photos connector listening on http://localhost:${info.port}`);
  console.log(`Connect Google Photos at http://localhost:${info.port}/auth/login`);
  console.log(`MCP endpoint: http://localhost:${info.port}/mcp`);
});
