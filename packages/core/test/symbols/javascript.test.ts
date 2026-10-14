import { describe, expect, it } from "vitest";
import { get, outline, symbolsOf } from "./helpers.ts";

describe("javascript", () => {
  it("funciones, clases y variables de módulo", async () => {
    const code = [
      "/**",
      " * Adds two numbers.",
      " * @param {number} a",
      " */",
      "function add(a, b) { return a + b; }",
      "const sub = (a, b) => a - b;",
      "class Counter {",
      "  #count = 0;",
      "  static create() { return new Counter(); }",
      "  *values() {}",
      "}",
      "module.exports = { add, minus: sub };",
      "",
    ].join("\n");
    const result = await symbolsOf(code, "javascript");
    expect(outline(result)).toEqual([
      ["add", "function", 5, 5],
      ["sub", "function", 6, 6],
      ["Counter", "class", 7, 11],
      ["Counter.#count", "field", 8, 8],
      ["Counter.create", "method", 9, 9],
      ["Counter.values", "method", 10, 10],
    ]);
    expect(get(result, "add")).toMatchObject({ doc: "Adds two numbers.", exported: true });
    expect(get(result, "sub").exported).toBe(true); // via `minus: sub`
    expect(get(result, "Counter").exported).toBe(false);
  });

  it("CommonJS: exports.x, prototype y asignaciones encadenadas", async () => {
    const code = [
      "var app = exports = module.exports = {};",
      "app.init = function init() {};",
      "exports.compile = function (val) {};",
      "req.get = req.header = function header(name) {};",
      "function View(name) {}",
      "View.prototype.lookup = function lookup(name) {};",
      "exports.etag = makeEtag();", // not a function: skipped
      "",
    ].join("\n");
    const result = await symbolsOf(code, "javascript", "app.js");
    expect(outline(result)).toEqual([
      ["app", "variable", 1, 1],
      ["app.init", "method", 2, 2],
      ["compile", "function", 3, 3],
      ["req.get", "function", 4, 4],
      ["req.header", "function", 4, 4],
      ["View", "function", 5, 5],
      ["View.lookup", "method", 6, 6],
    ]);
    expect(get(result, "app").exported).toBe(true);
    expect(get(result, "app.init")).toMatchObject({ exported: true, containerId: "app.js#app:variable" });
    expect(get(result, "compile").exported).toBe(true);
    expect(get(result, "View.lookup").containerId).toBe("app.js#View:function");
  });

  it("JSDoc: se acepta una línea en blanco de separación, dos no", async () => {
    const code = [
      "/** One blank line. */",
      "",
      "function a() {}",
      "/** Two blank lines. */",
      "",
      "",
      "function b() {}",
      "",
    ].join("\n");
    const result = await symbolsOf(code, "javascript");
    expect(get(result, "a").doc).toBe("One blank line.");
    expect(get(result, "b").doc).toBeNull();
  });

  it("require() es un import, no una definición", async () => {
    const code = [
      "var express = require('express');",
      "var debug = require('debug')('app');",
      "var join = require('path').join;",
      "var app = express();",
      "",
    ].join("\n");
    expect(outline(await symbolsOf(code, "javascript"))).toEqual([["app", "variable", 4, 4]]);
  });

  it("module.exports = function es el export default de CommonJS", async () => {
    const named = await symbolsOf("module.exports = function boot(app) {};\n", "javascript");
    expect(outline(named)).toEqual([["boot", "function", 1, 1]]);
    expect(named.symbols[0]?.exported).toBe(true);
    const anonymous = await symbolsOf("module.exports = function (app) {};\n", "javascript");
    expect(outline(anonymous)).toEqual([["default", "function", 1, 1]]);
    // Re-exporting something else is not a definition.
    expect((await symbolsOf("module.exports = require('./lib');\n", "javascript")).symbols).toEqual([]);
  });

  it("export default anónimo se llama 'default'", async () => {
    const result = await symbolsOf("export default class {}\n", "javascript");
    expect(outline(result)).toEqual([["default", "class", 1, 1]]);
    expect(result.symbols[0]?.exported).toBe(true);
  });
});
