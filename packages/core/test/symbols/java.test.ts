import { describe, expect, it } from "vitest";
import { get, outline, symbolsOf } from "./helpers.ts";

const CODE = `package com.example;

import java.util.List;

/**
 * Entry point of the app.
 * <p>More details.
 */
@Service
public class App extends Base implements Runnable {
  public static final int MAX = 10, MIN = 1;
  private List<String> names;

  /** Creates the app. */
  public App(int size) {
    int local = size;
  }

  @Override
  public void run() {}

  void run(int times) {}

  public void run(String label, int... times) {}

  public static class Inner {
    void work() {}
  }

  interface Callback {
    void call();
  }

  public enum Color {
    RED, GREEN;
    public String lower() { return name(); }
  }

  public record Point(int x, int y) {
    public Point {}
  }
}
`;

describe("java", () => {
  it("clases, interfaces, enums, records, métodos, constructores y campos", async () => {
    const result = await symbolsOf(CODE, "java", "App.java");
    expect(result.status).toBe("complete");
    expect(outline(result)).toEqual([
      ["App", "class", 9, 42],
      ["App.MAX", "field", 11, 11],
      ["App.MIN", "field", 11, 11],
      ["App.names", "field", 12, 12],
      ["App.App", "constructor", 15, 17],
      ["App.run", "method", 19, 20],
      ["App.run", "method", 22, 22],
      ["App.run", "method", 24, 24],
      ["App.Inner", "class", 26, 28],
      ["App.Inner.work", "method", 27, 27],
      ["App.Callback", "interface", 30, 32],
      ["App.Callback.call", "method", 31, 31],
      ["App.Color", "enum", 34, 37],
      ["App.Color.lower", "method", 36, 36],
      ["App.Point", "record", 39, 41],
      ["App.Point.Point", "constructor", 40, 40],
    ]);
  });

  it("las sobrecargas tienen ids distintos por tipos de parámetros", async () => {
    const ids = (await symbolsOf(CODE, "java", "App.java")).symbols
      .filter((s) => s.qualifiedName === "App.run")
      .map((s) => s.id);
    expect(ids).toEqual([
      "App.java#App.run():method",
      "App.java#App.run(int):method",
      "App.java#App.run(String,int...):method",
    ]);
  });

  it("firmas con anotaciones, javadoc y visibilidad", async () => {
    const result = await symbolsOf(CODE, "java");
    expect(get(result, "App")).toMatchObject({
      signature: "@Service public class App extends Base implements Runnable",
      doc: "Entry point of the app.",
      exported: true,
    });
    expect(get(result, "App.MIN")).toMatchObject({ signature: "public static final int MIN = 1", exported: true });
    expect(get(result, "App.names").exported).toBe(false);
    expect(get(result, "App.App")).toMatchObject({ doc: "Creates the app.", exported: true });
    expect(get(result, "App.run").signature).toBe("@Override public void run()");
    // Callback is package-private: its (implicitly public) members are not visible outside.
    expect(get(result, "App.Callback.call").exported).toBe(false);
    expect(get(result, "App.Color.lower").exported).toBe(true);
  });

  it("no extrae variables locales", async () => {
    const names = (await symbolsOf(CODE, "java")).symbols.map((s) => s.name);
    expect(names).not.toContain("local");
  });
});
