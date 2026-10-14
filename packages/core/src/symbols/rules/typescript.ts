/**
 * Rules for TypeScript and TSX (tree-sitter-typescript, which builds on the JavaScript grammar).
 *
 * The table spreads the JavaScript one and adds the TypeScript-only declarations:
 * interfaces, type aliases, enums, namespaces, abstract classes, overload signatures and
 * class property declarations.
 */
import { childByField, textOf } from "../nodes.ts";
import { javascriptRules } from "./javascript.ts";
import type { LanguageRules } from "./types.ts";

export const typescriptRules: LanguageRules = {
  ...javascriptRules,
  definitions: {
    ...javascriptRules.definitions,
    abstract_class_declaration: { kind: "class", membersField: "body" },
    interface_declaration: { kind: "interface", membersField: "body" },
    type_alias_declaration: { kind: "type" },
    // Enum members (E.A, E.B) are not extracted: too fine-grained for this phase.
    enum_declaration: { kind: "enum" },
    // `namespace N {}` / `module N {}`.
    internal_module: { kind: "namespace", membersField: "body" },
    // `declare module "name" {}`: the name is a string literal, so strip its quotes.
    module: {
      kind: "namespace",
      membersField: "body",
      name: (node, ctx) => {
        const nameNode = childByField(node, "name");
        if (!nameNode) return null;
        return { text: textOf(nameNode, ctx.source).replace(/^["']|["']$/g, ""), node: nameNode };
      },
    },
    // `function f(a: string): void;` — an overload signature, or a declaration in a .d.ts file.
    function_signature: { kind: "function", overloadSignature: true },
    // Inside a class it is an overload signature; inside an interface, a real member (an
    // interface has no implementations, so nothing will make the walker drop it).
    method_signature: { kind: "function", overloadSignature: true },
    abstract_method_signature: { kind: "function" },
    public_field_definition: { kind: "field" },
    property_signature: { kind: "field" },
  },
  transparent: [...javascriptRules.transparent, "ambient_declaration"],
};
