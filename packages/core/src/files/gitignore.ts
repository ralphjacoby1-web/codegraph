import fs from "node:fs/promises";
import path from "node:path";
import ignorePkg, { type Ignore } from "ignore";

// "ignore" es CommonJS: bajo NodeNext el default import es el módulo entero,
// y la función real está en .default (el paquete la expone ahí a propósito).
const ignore = ignorePkg.default;

/** Un .gitignore y la carpeta (relativa al repo, con "/", "" = raíz) donde vive. */
type IgnoreLayer = { baseDir: string; matcher: Ignore };

/**
 * Pila de .gitignore activos mientras se recorre el árbol.
 * Inmutable: entrar a una carpeta devuelve una pila nueva, así salir es simplemente
 * volver a usar la anterior (no hay que "desapilar" a mano).
 */
export class GitignoreStack {
  private constructor(private readonly layers: readonly IgnoreLayer[]) {}

  static empty(): GitignoreStack {
    return new GitignoreStack([]);
  }

  /** Si la carpeta tiene un .gitignore, devuelve una pila con esa capa agregada. */
  async enter(absDir: string, relDir: string): Promise<GitignoreStack> {
    let text: string;
    try {
      text = await fs.readFile(path.join(absDir, ".gitignore"), "utf8");
    } catch {
      return this;
    }
    return new GitignoreStack([...this.layers, { baseDir: relDir, matcher: ignore().add(text) }]);
  }

  /**
   * ¿Está ignorada esta ruta (relativa al repo)?
   * Cada .gitignore se evalúa con la ruta relativa a SU carpeta, de afuera hacia adentro;
   * el más profundo que opina (ignora o re-incluye con "!") tiene la última palabra.
   */
  isIgnored(relPath: string, isDirectory: boolean): boolean {
    let ignored = false;
    for (const { baseDir, matcher } of this.layers) {
      const local = baseDir === "" ? relPath : relPath.slice(baseDir.length + 1);
      const result = matcher.test(isDirectory ? `${local}/` : local);
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return ignored;
  }
}
