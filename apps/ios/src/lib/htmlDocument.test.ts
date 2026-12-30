import { describe, expect, it } from "vitest";
import { frameHeightFromMessage, withLinkGuard } from "./htmlDocument";

const frameWindow = {};
const frame = { token: "t", window: frameWindow };
const message = (height: unknown, token = "t", source = frameWindow) => ({
	data: { type: "hubble:html-app-height", height, token },
	source,
});

describe("frameHeightFromMessage", () => {
	it("adds padding and clamps", () => {
		expect(frameHeightFromMessage(message(100.2), frame)).toBe(103);
		expect(frameHeightFromMessage(message(1), frame)).toBe(80);
		expect(frameHeightFromMessage(message(99999), frame)).toBe(4000);
	});

	it("ignores other tokens, windows, types and bad heights", () => {
		expect(frameHeightFromMessage(message(100, "x"), frame)).toBeNull();
		expect(frameHeightFromMessage(message(100, "t", {}), frame)).toBeNull();
		expect(frameHeightFromMessage(message("tall"), frame)).toBeNull();
		expect(
			frameHeightFromMessage({ data: null, source: frameWindow }, frame),
		).toBeNull();
	});
});

describe("withLinkGuard", () => {
	it("keeps the document and appends a script that parses", () => {
		const html = withLinkGuard("<p>Hi</p>");
		expect(html.startsWith("<p>Hi</p>")).toBe(true);
		const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
		expect(() => new Function(script)).not.toThrow();
	});
});
