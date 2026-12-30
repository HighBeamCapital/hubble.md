import Image from "@tiptap/extension-image";
import {
	type NodeViewProps,
	NodeViewWrapper,
	ReactNodeViewRenderer,
} from "@tiptap/react";
import { useEffect, useState } from "react";
import { imageMimeType, resolveImageSource } from "../lib/imageSrc";
import { tauriApi } from "../tauriApi";

type Options = { filePath: string; folderPath: string | null };

/**
 * Desktop's image node (same attributes, so documents round-trip the same way)
 * with an iOS view. iOS can't paste uploads, so the upload attributes are only
 * carried.
 */
export function createImageExtension(options: Options) {
	const hidden = { default: null, renderHTML: () => ({}) };
	return Image.extend({
		addAttributes() {
			return {
				...this.parent?.(),
				uploadId: hidden,
				uploadStatus: hidden,
				uploadFile: hidden,
				width: hidden,
				height: hidden,
			};
		},
		addNodeView() {
			return ReactNodeViewRenderer((props) => (
				<ImageNodeView {...props} {...options} />
			));
		},
	}).configure({
		inline: false,
		allowBase64: true,
	});
}

function ImageNodeView({
	node,
	selected,
	filePath,
	folderPath,
}: NodeViewProps & Options) {
	const src = String(node.attrs.src ?? "");
	// Resolved URLs stay in view state. Writing them to the node would save a
	// temporary blob: URL into the Markdown.
	const [url, setUrl] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		let blobUrl: string | null = null;
		const source = resolveImageSource({
			src,
			notePath: filePath,
			folderPath,
		});
		setUrl(source.kind === "direct" ? source.url : null);
		setFailed(source.kind === "unavailable");
		if (source.kind === "local") {
			tauriApi
				.readBinaryFile(source.path)
				.then((bytes) => {
					if (cancelled) return;
					blobUrl = URL.createObjectURL(
						new Blob([new Uint8Array(bytes)], {
							type: imageMimeType(source.path),
						}),
					);
					setUrl(blobUrl);
				})
				.catch(() => {
					if (!cancelled) setFailed(true);
				});
		}
		return () => {
			cancelled = true;
			if (blobUrl) URL.revokeObjectURL(blobUrl);
		};
	}, [src, filePath, folderPath]);

	return (
		<NodeViewWrapper as="div">
			<div className="pm-image-frame">
				{failed ? (
					<div className="pm-image-missing">Image unavailable</div>
				) : url ? (
					<img
						src={url}
						alt={node.attrs.alt || ""}
						title={node.attrs.title || ""}
						className={selected ? "outline-2 outline-blue-400" : ""}
						onError={() => setFailed(true)}
					/>
				) : null}
			</div>
		</NodeViewWrapper>
	);
}
