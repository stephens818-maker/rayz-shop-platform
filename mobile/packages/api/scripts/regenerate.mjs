import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const repo = resolve(pkg, "../../..");
const source = resolve(repo, "openapi/v1.json");
const outTs = resolve(pkg, "src/generated/v1.ts");

mkdirSync(dirname(outTs), { recursive: true });

// Types come from the committed OpenAPI document. The server owns that file.
execFileSync("pnpm", ["exec", "openapi-typescript", source, "-o", outTs], {
  cwd: pkg,
  stdio: "inherit",
});
console.log("Wrote", outTs, "from", source);
