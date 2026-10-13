# codegraph

Sistema en TypeScript que indexa un repositorio de código y permite hacerle preguntas con un LLM.
Más adelante se expone como servidor MCP.

## Decisiones de arquitectura (no contradecir en ninguna fase)

- `core` es TypeScript puro: nunca depende de un LLM ni de MCP. `cli` y `mcp-server` son adaptadores finos.
- Las tools van a ser funciones puras `(repoId, args) → resultado de texto`, con prefijo `code_` cuando se expongan.
- Todo índice se identifica por `repoId + commit`. Hash por archivo desde el inicio para reindexado incremental.
- El acceso a almacenamiento va detrás de interfaces (`SymbolStore`, `VectorStore`) para poder cambiar SQLite/LanceDB por Postgres/pgvector después.
- Indexar y consultar son operaciones separadas: nunca indexar dentro de una consulta.
- Parsing multi-lenguaje con tree-sitter (web-tree-sitter, WASM) + fallback por líneas para lenguajes sin gramática.
- Cada fase termina con un comando de CLI de debug que se mantiene para siempre.
- Hoja de ruta: 1 files · 2 ast · 3 symbols · 4 refs · 5 index (SQLite, incremental) · 6 rank (PageRank) · 7 map (repo map con presupuesto de tokens) · 8 tools · 9 ask (loop de agente con LLM) · 10 eval · 11 búsqueda semántica híbrida · 12 MCP server (Streamable HTTP) · 13 escalar.
- Trabajar una fase por vez, proponer el plan antes de implementar, y al terminar explicar qué se hizo y por qué.

## Convenciones del código

- Monorepo pnpm (`packages/core`, `packages/cli`, `packages/mcp-server`), ESM, TypeScript estricto, Node 20+.
- `core` no hace `console.log`: devuelve datos; el formateo es responsabilidad del adaptador.
- En desarrollo los paquetes se consumen desde `src/` (sin build); `tsx` ejecuta y `tsc --noEmit` chequea tipos.
- Paths de repo siempre relativos y con `/`, también en Windows.
- Tests con vitest; los fixtures de repos se generan en un directorio temporal (no se commitean), porque un `.gitignore` o `node_modules` dentro del fixture interferiría con el git del propio proyecto.

## Comandos

- `pnpm codegraph files <path|url>` — fase 1: lista los archivos indexables de un repo.
- `pnpm codegraph ast <repo> <archivo> [--depth n] [--json]` — fase 2: árbol sintáctico (tree-sitter) o fallback por líneas.
- `pnpm test` / `pnpm typecheck`

## Parsing (fase 2)

- `web-tree-sitter` y las gramáticas están fijadas a versión exacta: el ABI del `.wasm` de cada gramática tiene que estar en el rango que acepta el runtime. Actualizar es una decisión explícita; `test/parsing/grammars.test.ts` carga todas como guardia.
- `pnpm.onlyBuiltDependencies: []`: los paquetes de gramáticas traen un install script nativo (`node-gyp-build`) que no usamos; solo usamos su `.wasm`.
- Solo `packages/core/src/parsing/treeSitter.ts` importa `web-tree-sitter`. Fuera de `parsing/` circulan solo los tipos de `parsing/types.ts`.
