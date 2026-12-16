---
name: plantomics-hub
description: Query 33 public plant omics databases with reproducible provenance through a unified CLI or MCP server. Use when a task involves plant genes, genomes, orthologs, expression, pathways, variation, protein structures, or plant literature.
---

# PlantOmics Hub Skill

PlantOmics Hub exposes three read-only meta-tools on a unified data layer:

- `search` — discover tool names by keyword; use an empty query to list all tools.
- `help` — read the full INPUT SCHEMA (required fields, types, enums, defaults) for one tool.
- `call` — invoke one tool with a JSON object that matches its INPUT SCHEMA.

Every result carries a release/version anchor and provenance tail. Use the returned evidence verbatim and keep upstream caveats attached.

## Route 1: local CLI

Use the user's built PlantOmics Hub checkout. Run from that directory or replace dist/cli.js with its absolute path. Use the local source build even if npm lists an older package with the same version. If the file is absent, follow the source installation guide in the repository README.

```sh
node dist/cli.js search thalemine
node dist/cli.js help thalemine_gene
echo '{"gene":"ABI3"}' | node dist/cli.js call thalemine_gene --args -
```

Use --json for machine-readable output. Keep large data files out of the chat. Cite returned sources and version information when available. Report an empty response separately from a network error.

## Route 2: MCP stdio

Use the local server named plantomics-hub. Its command is the absolute Node executable. The arguments are the absolute path of dist/cli.js and mcp. Reconnect the server after rebuilding. Preserve existing client configurations.

## Updates

At the start of a new task, if network and local access are available, check the Git revision in this checkout against the public main branch. Report updates, respect pinned versions and do not overwrite changes. Follow the README update procedure when authorized. Record the Git revision for reproducible work.

## Recommended workflow


1. `search` with a domain keyword (English tool names and source names work well).
2. `help` the most relevant tool name before calling it.
3. `call` only with fields declared by `help`; unknown or missing fields return a structured parameter error.
4. If `search` finds nothing, try a shorter query or `search ""` to list all tool names.
5. Treat inferred or predicted annotations as distinct from experimental evidence, and cite the returned version anchor in conclusions.
