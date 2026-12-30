import { useEffect, useRef, useState } from "react";
import { frameHeightFromMessage, withLinkGuard } from "../lib/htmlDocument";

type Props = {
	html: string;
	title: string;
	className: string;
	style?: React.CSSProperties;
	onHeightChange?: (height: number) => void;
};

/**
 * Runs an HTML artifact in a sandbox. Without `allow-same-origin` it gets an
 * opaque origin, so it can't reach the app's storage or Tauri commands.
 */
export function HtmlFrame({
	html,
	title,
	className,
	style,
	onHeightChange,
}: Props) {
	const frameRef = useRef<HTMLIFrameElement | null>(null);
	// Artifacts read this from `window.name` and echo it in their messages.
	const [token] = useState(() =>
		crypto.getRandomValues(new Uint32Array(4)).join("-"),
	);

	useEffect(() => {
		if (!onHeightChange) return;
		const onMessage = (event: MessageEvent) => {
			const height = frameHeightFromMessage(event, {
				token,
				window: frameRef.current?.contentWindow,
			});
			if (height !== null) onHeightChange(height);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onHeightChange, token]);

	return (
		<iframe
			ref={frameRef}
			className={className}
			name={token}
			title={title}
			sandbox="allow-scripts allow-forms"
			srcDoc={withLinkGuard(html)}
			style={style}
		/>
	);
}
