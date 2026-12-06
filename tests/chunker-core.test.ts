import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/sha256';
import {
	buildTokenHistogram,
	chunkIdToPackFilename,
	chunkMarkdownNote,
	detectLineEnding,
	diffCorpusChunks,
	estimateTokens,
	extractNoteTags,
	filterMetadata,
	matchesCorpusScope,
	normalizeVaultPath,
	parseFrontmatter,
	redactSecrets,
	serializeChunkToMarkdownPack,
	serializeChunksToJsonl,
} from '../src/chunker-core';

describe('sha256Hex', () => {
	it('matches NIST FIPS 180-4 test vectors', () => {
		expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
		expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
		expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
			'248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
		);
	});
});

describe('chunkMarkdownNote', () => {
	it('preserves YAML frontmatter metadata and computes heading breadcrumb paths (Doc > H2 > H3)', () => {
		const note = [
			'---',
			'title: Agent Memory',
			'tags: [rag, memory]',
			'status: active',
			'priority: 2',
			'---',
			'Intro paragraph before any heading.',
			'',
			'## Architecture',
			'High-level overview of the retrieval layer.',
			'',
			'### Vector Store',
			'Stores chunk embeddings with deterministic IDs.',
			'',
			'## Operations',
			'Run incremental updates nightly.',
		].join('\n');

		const res = chunkMarkdownNote({
			sourcePath: 'Docs/Agent Memory.md',
			content: note,
			maxTokens: 256,
			overlapTokens: 0,
		});

		expect(res.chunks.map((c) => c.heading_path)).toEqual([
			'Agent Memory',
			'Agent Memory > Architecture',
			'Agent Memory > Architecture > Vector Store',
			'Agent Memory > Operations',
		]);

		for (const chunk of res.chunks) {
			expect(chunk.metadata).toEqual({
				priority: 2,
				status: 'active',
				tags: ['rag', 'memory'],
				title: 'Agent Memory',
			});
			expect(chunk.source_path).toBe('Docs/Agent Memory.md');
			expect(chunk.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(chunk.id).toMatch(/^Docs\/Agent Memory\.md#[0-9a-f]{12}$/);
		}
	});

	it('keeps a heading attached to an immediately following oversized code block', () => {
		const bigCode = Array.from({ length: 40 }, (_, i) => `const line_${i} = "deterministic_payload_${i}";`).join('\n');
		const note = `## Big Code Block\n\`\`\`ts\n${bigCode}\n\`\`\``;
		const res = chunkMarkdownNote({
			sourcePath: 'Docs/BigCode.md',
			content: note,
			maxTokens: 64,
			overlapTokens: 0,
		});
		expect(res.chunks.length).toBe(1);
		expect(res.chunks[0]?.text).toContain('## Big Code Block\n```ts');
		expect(res.stats.oversizedChunks).toBe(1);
	});

	it('does not emit bare heading-only chunks for consecutive nested headings', () => {
		const note = '# Architecture\n\n## Storage\n\n### Indexes\nBody text for indexes only.';
		const res = chunkMarkdownNote({
			sourcePath: 'Docs/Nested.md',
			content: note,
			maxTokens: 256,
			overlapTokens: 0,
		});
		expect(res.chunks.length).toBe(1);
		expect(res.chunks[0]?.heading_path).toBe('Nested > Architecture > Storage > Indexes');
		expect(res.chunks[0]?.text).toContain('Body text for indexes only.');
	});

	it('keeps unchanged chunk IDs invariant when a new heading section is inserted above', () => {
		const before = chunkMarkdownNote({
			sourcePath: 'Docs/Stable.md',
			content: '## Section B\nExisting body content stays unchanged.',
			maxTokens: 256,
			overlapTokens: 0,
		});
		const after = chunkMarkdownNote({
			sourcePath: 'Docs/Stable.md',
			content: '## Section A\nBrand new intro section.\n\n## Section B\nExisting body content stays unchanged.',
			maxTokens: 256,
			overlapTokens: 0,
		});
		const initialManifest = diffCorpusChunks(null, before.chunks, '2026-11-27T00:00:00Z').manifest;
		const delta = diffCorpusChunks(initialManifest, after.chunks, '2026-11-27T00:05:00Z');
		expect(delta.unchanged.length).toBe(1);
		expect(delta.added.length).toBe(1);
		expect(delta.modified.length).toBe(0);
		expect(delta.unchanged[0]?.id).toBe(before.chunks[0]?.id);
		expect(delta.removedIds).toEqual([]);
	});

	it('never splits fenced code blocks and ignores headings inside backtick or tilde fences', () => {
		const note = [
			'## Code Example',
			'Before fence paragraph.',
			'',
			'```python',
			'# This comment is NOT a heading',
			'def index_chunks(items):',
			'    return [item["id"] for item in items]',
			'```',
			'',
			'~~~bash',
			'# Also not a heading',
			'echo "hello"',
			'~~~',
		].join('\n');

		const res = chunkMarkdownNote({
			sourcePath: 'Guides/Code.md',
			content: note,
			maxTokens: 40,
			overlapTokens: 8,
		});

		expect(res.stats.codeBlocksPreserved).toBe(2);
		for (const chunk of res.chunks) {
			expect(chunk.heading_path).toBe('Code > Code Example');
			const backticks = (chunk.text.match(/^```/gm) ?? []).length;
			const tildes = (chunk.text.match(/^~~~/gm) ?? []).length;
			expect(backticks % 2).toBe(0);
			expect(tildes % 2).toBe(0);
		}
	});

	it('respects token ceiling and carries prose overlap across all consecutive chunks of a long section', () => {
		const sentences = Array.from(
			{ length: 24 },
			(_, i) => `Sentence number ${i + 1} explains deterministic retrieval chunking for local notes.`,
		).join(' ');
		const note = `## Long Section\n${sentences}`;

		const res = chunkMarkdownNote({
			sourcePath: 'Docs/Long.md',
			content: note,
			maxTokens: 64,
			overlapTokens: 12,
		});

		expect(res.chunks.length).toBeGreaterThan(2);
		for (const chunk of res.chunks) {
			expect(chunk.tokens).toBeLessThanOrEqual(64);
		}
		// Heading line must remain on its own line (never merged onto the same line as body text).
		expect(res.chunks[0]?.text.startsWith('## Long Section\n')).toBe(true);
		// Every consecutive chunk must carry trailing overlap words from the previous chunk.
		for (let i = 1; i < res.chunks.length; i++) {
			const prevWords = res.chunks[i - 1]?.text.split(/\s+/).slice(-3) ?? [];
			expect(prevWords.length).toBe(3);
			expect(res.chunks[i]?.text).toContain(prevWords.join(' '));
		}
	});

	it('never emits a bare heading-only chunk when overlapTokens is 0 on a long prose section', () => {
		const sentences = Array.from(
			{ length: 30 },
			(_, i) => `Sentence ${i + 1} describes deterministic retrieval indexing for local Markdown notes.`,
		).join(' ');
		const note = `## Overview of Retrieval Architecture\n${sentences}`;
		const res = chunkMarkdownNote({
			sourcePath: 'Docs/ZeroOverlap.md',
			content: note,
			maxTokens: 64,
			overlapTokens: 0,
		});
		expect(res.chunks.length).toBeGreaterThan(2);
		expect(res.chunks[0]?.text).toContain('## Overview of Retrieval Architecture\nSentence 1');
		expect(res.chunks[0]?.tokens).toBeLessThanOrEqual(64);
	});

	it('preserves list newlines when splitting a long multi-line list', () => {
		const listItems = Array.from({ length: 18 }, (_, i) => `- Bullet item ${i + 1} with retrieval metadata details`).join('\n');
		const note = `## Checklist\n${listItems}`;
		const res = chunkMarkdownNote({
			sourcePath: 'Docs/List.md',
			content: note,
			maxTokens: 64,
			overlapTokens: 8,
		});
		expect(res.chunks.length).toBeGreaterThan(1);
		expect(res.chunks[0]?.text).toContain('## Checklist\n- Bullet item 1');
		expect(res.chunks[0]?.text).toContain('\n- Bullet item 2');
	});

	it('produces deterministic IDs and SHA-256 hashes across repeated runs', () => {
		const note = '## Repeat\nSame content yields identical hashes every single time.';
		const a = chunkMarkdownNote({ sourcePath: 'Notes/Repeat.md', content: note, maxTokens: 256, overlapTokens: 32 });
		const b = chunkMarkdownNote({ sourcePath: 'Notes/Repeat.md', content: note, maxTokens: 256, overlapTokens: 32 });
		expect(a.chunks).toEqual(b.chunks);
	});

	it('preserves CRLF line endings inside emitted chunks', () => {
		const crlfNote = '---\r\ntitle: WinNote\r\n---\r\n## Section\r\nLine one.\r\n\r\nLine two.\r\n';
		expect(detectLineEnding(crlfNote)).toBe('\r\n');
		const res = chunkMarkdownNote({
			sourcePath: 'Windows/WinNote.md',
			content: crlfNote,
			maxTokens: 256,
			overlapTokens: 0,
		});
		expect(res.lineEnding).toBe('\r\n');
		expect(res.chunks[0]?.text).toContain('\r\n');
		expect(res.chunks[0]?.text.replace(/\r\n/g, '')).not.toContain('\n');
	});

	it('excludes frontmatter fields and redacts secrets when enabled', () => {
		const note = [
			'---',
			'title: Secrets Test',
			'api_key: ' + 'sk-' + 'secretvalue1234567890abcd',
			'private_notes: do not share',
			'owner: team-a',
			'---',
			'## Config',
			'Token: ' + 'ghp_' + '1234567890abcdefghij1234567890',
			'AWS: AKIAIOSFODNN7EXAMPLE',
			'Internal: CORP-998877',
		].join('\n');

		const res = chunkMarkdownNote({
			sourcePath: 'Ops/Config.md',
			content: note,
			maxTokens: 256,
			overlapTokens: 0,
			excludeFrontmatterKeys: ['api_key', 'private_notes'],
			redactSecrets: true,
			customSecretPatterns: ['CORP-[0-9]{6}'],
		});

		expect(res.redactedCount).toBe(3);
		expect(res.chunks[0]?.metadata).toEqual({ owner: 'team-a', title: 'Secrets Test' });
		expect(res.chunks[0]?.text).not.toContain('ghp_1234567890');
		expect(res.chunks[0]?.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
		expect(res.chunks[0]?.text).not.toContain('CORP-998877');
		expect(res.chunks[0]?.text).toContain('[REDACTED]');
	});
});

describe('JSONL, Markdown pack, diffing, histogram, and scope helpers', () => {
	it('serializes JSONL with strict escaping and fixed fields', () => {
		const note = '## Quotes\nHe said "hello\\world"\nNext line.';
		const res = chunkMarkdownNote({ sourcePath: 'Notes/Esc.md', content: note, maxTokens: 256, overlapTokens: 0 });
		const jsonl = serializeChunksToJsonl(res.chunks);
		const lines = jsonl.trim().split('\n');
		expect(lines.length).toBe(1);
		const parsed = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
		expect(Object.keys(parsed)).toEqual(['id', 'source_path', 'heading_path', 'tokens', 'sha256', 'metadata', 'text']);
		expect(parsed.text).toContain('"hello\\world"');
	});

	it('serializes standalone Markdown chunk packs', () => {
		const res = chunkMarkdownNote({ sourcePath: 'Docs/Pack.md', content: '## Intro\nHello pack.', maxTokens: 256, overlapTokens: 0 });
		const chunk = res.chunks[0]!;
		const md = serializeChunkToMarkdownPack(chunk);
		expect(md).toContain('chunk_id:');
		expect(md).toContain('source_path: "Docs/Pack.md"');
		expect(md).toContain('heading_path: "Pack > Intro"');
		expect(md).toContain('Hello pack.');
		expect(chunkIdToPackFilename(chunk)).toMatch(/^Docs-Pack-[0-9a-f]{12}\.md$/);
	});

	it('performs incremental content-hash diffing accurately', () => {
		const v1 = chunkMarkdownNote({
			sourcePath: 'Docs/A.md',
			content: '## One\nFirst section.\n\n## Two\nSecond section.',
			maxTokens: 256,
			overlapTokens: 0,
		});
		const initial = diffCorpusChunks(null, v1.chunks, '2026-11-27T00:00:00Z');
		expect(initial.added.length).toBe(2);
		expect(initial.unchanged.length).toBe(0);

		const v2A = chunkMarkdownNote({
			sourcePath: 'Docs/A.md',
			content: '## One\nFirst section.\n\n## Two\nUpdated second section.',
			maxTokens: 256,
			overlapTokens: 0,
		});
		const v2B = chunkMarkdownNote({
			sourcePath: 'Docs/B.md',
			content: '## New\nBrand new note.',
			maxTokens: 256,
			overlapTokens: 0,
		});
		const delta = diffCorpusChunks(initial.manifest, [...v2A.chunks, ...v2B.chunks], '2026-11-27T01:00:00Z');
		expect(delta.unchanged.length).toBe(1);
		expect(delta.modified.length).toBe(1);
		expect(delta.added.length).toBe(1);
		expect(delta.removedIds.length).toBe(1);
		expect(delta.changedChunks.length).toBe(2);
	});

	it('builds accurate token-size distribution histograms', () => {
		const chunks = [
			{ id: '1', source_path: 'a.md', heading_path: 'a', tokens: 60, sha256: 'a', metadata: {}, text: 'x' },
			{ id: '2', source_path: 'a.md', heading_path: 'a', tokens: 200, sha256: 'b', metadata: {}, text: 'x' },
			{ id: '3', source_path: 'a.md', heading_path: 'a', tokens: 400, sha256: 'c', metadata: {}, text: 'x' },
			{ id: '4', source_path: 'a.md', heading_path: 'a', tokens: 1200, sha256: 'd', metadata: {}, text: 'x' },
		];
		const hist = buildTokenHistogram(chunks);
		expect(hist.map((b) => [b.label, b.count, b.percent])).toEqual([
			['0-128', 1, 25],
			['129-256', 1, 25],
			['257-512', 1, 25],
			['513-1024', 0, 0],
			['1025+', 1, 25],
		]);
	});

	it('filters corpus scope and excludes the export folder', () => {
		expect(matchesCorpusScope('RAG-Exports/corpus.md', ['rag'], [], [], 'RAG-Exports')).toBe(false);
		expect(matchesCorpusScope('Docs/Guide.md', ['rag'], ['Docs'], ['rag'], 'RAG-Exports')).toBe(true);
		expect(matchesCorpusScope('Daily/Log.md', ['rag'], ['Docs'], ['rag'], 'RAG-Exports')).toBe(false);
		expect(matchesCorpusScope('Docs/Guide.md', ['draft'], ['Docs'], ['rag'], 'RAG-Exports')).toBe(false);
	});

	it('handles utility edge cases cleanly', () => {
		expect(estimateTokens('')).toBe(0);
		expect(estimateTokens('hello world')).toBeGreaterThan(0);
		expect(normalizeVaultPath('\\Docs//Sub/Note.md/')).toBe('Docs/Sub/Note.md');
		expect(filterMetadata({ B: 2, a: 1, Secret: 'x' }, ['secret'])).toEqual({ B: 2, a: 1 });
		expect(parseFrontmatter('No frontmatter here').hasFrontmatter).toBe(false);
		expect(redactSecrets('bad regex test', ['[unclosed']).redactedCount).toBe(0);
		expect(extractNoteTags('---\ntags: [rag, ai]\n---\nBody #eval\n```\n#ignored\n```')).toEqual(['ai', 'eval', 'rag']);
	});

	it('handles BOM-prefixed frontmatter, quoted commas in YAML arrays, inline code tags, and CJK sentence splitting', () => {
		const bomNote = '\uFEFF---  \ntitle: "Ops, Notes"\naliases: ["Alpha, Beta", Gamma]\n---  \nUse `#not-a-tag` and ``#also-ignored`` with #real-tag.';
		const fm = parseFrontmatter(bomNote);
		expect(fm.hasFrontmatter).toBe(true);
		expect(fm.metadata.aliases).toEqual(['Alpha, Beta', 'Gamma']);
		expect(extractNoteTags(bomNote)).toEqual(['real-tag']);

		const cjkLine = Array.from({ length: 12 }, (_, i) => `这是第${i + 1}句用于测试本地中文分块切分的句子。`).join('');
		const cjkRes = chunkMarkdownNote({
			sourcePath: 'Notes/CJK.md',
			content: `## 中文测试\n${cjkLine}`,
			maxTokens: 64,
			overlapTokens: 0,
		});
		expect(cjkRes.chunks.length).toBeGreaterThan(1);
		for (const chunk of cjkRes.chunks) {
			expect(chunk.tokens).toBeLessThanOrEqual(64);
		}
	});
});
