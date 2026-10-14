/**
 * The generic symbol extractor: one walker for every language, driven by a rule table.
 *
 * How it works, in passes:
 *   1. Walk the tree from the root. At each node, the language's table says whether the node is
 *      a definition (→ create a draft symbol), a transparent wrapper (→ look inside), or neither
 *      (→ ignore it AND its whole subtree). Only containers' member lists are entered, never
 *      function bodies — that's what keeps locals and nested functions out of the index.
 *   2. Resolve CommonJS owners (`View.prototype.x = …` → container `View`) now that every
 *      top-level symbol is known.
 *   3. Drop TS overload signatures that have an implementation.
 *   4. Compute visibility (`exported`), parents first.
 *   5. Assign stable ids, resolving collisions.
 *
 * Pure function: no disk, no globals, no tree-sitter types — only `SyntaxNode` and the source text.
 */
import type { ParsedFile, ParsedTree, Position, Range, SyntaxNode } from "../parsing/types.ts";
import { summarizeDoc } from "./docComment.ts";
import { assignIds } from "./ids.ts";
import { childByField, textOf } from "./nodes.ts";
import { rulesFor } from "./rules/index.ts";
import type { ContainerInfo, DefinitionRule, LanguageRules, ResolvedName, RuleContext } from "./rules/types.ts";
import { buildSignature } from "./signature.ts";
import type { CodeSymbol, FileSymbols, SymbolKind } from "./types.ts";

/**
 * A symbol under construction. Holds references to tree nodes and to its container draft;
 * it becomes a plain `CodeSymbol` at the end.
 */
export type Draft = {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  node: SyntaxNode;
  nameNode: SyntaxNode;
  wrappers: readonly SyntaxNode[];
  range: Range;
  signature: string;
  doc: string | null;
  container: Draft | null;
  /** Owner path for definitions outside their owner's body (CommonJS), resolved in pass 2. */
  qualifier: string[] | null;
  exportOverride: boolean;
  overloadSignature: boolean;
  idSuffix: string;
  /** Filled in pass 4. */
  exported?: boolean;
};

/** Where a definition sits in its container's member list (used for ranges and doc comments). */
type Placement = {
  /** The node at list level where the definition starts (a leading decorator, a wrapper, or itself). */
  anchor: SyntaxNode;
  /** The sibling right before `anchor`, which may be its doc comment. */
  before: SyntaxNode | undefined;
};

const CLASS_LIKE: ReadonlySet<SymbolKind> = new Set(["class", "interface", "enum", "record"]);

/**
 * Rules write the "natural" kind; the container refines it:
 * - a function inside anything but a namespace is a method;
 * - a constant/variable inside a class-like symbol is a field.
 */
function refineKind(kind: SymbolKind, container: Draft | null): SymbolKind {
  if (!container) return kind;
  if (kind === "function" && container.kind !== "namespace") return "method";
  if ((kind === "constant" || kind === "variable") && CLASS_LIKE.has(container.kind)) return "field";
  return kind;
}

/**
 * Extracts the definitions of one parsed file.
 *
 * - `ParsedLines` (no grammar) → `status: "unsupported"`, no symbols.
 * - A tree with syntax errors → `status: "partial"`, symbols from the healthy parts.
 * - Otherwise → `status: "complete"`.
 *
 * Never throws because of the file's content.
 */
export function extractSymbols(parsed: ParsedFile): FileSymbols {
  if (parsed.kind === "lines") {
    return { path: parsed.path, language: parsed.language, status: "unsupported", symbols: [], issueCount: 0 };
  }
  const rules = rulesFor(parsed.language);
  if (!rules) {
    return { path: parsed.path, language: parsed.language, status: "unsupported", symbols: [], issueCount: 0 };
  }
  return {
    path: parsed.path,
    language: parsed.language,
    status: parsed.hasErrors ? "partial" : "complete",
    symbols: new Extractor(parsed, rules).run(),
    issueCount: parsed.issues.length,
  };
}

/**
 * Holds the state of one extraction. A class is used so the recursive walk can share
 * `source`, `rules` and the draft list without passing them around in every call.
 */
class Extractor {
  private readonly source: string;
  private readonly transparent: ReadonlySet<string>;
  private readonly leading: ReadonlySet<string>;
  private readonly drafts: Draft[] = [];

  constructor(
    private readonly parsed: ParsedTree,
    private readonly rules: LanguageRules,
  ) {
    this.source = parsed.source;
    this.transparent = new Set(rules.transparent);
    this.leading = new Set(rules.leadingSiblings ?? []);
    this.memberLists = new Set(rules.memberLists ?? []);
  }

  private readonly memberLists: ReadonlySet<string>;

  run(): CodeSymbol[] {
    this.visitList(this.parsed.root.children, null); // pass 1
    this.resolveQualifiers(); // pass 2
    const drafts = this.dropOverloadSignatures(); // pass 3
    const exportedNames = this.rules.exportedNames?.(this.parsed.root, this.source) ?? new Set<string>();
    for (const draft of drafts) this.computeExported(draft, exportedNames); // pass 4
    return assignIds(drafts, this.parsed.path, this.parsed.language); // pass 5
  }

  // ---- pass 1: walk -------------------------------------------------------------------------

  /** Visits the members of a container (or the file's top level when `container` is null). */
  private visitList(nodes: readonly SyntaxNode[], container: Draft | null): void {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      // Leading siblings (decorators) are handled together with the definition that follows them.
      if (!node || this.leading.has(node.type)) continue;
      let first = i;
      while (first > 0 && this.leading.has(nodes[first - 1]?.type ?? "")) first--;
      const anchor = nodes[first] ?? node;
      this.visitNode(node, container, [], { anchor, before: nodes[first - 1] });
    }
  }

  /** Decides what to do with one node: look through it, extract it, or ignore it. */
  private visitNode(node: SyntaxNode, container: Draft | null, wrappers: SyntaxNode[], place: Placement): void {
    if (node.isError || this.memberLists.has(node.type)) {
      // A node that just groups more members (Java's enum_body_declarations) is visited as a
      // list of its own. ERROR nodes too: tree-sitter often wraps perfectly valid definitions
      // inside an ERROR while it recovers, and this way they are not lost.
      this.visitList(node.children, container);
      return;
    }
    if (this.transparent.has(node.type)) {
      for (const child of node.children) this.visitNode(child, container, [...wrappers, node], place);
      return;
    }
    const rule = this.rules.definitions[node.type];
    if (!rule) return; // not a definition: ignore it and everything inside

    const draft = this.createDraft(node, rule, container, wrappers, place);
    if (draft) {
      this.drafts.push(draft);
      const members = rule.membersField ? childByField(node, rule.membersField) : undefined;
      if (members) this.visitList(members.children, draft);
    }
    if (rule.chain) {
      // Only follow the chain into a node of the same type: `a = b = fn` continues into `b = fn`,
      // but `a = fn` must not turn the function on the right into a symbol of its own.
      const next = childByField(node, rule.chain);
      if (next?.type === node.type) this.visitNode(next, container, wrappers, place);
    }
  }

  /** Applies a rule to a node. Returns null when the rule says "not a symbol after all". */
  private createDraft(
    node: SyntaxNode,
    rule: DefinitionRule,
    container: Draft | null,
    wrappers: SyntaxNode[],
    place: Placement,
  ): Draft | null {
    const ctx: RuleContext = { source: this.source, wrappers, container: container && toInfo(container) };

    const resolved = rule.name ? rule.name(node, ctx) : this.nameFromField(node, rule);
    // A MISSING or empty name means tree-sitter invented it while recovering from an error.
    if (!resolved || resolved.text === "" || resolved.node.isMissing) return null;

    const rawKind = typeof rule.kind === "function" ? rule.kind(node, ctx) : rule.kind;
    if (!rawKind) return null;

    const qualifier = resolved.qualifier && resolved.qualifier.length > 0 ? resolved.qualifier : null;
    const prefix = container?.qualifiedName ?? qualifier?.join(".");
    const outerStart = place.anchor.range;

    return {
      name: resolved.text,
      qualifiedName: prefix ? `${prefix}.${resolved.text}` : resolved.text,
      kind: refineKind(rawKind, container),
      node,
      nameNode: resolved.node,
      wrappers,
      // From the first decorator / `export` / wrapper to the end of the definition itself.
      range: spanRange(outerStart, node.range),
      signature: buildSignature(this.source, outerStart.startIndex, node, wrappers[wrappers.length - 1]),
      doc: this.findDoc(node, place),
      container,
      qualifier,
      exportOverride: resolved.exported ?? false,
      overloadSignature: rule.overloadSignature ?? false,
      idSuffix: rule.idSuffix?.(node, ctx) ?? "",
    };
  }

  /** Default name resolution: the child in `rule.nameField` (default "name"). */
  private nameFromField(node: SyntaxNode, rule: DefinitionRule): ResolvedName | null {
    const nameNode = childByField(node, rule.nameField ?? "name");
    if (!nameNode) return null;
    if (rule.nameTypes && !rule.nameTypes.includes(nameNode.type)) return null;
    return { text: textOf(nameNode, this.source), node: nameNode };
  }

  /** Finds the doc comment attached to a definition, according to the language's doc style. */
  private findDoc(node: SyntaxNode, place: Placement): string | null {
    const style = this.rules.doc;
    if (style.style === "docstring") {
      // Python: the first statement of the body is a string literal.
      const first = childByField(node, "body")?.children[0];
      const literal = first?.type === "expression_statement" ? first.children[0] : undefined;
      return literal?.type === "string" ? summarizeDoc(textOf(literal, this.source)) : null;
    }
    // JSDoc / Javadoc: a `/** … */` comment that is the sibling right before the definition,
    // separated by at most one blank line (a common style, e.g. in Express). Further away, it is
    // more likely a loose comment (a file header, a section title) than this definition's doc.
    const comment = place.before;
    if (!comment || !style.commentTypes.includes(comment.type)) return null;
    const text = textOf(comment, this.source);
    const adjacent = comment.range.end.line >= place.anchor.range.start.line - 2;
    return adjacent && text.startsWith("/**") ? summarizeDoc(text) : null;
  }

  // ---- pass 2: CommonJS owners ----------------------------------------------------------------

  /**
   * `View.prototype.lookup = function () {}` was recorded with qualifier ["View"]. If the file
   * defines a top-level `View`, it becomes the container (and the function becomes a method).
   * Done after the walk because the owner may be defined further down the file.
   */
  private resolveQualifiers(): void {
    for (const draft of this.drafts) {
      if (!draft.qualifier || draft.container) continue;
      const ownerName = draft.qualifier.join(".");
      const owner = this.drafts.find((d) => d !== draft && d.container === null && d.qualifiedName === ownerName);
      if (owner) {
        draft.container = owner;
        draft.kind = refineKind(draft.kind, owner);
      }
    }
  }

  // ---- pass 3: overloads ----------------------------------------------------------------------

  /** Drops overload signatures (`function f(a: string): void;`) when an implementation exists. */
  private dropOverloadSignatures(): Draft[] {
    const implemented = new Set(
      this.drafts.filter((d) => !d.overloadSignature).map((d) => `${d.qualifiedName}:${d.kind}`),
    );
    return this.drafts.filter((d) => !d.overloadSignature || !implemented.has(`${d.qualifiedName}:${d.kind}`));
  }

  // ---- pass 4: visibility ---------------------------------------------------------------------

  /** Computes `exported`, making sure the container is computed first (members depend on it). */
  private computeExported(draft: Draft, exportedNames: ReadonlySet<string>): boolean {
    if (draft.exported !== undefined) return draft.exported;
    const containerExported = draft.container ? this.computeExported(draft.container, exportedNames) : true;
    draft.exported =
      draft.exportOverride ||
      (draft.container === null && exportedNames.has(draft.name)) ||
      this.rules.isExported({
        node: draft.node,
        name: draft.name,
        kind: draft.kind,
        wrappers: draft.wrappers,
        source: this.source,
        containerKind: draft.container?.kind ?? null,
        containerExported,
      });
    return draft.exported;
  }
}

function toInfo(draft: Draft): ContainerInfo {
  return { kind: draft.kind, name: draft.name, qualifiedName: draft.qualifiedName };
}

/** A range from `start`'s beginning to `end`'s end. */
function spanRange(start: Range, end: Range): Range {
  const startPos: Position = start.start;
  return { start: startPos, end: end.end, startIndex: start.startIndex, endIndex: end.endIndex };
}
