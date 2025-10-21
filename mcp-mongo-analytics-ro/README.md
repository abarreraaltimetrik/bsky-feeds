# MCP Mongo Analytics (Read-Only)

A production-ready Model Context Protocol (MCP) server that exposes safe, read-only analytics tools over MongoDB. It is optimized for feed analytics use cases (e.g., Bluesky feed data) and enforces strict guardrails around filters, aggregations, redaction, and rate limiting.

## Features

- **Strict read-only enforcement** – connection defaults to `secondaryPreferred`, uses `readConcern: majority`, and refuses to start unless `MCP_READONLY=true`.
- **Validated tool inputs** – all tool inputs use hand-written Zod schemas with JSON Schema derivations for discovery.
- **Safe analytics toolkit** – `find_many`, `aggregate`, `timeseries_rollup`, `faceted_summary`, `schema_introspection`, `explain`, and more.
- **Security guardrails** – field allowlists, stage allowlists, optional redaction policy, row-level predicates, and token-bucket rate limiting.
- **Observability baked in** – structured pino logging, HMAC-signed cursors, query-shape auditing, request latency metrics.
- **Testing** – Vitest suites covering cursor paging, validator guardrails, and explain/schema helpers via `mongodb-memory-server`.

## Getting Started

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy the environment template and adjust values:
   ```bash
   cp .env.example .env
   ```
3. Build the server:
   ```bash
   npm run build
   ```
4. Run the MCP server (JSON-RPC over stdio):
   ```bash
   npm start
   ```

## Tool Catalog (highlights)

| Tool | Purpose |
| --- | --- |
| `ping` | Health check with latency measurement. |
| `list_collections` | Enumerate allowlisted collections and field metadata. |
| `count_documents` | Count with validated filters + row-level predicates. |
| `find_many` | Cursor-based paging with signed tokens and redaction. |
| `aggregate` | Safe aggregation stages with lookup/facet guardrails. |
| `timeseries_rollup` | Date bucket rollups with metric validation. |
| `faceted_summary` | Multi-facet aggregation using `$facet`. |
| `schema_introspection` | Sample documents to infer schema presence/type. |
| `explain` | Execution stats for vetted find or aggregate queries. |

## Configuration

Environment variables (see `.env.example` for defaults):

- `MCP_READONLY` *(required)* – must be `true`.
- `MONGO_URI`, `MONGO_DB` – MongoDB connection info.
- `CURSOR_SECRET` – HMAC secret for pagination cursors.
- `DEFAULT_LIMIT`, `MAX_LIMIT`, `MAX_TIME_MS` – query guardrails.
- `ALLOW_DISK_USE`, `ENABLE_EXPLAIN`, `ENABLE_ATLAS_SEARCH` – feature toggles.
- `REDACTION_POLICY_PATH`, `ROW_LEVEL_PREDICATE_JSON` – optional governance controls.

## Testing

Run all tests:
```bash
npm test
```

Targeted suites:
```bash
npm run test:unit
npm run test:integration
```

Integration tests spin up an ephemeral MongoDB via `mongodb-memory-server`.

## Docker

A multi-stage `Dockerfile` is provided. Build the image with:
```bash
docker build -t mcp-mongo-analytics-ro .
```

Run the container (requires environment variables for MongoDB connection):
```bash
docker run --rm \
  -e MCP_READONLY=true \
  -e MONGO_URI=... \
  -e MONGO_DB=... \
  -e CURSOR_SECRET=... \
  mcp-mongo-analytics-ro
```

The container exposes the MCP server over stdio, suitable for orchestration by an MCP-compatible host.
