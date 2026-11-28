---
title: Retrieval Architecture
tags: [rag, architecture, local]
status: published
owner: platform-team
---

# Retrieval Architecture

Local retrieval pipelines depend on clean, deterministic chunks that preserve both hierarchy and code integrity.

## Heading-Aware Splitting

Split Markdown notes along ATX heading boundaries so each chunk carries an accurate breadcrumb path (`Retrieval Architecture > Heading-Aware Splitting`).

```ts
export interface RagChunk {
  id: string;
  source_path: string;
  heading_path: string;
  tokens: number;
  sha256: string;
}
```

### Overlap Window

When a section exceeds the configured token ceiling (256, 512, or 1024 tokens), trailing prose words carry into the next chunk while fenced code blocks stay whole.

## Deterministic JSONL Export

Every exported chunk record includes `id`, `source_path`, `heading_path`, `tokens`, `sha256`, `metadata`, and `text`. Running the chunker twice on the same note produces identical hashes.
