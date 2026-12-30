import { Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { useEffect, useState } from "react";
import { toAssetUrl } from "../lib/assetUrl";
import { resolveEmbedSource } from "../lib/embedSrc";
import type { FilesApiHandler } from "../lib/filesApi";
import { isInFolder } from "../lib/folder";
import { tauriApi } from "../tauriApi";
import { HtmlFrame } from "./HtmlFrame";

// Used until the artifact reports its height; taller content scrolls inside.
const DEFAULT_EMBED_HEIGHT = 360;

type Options = {
	filePath: string;
	folderPath: string | null;
	files: FilesApiHandler;
};

export function createEmbedExtension(options: Options) {
	return Node.create({
		name: "embed",
		group: "block",
		atom: true,
		selectable: true,
		draggable: true,

		addAttributes() {
			return {
				kind: { default: "iframe" },
				src: { default: "" },
			};
		},

		renderHTML({ node }) {
			return ["iframe", { src: String(node.attrs.src ?? "") }];
		},

		addNodeView() {
			return ReactNodeViewRenderer((props) => (
				<EmbedNodeView src={String(props.node.attrs.src ?? "")} {...options} />
			));
		},
	});
}

/**
 * Fails with a message the note can show, which a frame loading a URL can't
 * report. The read also downloads a file still in iCloud.
 */
async function checkEmbed(path: string, folderPath: string): Promise<void> {
	// The lexical check can't see symlinks. Resolving fails for a file iCloud
	// hasn't downloaded, which the coordinated read below then fetches.
	const real = await Promise.all([
		tauriApi.resolvePath(folderPath),
		tauriApi.resolvePath(path),
	]).catch(() => null);
	if (real && !isInFolder(real[1], real[0])) {
		throw new Error("Iframe embed src must stay inside the folder.");
	}
	await tauriApi.readFileText(path);
}

function EmbedNodeView({
	src,
	filePath,
	folderPath,
	files,
}: Options & { src: string }) {
	const [url, setUrl] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [height, setHeight] = useState(DEFAULT_EMBED_HEIGHT);

	useEffect(() => {
		let cancelled = false;
		setUrl(null);
		setError(null);
		setHeight(DEFAULT_EMBED_HEIGHT);
		const target = resolveEmbedSource({
			src,
			notePath: filePath,
			folderPath,
		});
		if ("error" in target) {
			setError(target.error);
		} else if (folderPath) {
			checkEmbed(target.path, folderPath)
				.then(() => {
					if (!cancelled) setUrl(toAssetUrl(target.path, target.suffix));
				})
				.catch((e) => {
					if (!cancelled) setError(e instanceof Error ? e.message : String(e));
				});
		}
		return () => {
			cancelled = true;
		};
	}, [src, filePath, folderPath]);

	return (
		<NodeViewWrapper className="hubble-embed">
			{error ? (
				<p className="hubble-embed-error">{error}</p>
			) : url !== null ? (
				<HtmlFrame
					className="hubble-iframe-embed"
					src={url}
					title={src}
					files={files}
					ownerPath={filePath}
					style={{ blockSize: `${height}px` }}
					onHeightChange={setHeight}
				/>
			) : null}
		</NodeViewWrapper>
	);
}
