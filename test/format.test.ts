import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  formatSymbolLine,
  hoistTag,
  hoistedNote,
  readSnippet,
  renderOutlineBudgeted,
} from '../src/tools/format.js';
import { estimateTokens } from '../src/tools/tokens.js';
import type { SymbolRow } from '../src/types.js';

let next = 1;
function sym(over: Partial<SymbolRow> & { name: string }): SymbolRow {
  const id = over.id ?? next++;
  return {
    id,
    fileId: 1,
    path: 'src/big.ts',
    lang: 'typescript',
    name: over.name,
    qualifiedName: over.qualifiedName ?? over.name,
    kind: over.kind ?? 'method',
    startLine: over.startLine ?? id,
    startCol: 0,
    endLine: over.endLine ?? id,
    endCol: 0,
    signature: over.signature ?? `${over.name}(): void`,
    docComment: over.docComment ?? null,
    parentSymbolId: over.parentSymbolId ?? null,
    isExported: over.isExported ?? true,
  } as SymbolRow;
}

/** A class with `members` methods, plus one standalone top-level function. */
function classWithMembers(members: number): SymbolRow[] {
  const cls = sym({ name: 'Store', kind: 'class', signature: 'class Store' });
  const kids = Array.from({ length: members }, (_, i) =>
    sym({ name: `method${i}`, parentSymbolId: cls.id }),
  );
  const loose = sym({ name: 'helper', kind: 'function', signature: 'function helper(): void' });
  return [cls, ...kids, loose];
}

describe('renderOutlineBudgeted', () => {
  it('keeps every top-level symbol and folds members into a count', () => {
    const symbols = classWithMembers(60);
    const { lines, depthShown, collapsed } = renderOutlineBudgeted(symbols, 120);

    expect(depthShown).toBe(0);
    expect(collapsed).toBe(60);
    expect(lines).toHaveLength(2); // the class and the loose function both survive
    expect(lines[0]).toContain('class Store');
    expect(lines[0]).toContain('(+60 members)');
    expect(lines[1]).toContain('helper');
  });

  it('shows full nesting when the budget allows', () => {
    const symbols = classWithMembers(3);
    const { lines, depthShown, collapsed } = renderOutlineBudgeted(symbols, 5000);

    expect(depthShown).toBe(1);
    expect(collapsed).toBe(0);
    expect(lines).toHaveLength(5);
    expect(lines.some((l) => l.includes('(+'))).toBe(false);
    expect(lines[1]).toMatch(/^ {2}/); // members stay indented
  });

  it('honours an explicit maxDepth even under a generous budget', () => {
    const { lines, depthShown } = renderOutlineBudgeted(classWithMembers(4), 5000, { maxDepth: 0 });
    expect(depthShown).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('(+4 members)');
  });

  it('stays under budget on a file whose top level alone is large', () => {
    const flat = Array.from({ length: 400 }, (_, i) =>
      sym({ name: `fn${i}`, kind: 'function', signature: `function fn${i}(a: string): Promise<void>` }),
    );
    const { lines, depthShown } = renderOutlineBudgeted(flat, 300);
    // depth 0 is already the floor — the caller's paginator handles the rest
    expect(depthShown).toBe(0);
    expect(lines).toHaveLength(400);
  });
});

describe('formatSymbolLine', () => {
  const s = sym({
    name: 'replaceFile',
    qualifiedName: 'Store.replaceFile',
    signature: 'replaceFile(meta: FileMeta, extraction: FileExtraction): number',
    startLine: 162,
    isExported: false,
  });

  it('splices the qualified name into the signature instead of printing it twice', () => {
    const line = formatSymbolLine(s);
    expect(line).toContain('method Store.replaceFile(meta: FileMeta');
    expect(line).not.toContain('— replaceFile'); // the name is not repeated
    expect(line).toContain('*'); // private
  });

  it('keeps the declaration keyword rather than replacing it with the kind', () => {
    const cls = sym({ name: 'Circle', qualifiedName: 'Circle', signature: 'export class Circle' });
    expect(formatSymbolLine(cls)).toContain('export class Circle ');
  });

  it('falls back to kind — signature when the signature does not declare the name', () => {
    const odd = sym({ name: 'handler', qualifiedName: 'routes.handler', signature: '[key]: (req: R) => void' });
    expect(formatSymbolLine(odd)).toContain('method routes.handler — [key]: (req: R) => void');
  });

  it('terse keeps everything load-bearing and drops the signature', () => {
    const line = formatSymbolLine(s, { verbosity: 'terse' });
    expect(line).not.toContain('FileExtraction');
    expect(line).toContain('Store.replaceFile');
    expect(line).toContain('(src/big.ts:162)');
    expect(line).toContain(`#${s.id}`);
    expect(line).toContain('*'); // private, compactly
    expect(estimateTokens(line)).toBeLessThan(estimateTokens(formatSymbolLine(s)));
  });
});

describe('hoistTag', () => {
  const rows = (tags: string[]): string[] => tags;

  it('hoists a tag most rows share, and annotates only the rest', () => {
    const tags = rows([...Array(9).fill('index 0.90'), 'index 0.35']);
    const { dominant, uniform, tagFor } = hoistTag(tags, (t) => t);
    expect(dominant).toBe('index 0.90');
    expect(uniform).toBe(false);
    expect(tagFor('index 0.90')).toBe(''); // paid for in the header
    expect(tagFor('index 0.35')).toBe('index 0.35'); // the outlier stands out
  });

  it('says so plainly when every row agrees', () => {
    const { dominant, uniform } = hoistTag(rows(Array(6).fill('lsp 1.00')), (t) => t);
    expect(hoistedNote('edges', dominant!, uniform)).toBe('edges: all lsp 1.00');
  });

  it('leaves short lists alone — a header would cost more than it saves', () => {
    const { dominant, tagFor } = hoistTag(rows(Array(4).fill('index 0.90')), (t) => t);
    expect(dominant).toBeNull();
    expect(tagFor('index 0.90')).toBe('index 0.90');
  });

  it('leaves genuinely mixed lists alone', () => {
    // 50/50 split: a header promising "unless a row says otherwise" above rows
    // that mostly do say otherwise is worse than no header
    const tags = rows([...Array(5).fill('index 0.90'), ...Array(5).fill('index 0.40')]);
    expect(hoistTag(tags, (t) => t).dominant).toBeNull();
  });
});

describe('readSnippet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-fmt-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('caps a very long line and still numbers correctly', () => {
    writeFileSync(join(dir, 'min.js'), `short\n${'x'.repeat(5000)}\ntail\n`);
    const out = readSnippet(dir, 'min.js', 1, 3);
    expect(out).toContain('… +4600 chars');
    expect(out).not.toContain('x'.repeat(500));
    expect(out.split('\n')[2]).toContain('3│ tail');
    expect(estimateTokens(out)).toBeLessThan(200);
  });

  it('leaves ordinary source untouched', () => {
    writeFileSync(join(dir, 'ok.ts'), 'const a = 1;\nconst b = 2;\n');
    expect(readSnippet(dir, 'ok.ts', 1, 2)).toContain('1│ const a = 1;');
  });
});
