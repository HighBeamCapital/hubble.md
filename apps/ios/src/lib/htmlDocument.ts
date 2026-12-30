// Matches desktop's IframeView.
const MIN_FRAME_HEIGHT = 80;
const MAX_FRAME_HEIGHT = 4000;
const FRAME_PADDING = 2;

/**
 * The height a `hubble:html-app-height` message asks for, or null unless it
 * carries this frame's token and was posted by this frame's window.
 */
export function frameHeightFromMessage(
	event: { data: unknown; source: unknown },
	frame: { token: string; window: unknown },
): number | null {
	if (!frame.window || event.source !== frame.window) return null;
	const data = event.data as {
		type?: unknown;
		height?: unknown;
		token?: unknown;
	} | null;
	if (data?.token !== frame.token) return null;
	if (data.type !== "hubble:html-app-height") return null;
	const height = Number(data.height);
	if (!Number.isFinite(height)) return null;
	return Math.max(
		MIN_FRAME_HEIGHT,
		Math.min(MAX_FRAME_HEIGHT, Math.ceil(height) + FRAME_PADDING),
	);
}
