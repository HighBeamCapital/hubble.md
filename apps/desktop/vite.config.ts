/// <reference types="vitest/config" />
import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import icons from "unplugin-icons/vite";
import { defineConfig } from "vite";
import { configDefaults } from "vitest/config";

const devPort = Number(process.env.PORT ?? 1420);

// https://vite.dev/config/
export default defineConfig(async () => ({
	plugins: [
		react(),
		icons({
			compiler: "jsx",
			jsx: "react",
		}),
		tailwindcss(),
	],
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
			// Desktop Vitest can run before workspace packages have built dist files.
			"@hubble.md/editor": fileURLToPath(
				new URL("../../packages/editor/src/index.ts", import.meta.url),
			),
		},
	},
	clearScreen: false,
	server: {
		port: devPort,
		strictPort: false,
	},
	test: {
		// The Quick Look renderer tests are a standalone node:test-style
		// suite with their own runner (macos/renderer/package.json); the
		// desktop test script runs them with node after vitest. Collecting
		// them here would fail with "No test suite found". The renderer's
		// markdown-it versions are declared both in this package's
		// devDependencies (so a root install resolves them here) and in
		// macos/renderer/package.json (for its standalone install); keep
		// the two in sync.
		exclude: [...configDefaults.exclude, "macos/renderer/**"],
	},
}));
