// Tipos propios del parseo. A propósito NO mencionan nada de web-tree-sitter:
// las fases siguientes dependen de esto, no de la librería.

export type Position = {
  /** Empieza en 1, como en el editor. */
  line: number;
  /** Empieza en 0. En unidades UTF-16 (como los índices de un string JS), no en bytes. */
  column: number;
};

export type Range = {
  start: Position;
  /**
   * Exclusivo: apunta justo después del último carácter. Si el nodo termina con un "\n",
   * `end` queda en la columna 0 de la línea siguiente.
   */
  end: Position;
  /**
   * Offsets en el string JS del archivo (unidades UTF-16, no bytes):
   * `source.slice(startIndex, endIndex)` devuelve el texto del nodo.
   */
  startIndex: number;
  endIndex: number;
};

export type SyntaxNode = {
  /** Tipo de nodo de la gramática: "function_declaration", "identifier", "ERROR"… */
  type: string;
  /** Rol del nodo dentro de su padre según la gramática ("name", "body", "parameters"…), o null. */
  field: string | null;
  range: Range;
  /** Texto del nodo, solo en hojas (sin hijos). En nodos con hijos es null: el texto se saca del rango. */
  text: string | null;
  /** Nodo ERROR: tree-sitter no pudo encajar ese tramo de texto en la gramática. */
  isError: boolean;
  /** Nodo MISSING: tree-sitter insertó un token que faltaba (ej. "}") para poder seguir. Tiene ancho 0. */
  isMissing: boolean;
  children: SyntaxNode[];
};

export type ParseIssue = {
  kind: "error" | "missing";
  range: Range;
  /** Fragmento del texto con error, o "falta '}'". */
  detail: string;
};

export type SourceLine = {
  /** Empieza en 1. */
  line: number;
  /** Sin "\n" ni "\r". */
  text: string;
  /** Columnas de indentación al principio de la línea (un tab cuenta como 4). */
  indent: number;
  isBlank: boolean;
};

/** Resultado con árbol sintáctico: el lenguaje tiene gramática de tree-sitter. */
export type ParsedTree = {
  kind: "tree";
  path: string;
  language: string;
  lineCount: number;
  root: SyntaxNode;
  /** true si el árbol tiene algún nodo ERROR o MISSING. El árbol igual se devuelve. */
  hasErrors: boolean;
  issues: ParseIssue[];
};

/** Resultado del fallback: sin gramática no hay estructura, solo líneas con su indentación. */
export type ParsedLines = {
  kind: "lines";
  path: string;
  language: string | null;
  lineCount: number;
  lines: SourceLine[];
};

/** Unión discriminada por `kind`: chequear `kind` le dice a TypeScript cuál de las dos es. */
export type ParsedFile = ParsedTree | ParsedLines;
