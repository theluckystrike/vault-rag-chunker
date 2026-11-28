import { browser, expect } from '@wdio/globals';
import { pluginId, reloadPlugin } from './load';

describe('Vault RAG Chunker end-to-end', () => {
	it('loads and reloads without console errors', async () => {
		const state = await reloadPlugin(pluginId);
		expect(state.enabled).toBe(true);
		expect(state.reloaded).toBe(true);
		expect(state.errors).toEqual([]);
	});

	it('opens the Settings tab without errors and renders ProValueCard /pro/go link', async () => {
		await browser.executeObsidian(({ app }) => {
			const setting = (app as unknown as {
				setting: { open: () => void; openTabById: (id: string) => void };
			}).setting;
			setting.open();
			setting.openTabById('vault-rag-chunker');
		});

		await browser.waitUntil(
			async () =>
				await browser.executeObsidian(({ app }) => {
					const setting = (app as unknown as {
						setting: { activeTab?: { containerEl?: HTMLElement } };
					}).setting;
					const el =
						setting.activeTab?.containerEl ??
						document.querySelector<HTMLElement>('.modal.mod-settings .vertical-tab-content');
					return Boolean(el?.textContent?.includes('Chunking and export'));
				}),
			{ timeout: 5000, timeoutMsg: 'Settings tab content did not render' },
		);

		const result = await browser.executeObsidian(({ app }) => {
			const setting = (app as unknown as {
				setting: { activeTab?: { containerEl?: HTMLElement }; close: () => void };
			}).setting;
			const el =
				setting.activeTab?.containerEl ??
				document.querySelector<HTMLElement>('.modal.mod-settings .vertical-tab-content');
			const text = el?.textContent ?? '';
			const cta = el?.querySelector<HTMLAnchorElement>('a.pf-pro-value-card-cta');
			const href = cta?.getAttribute('href') ?? '';
			setting.close();
			return { text, href };
		});

		expect(result.text).toContain('Chunking and export');
		expect(result.text).toContain('Token ceiling');
		expect(result.text).toContain('Batch corpus compiler (Pro)');
		expect(result.href).toBe('https://notemods.com/pro/go?p=vault-rag-chunker&s=settings');
	});

	it('previews chunks for the active note, switches token ceiling, and exports valid JSONL', async () => {
		await browser.executeObsidian(async ({ app }) => {
			if (!app.vault.getAbstractFileByPath('Docs')) {
				await app.vault.createFolder('Docs');
			}
			const sampleNote = [
				'---',
				'title: Retrieval Architecture',
				'tags: [rag, local]',
				'---',
				'## Heading Aware Splitting',
				'Keep semantic sections together so embeddings retain hierarchy.',
				'',
				'```ts',
				'// # not a heading',
				'export const ceiling = 512;',
				'```',
				'',
				'### Metadata Preservation',
				'Every chunk carries YAML frontmatter metadata and a deterministic SHA-256 hash.',
			].join('\n');

			const existing = app.vault.getAbstractFileByPath('Docs/Retrieval Architecture.md');
			if (existing) await app.vault.modify(existing as never, sampleNote);
			else await app.vault.create('Docs/Retrieval Architecture.md', sampleNote);

			const file = app.vault.getAbstractFileByPath('Docs/Retrieval Architecture.md');
			if (file) {
				await app.workspace.getLeaf(false).openFile(file as never);
			}

			(app as unknown as { commands: { executeCommandById: (id: string) => void } }).commands.executeCommandById(
				'vault-rag-chunker:preview-active-note-chunks',
			);
		});

		await browser.waitUntil(
			async () =>
				await browser.execute(() => document.querySelectorAll('.vrc-modal .vrc-chunk-card').length >= 2),
			{ timeout: 6000, timeoutMsg: 'Chunk Preview modal did not render chunk cards' },
		);

		try {
			const modalState = await browser.execute(() => {
				const statsText = document.querySelector('.vrc-modal .vrc-stats-row')?.textContent ?? '';
				const paths = Array.from(document.querySelectorAll('.vrc-modal .vrc-chunk-path')).map(
					(el) => el.textContent ?? '',
				);
				const upgradeHref =
					document.querySelector<HTMLAnchorElement>('.vrc-modal a.pf-pro-value-card-cta')?.getAttribute('href') ??
					'';
				document.querySelector<HTMLButtonElement>('.vrc-modal button[data-ceiling="256"]')?.click();
				document.querySelector<HTMLButtonElement>('.vrc-modal .vrc-export-btn')?.click();
				return { statsText, paths, upgradeHref };
			});

			expect(modalState.statsText).toContain('Chunks:');
			expect(modalState.statsText).toContain('Code fences: 1');
			expect(modalState.paths).toContain('Retrieval Architecture > Heading Aware Splitting');
			expect(modalState.paths).toContain('Retrieval Architecture > Heading Aware Splitting > Metadata Preservation');
			expect(modalState.upgradeHref).toBe('https://notemods.com/pro/go?p=vault-rag-chunker&s=preview-modal');

			await browser.waitUntil(
				async () => {
					const jsonl = await browser.executeObsidian(async ({ app }) => {
						const out = app.vault.getAbstractFileByPath('RAG-Exports/Docs-Retrieval-Architecture.chunks.jsonl');
						return out ? await app.vault.read(out as never) : '';
					});
					return jsonl.includes('"heading_path":"Retrieval Architecture > Heading Aware Splitting"') && jsonl.includes('"sha256":');
				},
				{ timeout: 6000, timeoutMsg: 'Exported JSONL file was not written' },
			);
		} finally {
			await browser.execute(() => {
				document.querySelectorAll<HTMLElement>('.modal-close-button').forEach((btn) => btn.click());
				document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
			});
		}
	});

	it('opens What Pro adds modal and runs all interactive demos without errors', async () => {
		await browser.executeObsidian(({ app }) => {
			(app as unknown as { commands: { executeCommandById: (id: string) => void } }).commands.executeCommandById(
				'vault-rag-chunker:what-pro-adds',
			);
		});

		await browser.waitUntil(
			async () =>
				await browser.execute(() =>
					Array.from(document.querySelectorAll('.modal-title')).some((el) =>
						Boolean(el.textContent?.includes('What Pro adds')),
					),
				),
			{ timeout: 5000, timeoutMsg: 'What Pro adds modal did not open' },
		);

		const result = await browser.execute(() => {
			const modal = Array.from(document.querySelectorAll<HTMLElement>('.modal')).find((m) =>
				Boolean(m.querySelector('.modal-title')?.textContent?.includes('What Pro adds')),
			);
			const title = modal?.querySelector('.modal-title')?.textContent ?? '';
			const tryBtns = Array.from(modal?.querySelectorAll<HTMLButtonElement>('button') ?? []).filter(
				(b) => b.textContent?.trim() === 'Try it',
			);
			for (const btn of tryBtns) btn.click();
			const bodyText = modal?.querySelector('.modal-content')?.textContent ?? '';
			modal?.querySelector<HTMLElement>('.modal-close-button')?.click();
			return { title, demoCount: tryBtns.length, bodyText };
		});

		expect(result.title).toContain('What Pro adds');
		expect(result.demoCount).toBe(4);
		expect(result.bodyText).toContain('Markdown pack preview');
		expect(result.bodyText).toContain('changedChunks to re-emit');
		expect(result.bodyText).toContain('[REDACTED]');
		expect(result.bodyText).toContain('0-128');
	});
});
