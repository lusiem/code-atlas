import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppContext } from './context.js';
import { registerTools } from './tools/register.js';
import { PACKAGE_VERSION } from './version.js';

export const SERVER_NAME = 'code-atlas';
export const SERVER_VERSION = PACKAGE_VERSION;

export function createServer(ctx: AppContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'code-atlas indexes this workspace with tree-sitter and serves structured code intelligence — ' +
        'ask it instead of grepping and reading whole files.\n' +
        'ORIENT: repo_map first in an unfamiliar repo (directory tree with import fan-in/fan-out, entry ' +
        'points, top-ranked symbols, dependencies — one budgeted call; path_prefix + depth to zoom). ' +
        'project_overview is the cheap version.\n' +
        'READ: get_file_outline instead of opening a file (pass a directory for a package API surface), ' +
        'get_symbol_info for one definition, context_pack for a budgeted briefing on a symbol ' +
        '(source + callers/callees + types + tests in one call), batch_symbols for many #ids.\n' +
        'FIND: search_symbols by name, search_content by literal text (string literals, config keys, env ' +
        'vars, TODOs — and non-code files), semantic_search by behavior in plain language, ast_query for ' +
        'structural patterns, find_similar_code for "does this helper already exist?", find_route for ' +
        '"what serves this URL?".\n' +
        'FLOW: find_references, call_hierarchy, type_hierarchy, get_dependencies, trace_path, ' +
        'change_impact (blast radius + affected TEST files; no args analyzes the uncommitted diff), ' +
        'tests_for_symbol, change_coupling (files that historically change together — catches coupling ' +
        'the structural graph cannot see).\n' +
        'AFTER EDITING: verify_changes checks your working tree against git HEAD for broken imports, ' +
        'stranded references, and signature changes with live callers. Call it before running tests.\n' +
        'Every list tool takes max_tokens, and a truncated response returns a cursor — pass it back with ' +
        'the same arguments to continue instead of re-asking larger. Provenance is stated once per answer ' +
        'when rows share it (lsp = exact, index = heuristic) and per row where they differ; treat ' +
        'low-confidence edges as hints. The index refreshes automatically while serving.',
    },
  );
  registerTools(server, ctx);
  return server;
}
