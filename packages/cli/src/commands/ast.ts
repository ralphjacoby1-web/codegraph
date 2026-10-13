import path from "node:path";
import {
  parseFile,
  resolveRepo,
  scanRepo,
  type ParsedLines,
  type ParsedTree,
  type Range,
  type SyntaxNode,
} from "@codegraph/core";
import { InvalidArgumentError, type Command } from "commander";

type AstOptions = { json?: boolean; depth?: number };

export function registerAstCommand(program: Command): void {
  program
    .command("ast")
    .description("Parsea un archivo del repo con tree-sitter (o fallback por líneas) e imprime el árbol")
    .argument("<repo>", "path local o URL del repo")
    .argument("<archivo>", "path del archivo, relativo al repo")
    .option("--json", "salida JSON cruda (ParsedFile)")
    .option("--depth <n>", "profundidad máxima del árbol a imprimir", parsePositiveInt)
    .action(async (repo: string, file: string, opts: AstOptions) => {
      const resolved = await resolveRepo(repo);
      const relPath = toRepoPath(resolved.path, file);

      // Se usa scanRepo para que el archivo pase por las mismas reglas que en `files`
      // (.gitignore, binarios, tamaño) y para tener su FileEntry con el lenguaje.
      const { files, excluded } = await scanRepo(resolved.path);
      const entry = files.find((f) => f.path === relPath);
      if (!entry) {
        const why = excluded.find((e) => relPath === e.path || relPath.startsWith(`${e.path}/`));
        throw new Error(
          why ? `${relPath} está excluido (${why.reason}: ${why.path})` : `${relPath} no existe en el repo`,
        );
      }

      const parsed = await parseFile(resolved.path, entry);
      if (opts.json) {
        console.log(JSON.stringify(parsed, null, 2));
        return;
      }
      console.log(parsed.kind === "tree" ? formatTree(parsed, opts.depth) : formatLines(parsed));
    });
}

function parsePositiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("tiene que ser un entero >= 1");
  return n;
}

/** Acepta "src\\a.ts", "./src/a.ts" o un path absoluto dentro del repo; devuelve "src/a.ts". */
function toRepoPath(repoRoot: string, file: string): string {
  const abs = path.resolve(repoRoot, file);
  const rel = path.relative(repoRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${file} está fuera del repo`);
  return rel.split(path.sep).join("/");
}

function formatRange(range: Range): string {
  const { start, end } = range;
  // El fin es exclusivo: si cae en la columna 0, el nodo en realidad termina en la línea anterior.
  const lastLine = end.column === 0 && end.line > start.line ? end.line - 1 : end.line;
  return start.line === lastLine ? `[${start.line}]` : `[${start.line}-${lastLine}]`;
}

function preview(text: string, max = 40): string {
  const oneLine = text.replace(/\s+/g, " ");
  return JSON.stringify(oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine);
}

function countNodes(node: SyntaxNode): number {
  return 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
}

function formatTree(parsed: ParsedTree, maxDepth?: number): string {
  const out: string[] = [];
  const errors = parsed.issues.length;
  out.push(
    `${parsed.path} · ${parsed.language} · ${parsed.lineCount} líneas · ` +
      `${countNodes(parsed.root)} nodos · ${errors} ${errors === 1 ? "error" : "errores"}`,
  );
  out.push("");

  const walk = (node: SyntaxNode, depth: number): void => {
    const field = node.field ? `${node.field}: ` : "";
    const text = node.text !== null && node.text !== "" ? ` ${preview(node.text)}` : "";
    const flag = node.isMissing ? "  ← MISSING" : node.isError ? "  ← ERROR" : "";
    out.push(`${"  ".repeat(depth)}${field}${node.type} ${formatRange(node.range)}${text}${flag}`);

    if (maxDepth !== undefined && depth + 1 >= maxDepth && node.children.length > 0) {
      const hidden = countNodes(node) - 1;
      out.push(`${"  ".repeat(depth + 1)}… ${hidden} ${hidden === 1 ? "nodo" : "nodos"} más`);
      return;
    }
    for (const child of node.children) walk(child, depth + 1);
  };
  walk(parsed.root, 0);

  if (errors > 0) {
    out.push("", "Problemas de parseo:");
    for (const issue of parsed.issues) {
      const { line, column } = issue.range.start;
      out.push(`  ${issue.kind.padEnd(7)} ${line}:${column}  ${issue.detail}`);
    }
  }
  return out.join("\n");
}

function formatLines(parsed: ParsedLines): string {
  const out: string[] = [];
  const reason = parsed.language ? `sin gramática para ${parsed.language}` : "lenguaje desconocido";
  out.push(`${parsed.path} · fallback por líneas (${reason}) · ${parsed.lineCount} líneas`, "");
  const width = String(parsed.lineCount).length;
  for (const line of parsed.lines) {
    const indent = line.isBlank ? "    " : `i${String(line.indent).padEnd(3)}`;
    out.push(`${String(line.line).padStart(width)} ${indent} ${line.text.trimStart()}`);
  }
  return out.join("\n");
}
