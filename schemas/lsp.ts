// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The LSP results the interim LSP tests read (j6-interim, BT-5723): the subset of the LSP 3.17
 * result forms the test's client negotiates in `initialize` (MarkupContent hovers, hierarchical
 * document symbols, Locations without links). A `null` result is refused: the fixture always
 * has an answer. Before this the tests looked for a substring in the serialised response, so a
 * result of the wrong shape, or pointing at the wrong place, passed. The tests parse each
 * result here, then check ranges and positions against the fixture.
 * OWNER-GATED: add to it, never loosen it (CLAUDE.md rule 2).
 */
import { z } from 'zod';

const UInt = z.number().int().nonnegative();

export const LspPosition = z.object({ line: UInt, character: UInt }).strict();
export type LspPosition = z.infer<typeof LspPosition>;

/** A range whose start is not after its end. */
export const LspRange = z
  .object({ start: LspPosition, end: LspPosition })
  .strict()
  .refine((r) => r.start.line < r.end.line || (r.start.line === r.end.line && r.start.character <= r.end.character), {
    message: 'a range must not end before it starts',
  });
export type LspRange = z.infer<typeof LspRange>;

export const MarkupContent = z.object({ kind: z.enum(['plaintext', 'markdown']), value: z.string() }).strict();

/** `textDocument/hover`. */
export const LspHover = z.object({ contents: MarkupContent, range: LspRange.optional() }).strict();
export type LspHover = z.infer<typeof LspHover>;

/** LSP `CompletionItemKind` values the tests name. */
export const CompletionItemKind = { Variable: 6, Keyword: 14 } as const;

export const LspCompletionItem = z
  .object({ label: z.string().min(1), kind: z.number().int().min(1).max(25).optional() })
  .loose();
export type LspCompletionItem = z.infer<typeof LspCompletionItem>;

/** `textDocument/completion`: an item array or a `CompletionList`. */
export const LspCompletion = z.union([
  z.array(LspCompletionItem),
  z.object({ isIncomplete: z.boolean(), items: z.array(LspCompletionItem) }).loose(),
]);

export const LspLocation = z.object({ uri: z.string().min(1), range: LspRange }).strict();
export type LspLocation = z.infer<typeof LspLocation>;

/** `textDocument/definition` as `Location | Location[]` (the client declares no `linkSupport`, so no LocationLink). */
export const LspDefinition = z.union([LspLocation, z.array(LspLocation)]);

/** LSP `SymbolKind` values the tests name. */
export const SymbolKind = { Class: 5, Method: 6, Function: 12 } as const;

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

/** One hierarchical `DocumentSymbol`. */
export const LspDocumentSymbol: z.ZodType<LspDocumentSymbol> = z.lazy(() =>
  z
    .object({
      name: z.string().min(1),
      detail: z.string().optional(),
      kind: z.number().int().min(1).max(26),
      range: LspRange,
      selectionRange: LspRange,
      children: z.array(LspDocumentSymbol).optional(),
    })
    .loose(),
);

/** `textDocument/documentSymbol`, hierarchical (the client declares `hierarchicalDocumentSymbolSupport`). */
export const LspDocumentSymbols = z.array(LspDocumentSymbol);
