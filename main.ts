import {
	App,
	FileView,
	MarkdownView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	WorkspaceLeaf,
} from "obsidian";

// ─────────────────────────────────────────────
// Settings
// ─────────────────────────────────────────────

interface PinsSaveSettings {
	/** Vault-relative paths of markdown files that should stay pinned. */
	pinnedPaths: string[];
	/** Restore any tab, not just notes. */
	saveAnyTab: boolean;
	/** Restore pinned notes automatically on startup. */
	restoreOnStartup: boolean;
	/** Show a short notice after restoring pinned notes on startup. */
	showRestoreNotice: boolean;
}

const DEFAULT_SETTINGS: PinsSaveSettings = {
	pinnedPaths: [],
	saveAnyTab: false,
	restoreOnStartup: true,
	showRestoreNotice: true,
};

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function isMarkdownLeaf(leaf: WorkspaceLeaf): leaf is WorkspaceLeaf & { view: MarkdownView } {
	return leaf.view instanceof MarkdownView;
}

function isFileLeaf(leaf: WorkspaceLeaf): leaf is WorkspaceLeaf & { view: FileView } {
	return leaf.view instanceof FileView;
}

function getLeafFilePath(leaf: WorkspaceLeaf, saveAnyTab: boolean): string | null {
	if (!isFileLeaf(leaf)) return null;
	if (!saveAnyTab && !isMarkdownLeaf(leaf)) return null;
	const file = leaf.view.file;
	return file ? file.path : null;
}

function isLeafPinned(leaf: WorkspaceLeaf): boolean {
	// `pinned` is not part of the public typings but is exposed on every
	// WorkspaceLeaf instance and is the same flag Obsidian itself persists
	// to workspace.json. Reading it here is the only way to know the
	// current pin state without waiting for a dedicated public API.
	return Boolean((leaf as unknown as { pinned?: boolean }).pinned);
}

// ─────────────────────────────────────────────
// Main Plugin
// ─────────────────────────────────────────────

export default class PinsSavePlugin extends Plugin {
	settings!: PinsSaveSettings;

	private saveTimeout: number | null = null;
	private attachedLeaves = new WeakSet<WorkspaceLeaf>();
	private statusBarEl: HTMLElement | null = null;
	private restoring = false;
	private startupSettled = false;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.statusBarEl = this.addStatusBarItem();
		this.updateStatusBar();

		this.addSettingTab(new PinsSaveSettingTab(this.app, this));

		this.addCommand({
			id: "scan-now",
			name: "Scan pinned tabs now",
			callback: () => this.scanAndSave(true),
		});

		this.addCommand({
			id: "restore-now",
			name: "Restore pinned notes now",
			callback: () => this.restorePinned(true),
		});

		this.addCommand({
			id: "clear",
			name: "Clear saved pinned notes list",
			callback: async () => {
				this.settings.pinnedPaths = [];
				await this.saveSettings();
				new Notice("Pins Save: saved list cleared.");
			},
		});

		// Watch for layout changes (covers opening/closing tabs, splitting, etc.)
		this.registerEvent(
			this.app.workspace.on("layout-change", () => this.onWorkspaceChanged()),
		);
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.onWorkspaceChanged()),
		);

		// Keep track of file renames so saved paths stay valid.
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (!(file instanceof TFile)) return;
				let changed = false;
				this.settings.pinnedPaths = this.settings.pinnedPaths.map((p) => {
					if (p === oldPath) {
						changed = true;
						return file.path;
					}
					return p;
				});
				if (changed) void this.saveSettings();
			}),
		);

		// Drop entries for files that get deleted.
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (!(file instanceof TFile)) return;
				const before = this.settings.pinnedPaths.length;
				this.settings.pinnedPaths = this.settings.pinnedPaths.filter(
					(p) => p !== file.path,
				);
				if (this.settings.pinnedPaths.length !== before) void this.saveSettings();
			}),
		);

		this.app.workspace.onLayoutReady(async () => {
			this.attachPinnedChangeListeners();
			try {
				if (this.settings.restoreOnStartup) {
					await this.restorePinned(false);
				}
			} finally {
				this.startupSettled = true;
			}
		});
	}

	onunload(): void {
		if (this.saveTimeout !== null) {
			window.clearTimeout(this.saveTimeout);
			this.saveTimeout = null;
		}
	}

	// ── Core logic ────────────────────────────

	private onWorkspaceChanged(): void {
		this.attachPinnedChangeListeners();
		this.scheduleSave();
	}

	/**
	 * Attaches a 'pinned-change' listener to every markdown leaf currently in
	 * the workspace so pin/unpin actions are captured immediately, without
	 * waiting for the next generic layout-change event.
	 */
	private attachPinnedChangeListeners(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (this.attachedLeaves.has(leaf)) return;
			if (!isMarkdownLeaf(leaf)) return;
			this.attachedLeaves.add(leaf);
			leaf.on("pinned-change", () => this.scheduleSave());
		});
	}

	private scheduleSave(): void {
		if (this.restoring) return; // avoid feedback loop while we restore pins ourselves
		if (this.saveTimeout !== null) window.clearTimeout(this.saveTimeout);
		this.saveTimeout = window.setTimeout(() => {
			this.saveTimeout = null;
			void this.scanAndSave(false);
		}, 400);
	}

	private collectPinnedPaths(): string[] {
		const paths = new Set<string>();
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!this.settings.saveAnyTab && !isMarkdownLeaf(leaf)) return;
			if (!isLeafPinned(leaf)) return;
			const path = getLeafFilePath(leaf, this.settings.saveAnyTab);
			if (path) paths.add(path);
		});
		return Array.from(paths);
	}

	async scanAndSave(notify: boolean): Promise<void> {
		const paths = this.collectPinnedPaths();

		if (paths.length === 0 && this.settings.pinnedPaths.length > 0 && !this.startupSettled) {
			await this.restorePinned(false);
			return;
		}

		const changed =
			paths.length !== this.settings.pinnedPaths.length ||
			paths.some((p, i) => p !== this.settings.pinnedPaths[i]);

		if (changed) {
			this.settings.pinnedPaths = paths;
			await this.saveSettings();
		}

		if (notify) {
			new Notice(
				paths.length > 0
					? `Pins Save: ${paths.length} pinned note(s) saved.`
					: "Pins Save: no pinned notes found.",
			);
		}
	}

	async restorePinned(notify: boolean): Promise<void> {
		const paths = this.settings.pinnedPaths;
		if (paths.length === 0) {
			if (notify) new Notice("Pins Save: no saved pinned notes to restore.");
			return;
		}

		this.restoring = true;
		let restoredCount = 0;
		let alreadyOpenCount = 0;
		let missingCount = 0;

		try {
			for (const path of paths) {
				const file = this.app.vault.getAbstractFileByPath(path);
				if (!(file instanceof TFile)) {
					missingCount++;
					continue;
				}

				const existing = this.findLeafForFile(path);
				if (existing) {
					if (!isLeafPinned(existing)) existing.setPinned(true);
					alreadyOpenCount++;
					continue;
				}

				const leaf = this.app.workspace.getLeaf("tab");
				await leaf.openFile(file, { active: false });
				leaf.setPinned(true);
				restoredCount++;
			}
		} finally {
			this.restoring = false;
			this.attachPinnedChangeListeners();
		}

		if (notify || (this.settings.showRestoreNotice && restoredCount > 0)) {
			const parts: string[] = [];
			if (restoredCount > 0) parts.push(`${restoredCount} reopened`);
			if (alreadyOpenCount > 0) parts.push(`${alreadyOpenCount} already open`);
			if (missingCount > 0) parts.push(`${missingCount} not found`);
			new Notice(`Pins Save: ${parts.join(", ") || "nothing to restore"}.`);
		}
	}

	private findLeafForFile(path: string): WorkspaceLeaf | null {
		let found: WorkspaceLeaf | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (found) return;
			if (getLeafFilePath(leaf, this.settings.saveAnyTab) === path) found = leaf;
		});
		return found;
	}

	// ── Settings persistence ──────────────────

	updateStatusBar(): void {
		if (!this.statusBarEl) return;
		this.statusBarEl.setText(`📌 ${this.settings.pinnedPaths.length}`);
		this.statusBarEl.setAttribute(
			"title",
			`Pins Save: ${this.settings.pinnedPaths.length} pinned note(s) tracked`,
		);
	}

	async loadSettings(): Promise<void> {
		const loaded = (await this.loadData()) as Partial<PinsSaveSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded ?? {});
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.updateStatusBar();
	}
}

// ─────────────────────────────────────────────
// Settings Tab
// ─────────────────────────────────────────────

class PinsSaveSettingTab extends PluginSettingTab {
	private readonly plugin: PinsSavePlugin;

	constructor(app: App, plugin: PinsSavePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		// new Setting(containerEl).setName("Pins Save").setHeading();

		new Setting(containerEl)
			.setName("Restore pinned notes on startup")
			.setDesc("Automatically reopen and re-pin saved notes every time Obsidian starts.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.restoreOnStartup).onChange(async (value) => {
					this.plugin.settings.restoreOnStartup = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Save any tab type")
			.setDesc("Save the path of any pinned file, not just markdown files.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.saveAnyTab).onChange(async (value) => {
					this.plugin.settings.saveAnyTab = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Show notice after restoring")
			.setDesc("Display a short confirmation notice after notes are restored on startup.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.showRestoreNotice).onChange(async (value) => {
					this.plugin.settings.showRestoreNotice = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Scan pinned tabs now")
			.setDesc("Manually re-scan the workspace and save the current pinned notes.")
			.addButton((btn) =>
				btn.setButtonText("Scan now").onClick(() => {
					void this.plugin.scanAndSave(true);
				}),
			);

		new Setting(containerEl)
			.setName("Restore pinned notes now")
			.setDesc("Manually reopen and re-pin all saved notes.")
			.addButton((btn) =>
				btn.setButtonText("Restore now").onClick(() => {
					void this.plugin.restorePinned(true);
				}),
			);

		new Setting(containerEl)
			.setName("Clear saved list")
			.setDesc("Remove all saved pinned notes without touching currently open tabs.")
			.addButton((btn) =>
				btn
					.setButtonText("Clear")
					.setDestructive()
					.onClick(async () => {
						this.plugin.settings.pinnedPaths = [];
						await this.plugin.saveSettings();
						new Notice("Pins Save: saved list cleared.");
						this.display();
					}),
			);

		new Setting(containerEl).setName("Currently saved notes").setHeading();

		const list = containerEl.createDiv({ cls: "pins-save-list" });
		if (this.plugin.settings.pinnedPaths.length === 0) {
			list.createEl("p", {
				text: "No pinned notes saved yet. Pin a note tab to get started.",
				cls: "pins-save-empty",
			});
		} else {
			for (const path of this.plugin.settings.pinnedPaths) {
				list.createEl("div", { text: path, cls: "pins-save-item" });
			}
		}
	}
}
