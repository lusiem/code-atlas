import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { searchContent, type ScanReason, type SearchTier } from '../search/content.js';
import { text } from './format.js';
import { cursorArg, maxTokensArg, pageFor } from './tokens.js';

/** How the answer was produced, stated once at the top rather than per row. */
const TIER_NOTE: Record<SearchTier, string> = {
  indexed: 'indexed candidates, verified on disk',
  prefix: 'prefix match on the last word, verified on disk',
  scan: 'direct scan',
};

const SCAN_WHY: Record<ScanReason, string> = {
  regex: 'regex patterns cannot use the word index',
  'no-tokens': 'the query has no indexable words',
  disabled: 'content indexing is disabled in this workspace',
  // the index only matches whole words, so this is the pass that finds a
  // fragment sitting inside a longer identifier
  'index-miss': 'no whole-word match in the index, so this looked inside longer words too',
};

export function registerContentTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'search_content',
    {
      title: 'Search file contents',
      description:
        'Literal text search over indexed file contents — string literals, error messages, env var ' +
        'names, TODO comments, config keys: anything that is not a definition name (use search_symbols ' +
        'for those). Covers non-code files (md/json/yaml/toml/sql/Dockerfile/CI) that no other tool ' +
        'indexes. Word and phrase matching; regex=true for patterns.',
      inputSchema: {
        query: z.string().min(1).describe('literal text, or a regular expression when regex=true'),
        regex: z.boolean().default(false),
        case_sensitive: z.boolean().default(false),
        path_prefix: z.string().optional().describe('restrict to files under this root-relative path'),
        ext: z.string().optional().describe('restrict to one extension, e.g. "yaml", "md"'),
        max_per_file: z.number().int().min(1).max(100).default(5),
        limit: z.number().int().min(1).max(200).default(30).describe('max files reported'),
        offset: z.number().int().min(0).default(0),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    (args) => {
      const result = searchContent(ctx, {
        query: args.query,
        regex: args.regex,
        caseSensitive: args.case_sensitive,
        pathPrefix: args.path_prefix,
        ext: args.ext,
        maxPerFile: args.max_per_file,
        limit: args.limit,
        offset: args.offset,
      });
      if (result.error) return text(result.error);

      const how = result.scanReason
        ? `${TIER_NOTE[result.tier]}: ${SCAN_WHY[result.scanReason]}`
        : TIER_NOTE[result.tier];

      if (result.files.length === 0) {
        return text(
          [
            `"${args.query}": no matches (${how})`,
            ...result.notes.map((n) => `note: ${n}`),
            // only say the search was thorough when it actually was
            result.notes.length === 0 && result.scanReason === 'index-miss'
              ? 'the whole workspace was searched, including non-code files'
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }

      // Path once per group with its own count — the measured waste in a hit
      // list is the path repeated on every row.
      const body: string[] = [];
      for (const f of result.files) {
        body.push(`${f.path} (${f.hits.length + f.more})`);
        const width = Math.max(...f.hits.map((h) => String(h.line).length));
        for (const h of f.hits) body.push(`${String(h.line).padStart(width)}: ${h.text}`);
        if (f.more > 0) body.push(`  … +${f.more} more (raise max_per_file)`);
      }

      // counts describe the whole result, not this page — a continuation that
      // said "3 files" while 40 matched would be a wrong answer, not a terse one
      const shownNote =
        result.files.length < result.totalFiles ? `, showing ${result.files.length}` : '';
      const sticky = [
        `"${args.query}": ${result.totalHits} hit(s) in ${result.totalFiles} file(s)${shownNote} (${how})`,
        ...result.notes.map((n) => `note: ${n}`),
      ];
      return text(pageFor('search_content', args, body, { sticky }));
    },
  );
}
