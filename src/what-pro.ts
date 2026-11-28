import type { App } from 'obsidian';
import type { SponsorsManager } from './license/index';
import {
	demoText,
	showWhatProAdds,
	type WhatProDemoFeature,
	type WhatProModal,
} from './license/github-obsidian';
import {
	buildTokenHistogram,
	chunkMarkdownNote,
	diffCorpusChunks,
	serializeChunkToMarkdownPack,
	serializeChunksToJsonl,
} from './chunker-core';
import { PRO_FEATURES } from './pro-features';
import { PRO_UI, SPONSORS } from './pro';

const SAMPLE_NOTE_A = [
	'---',
	'title: Retrieval Architecture',
	'tags: [rag, architecture]',
	'api_key: ' + 'sk-' + 'demo1234567890abcdef1234',
	'private_notes: Internal draft only',
	'---',
	'## Chunking strategy',
	'Split Markdown notes along heading boundaries while keeping fenced code blocks intact.',
	'',
	'```ts',
	'export const maxTokens = 512;',
	'// # not a heading',
	'```',
	'',
	'### Overlap window',
	'Carry trailing prose words into the next chunk when a section exceeds the token ceiling.',
].join('\n');

const SAMPLE_NOTE_B = [
	'---',
	'title: Embedding Pipeline',
	'tags: [rag, embeddings]',
	'---',
	'## Batch indexing',
	'Compile vault folders into deterministic JSONL with source_path, heading_path, tokens, and sha256.',
].join('\n');

const DEMOS: Record<string, (el: HTMLElement) => void> = {
	'batch-corpus-compiler': (el) => {
		const resA = chunkMarkdownNote({ sourcePath: 'Docs/Retrieval Architecture.md', content: SAMPLE_NOTE_A, maxTokens: 128, overlapTokens: 16 });
		const resB = chunkMarkdownNote({ sourcePath: 'Docs/Embedding Pipeline.md', content: SAMPLE_NOTE_B, maxTokens: 128, overlapTokens: 16 });
		const all = [...resA.chunks, ...resB.chunks];
		const jsonlPreview = serializeChunksToJsonl(all.slice(0, 2)).trim();
		const packPreview = all[0] ? serializeChunkToMarkdownPack(all[0]).trim() : '';
		demoText(
			el,
			`Compiled 2 notes -> ${all.length} deterministic chunks (JSONL + Markdown pack sample):`,
			`${jsonlPreview}\n\n--- Markdown pack preview ---\n${packPreview}`,
		);
	},
	'incremental-hash-diff': (el) => {
		const v1 = chunkMarkdownNote({ sourcePath: 'Docs/Embedding Pipeline.md', content: SAMPLE_NOTE_B, maxTokens: 128, overlapTokens: 16 });
		const initial = diffCorpusChunks(null, v1.chunks, '2026-11-27T00:00:00Z');
		const updatedContent = `${SAMPLE_NOTE_B}\n\n## Evaluation\nMeasure recall@5 on deterministic chunk IDs.`;
		const v2 = chunkMarkdownNote({ sourcePath: 'Docs/Embedding Pipeline.md', content: updatedContent, maxTokens: 128, overlapTokens: 16 });
		const delta = diffCorpusChunks(initial.manifest, v2.chunks, '2026-11-27T00:05:00Z');
		demoText(
			el,
			'Incremental content-hash diff after adding one section:',
			[
				`unchanged: ${delta.unchanged.length}`,
				`modified: ${delta.modified.length}`,
				`added: ${delta.added.length}`,
				`removed: ${delta.removedIds.length}`,
				`changedChunks to re-emit: ${delta.changedChunks.length}`,
			].join('\n'),
		);
	},
	'secret-frontmatter-filter': (el) => {
		const contentWithSecret = `${SAMPLE_NOTE_A}\n\nDeploy token: ${'ghp_' + '1234567890abcdefghij1234567890'}`;
		const res = chunkMarkdownNote({
			sourcePath: 'Docs/Retrieval Architecture.md',
			content: contentWithSecret,
			maxTokens: 256,
			overlapTokens: 0,
			excludeFrontmatterKeys: ['api_key', 'private_notes'],
			redactSecrets: true,
		});
		const sample = res.chunks[res.chunks.length - 1];
		demoText(
			el,
			`Excluded frontmatter keys (api_key, private_notes) and redacted ${res.redactedCount} secret(s):`,
			`metadata: ${JSON.stringify(sample?.metadata ?? {})}\ntext tail: ${sample?.text.slice(-90) ?? ''}`,
		);
	},
	'token-histogram': (el) => {
		const resA = chunkMarkdownNote({ sourcePath: 'Docs/Retrieval Architecture.md', content: SAMPLE_NOTE_A, maxTokens: 64, overlapTokens: 8 });
		const resB = chunkMarkdownNote({ sourcePath: 'Docs/Embedding Pipeline.md', content: SAMPLE_NOTE_B, maxTokens: 64, overlapTokens: 8 });
		const buckets = buildTokenHistogram([...resA.chunks, ...resB.chunks]);
		const lines = buckets.map((b) => {
			const bar = b.count === 0 ? '' : '#'.repeat(Math.max(1, Math.round(b.percent / 5)));
			return `${b.label.padEnd(9)} | ${bar.padEnd(20)} ${b.count} (${b.percent}%)`;
		});
		demoText(el, 'Chunk-size distribution histogram:', lines.join('\n'));
	},
};

export function whatProFeatures(): WhatProDemoFeature[] {
	return PRO_FEATURES.map((f) => ({
		...f,
		demo: DEMOS[f.id] ?? ((el: HTMLElement) => void el.createEl('p', { text: f.line })),
	}));
}

export function openWhatPro(
	app: App,
	pro: SponsorsManager | null,
	pluginId: string,
	pluginName: string,
): WhatProModal {
	return showWhatProAdds(
		app,
		pro,
		{
			pluginId,
			pluginName,
			features: whatProFeatures(),
			priceText: PRO_UI.priceText,
		},
		SPONSORS,
	);
}
