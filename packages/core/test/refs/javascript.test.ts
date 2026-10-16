import { beforeAll, describe, expect, it } from "vitest";
import { refsOfRepo, type Repo } from "./helpers.ts";

const FILES = {
  "lib/utils.js": [
    "exports.slug = function slug(s) { return s; };",
    "exports.trim = function (s) { return s; };",
    "",
  ].join("\n"),
  "lib/view.js": [
    "function View(name) { this.name = name; }",
    "View.prototype.render = function render() { return this.lookup(); };",
    "View.prototype.lookup = function lookup() { return 1; };",
    "module.exports = View;",
    "",
  ].join("\n"),
  "lib/app.js": [
    'var utils = require("./utils");',
    'var { slug } = require("./utils");',
    'var trim = require("./utils").trim;',
    'var View = require("./view");',
    'var debug = require("debug")("app");',
    "var app = exports = module.exports = {};",
    "app.render = function render(name) {",
    "  var view = new View(name);",
    "  utils.slug(name);",
    "  slug(name);",
    "  trim(name);",
    "  debug(name);",
    "  return view.render();",
    "};",
    "",
  ].join("\n"),
  "index.js": 'module.exports = require("./lib/view");\n',
  "test/view.test.js": ['var View = require("../");', 'describe("view", function () { new View("x"); });', ""].join("\n"),
  "lib/broken.js": ["const { slug } = require('./utils');", "function ok() { slug(1); }", "function bad( {", ""].join("\n"),
};

let repo: Repo;
beforeAll(async () => {
  repo = await refsOfRepo(FILES);
});

describe("javascript: CommonJS", () => {
  it("require simple (utils.slug), desestructurado y require(...).z", () => {
    expect(repo.one("lib/app.js", { name: "slug", line: 9 })).toMatchObject({
      receiver: "utils",
      targetId: "lib/utils.js#slug:function",
      strategy: "import",
    });
    expect(repo.one("lib/app.js", { name: "slug", line: 10 }).targetId).toBe("lib/utils.js#slug:function");
    expect(repo.one("lib/app.js", { name: "trim", line: 11 }).targetId).toBe("lib/utils.js#trim:function");
  });

  it("module.exports = View es el default: require('./view') y new View", () => {
    expect(repo.one("lib/app.js", { name: "View", kind: "type" })).toMatchObject({
      targetId: "lib/view.js#View:function",
      strategy: "import",
    });
    expect(repo.one("lib/app.js", { name: "View", kind: "import" }).targetId).toBe("lib/view.js#View:function");
  });

  it("require('../') → index.js → module.exports = require('./lib/view') (re-export)", () => {
    expect(repo.one("test/view.test.js", { name: "View", kind: "type" })).toMatchObject({
      targetId: "lib/view.js#View:function",
      strategy: "import",
    });
    // `describe` is a test-runner global, not an unresolved name.
    expect(repo.one("test/view.test.js", { name: "describe" })).toMatchObject({ strategy: "external", externalModule: "builtin" });
  });

  it("this.metodo en un método de prototype resuelve contra el 'constructor' View", () => {
    expect(repo.one("lib/view.js", { name: "lookup", kind: "call" })).toMatchObject({
      targetId: "lib/view.js#View.lookup:method",
      strategy: "member",
    });
  });

  it("paquete externo y variable local que lo llama", () => {
    expect(repo.one("lib/app.js", { name: "debug", kind: "import" })).toMatchObject({
      strategy: "external",
      externalModule: "debug",
    });
    // `debug` is a local variable holding the result of calling the module: not a reference.
    expect(repo.refs("lib/app.js", { name: "debug", kind: "call" })).toEqual([]);
  });

  it("obj.m() con varios candidatos queda ambigua, con los candidatos", () => {
    const r = repo.one("lib/app.js", { name: "render", kind: "call" });
    expect(r.strategy).toBe("ambiguous");
    expect(r.targetId).toBeNull();
    expect([...r.candidates].sort()).toEqual(["lib/app.js#app.render:method", "lib/view.js#View.render:method"]);
  });

  it("archivo con error de sintaxis: parcial, con las referencias de las partes sanas", () => {
    expect(repo.result.modules.find((m) => m.path === "lib/broken.js")?.status).toBe("partial");
    expect(repo.one("lib/broken.js", { name: "slug", kind: "call" }).targetId).toBe("lib/utils.js#slug:function");
  });
});
