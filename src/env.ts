import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/** Repo root, resolved from this file's location so nothing depends on cwd
 * (MCP clients may spawn the server from anywhere). */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Minimal .env loader — no dependency, no surprises. Reads KEY=VALUE lines from
 * the repo-root .env (if present); quoted values keep everything inside the
 * quotes, unquoted values drop any trailing ` # comment`. Never overrides
 * variables already set in the environment.
 */
export function loadEnv(): void {
  const path = join(REPO_ROOT, ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : null;
    if (quote) {
      const end = value.indexOf(quote, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      // `KEY=8   # every Nth session` must parse as "8", not "8   # every…".
      value = value.replace(/\s+#.*$/, "").trim();
    }
    if (key && !(key in process.env)) process.env[key] = value;
  }
}
