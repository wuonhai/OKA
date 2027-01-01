import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(scriptDir, "..");
const pdfjsRoot = path.join(webRoot, "node_modules", "pdfjs-dist");
const outRoot = path.join(webRoot, "public", "pdfjs");

const assetDirs = ["cmaps", "standard_fonts"];

if (!existsSync(pdfjsRoot)) {
  console.warn("[copy-pdfjs-assets] pdfjs-dist is not installed yet; skipping copy.");
  process.exit(0);
}

mkdirSync(outRoot, { recursive: true });

for (const dir of assetDirs) {
  const src = path.join(pdfjsRoot, dir);
  const dest = path.join(outRoot, dir);
  if (!existsSync(src)) {
    throw new Error(`[copy-pdfjs-assets] Missing required pdfjs-dist directory: ${src}`);
  }
  cpSync(src, dest, { recursive: true, force: true });
}

console.log(`[copy-pdfjs-assets] Copied ${assetDirs.join(", ")} -> public/pdfjs/`);
