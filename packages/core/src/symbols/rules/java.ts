/**
 * Rules for Java (tree-sitter-java).
 *
 * Java-specific bits:
 * - methods and constructors get their parameter types in the id, so overloads like
 *   `run()` and `run(int)` get different ids (see `parameterTypes`);
 * - visibility comes from the `public` modifier, or from being an interface member
 *   (interface members are implicitly public).
 */
import type { SyntaxNode } from "../../parsing/types.ts";
import { childByField, childByType, textOf } from "../nodes.ts";
import type { ExportInfo, LanguageRules, RuleContext } from "./types.ts";

/**
 * Id suffix with the parameter types of a method or constructor: "(int,List<String>)".
 * Added always (not only when there is a clash) so that adding an overload later does not
 * change the id of the method that already existed.
 */
function parameterTypes(node: SyntaxNode, ctx: RuleContext): string {
  const params = childByField(node, "parameters");
  const types = (params?.children ?? []).flatMap((param) => {
    if (param.type === "formal_parameter") {
      const type = childByField(param, "type");
      return type ? [textOf(type, ctx.source)] : [];
    }
    if (param.type === "spread_parameter") {
      // `String... args`: the type is the first named child.
      const type = param.children[0];
      return type ? [`${textOf(type, ctx.source)}...`] : [];
    }
    return []; // receiver parameters (`Foo this`) are not part of the signature
  });
  return `(${types.map((t) => t.replace(/\s+/g, "")).join(",")})`;
}

/** Modifiers of a definition: on the node itself, or on its wrapper for fields (`field_declaration`). */
function modifiersText(info: ExportInfo): string {
  const holder = info.node.type === "variable_declarator" ? info.wrappers[info.wrappers.length - 1] : info.node;
  const modifiers = holder ? childByType(holder, "modifiers") : undefined;
  return modifiers ? textOf(modifiers, info.source) : "";
}

/**
 * Public if declared `public` or if it is an interface member (implicitly public) — and only
 * if its container is visible too: a public method of a package-private class is not usable
 * from outside the package.
 */
function isExportedJava(info: ExportInfo): boolean {
  const declaredPublic = info.containerKind === "interface" || /\bpublic\b/.test(modifiersText(info));
  return declaredPublic && info.containerExported;
}

export const javaRules: LanguageRules = {
  definitions: {
    class_declaration: { kind: "class", membersField: "body" },
    interface_declaration: { kind: "interface", membersField: "body" },
    // `@interface Ann {}`: an annotation type is a special kind of interface.
    annotation_type_declaration: { kind: "interface", membersField: "body" },
    enum_declaration: { kind: "enum", membersField: "body" },
    record_declaration: { kind: "record", membersField: "body" },
    method_declaration: { kind: "function", idSuffix: parameterTypes },
    // `String value();` inside an annotation type.
    annotation_type_element_declaration: { kind: "function", idSuffix: () => "()" },
    constructor_declaration: { kind: "constructor", idSuffix: parameterTypes },
    // Record compact constructor: `record Point(int x, int y) { Point { … } }`.
    compact_constructor_declaration: { kind: "constructor", idSuffix: () => "(compact)" },
    // Each name in `int a = 1, b = 2;` is its own field.
    variable_declarator: { kind: "field" },
  },
  // Fields are declared as `field_declaration` (classes) or `constant_declaration`
  // (interfaces) holding one or more `variable_declarator`s.
  transparent: ["field_declaration", "constant_declaration"],
  // Enum methods and fields live inside `enum_body_declarations`, after the enum constants.
  memberLists: ["enum_body_declarations"],
  doc: { style: "block-comment", commentTypes: ["block_comment"] },
  isExported: isExportedJava,
};
