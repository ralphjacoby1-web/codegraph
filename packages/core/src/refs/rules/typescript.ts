/**
 * Reference rules for TypeScript and TSX: the JavaScript table plus types.
 *
 * TS adds type positions (`type_identifier`, `ns.Type`, type arguments), `implements`,
 * interface `extends`, and generic type parameters (`<T>`), which are locals of their
 * function/class — otherwise `T` would be resolved to some class `T` of the repo.
 */
import { javascriptRefRules } from "./javascript.ts";
import type { ReferenceRules } from "./types.ts";

const base = javascriptRefRules;

/** Types of TypeScript's standard library (lib.d.ts): never repo symbols. */
const TS_LIB_TYPES = [
  "Record", "Partial", "Required", "Readonly", "Pick", "Omit", "Exclude", "Extract", "NonNullable",
  "ReturnType", "Parameters", "ConstructorParameters", "InstanceType", "Awaited", "ThisType",
  "ReadonlyArray", "ReadonlyMap", "ReadonlySet", "Iterable", "Iterator", "IterableIterator",
  "AsyncIterable", "AsyncIterator", "AsyncIterableIterator", "Generator", "AsyncGenerator",
  "PromiseLike", "ArrayLike", "PropertyKey", "PropertyDescriptor", "TemplateStringsArray",
  "Uppercase", "Lowercase", "Capitalize", "Uncapitalize", "NodeJS",
];

export const typescriptRefRules: ReferenceRules = {
  ...base,
  identifiers: [...base.identifiers, "type_identifier"],
  typeIdentifiers: ["type_identifier"],
  dottedTypes: ["nested_type_identifier"],
  contexts: {
    ...base.contexts,
    // class_heritage (from JS) wraps both clauses in TS, so each clause sets its own kind.
    extends_clause: "extends",
    implements_clause: "implements",
    extends_type_clause: "extends", // interface I extends J
    type_annotation: "type",
    type_arguments: "type",
  },
  scopes: {
    ...base.scopes,
    // Declarations with type parameters open a scope so `<T>` shadows global names.
    nodes: [
      ...base.scopes.nodes,
      "class_declaration",
      "abstract_class_declaration",
      "interface_declaration",
      "type_alias_declaration",
      "function_signature",
      "method_signature",
      // `(item: T) => string`: the parameter names of a function TYPE are not references either.
      "function_type",
      "constructor_type",
      "call_signature",
      "construct_signature",
    ],
    declarations: { ...base.scopes.declarations, abstract_class_declaration: ["name"] },
  },
  builtins: new Set([...base.builtins, ...TS_LIB_TYPES]),
};
