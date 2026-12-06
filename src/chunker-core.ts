// Pure-TypeScript zero-network heading-aware semantic RAG chunker for Markdown notes.
import { sha256Hex } from './sha256';

export type LineEnding = '\r\n' | '\n';

export interface RagChunk {
	id: string;
	source_path: string;
	heading_path: string;
	tokens: number;
	sha256: string;
	metadata: Record<string, unknown>;
	text: string;
}

export interface ChunkStats {
	count: number;
	totalTokens: number;
	minTokens: number;
	avgTokens: number;
	maxTokens: number;
	codeBlocksPreserved: number;
	oversizedChunks: number;
}

export interface ChunkNoteInput {
	sourcePath: string;
	content: string;
	maxTokens: number;
	overlapTokens: number;
	docTitle?: string;
	excludeFrontmatterKeys?: readonly string[];
	redactSecrets?: boolean;
	customSecretPatterns?: readonly string[];
}

export interface ChunkNoteResult {
	chunks: RagChunk[];
	stats: ChunkStats;
	lineEnding: LineEnding;
	redactedCount: number;
}

export interface ParsedFrontmatter {
	metadata: Record<string, unknown>;
	body: string;
	hasFrontmatter: boolean;
	lineEnding: LineEnding;
}

export interface CorpusManifestEntry {
	id: string;
	source_path: string;
	heading_path: string;
	sha256: string;
	tokens: number;
}

export interface CorpusManifest {
	version: 1;
	generatedAt: string;
	entries: Record<string, CorpusManifestEntry>;
}

export interface CorpusDiffResult {
	added: RagChunk[];
	modified: RagChunk[];
	unchanged: RagChunk[];
	removedIds: string[];
	changedChunks: RagChunk[];
	manifest: CorpusManifest;
}

export interface HistogramBucket {
	label: string;
	min: number;
	max: number | null;
	count: number;
	percent: number;
}

export const DEFAULT_EXCLUDED_FRONTMATTER_KEYS = [
	'api_key',
	'secret',
	'token',
	'password',
	'private_notes',
];

const BUILTIN_SECRET_PATTERNS: readonly RegExp[] = [
	/-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
	/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
	/\bBearer\s+[A-Za-z0-9._-]{20,}\b/g,
];

/** Normalizes a vault-relative path by converting backslashes and trimming leading/trailing slashes. */
export function normalizeVaultPath(raw: string): string {
	return raw
		.replace(/\\/g, '/')
		.replace(/\/+/g, '/')
		.replace(/^\/+|\/+$/g, '')
		.trim();
}

/** Splits a newline-separated list of custom regex patterns (preserves commas inside {m,n} quantifiers). */
export function parsePatternList(raw: string): string[] {
	return raw
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** Splits a comma- or newline-separated list into trimmed non-empty entries. */
export function parseCsvList(raw: string): string[] {
	return raw
		.split(/[\n,]/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** Detects whether a note uses CRLF or LF line endings. */
export function detectLineEnding(content: string): LineEnding {
	const crlf = (content.match(/\r\n/g) ?? []).length;
	const totalLf = (content.match(/\n/g) ?? []).length;
	const lfOnly = totalLf - crlf;
	return crlf > 0 && crlf >= lfOnly ? '\r\n' : '\n';
}

/**
 * Deterministic token estimator calibrated for English/code/Markdown text.
 * Never returns negative values; returns 0 for whitespace-only input.
 */
export function estimateTokens(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	let tokens = 0;
	// Match CJK characters individually, words/identifiers, numbers, or punctuation runs.
	const parts = trimmed.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[A-Za-z0-9_]+|[^\sA-Za-z0-9_\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g);
	if (!parts) return 0;
	for (const part of parts) {
		if (/^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/.test(part)) {
			tokens += 1;
		} else if (/^[A-Za-z0-9_]+$/.test(part)) {
			tokens += part.length <= 4 ? 1 : Math.ceil(part.length / 4);
		} else {
			tokens += Math.ceil(part.length / 2);
		}
	}
	return tokens;
}

function splitYamlInlineList(inner: string): string[] {
	const items: string[] = [];
	let current = '';
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i] ?? '';
		if (quote) {
			current += ch;
			if (ch === quote && (quote === "'" || inner[i - 1] !== '\\')) {
				quote = null;
			}
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (ch === ',') {
			items.push(current);
			current = '';
		} else {
			current += ch;
		}
	}
	if (current.length > 0) items.push(current);
	return items;
}

function parseYamlScalar(raw: string): unknown {
	const v = raw.trim();
	if (v === '' || v === 'null' || v === '~') return null;
	if (v === 'true') return true;
	if (v === 'false') return false;
	if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
	if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
		const inner = v.slice(1, -1);
		return v.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
	}
	if (v.startsWith('[') && v.endsWith(']')) {
		const inner = v.slice(1, -1).trim();
		if (!inner) return [];
		return splitYamlInlineList(inner).map((item) => parseYamlScalar(item));
	}
	return v;
}

/** Parses leading YAML frontmatter into a plain metadata object and returns the remaining body. */
export function parseFrontmatter(content: string): ParsedFrontmatter {
	const withoutBom = content.startsWith('\uFEFF') ? content.slice(1) : content;
	const lineEnding = detectLineEnding(withoutBom);
	const normalized = withoutBom.replace(/\r\n/g, '\n');
	const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
	if (!match) {
		return { metadata: {}, body: withoutBom, hasFrontmatter: false, lineEnding };
	}

	const yamlBlock = match[1] ?? '';
	const restNormalized = normalized.slice(match[0].length);
	const body = lineEnding === '\r\n' ? restNormalized.replace(/\n/g, '\r\n') : restNormalized;

	const metadata: Record<string, unknown> = {};
	const lines = yamlBlock.split('\n');
	let currentListKey: string | null = null;

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;

		const listMatch = /^\s*-\s+(.*)$/.exec(line);
		if (listMatch && currentListKey) {
			const existing = metadata[currentListKey];
			const arr = Array.isArray(existing) ? existing : [];
			arr.push(parseYamlScalar(listMatch[1] ?? ''));
			metadata[currentListKey] = arr;
			continue;
		}

		const kvMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
		if (kvMatch) {
			const key = kvMatch[1] ?? '';
			const rawVal = (kvMatch[2] ?? '').trim();
			if (rawVal === '') {
				metadata[key] = [];
				currentListKey = key;
			} else {
				metadata[key] = parseYamlScalar(rawVal);
				currentListKey = null;
			}
		} else {
			currentListKey = null;
		}
	}

	return { metadata, body, hasFrontmatter: true, lineEnding };
}

/** Removes excluded frontmatter keys (case-insensitive) and returns a new sorted-key object. */
export function filterMetadata(
	metadata: Record<string, unknown>,
	excludedKeys: readonly string[] = [],
): Record<string, unknown> {
	const excluded = new Set(excludedKeys.map((k) => k.trim().toLowerCase()).filter(Boolean));
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(metadata).sort()) {
		if (excluded.has(key.toLowerCase())) continue;
		out[key] = metadata[key];
	}
	return out;
}

/** Redacts built-in and optional custom secret patterns in text, replacing matches with [REDACTED]. */
export function redactSecrets(
	text: string,
	customPatterns: readonly string[] = [],
): { text: string; redactedCount: number } {
	let result = text;
	let redactedCount = 0;

	const patterns: RegExp[] = [...BUILTIN_SECRET_PATTERNS];
	for (const raw of customPatterns) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		try {
			patterns.push(new RegExp(trimmed, 'g'));
		} catch {
			// Skip invalid user regexes safely without crashing.
		}
	}

	for (const pattern of patterns) {
		const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
		result = result.replace(re, () => {
			redactedCount += 1;
			return '[REDACTED]';
		});
	}

	return { text: result, redactedCount };
}

function redactMetadataValues(
	metadata: Record<string, unknown>,
	customPatterns: readonly string[] = [],
): { metadata: Record<string, unknown>; redactedCount: number } {
	let redactedCount = 0;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(metadata)) {
		if (typeof v === 'string') {
			const r = redactSecrets(v, customPatterns);
			out[k] = r.text;
			redactedCount += r.redactedCount;
		} else if (Array.isArray(v)) {
			out[k] = v.map((item: unknown): unknown => {
				if (typeof item === 'string') {
					const r = redactSecrets(item, customPatterns);
					redactedCount += r.redactedCount;
					return r.text;
				}
				return item;
			});
		} else {
			out[k] = v;
		}
	}
	return { metadata: out, redactedCount };
}

interface AtomicBlock {
	kind: 'code' | 'heading' | 'prose';
	text: string;
	tokens: number;
}

interface HeadingSection {
	headingPath: string;
	blocks: AtomicBlock[];
}

function noteBasename(sourcePath: string): string {
	const normalized = normalizeVaultPath(sourcePath);
	const parts = normalized.split('/');
	const last = parts[parts.length - 1] ?? 'Untitled';
	return last.replace(/\.md$/i, '') || 'Untitled';
}

function formatHeadingPath(rootTitle: string, stack: { level: number; text: string }[]): string {
	const parts: string[] = [rootTitle];
	for (const item of stack) {
		if (parts.length === 1 && item.level === 1 && item.text.toLowerCase() === rootTitle.toLowerCase()) {
			continue;
		}
		parts.push(item.text);
	}
	return parts.join(' > ');
}

function splitMarkdownIntoSections(bodyNormalized: string, rootTitle: string): HeadingSection[] {
	const lines = bodyNormalized.split('\n');
	const sections: HeadingSection[] = [];
	const headingStack: { level: number; text: string }[] = [];

	let currentPath = rootTitle;
	let currentBlocks: AtomicBlock[] = [];
	let proseBuffer: string[] = [];

	let inFence = false;
	let fenceChar = '';
	let fenceLen = 0;
	let fenceBuffer: string[] = [];

	const flushProse = () => {
		const joined = proseBuffer.join('\n').trim();
		proseBuffer = [];
		if (joined) {
			currentBlocks.push({
				kind: 'prose',
				text: joined,
				tokens: estimateTokens(joined),
			});
		}
	};

	const flushSection = () => {
		flushProse();
		// Only emit sections that have actual body content (prose or code), never bare heading-only chunks.
		if (currentBlocks.some((b) => b.kind !== 'heading')) {
			sections.push({ headingPath: currentPath, blocks: currentBlocks });
		}
		currentBlocks = [];
	};

	for (const line of lines) {
		if (inFence) {
			fenceBuffer.push(line);
			const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
			if (closeRe.test(line)) {
				const codeText = fenceBuffer.join('\n');
				currentBlocks.push({
					kind: 'code',
					text: codeText,
					tokens: estimateTokens(codeText),
				});
				fenceBuffer = [];
				inFence = false;
				fenceChar = '';
				fenceLen = 0;
			}
			continue;
		}

		const openFenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (openFenceMatch) {
			const marker = openFenceMatch[1] ?? '```';
			const infoString = openFenceMatch[2] ?? '';
			// CommonMark: backtick fence info strings cannot contain backtick characters.
			if (!(marker.startsWith('`') && infoString.includes('`'))) {
				flushProse();
				inFence = true;
				fenceChar = marker[0] ?? '`';
				fenceLen = marker.length;
				fenceBuffer = [line];
				continue;
			}
		}

		const headingMatch = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
		if (headingMatch) {
			flushSection();
			const level = (headingMatch[1] ?? '#').length;
			const headingText = (headingMatch[2] ?? '').trim();
			while (headingStack.length > 0 && (headingStack[headingStack.length - 1]?.level ?? 0) >= level) {
				headingStack.pop();
			}
			headingStack.push({ level, text: headingText });
			currentPath = formatHeadingPath(rootTitle, headingStack);
			// Emit the heading as its own atomic block so body text is never merged onto the heading line.
			currentBlocks.push({
				kind: 'heading',
				text: line,
				tokens: estimateTokens(line),
			});
			continue;
		}

		if (line.trim() === '') {
			flushProse();
			continue;
		}

		proseBuffer.push(line);
	}

	// Unclosed fence at EOF: preserve as a single atomic code block.
	if (inFence && fenceBuffer.length > 0) {
		const codeText = fenceBuffer.join('\n');
		currentBlocks.push({
			kind: 'code',
			text: codeText,
			tokens: estimateTokens(codeText),
		});
	}

	flushSection();
	return sections;
}

function splitLongProse(text: string, maxTokens: number): string[] {
	if (estimateTokens(text) <= maxTokens) return [text];

	const lines = text.split('\n');
	const pieces: string[] = [];
	let currentLines: string[] = [];

	const flushLines = () => {
		if (currentLines.length > 0) {
			pieces.push(currentLines.join('\n'));
			currentLines = [];
		}
	};

	const splitSingleLine = (line: string) => {
		if (estimateTokens(line) <= maxTokens) {
			pieces.push(line);
			return;
		}
		// Split by Latin or CJK sentences without regex lookbehind for iOS < 16.4 compatibility.
		const sentences = (line.match(/[^.!?。！？]+[.!?。！？]*/g) ?? [])
			.map((s) => s.trim())
			.filter(Boolean);

		let sentBuf = '';
		const pushSentence = (piece: string) => {
			if (!piece) return;
			if (estimateTokens(piece) <= maxTokens) {
				pieces.push(piece);
				return;
			}
			const words = piece.split(/\s+/).filter(Boolean);
			let wordBuf = '';
			for (const word of words) {
				const candidate = wordBuf ? `${wordBuf} ${word}` : word;
				if (wordBuf && estimateTokens(candidate) > maxTokens) {
					pieces.push(wordBuf);
					wordBuf = word;
				} else {
					wordBuf = candidate;
				}
			}
			if (wordBuf) pieces.push(wordBuf);
		};

		for (const sentence of sentences) {
			const candidate = sentBuf ? `${sentBuf} ${sentence}` : sentence;
			if (sentBuf && estimateTokens(candidate) > maxTokens) {
				pushSentence(sentBuf);
				sentBuf = sentence;
			} else {
				sentBuf = candidate;
			}
		}
		if (sentBuf) pushSentence(sentBuf);
	};

	for (const line of lines) {
		if (estimateTokens(line) > maxTokens) {
			flushLines();
			splitSingleLine(line);
			continue;
		}
		const candidate = currentLines.length > 0 ? `${currentLines.join('\n')}\n${line}` : line;
		if (currentLines.length > 0 && estimateTokens(candidate) > maxTokens) {
			flushLines();
			currentLines = [line];
		} else {
			currentLines.push(line);
		}
	}
	flushLines();
	return pieces;
}

function extractTrailingOverlap(blocks: readonly AtomicBlock[], overlapTokens: number): string {
	if (overlapTokens <= 0) return '';
	// Only take overlap from trailing prose blocks so we never copy a partial code fence.
	const proseTexts: string[] = [];
	for (let i = blocks.length - 1; i >= 0; i--) {
		const b = blocks[i];
		if (!b || b.kind !== 'prose') break;
		proseTexts.unshift(b.text);
	}
	if (proseTexts.length === 0) return '';
	const words = proseTexts.join(' ').split(/\s+/).filter(Boolean);
	const picked: string[] = [];
	for (let i = words.length - 1; i >= 0; i--) {
		const word = words[i];
		if (!word) continue;
		const next = [word, ...picked];
		if (picked.length > 0 && estimateTokens(next.join(' ')) > overlapTokens) {
			break;
		}
		picked.unshift(word);
	}
	return picked.join(' ');
}

function canonicalChunkHash(
	sourcePath: string,
	headingPath: string,
	metadata: Record<string, unknown>,
	text: string,
): string {
	const payload = JSON.stringify({
		source_path: sourcePath,
		heading_path: headingPath,
		metadata,
		text,
	});
	return sha256Hex(payload);
}

/**
 * Splits a Markdown note into deterministic, heading-aware, token-bounded RAG chunks.
 * Preserves YAML frontmatter metadata, heading breadcrumbs, code-fence integrity, and CRLF line endings.
 */
export function chunkMarkdownNote(input: ChunkNoteInput): ChunkNoteResult {
	const sourcePath = normalizeVaultPath(input.sourcePath) || 'Untitled.md';
	const maxTokens = Math.max(32, Math.floor(Number.isFinite(input.maxTokens) ? input.maxTokens : 512));
	const overlapTokens = Math.max(
		0,
		Math.min(maxTokens - 1, Math.floor(Number.isFinite(input.overlapTokens) ? input.overlapTokens : 0)),
	);

	const parsed = parseFrontmatter(input.content);
	const filteredMeta = filterMetadata(parsed.metadata, input.excludeFrontmatterKeys ?? []);

	let redactedCount = 0;
	let finalMeta = filteredMeta;
	let bodyNormalized = parsed.body.replace(/\r\n/g, '\n');

	if (input.redactSecrets) {
		const metaRedacted = redactMetadataValues(filteredMeta, input.customSecretPatterns ?? []);
		finalMeta = metaRedacted.metadata;
		redactedCount += metaRedacted.redactedCount;

		const bodyRedacted = redactSecrets(bodyNormalized, input.customSecretPatterns ?? []);
		bodyNormalized = bodyRedacted.text;
		redactedCount += bodyRedacted.redactedCount;
	}

	const titleFromMeta = typeof finalMeta.title === 'string' && finalMeta.title.trim() ? finalMeta.title.trim() : '';
	const rootTitle = input.docTitle?.trim() || titleFromMeta || noteBasename(sourcePath);

	const sections = splitMarkdownIntoSections(bodyNormalized, rootTitle);
	const rawChunks: { headingPath: string; textNormalized: string; tokens: number; hasCode: boolean }[] = [];
	let codeBlocksPreserved = 0;

	for (const section of sections) {
		// Reserve room for overlapTokens AND any leading heading block so headings are never orphaned alone.
		const leadingHeadingTokens = section.blocks[0]?.kind === 'heading' ? section.blocks[0].tokens : 0;
		const proseSplitLimit = Math.max(16, maxTokens - Math.max(overlapTokens, leadingHeadingTokens));
		// Expand overly long prose blocks while keeping code and heading blocks strictly atomic.
		const expandedBlocks: AtomicBlock[] = [];
		for (const block of section.blocks) {
			if (block.kind === 'code') {
				codeBlocksPreserved += 1;
				expandedBlocks.push(block);
			} else if (block.kind === 'heading') {
				expandedBlocks.push(block);
			} else if (block.tokens > proseSplitLimit) {
				for (const piece of splitLongProse(block.text, proseSplitLimit)) {
					expandedBlocks.push({
						kind: 'prose',
						text: piece,
						tokens: estimateTokens(piece),
					});
				}
			} else {
				expandedBlocks.push(block);
			}
		}

		let chunkBlocks: AtomicBlock[] = [];
		let chunkTokens = 0;

		const commitChunk = () => {
			if (chunkBlocks.length === 0) return;
			const parts: string[] = [];
			for (let i = 0; i < chunkBlocks.length; i++) {
				const b = chunkBlocks[i];
				if (!b) continue;
				if (i === 0) {
					parts.push(b.text);
				} else {
					const prev = chunkBlocks[i - 1];
					const sep = prev?.kind === 'heading' ? '\n' : '\n\n';
					parts.push(`${sep}${b.text}`);
				}
			}
			const textNormalized = parts.join('');
			const tokens = estimateTokens(textNormalized);
			const hasCode = chunkBlocks.some((b) => b.kind === 'code');
			rawChunks.push({
				headingPath: section.headingPath,
				textNormalized,
				tokens,
				hasCode,
			});
		};

		for (const block of expandedBlocks) {
			const candidateTokens = chunkBlocks.length === 0 ? block.tokens : chunkTokens + block.tokens;
			const hasNonHeading = chunkBlocks.some((b) => b.kind !== 'heading');
			if (hasNonHeading && candidateTokens > maxTokens) {
				const prevBlocks = chunkBlocks;
				commitChunk();

				const overlapText = extractTrailingOverlap(prevBlocks, overlapTokens);
				if (overlapText && block.kind === 'prose') {
					const overlapBlock: AtomicBlock = {
						kind: 'prose',
						text: overlapText,
						tokens: estimateTokens(overlapText),
					};
					if (overlapBlock.tokens + block.tokens <= maxTokens) {
						chunkBlocks = [overlapBlock, block];
						chunkTokens = overlapBlock.tokens + block.tokens;
					} else {
						chunkBlocks = [block];
						chunkTokens = block.tokens;
					}
				} else {
					chunkBlocks = [block];
					chunkTokens = block.tokens;
				}
			} else {
				chunkBlocks.push(block);
				chunkTokens = candidateTokens;
			}
		}
		commitChunk();
	}

	const seenHashes = new Map<string, number>();
	const chunks: RagChunk[] = rawChunks.map((rc) => {
		const text = parsed.lineEnding === '\r\n' ? rc.textNormalized.replace(/\n/g, '\r\n') : rc.textNormalized;
		const sha256 = canonicalChunkHash(sourcePath, rc.headingPath, finalMeta, text);
		const dupCount = seenHashes.get(sha256) ?? 0;
		seenHashes.set(sha256, dupCount + 1);
		// Content-addressed ID stays invariant when sections are inserted above; suffix only on exact duplicates.
		const id = dupCount === 0 ? `${sourcePath}#${sha256.slice(0, 12)}` : `${sourcePath}#${sha256.slice(0, 12)}-${dupCount}`;
		return {
			id,
			source_path: sourcePath,
			heading_path: rc.headingPath,
			tokens: rc.tokens,
			sha256,
			metadata: { ...finalMeta },
			text,
		};
	});

	const tokenCounts = chunks.map((c) => c.tokens);
	const totalTokens = tokenCounts.reduce((a, b) => a + b, 0);
	const stats: ChunkStats = {
		count: chunks.length,
		totalTokens,
		minTokens: tokenCounts.length > 0 ? Math.min(...tokenCounts) : 0,
		avgTokens: tokenCounts.length > 0 ? Math.round(totalTokens / tokenCounts.length) : 0,
		maxTokens: tokenCounts.length > 0 ? Math.max(...tokenCounts) : 0,
		codeBlocksPreserved,
		oversizedChunks: chunks.filter((c) => c.tokens > maxTokens).length,
	};

	return {
		chunks,
		stats,
		lineEnding: parsed.lineEnding,
		redactedCount,
	};
}

/** Serializes RAG chunks to deterministic JSONL with fixed field order and strict JSON escaping. */
export function serializeChunksToJsonl(chunks: readonly RagChunk[]): string {
	if (chunks.length === 0) return '';
	const lines = chunks.map((c) =>
		JSON.stringify({
			id: c.id,
			source_path: c.source_path,
			heading_path: c.heading_path,
			tokens: c.tokens,
			sha256: c.sha256,
			metadata: c.metadata,
			text: c.text,
		}),
	);
	return `${lines.join('\n')}\n`;
}

function yamlEscapeString(value: string): string {
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
}

/** Serializes a single RAG chunk into a standalone Markdown chunk pack file with YAML frontmatter. */
export function serializeChunkToMarkdownPack(chunk: RagChunk): string {
	const eol = detectLineEnding(chunk.text);
	const lines: string[] = [
		'---',
		`chunk_id: ${yamlEscapeString(chunk.id)}`,
		`source_path: ${yamlEscapeString(chunk.source_path)}`,
		`heading_path: ${yamlEscapeString(chunk.heading_path)}`,
		`tokens: ${chunk.tokens}`,
		`sha256: ${yamlEscapeString(chunk.sha256)}`,
		'---',
		'',
		chunk.text,
		'',
	];
	return lines.join(eol);
}

/** Computes an incremental content-hash diff between a previous corpus manifest and newly compiled chunks. */
export function diffCorpusChunks(
	previousManifest: CorpusManifest | null,
	nextChunks: readonly RagChunk[],
	generatedAt = '1970-01-01T00:00:00.000Z',
): CorpusDiffResult {
	const prevEntries = previousManifest?.entries ?? {};
	const prevByHash = new Set(Object.values(prevEntries).map((e) => `${e.source_path}::${e.sha256}`));
	const prevHeadingKeys = new Set(Object.values(prevEntries).map((e) => `${e.source_path}::${e.heading_path}`));

	const added: RagChunk[] = [];
	const modified: RagChunk[] = [];
	const unchanged: RagChunk[] = [];
	const nextEntries: Record<string, CorpusManifestEntry> = {};

	for (const chunk of nextChunks) {
		nextEntries[chunk.id] = {
			id: chunk.id,
			source_path: chunk.source_path,
			heading_path: chunk.heading_path,
			sha256: chunk.sha256,
			tokens: chunk.tokens,
		};
		const compositeKey = `${chunk.source_path}::${chunk.sha256}`;
		const headingKey = `${chunk.source_path}::${chunk.heading_path}`;
		if (prevByHash.has(compositeKey)) {
			unchanged.push(chunk);
		} else if (prevHeadingKeys.has(headingKey)) {
			modified.push(chunk);
		} else {
			added.push(chunk);
		}
	}

	const nextHashes = new Set(nextChunks.map((c) => `${c.source_path}::${c.sha256}`));
	const removedIds: string[] = [];
	for (const entry of Object.values(prevEntries)) {
		if (!nextHashes.has(`${entry.source_path}::${entry.sha256}`)) {
			removedIds.push(entry.id);
		}
	}
	removedIds.sort();

	return {
		added,
		modified,
		unchanged,
		removedIds,
		changedChunks: [...added, ...modified],
		manifest: {
			version: 1,
			generatedAt,
			entries: nextEntries,
		},
	};
}

/** Builds a 5-bucket token-size distribution histogram for a list of chunks. */
export function buildTokenHistogram(chunks: readonly RagChunk[]): HistogramBucket[] {
	const ranges: { label: string; min: number; max: number | null }[] = [
		{ label: '0-128', min: 0, max: 128 },
		{ label: '129-256', min: 129, max: 256 },
		{ label: '257-512', min: 257, max: 512 },
		{ label: '513-1024', min: 513, max: 1024 },
		{ label: '1025+', min: 1025, max: null },
	];
	const total = chunks.length;
	return ranges.map((r) => {
		const count = chunks.filter((c) => c.tokens >= r.min && (r.max === null || c.tokens <= r.max)).length;
		const percent = total > 0 ? Math.round((count / total) * 100) : 0;
		return { ...r, count, percent };
	});
}

/** Checks whether a vault note matches the configured batch corpus scope while excluding the export folder. */
export function matchesCorpusScope(
	notePath: string,
	noteTags: readonly string[],
	includeFolders: readonly string[],
	includeTags: readonly string[],
	exportFolder: string,
): boolean {
	const normPath = normalizeVaultPath(notePath);
	const normExport = normalizeVaultPath(exportFolder);
	if (normExport && (normPath === normExport || normPath.startsWith(`${normExport}/`))) {
		return false;
	}

	const normFolders = includeFolders.map(normalizeVaultPath).filter(Boolean);
	if (normFolders.length > 0) {
		const folderOk = normFolders.some((f) => normPath === f || normPath.startsWith(`${f}/`));
		if (!folderOk) return false;
	}

	const normFilterTags = includeTags.map((t) => t.replace(/^#/, '').trim().toLowerCase()).filter(Boolean);
	if (normFilterTags.length > 0) {
		const noteTagSet = new Set(noteTags.map((t) => t.replace(/^#/, '').trim().toLowerCase()).filter(Boolean));
		const tagOk = normFilterTags.some((t) => noteTagSet.has(t));
		if (!tagOk) return false;
	}

	return true;
}

/** Extracts inline and frontmatter tags from raw Markdown content. */
export function extractNoteTags(content: string): string[] {
	const parsed = parseFrontmatter(content);
	const tags = new Set<string>();
	const fmTags = parsed.metadata.tags ?? parsed.metadata.tag;
	if (typeof fmTags === 'string') {
		for (const t of fmTags.split(/[\s,]+/)) {
			const clean = t.replace(/^#/, '').trim();
			if (clean) tags.add(clean);
		}
	} else if (Array.isArray(fmTags)) {
		for (const item of fmTags) {
			if (typeof item === 'string') {
				const clean = item.replace(/^#/, '').trim();
				if (clean) tags.add(clean);
			}
		}
	}

	const bodyNoCode = parsed.body
		.replace(/\r\n/g, '\n')
		.replace(/^\s{0,3}(`{3,}|~{3,})[\s\S]*?^\s{0,3}\1\s*$/gm, '')
		.replace(/(`+)[\s\S]*?\1/g, '');
	for (const m of bodyNoCode.matchAll(/(?:^|[\s(])#([A-Za-z][A-Za-z0-9_/-]*)/g)) {
		if (m[1]) tags.add(m[1]);
	}

	return [...tags].sort();
}

/** Sanitizes a chunk into a deterministic filename for Markdown chunk pack export (no mutable index). */
export function chunkIdToPackFilename(chunk: RagChunk): string {
	const base = chunk.source_path
		.replace(/\.md$/i, '')
		.replace(/[^A-Za-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48) || 'chunk';
	return `${base}-${chunk.sha256.slice(0, 12)}.md`;
}
