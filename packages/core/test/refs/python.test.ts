import { beforeAll, describe, expect, it } from "vitest";
import { refsOfRepo, type Repo } from "./helpers.ts";

const FILES = {
  "pkg/__init__.py": "from .models import User\n",
  "pkg/models.py": [
    "class Base:",
    "    def save(self):",
    "        return self.validate()",
    "",
    "    def validate(self):",
    "        return True",
    "",
    "",
    "class User(Base):",
    "    def greet(self):",
    "        return self.save()",
    "",
  ].join("\n"),
  "pkg/sub/__init__.py": "",
  "pkg/sub/helpers.py": [
    "from ..models import Base",
    "from .. import User",
    "import os.path",
    "import pkg.models as m",
    "",
    "",
    "def make(name):",
    "    user = User()",
    '    path = os.path.join("a", name)',
    "    return m.Base()",
    "",
    "",
    "@unknown_decorator",
    "def decorated():",
    "    return len([])",
    "",
  ].join("\n"),
  "app.py": [
    "import pkg",
    "from pkg.sub import helpers",
    "from pkg.sub.helpers import make",
    "",
    "",
    "def main(make=None):",
    '    helpers.make("x")',
    "    pkg.User()",
    '    print("x")',
    "    return make",
    "",
  ].join("\n"),
  "pkg/config.py": ["class Config:", "    DEFAULT = 1", "    current = DEFAULT", ""].join("\n"),
  "README.md": "# sin gramática\n",
};

let repo: Repo;
beforeAll(async () => {
  repo = await refsOfRepo(FILES);
});

describe("python: imports y paquetes", () => {
  it("import relativo con .. y re-export vía __init__.py", () => {
    expect(repo.one("pkg/sub/helpers.py", { name: "Base", kind: "import" }).targetId).toBe("pkg/models.py#Base:class");
    // `from .. import User`: pkg/__init__.py imports User from .models, so it re-exports it.
    expect(repo.one("pkg/sub/helpers.py", { name: "User", kind: "import" }).targetId).toBe("pkg/models.py#User:class");
    expect(repo.one("pkg/sub/helpers.py", { name: "User", kind: "call" })).toMatchObject({
      targetId: "pkg/models.py#User:class",
      strategy: "import",
    });
  });

  it("import a.b as c, módulo de la librería estándar y builtins", () => {
    expect(repo.one("pkg/sub/helpers.py", { name: "Base", kind: "call" })).toMatchObject({
      receiver: "m",
      targetId: "pkg/models.py#Base:class",
    });
    expect(repo.one("pkg/sub/helpers.py", { name: "join" })).toMatchObject({ strategy: "external", externalModule: "os" });
    expect(repo.one("pkg/sub/helpers.py", { name: "len" })).toMatchObject({ strategy: "external", externalModule: "builtin" });
  });

  it("submódulos: from pkg.sub import helpers; helpers.make() y pkg.User()", () => {
    expect(repo.one("app.py", { name: "helpers", kind: "import" }).targetPath).toBe("pkg/sub/helpers.py");
    expect(repo.one("app.py", { name: "make", kind: "call" })).toMatchObject({
      receiver: "helpers",
      targetId: "pkg/sub/helpers.py#make:function",
      strategy: "import",
    });
    expect(repo.one("app.py", { name: "User", kind: "call" }).targetId).toBe("pkg/models.py#User:class");
  });

  it("un parámetro tapa al import con el mismo nombre", () => {
    // `def main(make=None): … return make` → the parameter, not the imported function.
    expect(repo.refs("app.py", { name: "make", kind: "use" })).toEqual([]);
  });
});

describe("python: clases", () => {
  it("extends y self.metodo, propio y heredado", () => {
    expect(repo.one("pkg/models.py", { name: "Base", kind: "extends" })).toMatchObject({
      targetId: "pkg/models.py#Base:class",
      strategy: "local",
    });
    expect(repo.one("pkg/models.py", { name: "validate", kind: "call" }).targetId).toBe("pkg/models.py#Base.validate:method");
    expect(repo.one("pkg/models.py", { name: "save", kind: "call" })).toMatchObject({
      targetId: "pkg/models.py#Base.save:method",
      strategy: "member",
      receiver: "self",
    });
  });

  it("el cuerpo de la clase ve los atributos definidos antes en ella", () => {
    expect(repo.one("pkg/config.py", { name: "DEFAULT", kind: "use" })).toMatchObject({
      targetId: "pkg/config.py#Config.DEFAULT:field",
      strategy: "member",
    });
  });

  it("decorador desconocido queda sin resolver, explícito", () => {
    expect(repo.one("pkg/sub/helpers.py", { name: "unknown_decorator" })).toMatchObject({
      kind: "call",
      strategy: "unresolved",
      reason: "no-binding",
    });
  });
});

describe("archivos sin gramática", () => {
  it("status unsupported y cero referencias", () => {
    expect(repo.result.modules.find((m) => m.path === "README.md")).toMatchObject({ status: "unsupported", referenceCount: 0 });
  });
});
