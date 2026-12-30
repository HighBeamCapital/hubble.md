import { wikiDisplayNameForTarget } from "@hubble.md/editor";
import {
	Button,
	classifyHref,
	EditorView,
	Input,
	MarkdownSourceEditor,
	type WikiTarget,
} from "@hubble.md/ui";
import { useStoreValue } from "@simplestack/store/react";
import { keymatch } from "keymatch";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import MingcutePencilLine from "~icons/mingcute/pencil-line";
import { HtmlAppEmptyState } from "./components/HtmlAppEmptyState";
import { SettingsDialog, SettingsSection } from "./components/SettingsDialog";
import { Sidebar } from "./components/Sidebar";
import { TabBar } from "./components/TabBar";
import { TerminalPanel } from "./components/TerminalPanel";
import { Toolbar } from "./components/Toolbar";
import {
	SidebarUpdateCallout,
	UpdatesSection,
} from "./components/UpdatesSection";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { desktopApi } from "./desktopApi";
import type { DesktopUpdateState } from "./desktopApi/types";
import { createEmbedExtension } from "./editor/EmbedExtension";
import { handleImageDrop, handleImagePaste } from "./editor/handleImagePaste";
import { IframeView, toAssetUrl } from "./editor/IframeView";
import { createImageExtension } from "./editor/ImageExtension";
import { createHtmlFile, createMarkdownFile } from "./fileActions";
import { copyText } from "./lib/clipboard";
import {
	dirname,
	hasHtmlExtension,
	hasMarkdownExtension,
	relativeWorkspacePath,
} from "./lib/filePath";
import { resolveRelativeLinkPath } from "./lib/relativeLinkPath";
import { resolveWikiPath } from "./lib/wikiPath";
import { SIDEBAR_NAV_SELECTOR } from "./selectors";
import {
	createWorkspaceWithSidebar,
	forceKeepLocalEdits,
	getPendingRenameTarget,
	handleExternalFileChange,
	loadPath,
	openWorkspace,
	openWorkspaceWithSidebar,
	refreshFiles,
	refreshFilesDebounced,
	reloadFromDiskConflict,
	requestChatAboutNote,
	savePathContent,
	setChatCommand,
	setSidebarOpen,
	setViewerMode,
	setWorkspaceSwitcherOpen,
	toggleTerminal,
	updateEditorContent,
} from "./store/actions";
import {
	chatCommandStore,
	sidebarOpenStore,
	uiStore,
	type ViewMode,
	viewerStore,
	workspacePathStore,
	workspaceStore,
} from "./store/state";
import {
	getInitialFilePath,
	openTab,
	openUntitledTab,
	renameTab,
	setInitialFilePath,
	useActiveTab,
	useTabs,
} from "./store/tabs";

// Terminal is desktop-only; iOS uses Tauri and lacks terminal support
const isDesktop = !("__TAURI__" in window);

// Focus sidebar nav - used by keyboard shortcuts
function focusSidebarNav() {
	document.querySelector<HTMLElement>(SIDEBAR_NAV_SELECTOR)?.focus();
}

// Forces editor refresh when underlying TipTap extensions change
const HMR_REV = (() => {
	if (!import.meta.hot) return 0;
	const hotData = import.meta.hot.data as { __editorRev?: number };
	hotData.__editorRev = (hotData.__editorRev ?? 0) + 1;
	return hotData.__editorRev;
})();

function filenameFromMarkdown(content: string): string | null {
	const match = content.match(/^#\s+(.+)$/m);
	if (!match) return null;
	return match[1]
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 80);
}

async function copyFilePath(path: string | null) {
	if (!path) return;
	await copyText(path, "File path");
}

async function revealPath(path: string | null) {
	if (!path) return;

	try {
		await desktopApi.revealFile(path);
	} catch {
		toast.error("Failed to reveal file");
	}
}

function useIsFullScreen() {
	const [isFullScreen, setIsFullScreen] = useState(false);
	useEffect(() => {
		void desktopApi.getFullScreen().then(setIsFullScreen);
		return desktopApi.onFullScreenChange(setIsFullScreen);
	}, []);
	return isFullScreen;
}

function App() {
	const isStandalone = useMemo(
		() => new URLSearchParams(window.location.search).get("standalone") === "1",
		[],
	);

	if (isStandalone) {
		return <StandaloneApp />;
	}

	return <WorkspaceApp />;
}

function WorkspaceApp() {
	const state = useStoreValue(viewerStore);
	const workspacePath = useStoreValue(workspacePathStore);
	const sidebarOpen = useStoreValue(sidebarOpenStore);
	const hasWorkspace = workspacePath !== null;
	const isFullScreen = useIsFullScreen();
	const [scrollContainerEl, setScrollContainerEl] =
		useState<HTMLDivElement | null>(null);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [copyAsMarkdownRequest, setCopyAsMarkdownRequest] = useState(0);
	const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(
		null,
	);
	const [focusedSidebarPath, setFocusedSidebarPath] = useState<string | null>(
		null,
	);
	const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);

	const { tabs, activeIndex, close, switchTo } = useTabs();
	const activeTab = useActiveTab();

	const availableVersion =
		updateState?.status === "available"
			? (updateState.availableVersion ?? "__unknown__")
			: null;
	const showUpdateCallout = availableVersion !== dismissedVersion;

	const openSettings = useCallback(() => {
		setSettingsOpen(true);
	}, []);

	const installUpdate = useCallback(async () => {
		try {
			await desktopApi.installUpdate();
		} catch (error) {
			toast.error("Failed to open the release page", {
				description: error instanceof Error ? error.message : String(error),
			});
		}
	}, []);

	const triggerPrimaryUpdateAction = useCallback(async () => {
		if (!updateState?.isSupported) return;
		if (updateState.status === "available") {
			await installUpdate();
			return;
		}
		await desktopApi.checkForUpdates();
	}, [installUpdate, updateState]);

	useEffect(() => {
		const currentPath = state.currentPath;
		if (!currentPath) return;

		let disposed = false;
		let unwatch: null | (() => void) = null;

		const handleChange = async (paths: string[]) => {
			if (!paths.includes(currentPath)) return;
			if (getPendingRenameTarget(currentPath)) return;
			try {
				const nextContent = await desktopApi.readFileText(currentPath);
				if (viewerStore.get().currentPath !== currentPath) return;
				handleExternalFileChange(currentPath, nextContent);
			} catch {
				if (viewerStore.get().currentPath !== currentPath) return;
				await loadPath(currentPath);
			}
		};

		const setup = async () => {
			unwatch = await desktopApi.watchPath(
				currentPath,
				{ recursive: false },
				(paths) => void handleChange(paths),
			);
			if (disposed && unwatch) {
				unwatch();
			}
		};

		void setup();
		return () => {
			disposed = true;
			if (unwatch) {
				unwatch();
			}
		};
	}, [state.currentPath]);

	const openFilePicker = useCallback(async () => {
		const defaultPath =
			viewerStore.get().currentPath ??
			workspaceStore.get().workspacePath ??
			undefined;
		const selected = await desktopApi.openFilePicker({ defaultPath });
		if (typeof selected === "string") {
			openTab(selected);
			await loadPath(selected);
		}
	}, []);

	const handleTabSwitch = useCallback(
		(index: number) => {
			switchTo(index);
			const tab = tabs[index];
			if (tab && tab.path !== "") void loadPath(tab.path);
		},
		[tabs, switchTo],
	);

	const handleTabClose = useCallback(
		(path: string) => {
			close(path);
		},
		[close],
	);

	useEffect(() => {
		const currentPath = state.currentPath;
		void desktopApi.setMenuState({
			hasWorkspace,
			hasMarkdownNoteOpen:
				typeof currentPath === "string" && hasMarkdownExtension(currentPath),
			isSourceMode: state.viewMode === "source",
		});
	}, [hasWorkspace, state.currentPath, state.viewMode]);

	useEffect(() => {
		if (!sidebarOpen) setFocusedSidebarPath(null);
	}, [sidebarOpen]);

	useEffect(() => {
		const onKeyDown = async (event: KeyboardEvent) => {
			if (keymatch(event, "CmdOrCtrl+N")) {
				event.preventDefault();
				const prevUntitled = activeTab?.path === "" ? activeTab : null;
				const created = await createMarkdownFile();
				if (prevUntitled && created) {
					renameTab("", created);
				}
			} else if (keymatch(event, "CmdOrCtrl+T")) {
				event.preventDefault();
				openUntitledTab();
			} else if (keymatch(event, "CmdOrCtrl+W")) {
				event.preventDefault();
				if (activeTab) close(activeTab.path);
			} else if (keymatch(event, "CmdOrCtrl+Alt+ArrowLeft")) {
				event.preventDefault();
				if (activeIndex > 0) handleTabSwitch(activeIndex - 1);
			} else if (keymatch(event, "CmdOrCtrl+Alt+ArrowRight")) {
				event.preventDefault();
				if (activeIndex < tabs.length - 1) handleTabSwitch(activeIndex + 1);
			} else if (keymatch(event, "CmdOrCtrl+,")) {
				event.preventDefault();
				openSettings();
			} else if (keymatch(event, "CmdOrCtrl+Shift+O")) {
				if (!workspaceStore.get().workspacePath) return;
				event.preventDefault();
				setWorkspaceSwitcherOpen(true);
			} else if (keymatch(event, "CmdOrCtrl+Shift+N")) {
				event.preventDefault();
				await openWorkspaceWithSidebar();
			} else if (keymatch(event, "CmdOrCtrl+O")) {
				event.preventDefault();
				await openFilePicker();
			} else if (keymatch(event, "CmdOrCtrl+Shift+C")) {
				const path = focusedSidebarPath ?? viewerStore.get().currentPath;
				if (!path) return;
				event.preventDefault();
				await copyFilePath(path);
			} else if (keymatch(event, "CmdOrCtrl+Alt+R")) {
				const path = focusedSidebarPath ?? viewerStore.get().currentPath;
				if (!path) return;
				event.preventDefault();
				await revealPath(path);
			} else if (isDesktop && keymatch(event, "CmdOrCtrl+Shift+J")) {
				if (
					!viewerStore.get().currentPath ||
					!workspaceStore.get().workspacePath
				)
					return;
				event.preventDefault();
				requestChatAboutNote();
			} else if (keymatch(event, "CmdOrCtrl+Shift+E")) {
				event.preventDefault();
				const opening = !uiStore.get().sidebarOpen;
				setSidebarOpen(opening);
				if (opening) {
					requestAnimationFrame(() => focusSidebarNav());
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		focusedSidebarPath,
		openFilePicker,
		openSettings,
		activeTab,
		activeIndex,
		tabs.length,
		close,
		handleTabSwitch,
	]);

	useEffect(() => {
		// Update state is desktop-only (no auto-updater on mobile)
		if (!isDesktop || !desktopApi.getUpdateState) return;

		let active = true;
		void desktopApi.getUpdateState().then((nextState) => {
			if (active) setUpdateState(nextState);
		});
		const unsubscribe =
			desktopApi.onUpdateStateChange?.((nextState) => {
				setUpdateState(nextState);
			}) ?? (() => {});
		return () => {
			active = false;
			unsubscribe();
		};
	}, []);

	useEffect(() => {
		if (!desktopApi.onOpenFile) return;
		const unlisten = desktopApi.onOpenFile((path) => {
			openTab(path);
			void loadPath(path);
		});
		return () => {
			unlisten();
		};
	}, []);

	useEffect(() => {
		// Menu events are desktop-only (Tauri mobile has no menu bar)
		if (!isDesktop) return;

		const disposers = [
			desktopApi.onMenuCreateMarkdownFile?.(() => void createMarkdownFile()),
			desktopApi.onMenuCreateHtmlFile?.(() => void createHtmlFile()),
			desktopApi.onMenuOpenFile?.(() => void openFilePicker()),
			desktopApi.onMenuOpenFolder?.(() => void openWorkspaceWithSidebar()),
			desktopApi.onMenuOpenSettings?.(() => openSettings()),
			desktopApi.onMenuCopyAsMarkdown?.(() =>
				setCopyAsMarkdownRequest((request) => request + 1),
			),
			desktopApi.onMenuShowWorkspaceSwitcher?.(() =>
				setWorkspaceSwitcherOpen(true),
			),
			desktopApi.onMenuSyncWorkspace?.(() => void refreshFiles()),
			desktopApi.onMenuToggleTerminal?.(() => toggleTerminal()),
			desktopApi.onMenuToggleSourceMode?.(() => {
				const current = viewerStore.get();
				if (
					!current.currentPath ||
					!hasMarkdownExtension(current.currentPath)
				) {
					return;
				}
				setViewerMode(current.viewMode === "source" ? "rich" : "source");
			}),
		].filter((d): d is () => void => typeof d === "function");
		return () => {
			for (const dispose of disposers) dispose();
		};
	}, [openFilePicker, openSettings]);

	useEffect(() => {
		if (!isDesktop || !desktopApi.onWindowFocus) return;
		// Window focus can fire in bursts when switching apps, so debounce the
		// sidebar refresh and keep the editor interactive while it runs.
		const dispose = desktopApi.onWindowFocus(() => refreshFilesDebounced());
		return () => {
			dispose();
		};
	}, []);

	useEffect(() => {
		let active = true;
		const init = async () => {
			const launchPath = await desktopApi.getLaunchFilePath();
			if (!active) return;

			if (typeof launchPath === "string" && launchPath.length > 0) {
				await loadPath(launchPath);
				return;
			}
			const launchWorkspacePath = await desktopApi.getLaunchWorkspacePath();
			if (!active) return;

			if (
				typeof launchWorkspacePath === "string" &&
				launchWorkspacePath.length > 0
			) {
				await openWorkspace(launchWorkspacePath);
				setSidebarOpen(true);
				return;
			}
			const nextState = viewerStore.get();
			const workspace = workspaceStore.get();
			const lastPath =
				nextState.lastOpenedPath ??
				(workspace.workspacePath
					? workspace.lastOpenedPaths[workspace.workspacePath]
					: undefined);
			if (lastPath) {
				await loadPath(lastPath);
			}
		};
		void init();
		return () => {
			active = false;
		};
	}, []);

	return (
		<main className="flex h-dvh flex-col bg-background text-foreground">
			<Toolbar
				scrollContainer={scrollContainerEl}
				showSidebarBadge={!sidebarOpen && showUpdateCallout}
			/>
			{tabs.length > 0 && (
				<TabBar
					tabs={tabs}
					activeIndex={activeIndex}
					onSwitch={handleTabSwitch}
					onClose={handleTabClose}
					onOpen={() => void openFilePicker()}
					platformInset={!isFullScreen}
				/>
			)}
			<div className="flex min-h-0 flex-1 overflow-hidden">
				<Sidebar
					onFocusedPathChange={setFocusedSidebarPath}
					footer={
						updateState?.status === "available" && showUpdateCallout ? (
							<SidebarUpdateCallout
								onInstall={installUpdate}
								onDismiss={() =>
									setDismissedVersion(availableVersion ?? "__unknown__")
								}
							/>
						) : undefined
					}
				/>
				<section
					className="flex-1 flex flex-col overflow-hidden"
					aria-live="polite"
				>
					<div className="flex-1 min-h-0 relative">
						{state.status === "loading" && <p>Loading…</p>}
						{state.status === "error" && (
							<p>{state.error ?? "Failed to open file."}</p>
						)}
						{activeTab?.path === "" && (
							<div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
								⌘+N For New
							</div>
						)}
						{state.status !== "loading" &&
							state.status !== "error" &&
							!state.currentPath &&
							activeTab?.path !== "" && (
								<div className="flex h-full items-center justify-center p-6">
									{hasWorkspace ? (
										<Button onClick={() => void openFilePicker()}>
											Open file
										</Button>
									) : (
										<WelcomeScreen
											onCreateFolder={() => void createWorkspaceWithSidebar()}
											onOpenFolder={() => void openWorkspaceWithSidebar()}
										/>
									)}
								</div>
							)}
						{state.status === "ready" && state.currentPath && (
							<div className="flex h-full min-h-0 flex-col">
								{state.externalChange.kind === "conflict" && (
									<ExternalChangeBanner
										onKeepMyEdits={() => void forceKeepLocalEdits()}
										onReloadFromDisk={reloadFromDiskConflict}
									/>
								)}
								<DocumentViewer
									path={state.currentPath}
									content={state.content}
									copyAsMarkdownRequest={copyAsMarkdownRequest}
									viewMode={state.viewMode}
									onScrollContainerChange={setScrollContainerEl}
								/>
							</div>
						)}
					</div>
					{isDesktop && <TerminalPanel />}
				</section>
			</div>
			<SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen}>
				<ChatAboutNoteSettingsSection />
				{updateState ? (
					<UpdatesSection
						state={updateState}
						onPrimaryAction={() => void triggerPrimaryUpdateAction()}
					/>
				) : null}
			</SettingsDialog>
		</main>
	);
}

function ChatAboutNoteSettingsSection() {
	const [draft, setDraft] = useState(() => chatCommandStore.get());

	return (
		<SettingsSection
			title="Chat about this note"
			description={`This command runs in a new terminal when you pick "Chat about this note" from a note's ⋯ menu. The shell replaces $HUBBLE_NOTE_PATH with the current note's file path.`}
		>
			<div className="relative">
				<Input
					className="font-mono pe-8"
					spellCheck={false}
					value={draft}
					onChange={(event) => {
						setDraft(event.currentTarget.value);
						setChatCommand(event.currentTarget.value);
					}}
				/>
				<MingcutePencilLine className="pointer-events-none absolute end-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/60" />
			</div>
		</SettingsSection>
	);
}

function DocumentViewer({
	path,
	content,
	copyAsMarkdownRequest,
	viewMode,
	onScrollContainerChange,
}: {
	path: string;
	content: string;
	copyAsMarkdownRequest: number;
	viewMode: ViewMode;
	onScrollContainerChange?: (el: HTMLDivElement | null) => void;
}) {
	if (hasHtmlExtension(path)) {
		return (
			<HtmlDocumentViewer
				// Remount on content change so the iframe reloads the updated file
				// from disk and a stale load error clears.
				key={`${path}:${content}`}
				path={path}
				content={content}
				onScrollContainerChange={onScrollContainerChange}
			/>
		);
	}

	return (
		<>
			{viewMode === "source" ? (
				<MarkdownSourceEditor
					key={`${path}:source:${HMR_REV}`}
					path={path}
					initialMarkdown={content}
					onLocalChange={updateEditorContent}
					onSave={savePathContent}
					onScrollContainerChange={onScrollContainerChange}
				/>
			) : (
				<MarkdownEditor
					key={`${path}:rich:${HMR_REV}`}
					path={path}
					initialMarkdown={content}
					copyAsMarkdownRequest={copyAsMarkdownRequest}
					onScrollContainerChange={onScrollContainerChange}
				/>
			)}
		</>
	);
}

function HtmlDocumentViewer({
	path,
	content,
	onScrollContainerChange,
}: {
	path: string;
	content: string;
	onScrollContainerChange?: (el: HTMLDivElement | null) => void;
}) {
	const workspace = useStoreValue(workspaceStore);
	const [error, setError] = useState<string | null>(null);
	const isEmpty = content.trim().length === 0;

	useEffect(() => {
		onScrollContainerChange?.(null);
	}, [onScrollContainerChange]);

	// The open file's content updates live as the agent writes to disk, so swap
	// between the teaching empty state and the rendered app without reopening.
	if (isEmpty) {
		return (
			<HtmlAppEmptyState path={path} workspacePath={workspace.workspacePath} />
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
			{error ? (
				<p className="m-0 p-4 text-sm text-destructive">{error}</p>
			) : (
				<IframeView
					className="block min-h-0 flex-1 border-0 bg-card"
					onError={setError}
					src={toAssetUrl(path)}
					style={{ blockSize: "100%", inlineSize: "100%" }}
					title={relativeWorkspacePath(path, workspace.workspacePath)}
					workspacePath={workspace.workspacePath}
				/>
			)}
		</div>
	);
}

function ExternalChangeBanner({
	onReloadFromDisk,
	onKeepMyEdits,
}: {
	onReloadFromDisk: () => void;
	onKeepMyEdits: () => void;
}) {
	return (
		<div className="border-b border-border bg-muted/40">
			<div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
				<p className="m-0 text-sm text-muted-foreground">
					File changed on disk. Reload it or keep your editor edits.
				</p>
				<div className="flex shrink-0 items-center gap-2">
					<Button size="sm" variant="outline" onClick={onReloadFromDisk}>
						Reload from disk
					</Button>
					<Button size="sm" onClick={onKeepMyEdits}>
						Keep my edits
					</Button>
				</div>
			</div>
		</div>
	);
}

function showContentError() {
	// The id keeps a repeated report to one toast.
	toast.error("Couldn't show this note. The file has not been changed.", {
		id: "editor-content-error",
	});
}

function MarkdownEditor({
	path,
	initialMarkdown,
	copyAsMarkdownRequest,
	onScrollContainerChange,
}: {
	path: string;
	initialMarkdown: string;
	copyAsMarkdownRequest: number;
	onScrollContainerChange?: (el: HTMLDivElement | null) => void;
}) {
	const workspace = useStoreValue(workspaceStore);
	const wikiTargets: WikiTarget[] = workspace.files.map((file) => {
		const target = relativeWorkspacePath(file.path, workspace.workspacePath);
		return {
			path: file.path,
			target,
			title: wikiDisplayNameForTarget(target),
		};
	});
	const openExternalLink = useCallback(
		async (href: string) => {
			if (classifyHref(href) === "external") {
				await desktopApi.openExternalUrl(href);
				return;
			}
			const resolved = resolveRelativeLinkPath({
				href,
				currentFilePath: path,
				workspacePath: workspace.workspacePath,
			});
			try {
				const result = await desktopApi.openPathFromLink(resolved);
				if (result.kind === "markdown") await loadPath(result.path);
			} catch (error) {
				if (
					error instanceof Error &&
					error.message.includes("Open cancelled")
				) {
					return;
				}
				if (
					hasMarkdownExtension(resolved) &&
					error instanceof Error &&
					error.message.includes("FILE_NOT_FOUND")
				) {
					toast.error(`File not found: ${href.split("#", 1)[0] ?? href}`);
					return;
				}
				throw error;
			}
		},
		[path, workspace.workspacePath],
	);
	return (
		<EditorView
			path={path}
			initialMarkdown={initialMarkdown}
			wikiTargets={wikiTargets}
			extensions={[
				createImageExtension(path),
				createEmbedExtension({
					workspacePath: workspace.workspacePath,
					filePath: path,
				}),
			]}
			onPaste={(editor, event) => handleImagePaste({ editor, event })}
			onDrop={(editor, event) => handleImageDrop({ editor, event })}
			onLocalChange={updateEditorContent}
			onSave={savePathContent}
			onScrollContainerChange={onScrollContainerChange}
			copyAsMarkdownRequest={copyAsMarkdownRequest}
			onOpenExternalLink={openExternalLink}
			onOpenWikiLink={(target) =>
				void loadPath(
					resolveWikiPath({
						target,
						files: workspace.files,
						workspacePath: workspace.workspacePath,
					}),
				)
			}
			onMessage={(message, kind) =>
				kind === "success" ? toast.success(message) : toast.error(message)
			}
			onContentError={showContentError}
		/>
	);
}

export default App;

function StandaloneApp() {
	const isFullScreen = useIsFullScreen();
	const params = useMemo(() => new URLSearchParams(window.location.search), []);
	const initialFile = useMemo(() => {
		const raw = params.get("file");
		if (raw && !getInitialFilePath()) {
			setInitialFilePath(raw);
		}
		return getInitialFilePath();
	}, [params]);

	const { tabs, activeIndex, open, close, switchTo } = useTabs();
	const activeTab = useActiveTab();
	const viewMode = useStoreValue(viewerStore).viewMode;
	const [content, setContent] = useState<string>("");
	const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">(
		"idle",
	);
	const [error, setError] = useState<string | null>(null);
	const fileContentRef = useRef<Map<string, string>>(new Map());

	useEffect(() => {
		if (tabs.length === 0) {
			if (initialFile) {
				open(initialFile);
			} else {
				openUntitledTab();
			}
		}
	}, [initialFile, tabs.length, open]);

	useEffect(() => {
		if (!activeTab) {
			setContent("");
			setStatus("idle");
			return;
		}

		if (activeTab.path === "") {
			setContent("");
			setStatus("idle");
			return;
		}

		const filePath = activeTab.path;
		const cached = fileContentRef.current.get(filePath);
		if (cached !== undefined) {
			setContent(cached);
			setStatus("ready");
			return;
		}

		let disposed = false;
		setStatus("loading");
		setError(null);

		void desktopApi
			.readFileText(filePath)
			.then((text) => {
				if (disposed) return;
				fileContentRef.current.set(filePath, text);
				setContent(text);
				setStatus("ready");
			})
			.catch((err) => {
				if (disposed) return;
				setStatus("error");
				setError(err instanceof Error ? err.message : "Failed to open file.");
			});

		return () => {
			disposed = true;
		};
	}, [activeTab]);

	useEffect(() => {
		if (!activeTab || activeTab.path === "") return;
		const filePath = activeTab.path;
		let disposed = false;
		let unwatch: (() => void) | null = null;

		const handleChange = async (paths: string[]) => {
			if (!paths.includes(filePath)) return;
			try {
				const nextContent = await desktopApi.readFileText(filePath);
				if (disposed) return;
				fileContentRef.current.set(filePath, nextContent);
				setContent(nextContent);
			} catch {
				// File may have been deleted; ignore.
			}
		};

		const setup = async () => {
			unwatch = await desktopApi.watchPath(
				filePath,
				{ recursive: false },
				(paths) => void handleChange(paths),
			);
			if (disposed && unwatch) unwatch();
		};

		void setup();
		return () => {
			disposed = true;
			if (unwatch) unwatch();
		};
	}, [activeTab]);

	const handleLocalChange = useCallback(
		(_path: string, newContent: string) => {
			setContent(newContent);
			if (activeTab) {
				fileContentRef.current.set(activeTab.path, newContent);
			}
		},
		[activeTab],
	);

	const handleSave = useCallback(async () => {
		if (!activeTab) return;
		const currentContent =
			fileContentRef.current.get(activeTab.path) ?? content;

		// Guard: prevent writing a file path as content (corruption from old bug)
		if (currentContent.startsWith("/") && !currentContent.includes("\n")) {
			console.error(
				"[standalone:save] BLOCKED: content looks like a file path, not file content",
				currentContent,
			);
			toast.error(
				"Save blocked: content appears to be a file path, not file content. Please re-open the file.",
			);
			return;
		}

		if (activeTab.path === "") {
			const stem = filenameFromMarkdown(currentContent);
			if (stem) {
				const slug = stem
					.toLowerCase()
					.replace(/[^a-z0-9\s-]/g, "")
					.replace(/\s+/g, "-")
					.replace(/-+/g, "-")
					.replace(/^-|-$/g, "")
					.slice(0, 80);
				const dir = await desktopApi.resolvePath("~/Desktop");
				const path = `${dir}/${slug}.md`;
				try {
					await desktopApi.writeFileText(path, currentContent);
					open(path);
				} catch (err) {
					toast.error("Failed to save", {
						description: err instanceof Error ? err.message : String(err),
					});
				}
			} else {
				const selected = await desktopApi.saveMarkdownFilePicker({});
				if (!selected) return;
				try {
					await desktopApi.writeFileText(selected, currentContent);
					open(selected);
				} catch (err) {
					toast.error("Failed to save", {
						description: err instanceof Error ? err.message : String(err),
					});
				}
			}
			return;
		}

		try {
			await desktopApi.writeFileText(activeTab.path, currentContent);
		} catch (err) {
			toast.error("Failed to save", {
				description: err instanceof Error ? err.message : String(err),
			});
		}
	}, [activeTab, content, open]);

	const createNewDocument = useCallback(async () => {
		const selected = await desktopApi.saveMarkdownFilePicker({});
		if (!selected) return;
		try {
			await desktopApi.writeFileText(selected, "");
			open(selected);
		} catch (err) {
			toast.error("Failed to create file", {
				description: err instanceof Error ? err.message : String(err),
			});
		}
	}, [open]);

	const handleOpenFile = useCallback(async () => {
		const selected = await desktopApi.openFilePicker({});
		if (typeof selected === "string") {
			open(selected);
		}
	}, [open]);

	useEffect(() => {
		const unsub = desktopApi.onMenuOpenFile(() => {
			void handleOpenFile();
		});
		return unsub;
	}, [handleOpenFile]);

	useEffect(() => {
		const hasMarkdown =
			typeof activeTab?.path === "string" &&
			activeTab.path !== "" &&
			hasMarkdownExtension(activeTab.path);
		void desktopApi.setMenuState({
			hasWorkspace: false,
			hasMarkdownNoteOpen: hasMarkdown,
			isSourceMode: viewMode === "source",
		});
	}, [activeTab?.path, viewMode]);

	useEffect(() => {
		const disposers = [
			desktopApi.onMenuToggleTerminal(() => toggleTerminal()),
			desktopApi.onMenuToggleSourceMode(() => {
				if (
					!activeTab ||
					activeTab.path === "" ||
					!hasMarkdownExtension(activeTab.path)
				) {
					return;
				}
				setViewerMode(viewMode === "source" ? "rich" : "source");
			}),
		];
		return () => {
			for (const dispose of disposers) dispose();
		};
	}, [activeTab, viewMode]);

	useEffect(() => {
		function handleKeyDown(e: KeyboardEvent) {
			const mod = e.metaKey || e.ctrlKey;
			if (mod && e.key === "o") {
				e.preventDefault();
				void handleOpenFile();
			}
			if (mod && e.key === "t") {
				e.preventDefault();
				openUntitledTab();
			}
			if (mod && e.key === "n") {
				e.preventDefault();
				void createNewDocument();
			}
			if (mod && e.key === "s") {
				e.preventDefault();
				void handleSave();
			}
			if (mod && e.key === "w") {
				e.preventDefault();
				if (activeTab) close(activeTab.path);
			}
			if (mod && e.key === "j") {
				e.preventDefault();
				toggleTerminal();
			}
			if (e.altKey && mod && e.key === "u") {
				e.preventDefault();
				if (
					activeTab &&
					activeTab.path !== "" &&
					hasMarkdownExtension(activeTab.path)
				) {
					setViewerMode(viewMode === "source" ? "rich" : "source");
				}
			}
		}
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [
		handleOpenFile,
		handleSave,
		createNewDocument,
		activeTab,
		close,
		viewMode,
	]);

	return (
		<main className="flex h-dvh flex-col bg-background text-foreground">
			<TabBar
				tabs={tabs}
				activeIndex={activeIndex}
				onSwitch={switchTo}
				onClose={close}
				onOpen={() => void handleOpenFile()}
				platformInset={!isFullScreen}
			/>

			<section className="flex-1 min-h-0 overflow-hidden">
				{activeTab?.path === "" && (
					<p className="flex h-full items-center justify-center text-sm text-muted-foreground">
						⌘+N For New
					</p>
				)}
				{status === "loading" && (
					<p className="flex h-full items-center justify-center text-sm text-muted-foreground">
						Loading…
					</p>
				)}
				{status === "error" && (
					<p className="flex h-full items-center justify-center text-sm text-destructive">
						{error ?? "Failed to open file."}
					</p>
				)}
				{status === "ready" && activeTab && (
					<div className="flex h-full min-h-0 flex-col">
						{viewMode === "source" && hasMarkdownExtension(activeTab.path) ? (
							<MarkdownSourceEditor
								key={`${activeTab.path}:source`}
								path={activeTab.path}
								initialMarkdown={content}
								onLocalChange={handleLocalChange}
								onSave={handleSave}
							/>
						) : (
							<EditorView
								key={activeTab.path}
								path={activeTab.path}
								initialMarkdown={content}
								extensions={[
									createImageExtension(activeTab.path),
									createEmbedExtension({
										workspacePath: null,
										filePath: activeTab.path,
									}),
								]}
								onPaste={(editor, event) => handleImagePaste({ editor, event })}
								onDrop={(editor, event) => handleImageDrop({ editor, event })}
								onLocalChange={handleLocalChange}
								onSave={handleSave}
								onOpenExternalLink={(href) =>
									void desktopApi.openExternalUrl(href)
								}
								onOpenWikiLink={() => {}}
								onContentError={showContentError}
							/>
						)}
					</div>
				)}
			</section>
			{activeTab?.path !== "" && (
				<TerminalPanel
					cwd={
						activeTab?.path ? (dirname(activeTab.path) ?? undefined) : undefined
					}
				/>
			)}
		</main>
	);
}
