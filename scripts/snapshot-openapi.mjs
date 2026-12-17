import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const SCHEMA_PATH = process.argv[2] ?? "openapi/alternatives-partner-api.json";
const OUTPUT_PATH = process.argv[3] ?? "openapi-snapshot/fingerprints.txt";
const HTTP_METHODS = ["get", "post", "put", "patch", "delete"];

function sortKeys(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

function collectReferences(value, components, collected = {}) {
  if (!value || typeof value !== "object") {
    return collected;
  }
  if (typeof value.$ref === "string" && !(value.$ref in collected)) {
    const target = value.$ref
      .slice(2)
      .split("/")
      .reduce((node, key) => node?.[key], { components });
    collected[value.$ref] = target;
    collectReferences(target, components, collected);
  }
  Object.values(value).forEach((child) => collectReferences(child, components, collected));
  return collected;
}

function fingerprint(value, components) {
  const content = JSON.stringify(sortKeys({ value, references: collectReferences(value, components) }));
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function operationFingerprints(schema, path, method) {
  const pathItem = schema.paths[path];
  const { description, summary, parameters, requestBody, responses, ...other } = pathItem[method];
  const sections = {
    description: { description, summary },
    parameters: [...(pathItem.parameters ?? []), ...(parameters ?? [])],
    request: requestBody ?? null,
    responses,
    other,
  };
  return Object.entries(sections).map(
    ([section, value]) => `${method.toUpperCase()} ${path} ${section} ${fingerprint(value, schema.components)}`,
  );
}

const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
const lines = Object.keys(schema.paths).flatMap((path) =>
  HTTP_METHODS.filter((method) => schema.paths[path][method]).flatMap((method) =>
    operationFingerprints(schema, path, method),
  ),
);
lines.push(`schema info ${fingerprint(schema.info, schema.components)}`);
await mkdir(dirname(OUTPUT_PATH), { recursive: true });
await writeFile(OUTPUT_PATH, `${lines.sort().join("\n")}\n`);
console.log(`Wrote ${lines.length} fingerprints to ${OUTPUT_PATH}`);
