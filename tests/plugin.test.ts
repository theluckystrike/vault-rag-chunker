import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { App, TFile } from 'obsidian-test-mocks/obsidian';
import type { SponsorsManager } from '../src/license/index';
import {
	PRO_MONTHLY_CHECKOUT_URL_V2,
	PRO_SPONSOR_CHECKOUT_URL_V2,
	TIER2_CUTOFF_MS,
	monthlySponsorUrl,
	sponsorUrl,
} from '../src/license/github';
import { PRO_VALUE_HEADLINE, missingGates } from '../src/license/github-obsidian';
import VaultRagChunkerPlugin from '../src/main';
import { PRO_FEATURES } from '../src/pro-features';
import { PLUGIN_ID, SPONSORS, bindPro, proGoUrl, resetPro } from '../src/pro';
import { DEFAULT_SETTINGS, VaultRagChunkerSettingTab, normalizeSettings } from '../src/settings';
import { whatProFeatures } from '../src/what-pro';

const PRODUCT_DIR = join(__dirname, '..');

describe('VaultRagChunkerPlugin settings, Pro gates, and What Pro adds', () => {
	it('normalizes settings safely and clamps bounds without clobbering overlap', () => {
		const s = normalizeSettings({
			maxTokens: 10,
			overlapTokens: 999,
			exportFolder: '/Exports//RAG/',
			showConfirmationNotices: false,
		});
		expect(s.maxTokens).toBe(64);
		expect(s.overlapTokens).toBe(512);
		expect(s.exportFolder).toBe('Exports/RAG');
		expect(s.showConfirmationNotices).toBe(false);
		expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
	});

	it('preserves overlapTokens while user types a new Token ceiling in Settings', async () => {
		resetPro();
		const app = App.createConfigured__();
		const manifest = JSON.parse(readFileSync(join(PRODUCT_DIR, 'manifest.json'), 'utf8'));
		const plugin = new VaultRagChunkerPlugin(app as never, manifest);
		await plugin.onload();
		plugin.settings = normalizeSettings({ maxTokens: 512, overlapTokens: 128 });
		const tab = new VaultRagChunkerSettingTab(app as never, plugin);

		// Simulate keystrokes typing "1024": "1", "10", "102", "1024"
		await tab.setControlValue('maxTokensText', '1');
		expect(plugin.settings.maxTokens).toBe(512);
		expect(plugin.settings.overlapTokens).toBe(128);
		await tab.setControlValue('maxTokensText', '1024');
		expect(plugin.settings.maxTokens).toBe(1024);
		expect(plugin.settings.overlapTokens).toBe(128);

		plugin.onunload();
	});

	it('has every Pro feature gate present in source files', () => {
		const missing = missingGates(PRO_FEATURES, (rel) => {
			try {
				return readFileSync(join(PRODUCT_DIR, rel), 'utf8');
			} catch {
				return null;
			}
		});
		expect(missing).toEqual([]);
	});

	it('uses /pro/go attribution URLs and zero hardcoded GitHub Sponsors URLs in src/', () => {
		expect(proGoUrl('settings')).toBe(`https://notemods.com/pro/go?p=${PLUGIN_ID}&s=settings`);
		expect(proGoUrl('preview-modal')).toBe(`https://notemods.com/pro/go?p=${PLUGIN_ID}&s=preview-modal`);
		for (const file of ['src/main.ts', 'src/modals.ts', 'src/pro.ts', 'src/settings.ts', 'src/what-pro.ts']) {
			const content = readFileSync(join(PRODUCT_DIR, file), 'utf8');
			expect(content).not.toContain('github.com/sponsors');
		}
	});

	it('runs all What Pro adds interactive demos without throwing', () => {
		const features = whatProFeatures();
		expect(features.length).toBe(4);
		for (const f of features) {
			const el = document.createElement('div');
			expect(() => f.demo(el)).not.toThrow();
			expect(el.textContent?.trim().length).toBeGreaterThan(20);
		}
	});

	it('loads and unloads cleanly and exports active note chunks', async () => {
		resetPro();
		const app = App.createConfigured__();
		const manifest = JSON.parse(readFileSync(join(PRODUCT_DIR, 'manifest.json'), 'utf8'));
		const plugin = new VaultRagChunkerPlugin(app as never, manifest);
		await plugin.onload();

		await app.vault.createFolder('Docs');
		const file = await app.vault.create('Docs/Sample.md', '---\ntitle: Sample\n---\n## Overview\nHello RAG chunker.\n');
		(app.workspace as unknown as { getActiveFile: () => TFile | null }).getActiveFile = () => file as unknown as TFile;

		await plugin.exportActiveNoteJsonl();
		const exported = app.vault.getAbstractFileByPath('RAG-Exports/Docs-Sample.chunks.jsonl');
		expect(exported).toBeTruthy();

		plugin.onunload();
	});

	it('compiles batch corpus in Pro mode and prunes stale Markdown chunk packs on re-run', async () => {
		resetPro();
		const app = App.createConfigured__();
		const manifest = JSON.parse(readFileSync(join(PRODUCT_DIR, 'manifest.json'), 'utf8'));
		const plugin = new VaultRagChunkerPlugin(app as never, manifest);
		await plugin.onload();

		const fakePro = {
			isPro: () => true,
			onChange: () => () => undefined,
		} as unknown as SponsorsManager;
		bindPro(fakePro);

		await app.vault.createFolder('Docs');
		const noteA = await app.vault.create('Docs/Alpha.md', '## First\nOriginal alpha content.\n');
		await app.vault.create('Docs/Beta.md', '## Second\nBeta content.\n');

		await plugin.compileBatchCorpus();
		const initialPacks = app.vault.getMarkdownFiles().filter((f) => f.path.startsWith('RAG-Exports/chunks/'));
		expect(initialPacks.length).toBe(2);

		// Edit Alpha and re-compile: stale Alpha pack must be pruned so only 2 current packs remain.
		await app.vault.modify(noteA, '## First\nUpdated alpha content.\n');
		await plugin.compileBatchCorpus();
		const updatedPacks = app.vault.getMarkdownFiles().filter((f) => f.path.startsWith('RAG-Exports/chunks/'));
		expect(updatedPacks.length).toBe(2);
		expect(app.vault.getAbstractFileByPath('RAG-Exports/corpus-delta.jsonl')).toBeTruthy();

		plugin.onunload();
	});

	it('exposes dual $29 lifetime and $9/mo recurring checkout URLs with TIER2_CUTOFF_MS and 278+ copy', () => {
		expect(TIER2_CUTOFF_MS).toBe(Date.parse('2026-12-04T00:00:00Z'));
		expect(PRO_SPONSOR_CHECKOUT_URL_V2).toContain('tier_id=690565&frequency=one-time');
		expect(PRO_MONTHLY_CHECKOUT_URL_V2).toContain('tier_id=690564&frequency=recurring');
		expect(sponsorUrl({ ...SPONSORS, source: PLUGIN_ID })).toContain('tier_id=690565&frequency=one-time');
		expect(monthlySponsorUrl({ ...SPONSORS, source: PLUGIN_ID })).toContain('tier_id=690564&frequency=recurring');
		expect(PRO_VALUE_HEADLINE).toContain('278+');
	});

	it('skips unreadable files defensively during batch corpus compilation', async () => {
		resetPro();
		const app = App.createConfigured__();
		const manifest = JSON.parse(readFileSync(join(PRODUCT_DIR, 'manifest.json'), 'utf8'));
		const plugin = new VaultRagChunkerPlugin(app as never, manifest);
		await plugin.onload();

		bindPro({
			isPro: () => true,
			onChange: () => () => undefined,
		} as unknown as SponsorsManager);

		await app.vault.createFolder('Docs');
		await app.vault.create('Docs/Good.md', '## Good\nReadable content.\n');
		await app.vault.create('Docs/Broken.md', '## Broken\nWill throw.\n');

		const origCachedRead = app.vault.cachedRead.bind(app.vault);
		app.vault.cachedRead = async (file: TFile) => {
			if (file.path === 'Docs/Broken.md') {
				throw new Error('ENOENT');
			}
			return origCachedRead(file);
		};

		await plugin.compileBatchCorpus();
		const corpusFile = app.vault.getAbstractFileByPath('RAG-Exports/corpus.jsonl') as TFile;
		expect(corpusFile).toBeTruthy();
		const jsonl = await app.vault.read(corpusFile);
		expect(jsonl).toContain('Docs/Good.md');
		expect(jsonl).not.toContain('Docs/Broken.md');

		plugin.onunload();
	});
});
