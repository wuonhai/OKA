// NSH 0.12 emits an English document language even for a Chinese app.
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, brotliCompressSync } from "node:zlib";

const arg = process.argv[2];
let indexPath;
if (arg) {
  const resolved = resolve(process.cwd(), arg);
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (st?.isDirectory()) {
    indexPath = join(resolved, "index.html");
  } else {
    indexPath = resolved;
  }
} else {
  indexPath = fileURLToPath(new URL("../dist/web/oka/index.html", import.meta.url));
}

const raw = readFileSync(indexPath, "utf8");
const html = raw.includes('<html lang="en">')
  ? raw.replace('<html lang="en">', '<html lang="zh-CN">')
  : raw;

writeFileSync(indexPath, html, "utf8");
const dir = dirname(indexPath);
writeFileSync(join(dir, "index.html.br"), brotliCompressSync(html));
writeFileSync(join(dir, "index.html.gz"), gzipSync(html));
console.log("Localized:", indexPath);
