import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { collectRelativeFiles } from "./file-tree.mjs";

const outputDirectory = new URL("../dist/", import.meta.url);
const serviceWorkerUrl = new URL("sw.js", outputDirectory);
const cacheVersionPlaceholder = "__DA40_BUILD_ID__";
const precachePlaceholder = "/* __DA40_PRECACHE_URLS__ */ []";
const hashesPlaceholder = "/* __DA40_PRECACHE_HASHES__ */ {}";

const serviceWorkerTemplate = await readFile(serviceWorkerUrl, "utf8");
if (!serviceWorkerTemplate.includes(cacheVersionPlaceholder) ||
    !serviceWorkerTemplate.includes(precachePlaceholder) ||
    !serviceWorkerTemplate.includes(hashesPlaceholder)) {
  throw new Error("Service worker build placeholders are missing.");
}

const relativePaths = (await collectRelativeFiles(outputDirectory))
  .filter(relativePath => relativePath !== "sw.js")
  .sort();
const buildHash = createHash("sha256").update(serviceWorkerTemplate);
for (const relativePath of relativePaths) {
  buildHash.update("\0").update(relativePath).update("\0");
  buildHash.update(await readFile(new URL(relativePath, outputDirectory)));
}

const buildId = buildHash.digest("hex").slice(0, 16);
// Hash the unstamped documents above so the release ID has no circular dependency.
for (const page of ["da40.html", "da62.html"]) {
  const url = new URL(page, outputDirectory);
  const html = await readFile(url, "utf8");
  if (!html.includes(cacheVersionPlaceholder)) {
    throw new Error(`${page} is missing its build placeholder.`);
  }
  await writeFile(url, html.replaceAll(cacheVersionPlaceholder, buildId));
}
const precacheUrls = relativePaths.map(relativePath => `./${relativePath}`);
const precacheHashes = {};
for (const relativePath of relativePaths) {
  precacheHashes[`./${relativePath}`] = createHash("sha256")
    .update(await readFile(new URL(relativePath, outputDirectory))).digest("hex");
}
const serviceWorker = serviceWorkerTemplate
  .replaceAll(cacheVersionPlaceholder, buildId)
  .replace(precachePlaceholder, JSON.stringify(precacheUrls, null, 2))
  .replace(hashesPlaceholder, JSON.stringify(precacheHashes, null, 2));

await writeFile(serviceWorkerUrl, serviceWorker);
console.log(`Generated offline cache ${buildId} with ${precacheUrls.length} files.`);
