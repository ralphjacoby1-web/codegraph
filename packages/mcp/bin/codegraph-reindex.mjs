#!/usr/bin/env node
// Child process of the MCP server that updates the index (see src/reindex.ts). Not meant to be run
// by hand: `pnpm codegraph index <repo>` does the same and prints what it did.
import { register } from "tsx/esm/api";

register();
const { runReindexChild } = await import("../src/reindex.ts");
await runReindexChild(process.argv[2]);
