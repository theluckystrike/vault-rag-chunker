import { Modal, Notice, Plugin, TFile } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { WHAT_PRO_TITLE, createGitHubSponsors, type WhatProModal } from './license/github-obsidian';
import { setupHello, type HelloController } from './hello/index';
import WHATS_NEW from './whats-new.json';
import {
	chunkIdToPackFilename,
	chunkMarkdownNote,
	diffCorpusChunks,
	extractNoteTags,
	matchesCorpusScope,
	normalizeVaultPath,
	parseCsvList,
	parsePatternList,
	serializeChunkToMarkdownPack,
	serializeChunksToJsonl,
	type CorpusManifest,
	type RagChunk,
} from './chunker-core';
import { sha256Hex } from './sha256';
import { BatchCorpusModal, ChunkPreviewModal } from './modals';
import {
	BATCH_CORPUS_PRO_LEAD,
	SPONSORS,
	UPGRADE_COMMAND_ID,
	UPGRADE_COMMAND_NAME,
	bindPro,
	bindWhatPro,
	isPro,
	openUpgradePage,
	proNotice,
	resetPro,
} from './pro';
import {
	DEFAULT_SETTINGS,
	VaultRagChunkerSettingTab,
	normalizeSettings,
	type VaultRagChunkerSettings,
} from './settings';
import { openWhatPro } from './what-pro';

/** Periodic tick to check if the cached sponsorship is due for a 7-day refresh. Sends no request unless signed in and due. */
const PRO_TICK_MS = 6 * 60 * 60 * 1000;

export const PREVIEW_CHUNKS_COMMAND_ID = 'preview-active-note-chunks';
export const COPY_JSONL_COMMAND_ID = 'copy-active-note-jsonl';
export const EXPORT_JSONL_COMMAND_ID = 'export-active-note-jsonl';
export const COMPILE_CORPUS_COMMAND_ID = 'compile-vault-rag-corpus';
export const WHAT_PRO_COMMAND_ID = 'what-pro-adds';

export default class VaultRagChunkerPlugin extends Plugin {
	settings: VaultRagChunkerSettings = { ...DEFAULT_SETTINGS };
	pro: SponsorsManager | null = null;
	hello: HelloController | null = null;
	private openModals = new Set<Modal>();
	private isCompiling = false;

	async onload(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());

		this.pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		bindPro(this.pro);
		bindWhatPro(() => void this.openWhatPro());
		this.pro.init();
		this.app.workspace.onLayoutReady(() => void this.pro?.refresh());
		this.registerInterval(window.setInterval(() => void this.pro?.refresh(), PRO_TICK_MS));

		this.hello = setupHello(this, WHATS_NEW);
		this.addSettingTab(new VaultRagChunkerSettingTab(this.app, this));

		this.addRibbonIcon('layers', 'Preview RAG chunks for active note', () => {
			void this.openActiveNotePreview();
		});

		this.addCommand({
			id: PREVIEW_CHUNKS_COMMAND_ID,
			name: 'Preview RAG chunks for active note',
			callback: () => {
				void this.openActiveNotePreview();
			},
		});

		this.addCommand({
			id: COPY_JSONL_COMMAND_ID,
			name: 'Copy active note RAG chunks as JSONL',
			callback: () => {
				void this.copyActiveNoteJsonl();
			},
		});

		this.addCommand({
			id: EXPORT_JSONL_COMMAND_ID,
			name: 'Export active note RAG chunks as JSONL',
			callback: () => {
				void this.exportActiveNoteJsonl();
			},
		});

		this.addCommand({
			id: COMPILE_CORPUS_COMMAND_ID,
			name: 'Compile batch RAG corpus (Pro)',
			callback: () => {
				void this.compileBatchCorpus();
			},
		});

		this.addCommand({
			id: WHAT_PRO_COMMAND_ID,
			name: WHAT_PRO_TITLE,
			callback: () => {
				this.openWhatPro();
			},
		});

		this.addCommand({
			id: UPGRADE_COMMAND_ID,
			name: UPGRADE_COMMAND_NAME,
			callback: () => {
				openUpgradePage('command');
			},
		});
	}

	onunload(): void {
		for (const modal of [...this.openModals]) {
			modal.close();
		}
		this.openModals.clear();
		this.isCompiling = false;
		this.pro = null;
		resetPro();
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	trackModal<T extends Modal>(modal: T): T {
		this.openModals.add(modal);
		const origOnClose = modal.onClose.bind(modal);
		modal.onClose = () => {
			this.openModals.delete(modal);
			origOnClose();
		};
		return modal;
	}

	openWhatPro(): WhatProModal {
		return this.trackModal(openWhatPro(this.app, this.pro, this.manifest.id, this.manifest.name));
	}

	private getActiveMarkdownFile(): TFile | null {
		const file = this.app.workspace.getActiveFile();
		if (!file || file.extension.toLowerCase() !== 'md') {
			new Notice('Open a Markdown note first.');
			return null;
		}
		return file;
	}

	private async ensureFolderExists(folderPath: string): Promise<void> {
		const clean = normalizeVaultPath(folderPath);
		if (!clean) return;
		const parts = clean.split('/');
		let current = '';
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!this.app.vault.getAbstractFileByPath(current)) {
				await this.app.vault.createFolder(current);
			}
		}
	}

	private async writeVaultFile(filePath: string, content: string): Promise<string> {
		const cleanPath = normalizeVaultPath(filePath);
		const slashIdx = cleanPath.lastIndexOf('/');
		if (slashIdx > 0) {
			await this.ensureFolderExists(cleanPath.slice(0, slashIdx));
		}
		const existing = this.app.vault.getAbstractFileByPath(cleanPath);
		if (existing instanceof TFile) {
			await this.app.vault.modify(existing, content);
		} else {
			await this.app.vault.create(cleanPath, content);
		}
		return cleanPath;
	}

	private async exportSingleNoteChunks(chunks: readonly RagChunk[], sourcePath: string): Promise<string> {
		const rawBase = sourcePath
			.replace(/\.md$/i, '')
			.replace(/[^A-Za-z0-9_-]+/g, '-')
			.replace(/^-+|-+$/g, '');
		const base = rawBase || `note-${sha256Hex(sourcePath).slice(0, 8)}`;
		const exportFolder = normalizeVaultPath(this.settings.exportFolder) || DEFAULT_SETTINGS.exportFolder;
		const outPath = `${exportFolder}/${base}.chunks.jsonl`;
		return this.writeVaultFile(outPath, serializeChunksToJsonl(chunks));
	}

	private async safeReadFile(file: TFile): Promise<string | null> {
		try {
			const content = await this.app.vault.cachedRead(file);
			return typeof content === 'string' ? content : null;
		} catch {
			return null;
		}
	}

	async openActiveNotePreview(): Promise<void> {
		const file = this.getActiveMarkdownFile();
		if (!file) return;
		const content = await this.safeReadFile(file);
		if (content === null) {
			new Notice(`Could not read ${file.path}.`);
			return;
		}
		const modal = this.trackModal(
			new ChunkPreviewModal(this.app, {
				sourcePath: file.path,
				content,
				settings: this.settings,
				pro: this.pro,
				onExportJsonl: (chunks, sourcePath) => this.exportSingleNoteChunks(chunks, sourcePath),
			}),
		);
		modal.open();
	}

	async copyActiveNoteJsonl(): Promise<void> {
		const file = this.getActiveMarkdownFile();
		if (!file) return;
		const content = await this.safeReadFile(file);
		if (content === null) {
			new Notice(`Could not read ${file.path}.`);
			return;
		}
		const proActive = isPro();
		const res = chunkMarkdownNote({
			sourcePath: file.path,
			content,
			maxTokens: this.settings.maxTokens,
			overlapTokens: this.settings.overlapTokens,
			excludeFrontmatterKeys: proActive ? parseCsvList(this.settings.excludedFrontmatterKeys) : [],
			redactSecrets: proActive ? this.settings.redactSecrets : false,
			customSecretPatterns: proActive ? parsePatternList(this.settings.customSecretPatterns) : [],
		});
		const jsonl = serializeChunksToJsonl(res.chunks);
		if (!jsonl) {
			new Notice('This note has no body content to chunk.');
			return;
		}
		try {
			await navigator.clipboard.writeText(jsonl);
			if (this.settings.showConfirmationNotices) {
				new Notice(`Copied ${res.chunks.length} chunk(s) as JSONL.`);
			}
		} catch {
			new Notice('Could not copy JSONL to clipboard.');
		}
	}

	async exportActiveNoteJsonl(): Promise<void> {
		const file = this.getActiveMarkdownFile();
		if (!file) return;
		const content = await this.safeReadFile(file);
		if (content === null) {
			new Notice(`Could not read ${file.path}.`);
			return;
		}
		const proActive = isPro();
		const res = chunkMarkdownNote({
			sourcePath: file.path,
			content,
			maxTokens: this.settings.maxTokens,
			overlapTokens: this.settings.overlapTokens,
			excludeFrontmatterKeys: proActive ? parseCsvList(this.settings.excludedFrontmatterKeys) : [],
			redactSecrets: proActive ? this.settings.redactSecrets : false,
			customSecretPatterns: proActive ? parsePatternList(this.settings.customSecretPatterns) : [],
		});
		if (res.chunks.length === 0) {
			new Notice('This note has no body content to export.');
			return;
		}
		try {
			const savedPath = await this.exportSingleNoteChunks(res.chunks, file.path);
			if (this.settings.showConfirmationNotices) {
				new Notice(`Exported ${res.chunks.length} chunk(s) to ${savedPath}.`);
			}
		} catch (err: unknown) {
			new Notice(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private async readExistingManifest(manifestPath: string): Promise<CorpusManifest | null> {
		const file = this.app.vault.getAbstractFileByPath(normalizeVaultPath(manifestPath));
		if (!(file instanceof TFile)) return null;
		try {
			const raw = await this.app.vault.cachedRead(file);
			const parsed = JSON.parse(raw) as Partial<CorpusManifest>;
			if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
				return parsed as CorpusManifest;
			}
		} catch {
			return null;
		}
		return null;
	}

	async compileBatchCorpus(): Promise<void> {
		if (!isPro()) { proNotice(BATCH_CORPUS_PRO_LEAD); return; }
		if (this.isCompiling) {
			new Notice('Batch RAG corpus compilation is already running.');
			return;
		}
		this.isCompiling = true;

		try {
			const exportFolder = normalizeVaultPath(this.settings.exportFolder) || DEFAULT_SETTINGS.exportFolder;
			const includeFolders = parseCsvList(this.settings.batchFolders);
			const includeTags = parseCsvList(this.settings.batchTags);
			const excludedKeys = parseCsvList(this.settings.excludedFrontmatterKeys);
			const customPatterns = parsePatternList(this.settings.customSecretPatterns);

			const files = this.app.vault
				.getMarkdownFiles()
				.slice()
				.sort((a, b) => a.path.localeCompare(b.path));

			const allChunks: RagChunk[] = [];
			let notesScanned = 0;
			let redactedCount = 0;

			for (const file of files) {
				if (!file || typeof file.path !== 'string') continue;
				// Pre-filter by folder and exportFolder before reading file contents.
				if (!matchesCorpusScope(file.path, [], includeFolders, [], exportFolder)) {
					continue;
				}
				const content = await this.safeReadFile(file);
				if (content === null) {
					continue;
				}
				if (includeTags.length > 0) {
					const tags = extractNoteTags(content);
					if (!matchesCorpusScope(file.path, tags, includeFolders, includeTags, exportFolder)) {
						continue;
					}
				}
				notesScanned += 1;
				const res = chunkMarkdownNote({
					sourcePath: file.path,
					content,
					maxTokens: this.settings.maxTokens,
					overlapTokens: this.settings.overlapTokens,
					excludeFrontmatterKeys: excludedKeys,
					redactSecrets: this.settings.redactSecrets,
					customSecretPatterns: customPatterns,
				});
				allChunks.push(...res.chunks);
				redactedCount += res.redactedCount;
			}

			const manifestPath = `${exportFolder}/corpus-manifest.json`;
			const prevManifest = this.settings.incrementalDiff
				? await this.readExistingManifest(manifestPath)
				: null;
			const diff = diffCorpusChunks(prevManifest, allChunks, new Date().toISOString());

			const chunksToWrite = this.settings.incrementalDiff && prevManifest ? diff.changedChunks : allChunks;
			const jsonlPath = `${exportFolder}/${this.settings.incrementalDiff && prevManifest ? 'corpus-delta.jsonl' : 'corpus.jsonl'}`;
			await this.writeVaultFile(jsonlPath, serializeChunksToJsonl(chunksToWrite));
			await this.writeVaultFile(manifestPath, `${JSON.stringify(diff.manifest, null, 2)}\n`);

			let markdownPackCount = 0;
			if (this.settings.exportMarkdownPacks) {
				const chunksDir = `${exportFolder}/chunks`;
				const expectedPackPaths = new Set(allChunks.map((c) => `${chunksDir}/${chunkIdToPackFilename(c)}`));

				// Prune stale or deleted Markdown chunk pack files from previous runs.
				for (const existingFile of this.app.vault.getMarkdownFiles()) {
					const normExisting = normalizeVaultPath(existingFile.path);
					if (normExisting.startsWith(`${chunksDir}/`) && !expectedPackPaths.has(normExisting)) {
						await this.app.fileManager.trashFile(existingFile);
					}
				}

				const changedIds = new Set(chunksToWrite.map((c) => c.id));
				for (const chunk of allChunks) {
					const packPath = `${chunksDir}/${chunkIdToPackFilename(chunk)}`;
					if (changedIds.has(chunk.id) || !this.app.vault.getAbstractFileByPath(packPath)) {
						await this.writeVaultFile(packPath, serializeChunkToMarkdownPack(chunk));
						markdownPackCount += 1;
					}
				}
			}

			const modal = this.trackModal(
				new BatchCorpusModal(this.app, {
					notesScanned,
					totalChunks: allChunks.length,
					redactedCount,
					jsonlPath,
					manifestPath,
					markdownPackCount,
					diff,
					chunks: allChunks,
				}),
			);
			modal.open();
		} catch (err: unknown) {
			new Notice(`Batch corpus compilation failed: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			this.isCompiling = false;
		}
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };
