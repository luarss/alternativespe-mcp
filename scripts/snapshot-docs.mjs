import { writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const DOCS_URL = process.env.DOCS_URL ?? "https://docs.altdmp.io/";
const OUTPUT_PATH = process.argv[2] ?? "docs-snapshot/altdmp-docs.md";

const TAG_PATTERN = /<\/?[a-zA-Z!][^\s>/]*(?:\s+(?:"[^"]*"|'[^']*'|[^'">\s])+)*\s*\/?>/g;
const DROPPED_ELEMENTS = ["script", "style", "svg", "template", "noscript", "head"];
const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  rarr: "\u2192",
  larr: "\u2190",
  times: "\u00D7",
};

async function fetchDocs(url) {
  const response = await fetch(url, { headers: { "User-Agent": "alternativespe-mcp-docs-drift" } });
  if (!response.ok) {
    throw new Error(`Fetching ${url} failed with HTTP ${response.status}`);
  }
  return response.text();
}

function extractContent(html) {
  const firstHeading = html.search(/<h1[\s>]/i);
  if (firstHeading === -1) {
    throw new Error("No <h1> found in docs page; the page layout may have changed");
  }
  let content = html.slice(firstHeading);
  for (const element of DROPPED_ELEMENTS) {
    content = content.replace(new RegExp(`<${element}[\\s>][\\s\\S]*?</${element}>`, "gi"), "");
  }
  return content;
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const codePoint = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return String.fromCodePoint(codePoint);
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function tagToMarkdown(tag) {
  const match = /^<(\/?)([a-zA-Z0-9]+)/.exec(tag);
  if (!match) {
    return "";
  }
  const [, closing, rawName] = match;
  const name = rawName.toLowerCase();
  const headingLevel = /^h([1-6])$/.exec(name);
  if (headingLevel) {
    return closing ? "\n\n" : `\n\n${"#".repeat(Number(headingLevel[1]))} `;
  }
  if (name === "tr") {
    return closing ? " |\n" : "\n|";
  }
  if (name === "td" || name === "th") {
    return closing ? "" : " | ";
  }
  if (name === "li") {
    return closing ? "\n" : "\n- ";
  }
  if (name === "pre") {
    return "\n```\n";
  }
  if (name === "code") {
    return "`";
  }
  if (["p", "div", "br", "hr", "blockquote", "table", "ul", "ol", "section", "article"].includes(name)) {
    return "\n";
  }
  return "";
}

function normalizeWhitespace(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\| \| /g, "| ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\|\n\n\|/g, "|\n|")
    .trim()
    .concat("\n");
}

function codeBlockToMarkdown(block) {
  const code = decodeEntities(block.replace(TAG_PATTERN, "")).trim();
  return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
}

function proseToMarkdown(html) {
  return decodeEntities(html.replace(TAG_PATTERN, tagToMarkdown));
}

function htmlToMarkdown(html) {
  const parts = html.split(/(<pre[\s>][\s\S]*?<\/pre>)/gi);
  const converted = parts.map((part, index) => (index % 2 === 1 ? codeBlockToMarkdown(part) : proseToMarkdown(part)));
  return normalizeWhitespace(converted.join(""));
}

const html = await fetchDocs(DOCS_URL);
const markdown = htmlToMarkdown(extractContent(html));
await mkdir(dirname(OUTPUT_PATH), { recursive: true });
await writeFile(OUTPUT_PATH, markdown);
console.log(`Wrote ${markdown.length} characters from ${DOCS_URL} to ${OUTPUT_PATH}`);
