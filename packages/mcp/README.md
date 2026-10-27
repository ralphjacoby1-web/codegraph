# @codegraph/mcp

Servidor MCP (fase 12): expone las tools de solo lectura de la fase 8 (`code_repo_map`,
`code_find_symbol`, `code_get_symbol`, `code_references`, `code_read_file`, `code_grep`) y, si el repo
tiene índice semántico y su proveedor de embeddings está disponible, `code_search_semantic` (fase 11).
El servidor no responde preguntas: el modelo del cliente (Claude Code, Claude Desktop…) decide qué tools
llamar.

- Transportes: **stdio** (el cliente lanza el proceso) y **Streamable HTTP** (lo arrancás vos y el cliente
  se conecta a una URL, ver "Por HTTP" abajo). Un repo por instancia.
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

## Por HTTP (Streamable HTTP)

Para un cliente que se conecta a una URL en vez de lanzar un proceso (otro programa, un contenedor, MCP
Inspector), o para que varios clientes compartan un servidor y un índice abierto:

```bash
pnpm -s codegraph mcp C:\ruta\al\repo --http
```

Escucha en `http://127.0.0.1:3333/mcp` (solo esta máquina) hasta Ctrl+C. `--port <n>` cambia el puerto
(`0` = uno libre; el servidor imprime cuál en stderr). Las variables son las mismas que por stdio.

- **Sin autenticación**: cualquiera que llegue al puerto lee el repo (con las mismas reglas que por stdio:
  solo archivos del índice, sin `..`, sin secretos). Por eso escucha solo en `127.0.0.1`. `--host <dirección>`
  (por ejemplo `0.0.0.0`) lo expone a la red y avisa en stderr: usalo solo en una red de confianza.
- En `127.0.0.1` rechaza (403) un `Host` que no sea `localhost`/`127.0.0.1`/`[::1]` y un `Origin` que no
  sea local: así una página web no puede usar el servidor desde tu navegador (DNS rebinding).
- Sin sesiones: cada POST se atiende solo y la respuesta es JSON (no un stream SSE); GET y DELETE dan 405.
  Los clientes MCP lo manejan solos. Reiniciar el servidor no rompe a los clientes conectados.

Claude Code (`.mcp.json` o `claude mcp add`):

```json
{
  "mcpServers": {
    "codegraph-http": { "type": "http", "url": "http://127.0.0.1:3333/mcp" }
  }
}
```

```bash
claude mcp add --transport http codegraph-http http://127.0.0.1:3333/mcp
```

Cualquier cliente con Streamable HTTP: la URL `http://127.0.0.1:3333/mcp`. En MCP Inspector, transporte
"Streamable HTTP" y esa URL.

**Antivirus**: en esta máquina, el escudo web de Avast intercepta el HTTP por `127.0.0.1` y reescribe las
respuestas a los POST (cambia `content-length` por `transfer-encoding: chunked` sin partir el cuerpo en
chunks). Pasa con cualquier servidor HTTP, no solo con este, y el cliente falla con "Invalid character in
chunk size". Si te pasa, agregá una excepción para `127.0.0.1` en el escudo web o usá stdio. Los tests
(`test/http.test.ts`) prueban el HTTP real sobre un named pipe por eso, y la prueba por TCP se saltea
cuando detecta la interceptación.

## Prueba de punta a punta

```bash
node node_modules/tsx/dist/cli.mjs packages/mcp/scripts/smoke.ts C:\ruta\al\repo "consulta para la búsqueda semántica"
```

Lanza el servidor como un cliente real (proceso hijo, stdio, otro directorio de trabajo), lista las tools,
llama a cada una y verifica los errores esperados. (Con `npx tsx` y la salida redirigida a un archivo se
cuelga en esta máquina: usar `node …/tsx/dist/cli.mjs`.)
