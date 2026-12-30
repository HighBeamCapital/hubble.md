import type { Schema } from "@tiptap/pm/model";
import type { JSONContent } from "@tiptap/react";

/**
 * Returns why `doc` cannot be built with `schema`, for example a node type that
 * no registered extension provides. Tiptap swallows that failure and shows an
 * empty document, which would then be saved over the file.
 *
 * Deliberately not Tiptap's `enableContentCheck`: that also runs the strict
 * `node.check()`, which rejects documents that load without loss today, such as
 * bold inline code.
 */
export function docLoadError(schema: Schema, doc: JSONContent): Error | null {
	try {
		schema.nodeFromJSON(doc);
		return null;
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}
