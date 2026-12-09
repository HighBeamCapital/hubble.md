import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Bundle the browser entry into a single IIFE script the extension can ship
// as a resource and the Swift host can inline into the preview page.
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, "..", "HubbleQuickLook", "Resources");
const outfile = path.join(outDir, "renderer.js");

await mkdir(outDir, { recursive: true });
await build({
	entryPoints: [path.join(here, "main.js")],
	outfile,
	bundle: true,
	format: "iife",
	platform: "browser",
	target: ["safari15"],
	logLevel: "info",
});
console.log(`renderer bundled to ${outfile}`);
