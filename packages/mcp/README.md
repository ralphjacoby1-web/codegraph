# @codegraph/mcp

Servidor MCP (fase 12): expone las tools de solo lectura de la fase 8 (`code_repo_map`,
`code_find_symbol`, `code_get_symbol`, `code_references`, `code_read_file`, `code_grep`) y, si el repo
tiene índice semántico y su proveedor de embeddings está disponible, `code_search_semantic` (fase 11).
El servidor no responde preguntas: el modelo del cliente (Claude Code, Claude Desktop…) decide qué tools
llamar.

- Transporte: **stdio** (el cliente lanza el proceso). Un repo por instancia.
- Nunca indexa ni embebe: antes hay que correr `pnpm codegraph index <repo>` (y, para la búsqueda
  semántica, `pnpm codegraph embed <repo>`). Sin índice arranca igual y cada tool dice qué comando correr.
- Todo lo que no es protocolo va a stderr (stdout es el canal del protocolo).

## Cómo se lanza

```bash
node C:\Users\ralph\Projects\codebase_RAG\packages\mcp\bin\codegraph-mcp.mjs C:\ruta\al\repo
```

El repo sale del primer argumento, o de `CODEGRAPH_REPO`, o de `CLAUDE_PROJECT_DIR` (Claude Code lo define
con el proyecto abierto). El lanzador resuelve todo desde su propia ubicación: funciona desde cualquier
directorio de trabajo. También: `pnpm -s codegraph mcp <repo>` (con `-s`: sin él, pnpm imprime su
cabecera en stdout y rompe el protocolo).

Variables opcionales: `CODEGRAPH_HOME` (dónde está el índice), `CODEGRAPH_SEMANTIC_MODE`
(`hybrid` | `semantic` | `bm25`), `CODEGRAPH_EMBED_MODEL` (qué vectores preferir si hay varios),
`OPENAI_API_KEY` (si los vectores son de OpenAI; se lee también del `.env` de la raíz del proyecto),
`OLLAMA_HOST`.

## Claude Code

Para el proyecto abierto (scope `project`, queda en `.mcp.json` en la raíz):

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "node",
      "args": ["C:\\Users\\ralph\\Projects\\codebase_RAG\\packages\\mcp\\bin\\codegraph-mcp.mjs", "${CLAUDE_PROJECT_DIR:-.}"]
    }
  }
}
```

O por línea de comandos (scope `local` por defecto; `--scope user` para todos los proyectos):

```bash
claude mcp add --transport stdio codegraph -- node C:\Users\ralph\Projects\codebase_RAG\packages\mcp\bin\codegraph-mcp.mjs C:\Users\ralph\Projects\codebase_RAG
```

## Claude Desktop (Windows)

Archivo `%APPDATA%\Claude\claude_desktop_config.json` (menú Settings → Developer → Edit Config). Un
servidor por repo:

```json
{
  "mcpServers": {
    "codegraph-saleor": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\Users\\ralph\\Projects\\codebase_RAG\\packages\\mcp\\bin\\codegraph-mcp.mjs",
        "C:\\Users\\ralph\\.codegraph\\evals\\checkouts\\saleor@b2587a12ea15"
      ]
    }
  }
}
```

Reiniciar Claude Desktop después de editar. Los logs del servidor (stderr) quedan en
`%APPDATA%\Claude\logs\mcp-server-codegraph-saleor.log`.

## Prueba de punta a punta

```bash
node node_modules/tsx/dist/cli.mjs packages/mcp/scripts/smoke.ts C:\ruta\al\repo "consulta para la búsqueda semántica"
```

Lanza el servidor como un cliente real (proceso hijo, stdio, otro directorio de trabajo), lista las tools,
llama a cada una y verifica los errores esperados. (Con `npx tsx` y la salida redirigida a un archivo se
cuelga en esta máquina: usar `node …/tsx/dist/cli.mjs`.)
