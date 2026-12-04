# KB crawl snapshots

From the workspace root, run `pnpm install` and use `pnpm kb:crawl` to capture public HTML and attachments and publish a filesystem snapshot containing documents, chunks, vectors and a knowledge graph.

```sh
pnpm kb:crawl crawl --config tools/kb-crawl/mom.json --out ./output/mom
pnpm kb:crawl build --input ./output/mom.capture --out ./output/rebuilt
```

`crawl` keeps the raw capture. It defaults to a sibling directory ending in `.capture`, and `--capture <dir>` sets a different location. Keep the capture if you want to rebuild offline or process the same source material with a newer pipeline. Use a new capture path and a new snapshot output path for each crawl.

A new crawl needs an Anthropic-compatible endpoint for entity extraction and, for scanned PDFs, vision transcription. Use `ANTHROPIC_API_KEY` for direct access or configure `AI_INTEGRATIONS_ANTHROPIC_BASE_URL` with either `AI_INTEGRATIONS_ANTHROPIC_API_KEY` or `AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN`. The CLI also reads the shared `LLM_HAIKU_MODEL` and `LLM_SONNET_MODEL` defaults. Set `KB_CRAWL_GRAPH_MODEL` and `KB_CRAWL_OCR_MODEL` to override the model names for your endpoint. Scanned PDFs require Poppler’s `pdftoppm` on `PATH` (included in the Nix development shell).

On first use, the CLI downloads the pinned quantized MiniLM model. Set `KB_CRAWL_MODEL_CACHE` to choose its cache directory, and `KB_CRAWL_MODEL_OFFLINE=1` to restrict inference to locally available weights. An ordinary `build` reuses model results stored inside the capture and requires neither model weights nor credentials.

If preprocessing stops after `capture.json` was written, resume using the same graph model and a new output directory:

```sh
pnpm kb:crawl build --prepare --input ./output/mom.capture --out ./output/resumed
```

This command fills in missing embedding and entity results, reusing completed results. The model inputs, model revision or extraction prompt version identify each saved result. The build checks the SHA-256 digests of the saved model results, captured page and attachment bytes, and derived text before publication.

## Crawl configuration

```json
{
  "version": 1,
  "seeds": ["https://example.org/guides/"],
  "scopes": [
    {
      "origin": "https://example.org",
      "pathPrefixes": ["/guides/"],
      "attachmentPathPrefixes": ["/publications/"]
    }
  ],
  "maxPages": 100,
  "maxDepth": 4,
  "delayMs": 1000
}
```

Give each allowed origin its own scope and list the page path prefixes the crawler may follow. Use `attachmentPathPrefixes` for PDF, DOCX, and TXT URLs to fetch. Set `sitemapSeeds` to the seed URLs whose origin sitemaps should participate in discovery. The crawler preserves trailing slashes and query parameters, removes fragments and known tracking parameters, and uses the existing URL rules for MOM sitemap discovery.

For pages that need JavaScript, set `browser` to `true` and use an installed Playwright Chromium or set `KB_CRAWL_CHROMIUM_PATH` to a local Chromium executable. Use `assetPathPrefixes` to permit resource requests needed for rendering.

The crawler obeys robots.txt and rate limits requests per origin. A denied seed or failed page acquisition prevents publication. Robots exclusions for discovered pages and optional sitemap failures are recorded in `diagnostics.json`, and discovery continues. A completed capture contains a `capture.json` index with the SHA-256 digest of the configuration, the URL and relative HTML path of each captured page, and retained attachments. Each page has a `rawFile` with the HTTP response body and a `file` with the decoded or browser-rendered HTML used for extraction. Format 3 records the original attachment bytes before model work. Set `maxAttachments` (default 100, zero disables downloads) to bound the number of discovered URLs attempted in sorted order. Each attachment request allows 20 MiB and 120 seconds. Unsupported links, download failures and budget exclusions appear in `diagnostics.json`. The crawler parses native PDFs with pdf-parse and DOCX with Mammoth. For scanned PDFs it renders pages at 150 DPI and transcribes batches of up to five pages during preparation. Each completed batch is cached for retries. Permanently unreadable attachments retain their raw bytes and a warning in `attachments.jsonl`. Transient provider failures can be resumed with `build --prepare`.

## Snapshot files

| File | Contents |
| --- | --- |
| `manifest.json` | Snapshot and pipeline versions, tokenizer and graph model metadata, configuration digest, row counts, and SHA-256 and byte length for every JSONL file. The `embeddings` entry gives the vector file, model, revision, dimensions and count. |
| `documents.jsonl` | Stable URL-derived ID, URL, title, type (page, pdf, docx or txt), PDF pageCount (null for other types), ordered content blocks and `contentHash` (SHA-256 over the extracted title, when supplied by the page, and ordered normalized content blocks). Distinct source URLs keep their own provenance even when the hashes match. |
| `chunks.jsonl` | Stable ID, document ID, URL, section path, anchor, zero-based ordinal, embedding text and token count. The 256-token maximum includes heading context and special tokens. |
| `attachments.jsonl` | URL, document ID, capture-relative raw file path, original byte length and SHA-256. |
| `embeddings.jsonl` | One `{chunkId, embedding}` record per chunk in chunk order. Vectors have 384 finite components. |
| `graph_nodes.jsonl` | Stable ID, normalized entity name, type and description. Load nodes by snapshot ID or (type, normalized name), and resolve edge and chunk links through the snapshot ID map. |
| `graph_edges.jsonl` | One directed edge per `(fromNodeId, toNodeId, relationship)`, including weight and `sourceDocumentId`. Extracted edges with multiple sources also include a sorted `sourceDocumentIds` array. |
| `chunk_entities.jsonl` | Direct `{chunkId, nodeId}` links from each chunk’s extraction. |

The graph adds reciprocal `RELATED_TO` edges between same-type entities from different documents when their cosine similarity is at least 0.88. It selects higher similarities first, with a stable tie break, up to five inferred neighbors per entity. Inferred-only edges have a null source document. When an inferred edge also has direct evidence, the row keeps the evidence and records the cosine weight and `inferred: true`.

Keep the entire capture directory, including `analysis-v1/`, for byte-identical offline rebuilds with the same pipeline. Both commands validate file checksums and publish through a directory rename. Format 1 captures can still be replayed into HTML-only format 1 snapshots. Format 2 captures retain their original text chunking and edge field names. Fresh crawls produce format 3.
