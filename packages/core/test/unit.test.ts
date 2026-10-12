import { describe, expect, it } from "vitest";
import { cacheKeyForUrl, detectLanguage, hasBinaryExtension, isRemoteUrl, looksBinary } from "../src/index.ts";

describe("detectLanguage", () => {
  it("mapea extensiones conocidas, sin importar mayúsculas", () => {
    expect(detectLanguage("a/b/Foo.JAVA")).toBe("java");
    expect(detectLanguage("x.tsx")).toBe("tsx");
    expect(detectLanguage("x.h")).toBe("c");
    expect(detectLanguage("conf.yml")).toBe("yaml");
    expect(detectLanguage("Dockerfile")).toBe("dockerfile");
  });

  it("devuelve null para desconocidos o sin extensión", () => {
    expect(detectLanguage("LICENSE")).toBeNull();
    expect(detectLanguage("x.unknownext")).toBeNull();
  });
});

describe("binarios", () => {
  it("por extensión", () => {
    expect(hasBinaryExtension("img/a.PNG")).toBe(true);
    expect(hasBinaryExtension("lib/x.jar")).toBe(true);
    expect(hasBinaryExtension("src/a.ts")).toBe(false);
  });

  it("por contenido: byte nulo en el prefijo", () => {
    expect(looksBinary(new Uint8Array([65, 0, 66]))).toBe(true);
    expect(looksBinary(Buffer.from("texto común ñ"))).toBe(false);
  });
});

describe("URLs de repo", () => {
  it("distingue URLs de paths locales", () => {
    expect(isRemoteUrl("https://github.com/a/b")).toBe(true);
    expect(isRemoteUrl("git@github.com:a/b.git")).toBe(true);
    expect(isRemoteUrl("C:\\Users\\me\\repo")).toBe(false);
    expect(isRemoteUrl("./repo")).toBe(false);
  });

  it("genera una clave de caché segura", () => {
    expect(cacheKeyForUrl("https://github.com/owner/repo.git")).toBe("github.com/owner/repo");
    expect(cacheKeyForUrl("git@github.com:owner/repo.git")).toBe("github.com/owner/repo");
    expect(cacheKeyForUrl("https://evil.com/../../etc")).toBe("evil.com/etc");
  });
});
