import { Modal, Notice, type App } from 'obsidian';
import { proNoticeKind, renderProValueCard } from './license/github-obsidian';
import type { SponsorsManager } from './license/index';
import {
	buildTokenHistogram,
	chunkMarkdownNote,
	parseCsvList,
	parsePatternList,
	serializeChunksToJsonl,
	type ChunkNoteResult,
	type CorpusDiffResult,
	type RagChunk,
} from './chunker-core';
import { PLUGIN_ID, PRO_UI, isPro } from './pro';
import type { VaultRagChunkerSettings } from './settings';

export interface ChunkPreviewOptions {
	sourcePath: string;
	content: string;
	settings: VaultRagChunkerSettings;
	pro: SponsorsManager | null;
	onExportJsonl: (chunks: readonly RagChunk[], sourcePath: string) => Promise<string>;
}

const TOKEN_PRESETS = [256, 512, 1024] as const;
const OVERLAP_PRESETS = [0, 32, 64, 128] as const;

/** Free-tier live Chunk Preview modal for the active Markdown note. */
export class ChunkPreviewModal extends Modal {
	private maxTokens: number;
	private overlapTokens: number;
	private lastResult: ChunkNoteResult | null = null;

	constructor(app: App, private readonly options: ChunkPreviewOptions) {
		super(app);
		this.maxTokens = options.settings.maxTokens;
		this.overlapTokens = options.settings.overlapTokens;
	}

	onOpen(): void {
		this.modalEl.addClass('vrc-modal');
		this.setTitle(`RAG chunks: ${this.options.sourcePath}`);
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private compute(): ChunkNoteResult {
		const proActive = isPro();
		const res = chunkMarkdownNote({
			sourcePath: this.options.sourcePath,
			content: this.options.content,
			maxTokens: this.maxTokens,
			overlapTokens: Math.min(this.overlapTokens, Math.max(0, this.maxTokens - 1)),
			excludeFrontmatterKeys: proActive ? parseCsvList(this.options.settings.excludedFrontmatterKeys) : [],
			redactSecrets: proActive ? this.options.settings.redactSecrets : false,
			customSecretPatterns: proActive ? parsePatternList(this.options.settings.customSecretPatterns) : [],
		});
		this.lastResult = res;
		return res;
	}

	private renderHistogram(containerEl: HTMLElement, chunks: readonly RagChunk[]): void {
		const buckets = buildTokenHistogram(chunks);
		const wrap = containerEl.createDiv({ cls: 'vrc-histogram' });
		wrap.createEl('h4', { text: 'Token distribution', cls: 'vrc-section-title' });
		for (const bucket of buckets) {
			const row = wrap.createDiv({ cls: 'vrc-hist-row' });
			row.createSpan({ text: bucket.label, cls: 'vrc-hist-label' });
			const track = row.createDiv({ cls: 'vrc-hist-track' });
			const fill = track.createDiv({ cls: 'vrc-hist-fill' });
			fill.setCssProps({ '--vrc-pct': `${bucket.percent}%` });
			row.createSpan({ text: `${bucket.count} (${bucket.percent}%)`, cls: 'vrc-hist-count' });
		}
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();

		const result = this.compute();

		// Interactive ceiling & overlap controls
		const controls = contentEl.createDiv({ cls: 'vrc-controls' });

		const ceilingGroup = controls.createDiv({ cls: 'vrc-control-group' });
		ceilingGroup.createSpan({ text: 'Token ceiling:', cls: 'vrc-control-label' });
		for (const preset of TOKEN_PRESETS) {
			const btn = ceilingGroup.createEl('button', {
				text: String(preset),
				cls: preset === this.maxTokens ? 'vrc-pill is-active' : 'vrc-pill',
				attr: { type: 'button', 'data-ceiling': String(preset) },
			});
			btn.addEventListener('click', () => {
				this.maxTokens = preset;
				if (this.overlapTokens >= this.maxTokens) {
					this.overlapTokens = Math.floor(this.maxTokens / 4);
				}
				this.render();
			});
		}

		const overlapGroup = controls.createDiv({ cls: 'vrc-control-group' });
		overlapGroup.createSpan({ text: 'Overlap:', cls: 'vrc-control-label' });
		for (const preset of OVERLAP_PRESETS) {
			const btn = overlapGroup.createEl('button', {
				text: String(preset),
				cls: preset === this.overlapTokens ? 'vrc-pill is-active' : 'vrc-pill',
				attr: { type: 'button', 'data-overlap': String(preset) },
			});
			btn.addEventListener('click', () => {
				this.overlapTokens = preset;
				this.render();
			});
		}

		// Summary metrics bar
		const statsRow = contentEl.createDiv({ cls: 'vrc-stats-row' });
		statsRow.createSpan({ text: `Chunks: ${result.stats.count}`, cls: 'vrc-stat' });
		statsRow.createSpan({ text: `Min: ${result.stats.minTokens}`, cls: 'vrc-stat' });
		statsRow.createSpan({ text: `Avg: ${result.stats.avgTokens}`, cls: 'vrc-stat' });
		statsRow.createSpan({ text: `Max: ${result.stats.maxTokens}`, cls: 'vrc-stat' });
		statsRow.createSpan({ text: `Code fences: ${result.stats.codeBlocksPreserved}`, cls: 'vrc-stat' });
		if (result.stats.oversizedChunks > 0) {
			statsRow.createSpan({ text: `Oversized: ${result.stats.oversizedChunks}`, cls: 'vrc-stat' });
		}
		statsRow.createSpan({
			text: `EOL: ${result.lineEnding === '\r\n' ? 'CRLF' : 'LF'}`,
			cls: 'vrc-stat',
		});

		// Primary action buttons
		const actions = contentEl.createDiv({ cls: 'vrc-actions' });
		const copyBtn = actions.createEl('button', {
			text: 'Copy JSONL',
			cls: 'mod-cta vrc-copy-btn',
			attr: { type: 'button' },
		});
		copyBtn.addEventListener('click', () => {
			const jsonl = serializeChunksToJsonl(this.lastResult?.chunks ?? []);
			if (!jsonl) {
				new Notice('No chunks to copy.');
				return;
			}
			void navigator.clipboard.writeText(jsonl).then(
				() => {
					if (this.options.settings.showConfirmationNotices) {
						new Notice(`Copied ${result.chunks.length} chunk(s) as JSONL.`);
					}
				},
				() => {
					new Notice('Could not write JSONL to clipboard.');
				},
			);
		});

		const exportBtn = actions.createEl('button', {
			text: 'Export JSONL',
			cls: 'vrc-export-btn',
			attr: { type: 'button' },
		});
		exportBtn.addEventListener('click', () => {
			const chunks = this.lastResult?.chunks ?? [];
			if (chunks.length === 0) {
				new Notice('No chunks to export.');
				return;
			}
			exportBtn.disabled = true;
			void this.options
				.onExportJsonl(chunks, this.options.sourcePath)
				.then((savedPath) => {
					if (this.options.settings.showConfirmationNotices) {
						new Notice(`Exported ${chunks.length} chunk(s) to ${savedPath}.`);
					}
				})
				.catch((err: unknown) => {
					new Notice(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
				})
				.finally(() => {
					exportBtn.disabled = false;
				});
		});

		if (isPro()) { this.renderHistogram(contentEl, result.chunks); }

		// Chunk cards list
		const list = contentEl.createDiv({ cls: 'vrc-chunk-list' });
		if (result.chunks.length === 0) {
			list.createEl('p', {
				text: 'This note has no body content to chunk.',
				cls: 'vrc-empty',
			});
		} else {
			result.chunks.forEach((chunk, index) => {
				const card = list.createDiv({
					cls: 'vrc-chunk-card',
					attr: { 'data-chunk-index': String(index) },
				});
				const header = card.createDiv({ cls: 'vrc-chunk-header' });
				header.createSpan({ text: `#${index + 1}`, cls: 'vrc-chunk-num' });
				header.createSpan({ text: chunk.heading_path, cls: 'vrc-chunk-path' });
				header.createSpan({ text: `${chunk.tokens} tok`, cls: 'vrc-chunk-tokens' });
				header.createSpan({ text: chunk.sha256.slice(0, 8), cls: 'vrc-chunk-hash' });

				const metaKeys = Object.keys(chunk.metadata);
				if (metaKeys.length > 0) {
					card.createDiv({
						text: `Metadata: ${metaKeys.join(', ')}`,
						cls: 'vrc-chunk-meta',
					});
				}

				const previewText =
					chunk.text.length > 360 ? `${chunk.text.slice(0, 360)}...` : chunk.text;
				card.createEl('pre', { cls: 'vrc-chunk-body' }).createEl('code', {
					text: previewText,
				});
			});
		}

		if (!this.options.pro || proNoticeKind(this.options.pro) === 'pitch') {
			renderProValueCard(contentEl, {
				pluginId: PLUGIN_ID,
				surface: 'preview-modal',
				detail: PRO_UI.proSummary,
			});
		}
	}
}

export interface BatchCorpusSummary {
	notesScanned: number;
	totalChunks: number;
	redactedCount: number;
	jsonlPath: string;
	manifestPath: string;
	markdownPackCount: number;
	diff: CorpusDiffResult;
	chunks: RagChunk[];
}

/** Pro modal showing batch corpus compilation results, incremental diff counts, and token histogram. */
export class BatchCorpusModal extends Modal {
	constructor(app: App, private readonly summary: BatchCorpusSummary) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('vrc-modal');
		this.setTitle('Batch RAG corpus compiled');
		const { contentEl } = this;
		contentEl.empty();

		const stats = contentEl.createDiv({ cls: 'vrc-stats-row' });
		stats.createSpan({ text: `Notes: ${this.summary.notesScanned}`, cls: 'vrc-stat' });
		stats.createSpan({ text: `Chunks: ${this.summary.totalChunks}`, cls: 'vrc-stat' });
		stats.createSpan({ text: `Added: ${this.summary.diff.added.length}`, cls: 'vrc-stat' });
		stats.createSpan({ text: `Modified: ${this.summary.diff.modified.length}`, cls: 'vrc-stat' });
		stats.createSpan({ text: `Unchanged: ${this.summary.diff.unchanged.length}`, cls: 'vrc-stat' });
		stats.createSpan({ text: `Removed: ${this.summary.diff.removedIds.length}`, cls: 'vrc-stat' });
		stats.createSpan({ text: `Redacted: ${this.summary.redactedCount}`, cls: 'vrc-stat' });

		const paths = contentEl.createDiv({ cls: 'vrc-batch-paths' });
		paths.createEl('p', { text: `JSONL output: ${this.summary.jsonlPath}` });
		paths.createEl('p', { text: `Manifest: ${this.summary.manifestPath}` });
		if (this.summary.markdownPackCount > 0) {
			paths.createEl('p', { text: `Markdown chunk packs written: ${this.summary.markdownPackCount}` });
		}

		const buckets = buildTokenHistogram(this.summary.chunks);
		const hist = contentEl.createDiv({ cls: 'vrc-histogram' });
		hist.createEl('h4', { text: 'Chunk-size distribution', cls: 'vrc-section-title' });
		for (const bucket of buckets) {
			const row = hist.createDiv({ cls: 'vrc-hist-row' });
			row.createSpan({ text: bucket.label, cls: 'vrc-hist-label' });
			const track = row.createDiv({ cls: 'vrc-hist-track' });
			const fill = track.createDiv({ cls: 'vrc-hist-fill' });
			fill.setCssProps({ '--vrc-pct': `${bucket.percent}%` });
			row.createSpan({ text: `${bucket.count} (${bucket.percent}%)`, cls: 'vrc-hist-count' });
		}

		const actions = contentEl.createDiv({ cls: 'vrc-actions' });
		const copyDeltaBtn = actions.createEl('button', {
			text: 'Copy changed chunks JSONL',
			cls: 'mod-cta',
			attr: { type: 'button' },
		});
		copyDeltaBtn.addEventListener('click', () => {
			const jsonl = serializeChunksToJsonl(this.summary.diff.changedChunks);
			if (!jsonl) {
				new Notice('No changed chunks to copy.');
				return;
			}
			void navigator.clipboard.writeText(jsonl).then(
				() => new Notice(`Copied ${this.summary.diff.changedChunks.length} changed chunk(s) as JSONL.`),
				() => new Notice('Could not copy JSONL to clipboard.'),
			);
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
