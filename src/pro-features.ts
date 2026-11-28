import type { WhatProFeature } from './license/github-obsidian';

export const PRO_FEATURES: WhatProFeature[] = [
	{
		id: 'batch-corpus-compiler',
		line: 'Batch folder, tag, and vault RAG corpus compiler exports deterministic JSONL and Markdown chunk packs.',
		gate: { file: 'src/main.ts', text: 'if (!isPro()) { proNotice(BATCH_CORPUS_PRO_LEAD); return; }' },
	},
	{
		id: 'incremental-hash-diff',
		line: 'Incremental content-hash diffing tracks chunk SHA-256 hashes and only re-emits added or modified chunks.',
		gate: { file: 'src/settings.ts', text: 'if (!isPro()) { proNotice(INCREMENTAL_DIFF_PRO_LEAD); redrawKeepFocus(this); return; }' },
	},
	{
		id: 'secret-frontmatter-filter',
		line: 'Secret redaction and frontmatter field exclusion filters strip API keys and private metadata before export.',
		gate: { file: 'src/settings.ts', text: 'if (!isPro()) { proNotice(SECRET_FILTER_PRO_LEAD); redrawKeepFocus(this); return; }' },
	},
	{
		id: 'token-histogram',
		line: 'Chunk-size distribution histogram breaks down compiled chunks across token buckets (0-128 to 1025+).',
		gate: { file: 'src/modals.ts', text: 'if (isPro()) { this.renderHistogram(contentEl, result.chunks); }' },
	},
];
