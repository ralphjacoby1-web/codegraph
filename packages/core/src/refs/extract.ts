/**
 * Step 1 of phase 4: syntactic reference extraction, one file at a time.
 *
 * Walks the WHOLE tree (unlike symbols, references live inside function bodies) with a stack of
 * local scopes, and asks the language's table what each node is:
 * - a call → the callee is a `call` reference;
 * - an instantiation (`new X`) → `type` reference;
 * - a member access (`a.b`) → one reference to `b`, remembering `a` as its receiver;
 * - a plain identifier → `use` (or the kind of the enclosing context: type, extends…);
 * - imports are read separately by the table and become `import` references.
 *
 * Pure: needs only the parsed file and its own symbols (for `fromSymbolId` and to skip the
 * definitions' names). Knows nothing about other files — that is step 2 (`resolve.ts`).
 */
import type { ParsedFile, ParsedTree, SyntaxNode } from "../parsing/types.ts";
import { childByField, textOf } from "../symbols/nodes.ts";
import type { CodeSymbol, FileSymbols } from "../symbols/types.ts";
import { refRulesFor } from "./rules/index.ts";
import type { ReferenceRules } from "./rules/types.ts";
import { collectRootBindings, collectScopeBindings } from "./scopes.ts";
import type { FileReferences, ImportBinding, RawReference, Receiver, RefKind } from "./types.ts";

/**
 * Extracts the references of one parsed file.
 *
 * @param parsed      the file, as returned by `parseFile`/`parseSource`
 * @param fileSymbols the same file's symbols (from `extractSymbols`), used to attribute each
 *                    reference to the symbol it is made from and to skip definition names
 */
export function extractReferences(parsed: ParsedFile, fileSymbols: FileSymbols): FileReferences {
  const empty = { references: [], imports: [], defaultExport: null, namespace: null, issueCount: 0 };
  if (parsed.kind === "lines") {
    return { path: parsed.path, language: parsed.language, status: "unsupported", ...empty };
  }
  const rules = refRulesFor(parsed.language);
  if (!rules) return { path: parsed.path, language: parsed.language, status: "unsupported", ...empty };
  return new RefExtractor(parsed, fileSymbols.symbols, rules).run();
}

/** State of one extraction (the rules and lookups, the scope stack and the output). */
class RefExtractor {
  private readonly source: string;
  private readonly refs: RawReference[] = [];
  /** Start offsets of every symbol's name: those identifiers are definitions, not references. */
  private readonly definitionNames: Set<number>;
  /** One set of local names per open scope (innermost last). Index 0 = file-level locals. */
  private readonly scopes: Set<string>[] = [];
  private readonly identifiers: ReadonlySet<string>;
  private readonly typeIdentifiers: ReadonlySet<string>;
  private readonly dottedTypes: ReadonlySet<string>;
  private readonly scopeNodes: ReadonlySet<string>;
  private readonly ignoredNodes: ReadonlySet<string>;

  constructor(
    private readonly parsed: ParsedTree,
    private readonly symbols: readonly CodeSymbol[],
    private readonly rules: ReferenceRules,
  ) {
    this.source = parsed.source;
    this.definitionNames = new Set(symbols.map((s) => s.nameRange.startIndex));
    this.identifiers = new Set(rules.identifiers);
    this.typeIdentifiers = new Set(rules.typeIdentifiers);
    this.dottedTypes = new Set(rules.dottedTypes);
    this.scopeNodes = new Set(rules.scopes.nodes);
    this.ignoredNodes = new Set(rules.ignoredNodes);
  }

  run(): FileReferences {
    const { root, path, language } = this.parsed;
    const imports = this.rules.readImports(root, this.source);

    // File-level locals: top-level names that are neither symbols nor imports.
    const notLocal = new Set<string>(this.symbols.map((s) => s.name));
    for (const b of imports) if (b.localName) notLocal.add(b.localName);
    this.scopes.push(collectRootBindings(root, this.rules, this.source, notLocal));

    imports.forEach((b, i) => this.emitImport(b, i));
    this.walk(root, null, undefined, false);
    for (const ref of this.refs) ref.fromSymbolId = this.innermostSymbol(ref);

    const info = this.rules.readModuleInfo(root, this.source);
    return {
      path,
      language,
      status: this.parsed.hasErrors ? "partial" : "complete",
      references: this.refs,
      imports,
      defaultExport: info.defaultExport,
      namespace: info.namespace,
      issueCount: this.parsed.issues.length,
    };
  }

  // ---- the walk --------------------------------------------------------------------------------

  /**
   * Visits one node.
   * @param context kind imposed by an enclosing node (type annotation, extends clause…), or null
   * @param write   true if the node is the target of an assignment (`x = …`, `self.y = …`)
   */
  private walk(node: SyntaxNode, context: RefKind | null, parent: SyntaxNode | undefined, write: boolean): void {
    const rules = this.rules;
    if (this.ignoredNodes.has(node.type) || rules.isImportNode(node, this.source)) return;

    const isScope = this.scopeNodes.has(node.type);
    if (isScope) this.scopes.push(collectScopeBindings(node, rules, this.source));
    try {
      const calleeField = rules.calls[node.type];
      if (calleeField !== undefined) return this.visitCall(node, calleeField);
      const memberCall = rules.memberCalls?.[node.type];
      if (memberCall) return this.visitMemberCall(node, memberCall);
      const typeField = rules.instantiations[node.type];
      if (typeField !== undefined) return this.visitInstantiation(node, typeField);
      const member = rules.members[node.type];
      if (member) {
        const object = childByField(node, member.object);
        const property = childByField(node, member.property);
        if (object && property) return this.emitMember(object, property, context ?? "use", null, write);
      }
      if (this.dottedTypes.has(node.type)) return this.emitDotted(node, context ?? "type");
      if (this.identifiers.has(node.type)) {
        if (!write) this.emitIdentifier(node, parent, context ?? (this.typeIdentifiers.has(node.type) ? "type" : "use"));
        return;
      }

      const nodeContext = rules.contexts[node.type] ?? context;
      const ignored = rules.ignoredFields[node.type];
      const fieldContexts = rules.contextFields?.[node.type];
      const writeField = rules.writeTargets[node.type];
      for (const child of node.children) {
        const field = child.field ?? "";
        if (ignored?.includes(field)) continue;
        // A function's own name is a declaration, never a reference.
        if (isScope && field === "name") continue;
        const childContext = fieldContexts?.[field] ?? nodeContext;
        this.walk(child, childContext, node, writeField !== undefined && writeField === field);
      }
    } finally {
      if (isScope) this.scopes.pop();
    }
  }

  /** `callee(args)`: the callee is a `call`; the arguments are walked with no context. */
  private visitCall(node: SyntaxNode, calleeField: string): void {
    const callee = childByField(node, calleeField);
    if (callee) this.visitTarget(callee, "call", this.argCount(node));
    for (const child of node.children) if (child !== callee) this.walk(child, null, node, false);
  }

  /** Java `obj.name(args)` / `name(args)`: a call that carries its own receiver. */
  private visitMemberCall(node: SyntaxNode, fields: { object: string; name: string }): void {
    const object = childByField(node, fields.object);
    const name = childByField(node, fields.name);
    if (name) {
      if (object) this.emitMember(object, name, "call", this.argCount(node), false);
      else this.emitIdentifier(name, node, "call", this.argCount(node));
    }
    for (const child of node.children) {
      if (child !== object && child !== name) this.walk(child, null, node, false);
    }
  }

  /** `new X(args)`: X is a `type` reference. */
  private visitInstantiation(node: SyntaxNode, typeField: string): void {
    const target = childByField(node, typeField);
    if (target) this.visitTarget(target, "type", null);
    for (const child of node.children) if (child !== target) this.walk(child, null, node, false);
  }

  /** The "thing" being called or instantiated: a name, a member access, a dotted type, or any expression. */
  private visitTarget(target: SyntaxNode, kind: RefKind, argCount: number | null): void {
    if (this.identifiers.has(target.type)) return this.emitIdentifier(target, undefined, kind, argCount);
    const member = this.rules.members[target.type];
    if (member) {
      const object = childByField(target, member.object);
      const property = childByField(target, member.property);
      if (object && property) return this.emitMember(object, property, kind, argCount, false);
    }
    if (this.dottedTypes.has(target.type)) return this.emitDotted(target, kind);
    // Anything else (a call result, a parenthesized expression, a generic type…): walk it.
    // Inside a generic type (`new List<Foo>()`), names are types; inside an expression, plain uses.
    this.walk(target, kind === "type" ? "type" : null, undefined, false);
  }

  private argCount(call: SyntaxNode): number | null {
    const args = childByField(call, this.rules.argumentsField);
    return args ? args.children.filter((c) => !c.type.endsWith("comment")).length : null;
  }

  // ---- receivers and emission -----------------------------------------------------------------

  /** True if `name` is declared in any open local scope. */
  private isLocal(name: string): boolean {
    return this.scopes.some((scope) => scope.has(name));
  }

  /**
   * What is before the dot, without type inference:
   * `this`/`self` → this; `super`/`super()` → super; a chain of non-local names → a dotted path;
   * anything else (a local, a call, an index…) → unknown.
   */
  private receiverOf(node: SyntaxNode): Receiver {
    const { receivers } = this.rules;
    const raw = textOf(node, this.source).replace(/\s+/g, " ");
    const text = raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
    if (receivers.thisNodes.includes(node.type)) return { kind: "this", text };
    if (receivers.superNodes.includes(node.type)) return { kind: "super", text };
    if (this.identifiers.has(node.type)) {
      if (receivers.thisIdentifiers.includes(text)) return { kind: "this", text };
      return this.isLocal(text) ? { kind: "unknown", text } : { kind: "name", path: [text], text };
    }
    const calleeField = this.rules.calls[node.type];
    if (calleeField !== undefined) {
      const callee = childByField(node, calleeField);
      if (callee && receivers.superCalls.includes(textOf(callee, this.source))) return { kind: "super", text };
    }
    const member = this.rules.members[node.type];
    if (member) {
      const object = childByField(node, member.object);
      const property = childByField(node, member.property);
      if (object && property) {
        const inner = this.receiverOf(object);
        if (inner.kind === "name") return { kind: "name", path: [...inner.path, textOf(property, this.source)], text };
      }
    }
    return { kind: "unknown", text };
  }

  /**
   * `object.property`: emits one reference to `property` with `object` as its receiver.
   * - On an unknown receiver only calls are emitted (`obj.m()`); a plain read like `obj.length`
   *   cannot be resolved without types and would only add noise.
   * - Writes (`self.x = 1`, `exports.y = …`) are not uses.
   * - A complex object (`foo().bar`) is walked too, since it contains references of its own.
   */
  private emitMember(object: SyntaxNode, property: SyntaxNode, kind: RefKind, argCount: number | null, write: boolean): void {
    const receiver = this.receiverOf(object);
    if (receiver.kind === "unknown") this.walk(object, null, undefined, false);
    if (write || (receiver.kind === "unknown" && kind !== "call")) return;
    this.emit(property, textOf(property, this.source), kind, receiver, argCount);
  }

  /** `ns.Type` / `java.util.List`: a reference to the last part, with the rest as receiver. */
  private emitDotted(node: SyntaxNode, kind: RefKind): void {
    const parts = textOf(node, this.source).replace(/\s+/g, "").split(".");
    const name = parts.pop();
    const head = parts[0];
    if (!name || !head || this.isLocal(head)) return;
    const last = node.children[node.children.length - 1] ?? node;
    this.emit(last, name, kind, { kind: "name", path: parts, text: parts.join(".") }, null);
  }

  /** A bare name. Locals and ignored identifiers (e.g. JSX `div`) are not references. */
  private emitIdentifier(node: SyntaxNode, parent: SyntaxNode | undefined, kind: RefKind, argCount: number | null = null): void {
    const name = textOf(node, this.source);
    if (this.rules.isIgnoredIdentifier?.(node, parent, this.source)) return;
    if (this.isLocal(name)) return;
    this.emit(node, name, kind, null, argCount);
  }

  private emit(node: SyntaxNode, name: string, kind: RefKind, receiver: Receiver | null, argCount: number | null): void {
    // A definition's own name is not a reference to itself; MISSING nodes were invented by the parser.
    if (this.definitionNames.has(node.range.startIndex) || node.isMissing || name === "") return;
    this.refs.push({
      path: this.parsed.path,
      name,
      kind,
      range: node.range,
      fromSymbolId: null,
      receiver,
      argCount,
      binding: null,
    });
  }

  /**
   * One `import` reference per binding, named after what is imported:
   * the imported name (`{ a as b }` → "a"), the local name for defaults/namespaces, or the
   * module itself for wildcards and side-effect imports.
   */
  private emitImport(b: ImportBinding, index: number): void {
    const name =
      b.importedName !== null && b.importedName !== "default" ? b.importedName : (b.localName ?? b.module);
    this.refs.push({
      path: this.parsed.path,
      name,
      kind: "import",
      range: b.range,
      fromSymbolId: null,
      receiver: null,
      argCount: null,
      binding: index,
    });
  }

  /** Smallest symbol whose range contains the reference (nested functions are not symbols, so their parent wins). */
  private innermostSymbol(ref: RawReference): string | null {
    let best: CodeSymbol | null = null;
    for (const s of this.symbols) {
      if (s.range.startIndex <= ref.range.startIndex && ref.range.endIndex <= s.range.endIndex) {
        if (!best || s.range.endIndex - s.range.startIndex < best.range.endIndex - best.range.startIndex) best = s;
      }
    }
    return best?.id ?? null;
  }
}
