import { beforeAll, describe, expect, it } from "vitest";
import { refsOfRepo, type Repo } from "./helpers.ts";

const SRC = "src/main/java/com/ex";
const FILES = {
  [`${SRC}/util/Util.java`]: [
    "package com.ex.util;",
    "",
    "public class Util {",
    "  public static int helper() { return 1; }",
    '  public static String fmt(int x) { return ""; }',
    '  public static String fmt(int x, int y) { return ""; }',
    "  public static String fmt(String s) { return s; }",
    "}",
    "",
  ].join("\n"),
  [`${SRC}/model/Base.java`]: ["package com.ex.model;", "", "public class Base {", "  protected void init() {}", "}", ""].join("\n"),
  [`${SRC}/model/Other.java`]: ["package com.ex.model;", "", "public class Other { public static final int VALUE = 1; }", ""].join("\n"),
  [`${SRC}/model/Item.java`]: [
    "package com.ex.model;",
    "",
    "import com.ex.util.Util;",
    "import static com.ex.util.Util.helper;",
    "import java.util.List;",
    "",
    "public class Item extends Base implements Comparable<Item> {",
    "  private int count;",
    "  public Item() { init(); }",
    "  public int total(List<Item> items) {",
    "    int n = helper();",
    "    String a = Util.fmt(1, 2);",
    "    String b = Util.fmt(3);",
    "    count = n;",
    "    return this.count + Other.VALUE;",
    "  }",
    "}",
    "",
  ].join("\n"),
  [`${SRC}/App.java`]: [
    "package com.ex;",
    "",
    "import com.ex.model.*;",
    "",
    "public class App {",
    "  public static void main(String[] args) {",
    "    Item item = new Item();",
    "    item.total(null);",
    "  }",
    "}",
    "",
  ].join("\n"),
};

const ITEM = `${SRC}/model/Item.java`;
let repo: Repo;
beforeAll(async () => {
  repo = await refsOfRepo(FILES);
});

describe("java: imports y paquetes", () => {
  it("import de clase, static import y clase del mismo paquete sin import", () => {
    expect(repo.one(ITEM, { name: "Util", kind: "import" }).targetId).toBe(`${SRC}/util/Util.java#Util:class`);
    expect(repo.one(ITEM, { name: "helper", kind: "call" })).toMatchObject({
      targetId: `${SRC}/util/Util.java#Util.helper():method`,
      strategy: "import",
    });
    expect(repo.one(ITEM, { name: "Base", kind: "extends" })).toMatchObject({
      targetId: `${SRC}/model/Base.java#Base:class`,
      strategy: "package",
    });
    expect(repo.one(ITEM, { name: "VALUE" })).toMatchObject({
      receiver: "Other",
      targetId: `${SRC}/model/Other.java#Other.VALUE:field`,
      strategy: "package",
    });
  });

  it("import con comodín y externos (java.util, java.lang)", () => {
    // `Item item = new Item();` → two type references: the declared type and the `new`.
    const items = repo.refs(`${SRC}/App.java`, { name: "Item", kind: "type", line: 7 });
    expect(items.map((r) => [r.targetId, r.strategy])).toEqual([
      [`${ITEM}#Item:class`, "import"],
      [`${ITEM}#Item:class`, "import"],
    ]);
    expect(repo.one(ITEM, { name: "List", kind: "type" })).toMatchObject({ strategy: "external", externalModule: "java.util" });
    expect(repo.one(ITEM, { name: "Comparable" })).toMatchObject({ kind: "implements", strategy: "external" });
  });
});

describe("java: miembros", () => {
  it("sobrecargas: se elige por cantidad de argumentos; si no alcanza, quedan candidatos", () => {
    expect(repo.one(ITEM, { name: "fmt", line: 12 })).toMatchObject({
      targetId: `${SRC}/util/Util.java#Util.fmt(int,int):method`,
      candidates: [],
    });
    const oneArg = repo.one(ITEM, { name: "fmt", line: 13 });
    expect(oneArg.targetId).toBe(`${SRC}/util/Util.java#Util.fmt(int):method`);
    expect(oneArg.candidates).toEqual([`${SRC}/util/Util.java#Util.fmt(String):method`]);
  });

  it("llamada sin calificar a un método heredado y this.campo", () => {
    expect(repo.one(ITEM, { name: "init" })).toMatchObject({ targetId: `${SRC}/model/Base.java#Base.init():method`, strategy: "member" });
    expect(repo.one(ITEM, { name: "count", line: 15 })).toMatchObject({ targetId: `${ITEM}#Item.count:field`, strategy: "member" });
    // `count = n` is a write, not a use.
    expect(repo.refs(ITEM, { name: "count", line: 14 })).toEqual([]);
  });

  it("obj.m() con obj local: heurística por nombre", () => {
    expect(repo.one(`${SRC}/App.java`, { name: "total" })).toMatchObject({
      targetId: `${ITEM}#Item.total(List<Item>):method`,
      strategy: "name",
    });
  });
});
