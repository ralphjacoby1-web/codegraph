import { describe, expect, it } from "vitest";
import { get, outline, symbolsOf } from "./helpers.ts";

const CODE = `"""Module docstring."""
import os

MAX_SIZE = 10
default_name: str = "x"
a, b = 1, 2
_cache = {}

if os.environ.get("DEBUG"):
    DEBUG = True


class Repo(Base):
    """Stores things.

    Longer description.
    """

    table = "repos"

    def __init__(self, path):
        self.path = path

    @property
    def size(self) -> int:
        """Number of items. Cached."""
        return 0

    async def fetch(self, key):
        def local():
            pass
        return local()

    def _private(self):
        pass

    class Meta:
        ordering = ["name"]


@app.route("/")
async def index(request):
    return "ok"


def handler():
    pass


def handler():
    pass
`;

describe("python", () => {
  it("def, async def, class, métodos decorados y constantes de módulo", async () => {
    const result = await symbolsOf(CODE, "python", "repo.py");
    expect(result.status).toBe("complete");
    expect(outline(result)).toEqual([
      ["MAX_SIZE", "constant", 4, 4],
      ["default_name", "variable", 5, 5],
      ["_cache", "variable", 7, 7],
      ["Repo", "class", 13, 38],
      ["Repo.table", "field", 19, 19],
      ["Repo.__init__", "constructor", 21, 22],
      ["Repo.size", "method", 24, 27],
      ["Repo.fetch", "method", 29, 32],
      ["Repo._private", "method", 34, 35],
      ["Repo.Meta", "class", 37, 38],
      ["Repo.Meta.ordering", "field", 38, 38],
      ["index", "function", 41, 43],
      ["handler", "function", 46, 47],
      ["handler", "function", 50, 51],
    ]);
  });

  it("decoradores en la firma y en el rango, docstrings recortados", async () => {
    const result = await symbolsOf(CODE, "python");
    expect(get(result, "Repo.size")).toMatchObject({
      signature: "@property def size(self) -> int:",
      doc: "Number of items.",
    });
    expect(get(result, "index").signature).toBe('@app.route("/") async def index(request):');
    expect(get(result, "Repo").doc).toBe("Stores things.");
  });

  it("visibilidad por convención de guion bajo", async () => {
    const result = await symbolsOf(CODE, "python");
    expect(get(result, "MAX_SIZE").exported).toBe(true);
    expect(get(result, "_cache").exported).toBe(false);
    expect(get(result, "Repo._private").exported).toBe(false);
    expect(get(result, "Repo.__init__").exported).toBe(true); // dunder
  });

  it("redefiniciones: ids con ~2 en orden de aparición", async () => {
    const ids = (await symbolsOf(CODE, "python", "repo.py")).symbols
      .filter((s) => s.name === "handler")
      .map((s) => s.id);
    expect(ids).toEqual(["repo.py#handler:function", "repo.py#handler:function~2"]);
  });

  it("no extrae funciones locales, atributos de instancia ni asignaciones dentro de if", async () => {
    const names = (await symbolsOf(CODE, "python")).symbols.map((s) => s.name);
    expect(names).not.toContain("local");
    expect(names).not.toContain("path");
    expect(names).not.toContain("DEBUG");
    expect(names).not.toContain("a");
  });
});
