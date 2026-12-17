import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AltDmpClient } from "../dist/client.js";

const OUTPUT_PATH = process.argv[2] ?? "openapi/alternatives-partner-api.json";

async function keepPreviousVersion(nextContent) {
  const currentContent = await readFile(OUTPUT_PATH, "utf8").catch(() => null);
  if (currentContent !== null && currentContent !== nextContent) {
    await rename(OUTPUT_PATH, `${OUTPUT_PATH}.previous`);
  }
}

const client = new AltDmpClient({
  apiKey: process.env.ALTDMP_API_KEY,
  baseUrl: process.env.ALTDMP_BASE_URL,
});

const schema = await client.get("openapi.json");
if (!schema?.openapi || !schema.paths) {
  throw new Error("The response is not an OpenAPI schema");
}
await mkdir(dirname(OUTPUT_PATH), { recursive: true });
const content = `${JSON.stringify(schema, null, 2)}\n`;
await keepPreviousVersion(content);
await writeFile(OUTPUT_PATH, content);
console.log(`Wrote ${Object.keys(schema.paths).length} paths to ${OUTPUT_PATH}`);
