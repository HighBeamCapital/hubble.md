import { useEffect, useState } from "react";
import { BottomSheet, SheetButton } from "./FolderBrowser";

export type Removal = { path: string; answer: (confirmed: boolean) => void };

// The sheet can appear under a finger that is tapping inside an artifact.
const ARM_MS = 600;

/**
 * Asks before an artifact deletes a note. `window.confirm` can't do this here:
 * the dialog plugin replaces it with one that returns a promise, which desktop's
 * `!window.confirm()` would read as a yes.
 */
export function RemoveConfirm({ path, answer }: Removal) {
	const [armed, setArmed] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setArmed(true), ARM_MS);
		return () => clearTimeout(timer);
	}, []);

	return (
		<BottomSheet onDismiss={() => answer(false)}>
			<div className="flex flex-col gap-3 px-4" role="alertdialog">
				<p className="break-words text-center text-sm">
					This page wants to delete <strong>{path}</strong>. Unsaved edits to it
					are lost.
				</p>
				<SheetButton destructive onClick={() => armed && answer(true)}>
					<span className={armed ? "" : "opacity-40"}>Delete</span>
				</SheetButton>
			</div>
		</BottomSheet>
	);
}
