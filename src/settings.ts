import { PluginSettingTab, Setting, type App, type SettingDefinitionItem } from 'obsidian';
import {
	proNoticeKind,
	redrawKeepFocus,
	renderProValueCard,
	sponsorsSettingItemsWithWhatPro,
} from './license/github-obsidian';
import { helloSettingItems } from './hello/settings';
import { DEFAULT_EXCLUDED_FRONTMATTER_KEYS, normalizeVaultPath } from './chunker-core';
import {
	BATCH_CORPUS_PRO_LEAD,
	INCREMENTAL_DIFF_PRO_LEAD,
	PLUGIN_ID,
	PRO_LABEL,
	PRO_UI,
	SECRET_FILTER_PRO_LEAD,
	isPro,
	proNotice,
} from './pro';
import type VaultRagChunkerPlugin from './main';

export interface VaultRagChunkerSettings {
	maxTokens: number;
	overlapTokens: number;
	exportFolder: string;
	showConfirmationNotices: boolean;
	/** Pro: comma-separated folders to include in batch corpus compilation (blank = entire vault). */
	batchFolders: string;
	/** Pro: comma-separated tags to include in batch corpus compilation (blank = all tags). */
	batchTags: string;
	/** Pro: emit individual Markdown chunk pack files alongside JSONL. */
	exportMarkdownPacks: boolean;
	/** Pro: track content hashes in corpus-manifest.json and only re-emit changed chunks. */
	incrementalDiff: boolean;
	/** Pro: comma-separated frontmatter keys excluded from chunk metadata. */
	excludedFrontmatterKeys: string;
	/** Pro: redact matching API keys, tokens, and private keys before export. */
	redactSecrets: boolean;
	/** Pro: newline- or comma-separated custom regex patterns to redact as [REDACTED]. */
	customSecretPatterns: string;
}

export const DEFAULT_SETTINGS: VaultRagChunkerSettings = {
	maxTokens: 512,
	overlapTokens: 64,
	exportFolder: 'RAG-Exports',
	showConfirmationNotices: true,
	batchFolders: '',
	batchTags: '',
	exportMarkdownPacks: true,
	incrementalDiff: true,
	excludedFrontmatterKeys: DEFAULT_EXCLUDED_FRONTMATTER_KEYS.join(', '),
	redactSecrets: true,
	customSecretPatterns: '',
};

function normalizePositiveInt(raw: unknown, fallback: number, min: number, max: number): number {
	const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN;
	if (!Number.isFinite(num)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(num)));
}

export function normalizeSettings(raw: unknown): VaultRagChunkerSettings {
	const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	const maxTokens = normalizePositiveInt(obj.maxTokens, DEFAULT_SETTINGS.maxTokens, 64, 8192);
	// Keep overlapTokens independent of maxTokens during editing so typing a new ceiling never clobbers overlap.
	// Runtime chunking safely clamps effective overlap to maxTokens - 1.
	const overlapTokens = normalizePositiveInt(obj.overlapTokens, DEFAULT_SETTINGS.overlapTokens, 0, 512);
	const exportFolder =
		typeof obj.exportFolder === 'string'
			? normalizeVaultPath(obj.exportFolder) || DEFAULT_SETTINGS.exportFolder
			: DEFAULT_SETTINGS.exportFolder;

	return {
		maxTokens,
		overlapTokens,
		exportFolder,
		showConfirmationNotices: obj.showConfirmationNotices !== false,
		batchFolders: typeof obj.batchFolders === 'string' ? obj.batchFolders.trim() : DEFAULT_SETTINGS.batchFolders,
		batchTags: typeof obj.batchTags === 'string' ? obj.batchTags.trim() : DEFAULT_SETTINGS.batchTags,
		exportMarkdownPacks: obj.exportMarkdownPacks !== false,
		incrementalDiff: obj.incrementalDiff !== false,
		excludedFrontmatterKeys:
			typeof obj.excludedFrontmatterKeys === 'string'
				? obj.excludedFrontmatterKeys.trim()
				: DEFAULT_SETTINGS.excludedFrontmatterKeys,
		redactSecrets: obj.redactSecrets !== false,
		customSecretPatterns:
			typeof obj.customSecretPatterns === 'string'
				? obj.customSecretPatterns.trim()
				: DEFAULT_SETTINGS.customSecretPatterns,
	};
}

export class VaultRagChunkerSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: VaultRagChunkerPlugin) {
		super(app, plugin);
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			...(this.plugin.hello ? helloSettingItems(this.plugin.hello) : []),
			{
				type: 'group',
				heading: 'Chunking and export',
				items: [
					{
						name: 'Token ceiling',
						desc: 'Maximum estimated tokens per chunk (64 to 8192). Common presets are 256, 512, and 1024.',
						control: {
							type: 'text',
							key: 'maxTokensText',
							placeholder: '512',
						},
					},
					{
						name: 'Overlap tokens',
						desc: 'Trailing prose tokens carried into the next chunk within the same heading section (0 to 512).',
						control: {
							type: 'text',
							key: 'overlapTokensText',
							placeholder: '64',
						},
					},
					{
						name: 'Export folder',
						desc: 'Vault folder where JSONL exports, manifests, and chunk packs are saved. Excluded from batch scans.',
						control: {
							type: 'text',
							key: 'exportFolder',
							placeholder: 'RAG-Exports',
						},
					},
					{
						name: 'Show confirmation notices',
						desc: 'Display a short status notice after copying or exporting chunks.',
						control: {
							type: 'toggle',
							key: 'showConfirmationNotices',
						},
					},
				],
			},
			{
				type: 'group',
				heading: `Batch corpus compiler (${PRO_LABEL})`,
				items: [
					{
						name: 'Included folders',
						desc: 'Comma-separated folders to compile into a corpus (for example Docs, Projects). Leave blank for the whole vault.',
						control: {
							type: 'text',
							key: 'batchFolders',
							placeholder: 'Docs, Knowledge',
						},
					},
					{
						name: 'Included tags',
						desc: 'Comma-separated tags to filter notes for batch compilation (for example rag, evergreen). Leave blank for all notes.',
						control: {
							type: 'text',
							key: 'batchTags',
							placeholder: 'rag, evergreen',
						},
					},
					{
						name: 'Export Markdown chunk packs',
						desc: 'Write standalone .md chunk files with frontmatter alongside the deterministic corpus JSONL.',
						control: {
							type: 'toggle',
							key: 'exportMarkdownPacks',
						},
					},
					{
						name: 'Incremental content-hash diffing',
						desc: 'Compare chunk hashes against corpus-manifest.json and only re-emit added or modified chunks.',
						control: {
							type: 'toggle',
							key: 'incrementalDiff',
						},
					},
					{
						name: 'Excluded frontmatter keys',
						desc: 'Comma-separated YAML frontmatter keys stripped from chunk metadata before export.',
						control: {
							type: 'text',
							key: 'excludedFrontmatterKeys',
							placeholder: 'api_key, secret, token, password',
						},
					},
					{
						name: 'Redact secrets before export',
						desc: 'Replace detected API keys, GitHub tokens, AWS keys, Bearer tokens, and private keys with [REDACTED].',
						control: {
							type: 'toggle',
							key: 'redactSecrets',
						},
					},
					{
						name: 'Custom secret patterns',
						desc: 'Optional newline-separated regular expressions redacted as [REDACTED] during compilation.',
						render: (setting: Setting) => {
							setting
								.setName('Custom secret patterns')
								.setDesc('Optional newline-separated regular expressions redacted as [REDACTED] during compilation.')
								.addTextArea((area) => {
									area.inputEl.rows = 3;
									area
										.setPlaceholder('INTERNAL-[0-9]{6}\nSECRET-[A-Z]{4,8}')
										.setValue(isPro() ? this.plugin.settings.customSecretPatterns : '')
										.onChange((val) => {
											if (!isPro()) {
												proNotice(SECRET_FILTER_PRO_LEAD);
												area.setValue('');
												return;
											}
											this.plugin.settings = normalizeSettings({
												...this.plugin.settings,
												customSecretPatterns: val,
											});
											void this.plugin.saveSettings();
										});
								});
						},
					},
				],
			},
			{
				name: 'Pro catalog value',
				visible: () => !this.plugin.pro || proNoticeKind(this.plugin.pro) === 'pitch',
				render: (setting: Setting) => {
					setting.settingEl.empty();
					renderProValueCard(setting.settingEl, {
						pluginId: PLUGIN_ID,
						surface: 'settings',
						detail: PRO_UI.proSummary,
					});
				},
			},
			...(this.plugin.pro
				? sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro())
				: []),
		];
	}

	getControlValue(key: string): unknown {
		if (key === 'maxTokensText') return String(this.plugin.settings.maxTokens);
		if (key === 'overlapTokensText') return String(this.plugin.settings.overlapTokens);
		if (key === 'exportMarkdownPacks' || key === 'incrementalDiff' || key === 'redactSecrets') {
			return isPro() && this.plugin.settings[key];
		}
		if (key === 'excludedFrontmatterKeys' || key === 'batchFolders' || key === 'batchTags') {
			return isPro() ? this.plugin.settings[key] : '';
		}
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === 'maxTokensText') {
			const trimmed = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
			if (!/^\d+$/.test(trimmed)) return;
			const parsed = Number.parseInt(trimmed, 10);
			if (parsed < 64 || parsed > 8192) return;
			this.plugin.settings = normalizeSettings({ ...this.plugin.settings, maxTokens: parsed });
			await this.plugin.saveSettings();
			return;
		}
		if (key === 'overlapTokensText') {
			const trimmed = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
			if (!/^\d+$/.test(trimmed)) return;
			const parsed = Number.parseInt(trimmed, 10);
			if (parsed < 0 || parsed > 512) return;
			this.plugin.settings = normalizeSettings({ ...this.plugin.settings, overlapTokens: parsed });
			await this.plugin.saveSettings();
			return;
		}
		if (key === 'exportFolder' || key === 'showConfirmationNotices') {
			this.plugin.settings = normalizeSettings({ ...this.plugin.settings, [key]: value });
			await this.plugin.saveSettings();
			return;
		}

		if (key === 'batchFolders' || key === 'batchTags' || key === 'exportMarkdownPacks') {
			if (!isPro()) { proNotice(BATCH_CORPUS_PRO_LEAD); redrawKeepFocus(this); return; }
			this.plugin.settings = normalizeSettings({ ...this.plugin.settings, [key]: value });
			await this.plugin.saveSettings();
			return;
		}

		if (key === 'incrementalDiff') {
			if (!isPro()) { proNotice(INCREMENTAL_DIFF_PRO_LEAD); redrawKeepFocus(this); return; }
			this.plugin.settings = normalizeSettings({ ...this.plugin.settings, incrementalDiff: value });
			await this.plugin.saveSettings();
			return;
		}

		if (key === 'excludedFrontmatterKeys' || key === 'redactSecrets' || key === 'customSecretPatterns') {
			if (!isPro()) { proNotice(SECRET_FILTER_PRO_LEAD); redrawKeepFocus(this); return; }
			this.plugin.settings = normalizeSettings({ ...this.plugin.settings, [key]: value });
			await this.plugin.saveSettings();
		}
	}
}
