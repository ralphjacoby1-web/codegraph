# Comandos de codegraph

Referencia de todo lo que se puede correr en este proyecto: el CLI (`pnpm codegraph …`), las tools que
usa el LLM, el servidor MCP y los scripts de pnpm. Está ordenado por fase, que es también el orden en que
conviene aprenderlos: cada fase usa lo que dejó la anterior.

---

## 1. Antes de empezar

### Cómo se corre
Todo se corre desde la raíz del proyecto (`C:\Users\ralph\Projects\codebase_RAG`):

```bash
pnpm codegraph <comando> [argumentos] [opciones]
```

- `pnpm codegraph --help` lista los comandos; `pnpm codegraph <comando> --help` muestra las opciones de uno.
- `pnpm -s codegraph …` (con `-s`, "silent") no imprime la cabecera de pnpm. Hace falta cuando la salida la
  lee otro programa (el servidor MCP) o cuando querés guardar un `--json` limpio en un archivo.
- No hay paso de compilación: `tsx` ejecuta el TypeScript de `packages/*/src` directamente.

### El argumento `<repo>`
Casi todos los comandos reciben un repo, que puede ser:
- **un path local**: `.` (este repo), `C:\Users\ralph\otro-proyecto`, `../express`;
- **una URL de git**: `https://github.com/expressjs/express` (la primera vez se clona a
  `~/.codegraph/repos/`; las siguientes se reusa el clon).

### Dónde guarda las cosas
Todo lo que codegraph genera va a `~/.codegraph` (en Windows `C:\Users\ralph\.codegraph`), nunca adentro del
repo analizado. Se cambia con la variable `CODEGRAPH_HOME`.

| carpeta | qué hay |
|---|---|
| `index/` | un índice SQLite por repo (`<nombre>.db`) y, si se embebió, su índice semántico (`<nombre>.semantic.db`) |
| `repos/` | clones de los repos pasados por URL |
| `transcripts/` | el registro completo de cada `ask` |
| `evals/checkouts/`, `evals/runs/` | repos de la eval fijados a un commit, y las corridas de la eval |

### Indexar primero, consultar después
Regla del proyecto: **indexar y consultar son operaciones separadas**. Solo escriben `index`, `embed` y
`eval prepare`. Todo lo demás (`rank`, `map`, `tool`, `search`, `ask`, `eval run`, `mcp`) solo lee y, si
no hay índice, te dice qué comando correr.

### API keys (`.env`)
Copiá `.env.example` a `.env` en la raíz y completá lo que uses. El CLI lo carga al arrancar; una variable
que ya está en el entorno tiene prioridad.

| variable | para qué |
|---|---|
| `OPENAI_API_KEY` | `ask` (proveedor por defecto), la eval, y `embed --provider openai` |
| `ANTHROPIC_API_KEY` | solo `ask --provider anthropic` |
| `OLLAMA_HOST` | dónde está Ollama (default `http://localhost:11434`) |
| `CODEGRAPH_HOME` | otra carpeta en vez de `~/.codegraph` |
| `CODEGRAPH_EMBED_PROVIDER` / `CODEGRAPH_EMBED_MODEL` | proveedor y modelo por defecto de `embed` (default `ollama` / `bge-m3`) |
| `CODEGRAPH_REPO`, `CODEGRAPH_SEMANTIC_MODE` | solo para el servidor MCP (sección 9) |
| `CODEGRAPH_AUTO_INDEX`, `CODEGRAPH_FRESH_INTERVAL_MS`, `CODEGRAPH_FRESH_WAIT_MS` | solo para el servidor MCP: índice siempre al día (sección 9) |

### ¿Cuesta plata?
Solo lo que llama a una API paga: `ask` (con OpenAI o Anthropic), `eval run`, `eval rejudge`,
`eval calibrate --judge-model`, y `embed`/`eval prepare --embed` con OpenAI. Con Ollama todo es gratis.
Los comandos que gastan estiman antes y preguntan (o tienen `--dry-run`, `--budget`, `--max-usd`).

### Flujo típico

```bash
pnpm codegraph index .                                   # 1. indexar (rápido, gratis)
pnpm codegraph map .                                     # 2. ver qué es lo importante
pnpm codegraph tool . code_get_symbol symbol=indexRepo   # 3. probar una tool a mano
pnpm codegraph ask . "¿Cómo se resuelve un import?"      # 4. preguntarle al agente
pnpm codegraph embed .                                   # 5. (opcional) índice semántico, gratis con Ollama
pnpm codegraph search . "where secrets are hidden from the model"
```

---

## 2. Resumen de todos los comandos

| comando | fase | qué hace | escribe | cuesta |
|---|---|---|---|---|
| `files <repo>` | 1 | lista los archivos que se indexarían | — | no |
| `ast <repo> <archivo>` | 2 | árbol sintáctico de un archivo (tree-sitter) | — | no |
| `symbols <repo> [archivo]` | 3 | definiciones de un archivo o resumen del repo | — | no |
| `refs <repo> [archivo]` | 4 | referencias (quién usa qué) | — | no |
| `index <repo>` | 5 | indexa en SQLite, incremental | **sí** | no |
| `rank <repo>` | 6 | ranking por importancia (PageRank) | — | no |
| `map <repo>` | 7 | mapa del repo dentro de un presupuesto de tokens | — | no |
| `tools` | 8 | lista las tools del LLM | — | no |
| `tool <repo> <nombre> [args]` | 8 | ejecuta una tool a mano | — | no |
| `ask <repo> "<pregunta>"` | 9 | un LLM responde explorando el repo | transcript | **sí** (salvo Ollama) |
| `eval prepare <dataset>` | 10 | clona e indexa los repos de la eval | **sí** | solo con `--embed` de OpenAI |
| `eval run <dataset>` | 10 | corre el agente y el juez sobre el dataset | corrida | **sí** |
| `eval report <corrida>` | 10 | reporte o comparación de corridas | — | no |
| `eval rejudge <corrida>` | 10 | vuelve a calificar sin volver a preguntar | corrida | sí (solo el juez) |
| `eval calibrate <corrida>` | 10 | calibración del juez contra tus notas | archivo | solo con `--judge-model` |
| `embed <repo>` | 11 | arma el índice semántico | **sí** | solo con OpenAI |
| `search <repo> "<consulta>"` | 11 | búsqueda semántica / BM25 / híbrida | — | casi nada con OpenAI |
| `mcp [repo]` | 12 | servidor MCP por stdio | — | no (salvo la búsqueda con OpenAI) |

Casi todos aceptan `--json` para ver los datos crudos en vez del texto formateado.

---

## 3. Fases 1 a 4: explorar sin índice (debug, calculan en memoria)

Estos cuatro comandos parsean el repo cada vez que los corrés: sirven para ver qué hace cada etapa por
dentro. No escriben nada.

### `files` — qué archivos entran (fase 1)
```bash
pnpm codegraph files <repo> [--show-excluded] [--refresh] [--json]
```
Lista los archivos indexables, respetando `.gitignore`, y excluye binarios, archivos de más de 1 MB y
carpetas como `node_modules`.
- `--show-excluded`: muestra también cada archivo o carpeta excluido y por qué.
- `--refresh`: si `<repo>` es una URL, vuelve a clonar aunque esté en caché.

```bash
pnpm codegraph files . --show-excluded
pnpm codegraph files https://github.com/expressjs/express
```

### `ast` — el árbol sintáctico (fase 2)
```bash
pnpm codegraph ast <repo> <archivo> [--depth n] [--json]
```
Parsea un archivo con tree-sitter (o, si el lenguaje no tiene gramática, línea por línea) e imprime el
árbol. `--depth` limita cuántos niveles se muestran.

```bash
pnpm codegraph ast . packages/core/src/map/tokens.ts --depth 4
```

### `symbols` — las definiciones (fase 3)
```bash
pnpm codegraph symbols <repo> [archivo] [--json]
```
- **Con archivo**: el esquema de sus definiciones (clases, funciones, métodos, constantes…) con línea,
  firma, si es exportada y su documentación.
- **Sin archivo**: un resumen del repo (cantidad por tipo y por lenguaje, archivos parciales, tiempo).

```bash
pnpm codegraph symbols . packages/core/src/rank/pagerank.ts
pnpm codegraph symbols .
```

### `refs` — quién usa qué (fase 4)
```bash
pnpm codegraph refs <repo> [archivo] [--symbol <nombre>] [--json]
```
- **Con archivo**: las referencias que salen de ese archivo, agrupadas por símbolo, con la estrategia con
  que se resolvió cada una (`local`, `import`, `member`…).
- **Con `--symbol`**: quién usa ese símbolo (acepta `nombre`, `Clase.metodo` o `path:Nombre`).
- **Sin nada**: resumen (paquetes del workspace, estrategias, lenguajes, externas, sin resolver, los más
  referenciados).

```bash
pnpm codegraph refs . packages/cli/src/commands/map.ts
pnpm codegraph refs . --symbol resolveFocus
```

---

## 4. Fases 5 a 7: el índice, el ranking y el mapa

### `index` — indexar (fase 5)
```bash
pnpm codegraph index <repo> [--rebuild] [--stats] [--verify] [--json]
```
Guarda archivos, símbolos, referencias resueltas y el ranking en SQLite. Es **incremental**: solo
re-parsea los archivos cuyo contenido cambió (los demás salen de un caché por hash). Hay que volver a
correrlo después de cambiar el código o de hacer un commit (el índice es por commit).
- `--rebuild`: ignora el caché y re-parsea todo.
- `--stats`: no indexa; muestra qué hay guardado (snapshots, últimas corridas, archivos por estado,
  versiones).
- `--verify`: recalcula todo en memoria y compara con lo guardado (para detectar bugs del índice).

```bash
pnpm codegraph index .
pnpm codegraph index . --stats
```

### `rank` — qué es lo importante (fase 6)
```bash
pnpm codegraph rank <repo> [--files] [--top n] [--focus <archivo|símbolo> ...] [--include-focus] [--json]
```
PageRank sobre el grafo de referencias: un símbolo es importante si lo usan cosas importantes.
- Por defecto: los 20 símbolos más importantes (score, tipo, nombre, referencias entrantes).
- `--files`: ranking de archivos.
- `--top n`: cuántos mostrar.
- `--focus …`: ranking **personalizado** hacia esos archivos o símbolos ("¿qué es importante para esto?"),
  con la columna de cuánto cambió respecto del global. Por defecto omite los propios nodos del foco;
  `--include-focus` los muestra.

```bash
pnpm codegraph rank . --top 10
pnpm codegraph rank . --files
pnpm codegraph rank . --focus packages/core/src/map/repoMap.ts
```

### `map` — el mapa del repo (fase 7)
```bash
pnpm codegraph map <repo> [--tokens n] [--focus ...] [--path dir] [--docs]
                          [--tests down|exclude|include] [--tokenizer approx|cl100k|o200k] [--json]
```
Los archivos y las firmas más importantes, sin el cuerpo de las funciones, dentro de un presupuesto de
tokens. Es lo que el agente recibe al empezar. Abajo imprime las estadísticas (tokens usados contra
presupuesto, archivos, símbolos, tiempo).
- `--tokens n`: presupuesto (default 1024).
- `--focus …`: mapa personalizado hacia esos archivos o símbolos (que no aparecen: ya los tenés).
- `--path dir`: solo lo que está bajo esa carpeta.
- `--docs`: agrega la primera oración de la documentación de cada símbolo.
- `--tests`: tests, ejemplos y fixtures más abajo (`down`, default), afuera (`exclude`) o como el resto (`include`).
- `--tokenizer`: cómo se cuentan los tokens (`approx` = caracteres/3, sobreestima a propósito).

```bash
pnpm codegraph map . --tokens 2048
pnpm codegraph map . --path packages/core/src/semantic --docs
```

---

## 5. Fase 8: las tools del LLM

Las tools son las funciones que el modelo puede llamar para explorar el repo. Son de **solo lectura**: no
modifican nada ni ejecutan código.

### `tools` — listar las tools
```bash
pnpm codegraph tools [--json]
```
Muestra cada tool con su descripción, su schema de entrada y ejemplos. `--json`: las definiciones tal
como se le mandan al modelo.

### `tool` — ejecutar una tool a mano
```bash
pnpm codegraph tool <repo> <nombre> [args...]
```
Imprime **exactamente** el texto que recibiría el modelo y, abajo, separados, los tokens (aproximados y
reales), si se truncó, si es un error y el tiempo. Los argumentos van:
- como pares `clave=valor` (más cómodo en PowerShell): `query=resolve match=prefix`. Los valores se leen
  como JSON si se puede (`limit=5` es un número, `regex=true` un booleano, `kind=["class","method"]` una lista);
- o como un objeto JSON: `'{"query":"resolve","match":"prefix"}'`.

```bash
pnpm codegraph tool . code_find_symbol query=resolve match=prefix
pnpm codegraph tool . code_get_symbol symbol=packages/core/src/rank/rank.ts:resolveFocus
pnpm codegraph tool . code_grep pattern=TODO path=packages context_lines=1
```

### Las tools y sus argumentos

| tool | para qué | argumentos (obligatorios en **negrita**) |
|---|---|---|
| `code_repo_map` | orientarse: el mapa del repo | `path`, `focus` (lista), `tokens` (256–8192, default 1024), `include_docs` |
| `code_find_symbol` | buscar definiciones por nombre (o listar las de un archivo/carpeta) | `query`, `match` (`exact`/`prefix`/`substring`), `case_sensitive`, `kind`, `path`, `response_format` (`concise`/`detailed`), `limit` (≤ 50), `offset` — hace falta `query` o `path` |
| `code_get_symbol` | leer el código de una definición | **`symbol`** (`nombre`, `Clase.metodo` o `path:Nombre`), `kind`, `response_format` |
| `code_references` | quién usa algo (`incoming`) o qué usa (`outgoing`) | **`symbol`**, `kind`, `direction`, `path`, `response_format`, `limit` (≤ 200), `offset` |
| `code_read_file` | leer líneas de un archivo, o listar una carpeta | **`path`** (`""` = la raíz), `start_line`, `end_line` |
| `code_grep` | buscar texto que no es un nombre (mensajes, config, comentarios) | **`pattern`**, `regex` (RE2), `case_sensitive` (default sí), `path`, `context_lines` (0–3), `limit` (≤ 200), `offset` |
| `code_search_semantic` | buscar código por lo que hace, sin saber los nombres (fase 11) | **`query`** (en palabras, mejor en inglés), `path`, `limit` (1–20, default 8), `offset` |

Reglas de seguridad de todas: paths relativos al repo (nada de `..` ni paths absolutos), solo archivos del
índice, y los archivos de secretos (`.env`, claves privadas…) se listan pero nunca se leen.

---

## 6. Fase 9: preguntarle al agente

### `ask`
```bash
pnpm codegraph ask <repo> "<pregunta>" [opciones]
```
Un LLM responde la pregunta explorando el repo con las tools. Mientras trabaja muestra una línea por
cada tool que llama; después la respuesta, y abajo las estadísticas: turnos, tools, tokens, costo
estimado, tiempo, citas válidas/inválidas y dónde quedó el transcript.

| opción | qué hace |
|---|---|
| `--provider openai\|ollama\|anthropic` | default `openai` (necesita `OPENAI_API_KEY`); `ollama` es local y gratis |
| `--model m` | default `gpt-6-luna` (openai), `qwen3:8b` (ollama), `claude-haiku-5-5` (anthropic) |
| `--effort low\|medium\|high\|xhigh\|max` | cuánto razona; con Ollama solo cuenta `low` (más rápido) |
| `--flex` | con OpenAI: nivel Flex, mitad de precio, más lento |
| `--focus <archivo\|símbolo> ...` | sobre qué es la pregunta (personaliza el mapa) |
| `--max-turns n` / `--max-tool-calls n` / `--max-tokens n` | límites (default 12 / 30 / 400.000) |
| `--map-tokens n` | tamaño del mapa inicial (2048 con APIs, 1024 con Ollama) |
| `--num-ctx n` | ventana del modelo local (default 8192; más grande usa más GPU) |
| `--verbose` | muestra también lo que devolvió cada tool |
| `--json` | imprime el transcript completo |
| `--no-transcript` | no guarda el transcript en disco |
| `--no-repair-citations` | no pide reescribir la respuesta cuando sus citas `path:línea` están mal |

```bash
pnpm codegraph ask . "¿Dónde se calcula el PageRank y con qué parámetros?"
pnpm codegraph ask . "¿Qué pasa si corro index dos veces?" --model gpt-5-nano --flex
pnpm codegraph ask https://github.com/expressjs/express "¿Cómo obtiene req.ip la IP del cliente?" --verbose
pnpm codegraph ask . "¿Cómo funciona el mapa?" --provider ollama
```

---

## 7. Fase 10: la eval

Mide qué tan bien responde el agente con un **dataset** (archivos YAML en `evals/`: preguntas con su
respuesta de referencia) y un **juez** (otro LLM que califica cada respuesta de 0 a 2).
`<dataset>` es un archivo `.yaml` o una carpeta (`evals/`, `evals/semantic/`).
`<corrida>` es el id de una corrida (`2026-10-23T02-27-base`), un prefijo, `last` o su path.

### `eval prepare` — preparar los repos
```bash
pnpm codegraph eval prepare <dataset> [--embed <modelo>] [--yes]
```
Clona cada repo del dataset en su commit fijado (en `~/.codegraph/evals/checkouts/`) y lo indexa. Es el
único paso de la eval que escribe. `--embed openai:text-embedding-3-small` (u `ollama:bge-m3`) arma además
el índice semántico de cada repo, para `code_search_semantic`. Si el modelo es pago, estima y pregunta
(`--yes` no pregunta).

### `eval run` — correr la eval
```bash
pnpm codegraph eval run <dataset> [opciones]
```
Corre cada caso N veces con el agente, lo califica con el juez y guarda todo en
`~/.codegraph/evals/runs/<id>/`. Antes de gastar valida el dataset, estima el costo y pide confirmación.

| opción | qué hace |
|---|---|
| `--set dev\|holdout\|all` | qué casos (default `dev`; el holdout se reserva para confirmar) |
| `--provider`, `--model`, `--effort` | el agente (como en `ask`) |
| `--repeat n` | repeticiones por caso (default 3; la variación entre ellas es el ruido) |
| `--map-tokens n` | tamaño del mapa; `0` = sin mapa |
| `--tools lista` | solo esas tools: `grep,read_file` (con o sin `code_`); `…,search_semantic` agrega la búsqueda semántica |
| `--semantic-mode hybrid\|semantic\|bm25` | con `search_semantic`: cómo rankea (default `hybrid`) |
| `--embed-model id` | con `search_semantic`: de qué modelo son los vectores (default `openai:text-embedding-3-small`) |
| `--judge-model`, `--judge-provider`, `--judge-effort` | el juez (default `gpt-5.6-luna`, esfuerzo `low`) |
| `--budget usd` | tope duro en dólares: no arranca respuestas que lo pasarían y guarda lo hecho |
| `--no-flex` | nivel estándar de OpenAI (por defecto la eval usa Flex: mitad de precio) |
| `--concurrency n` | respuestas en paralelo (default 3; 1 con Ollama) |
| `--name etiqueta` | nombre de la corrida (va en el id) |
| `--resume <corrida>` | retomar una corrida cortada sin repetir lo hecho |
| `--dry-run` | valida y estima el costo, sin llamar a ninguna API |
| `--yes` | no preguntar antes de gastar |

```bash
pnpm codegraph eval run evals --dry-run
pnpm codegraph eval run evals --name base --budget 0.30
pnpm codegraph eval run evals/semantic --model gpt-5-nano --tools repo_map,find_symbol,get_symbol,references,read_file,grep,search_semantic --name con-semantica
```

### `eval report` — leer y comparar corridas
```bash
pnpm codegraph eval report <corrida> [--compare <otra>] [--json]
```
- Solo: corrección, hechos presentes, ubicaciones tocadas/citadas, citas, comportamiento, tokens, costo, por
  tipo de pregunta, por repo y por lenguaje, y los peores casos con sus transcripts.
- Con `--compare`: **la corrida del argumento es A (antes) y la de `--compare` es B (después)**. Muestra qué
  cambió en la configuración, la diferencia con su intervalo de confianza ("dentro del ruido" si el
  intervalo toca el 0), la eficiencia (tokens, costo, tiempo) y qué casos mejoraron o empeoraron.

```bash
pnpm codegraph eval report last
pnpm codegraph eval report 2026-10-23T02-27-base --compare 2026-10-25T15-34-olddev-luna-hybrid
```

### `eval rejudge` — volver a calificar
```bash
pnpm codegraph eval rejudge <corrida> [--dataset ruta] [--only-unjudged] [--concurrency n] [--yes]
```
Califica de nuevo, con el juez, las respuestas que la corrida ya tiene (por ejemplo después de corregir un
hecho del dataset). No le vuelve a preguntar al agente: solo paga el juez. `--only-unjudged`: solo las que
el juez no pudo calificar.

### `eval calibrate` — ¿el juez califica como vos?
```bash
pnpm codegraph eval calibrate <corrida> [--n 15] [--from <corrida> ...] [--judge-model m] [--judge-effort e] [--yes]
```
- **La primera vez** escribe `<corrida>/calibration.yaml` con ~15 respuestas para que las califiques a mano
  (a ciegas, un tercio por cada puntaje del juez). `--from` toma de otras corridas los puntajes que faltan.
- **Cuando lo completaste**, el mismo comando mide cuánto coincide el juez con vos (coincidencia, kappa,
  por hecho, desacuerdos). Confiable si kappa ≥ 0,6 y hechos ≥ 80%.
- `--judge-model`: califica las mismas respuestas con otro juez, para comparar jueces.

```bash
pnpm codegraph eval calibrate 2026-10-23T02-27-base
```

---

## 8. Fase 11: búsqueda semántica

### `embed` — armar el índice semántico
```bash
pnpm codegraph embed <repo> [--provider ollama|openai] [--model m] [--dimensions n] [--no-vectors]
                            [--rebuild] [--dry-run] [--max-usd x] [--yes] [--json]
```
Corta el repo en *chunks* (uno por función, método o clase), arma el índice de palabras (BM25) y le pide a
un modelo de embeddings un vector por chunk. Necesita `index` antes (nunca indexa). Es incremental (un
chunk que no cambió no se vuelve a embeber) y retomable (Ctrl+C corta entre lotes; la próxima corrida
sigue donde quedó).
- `--provider`: `ollama` (default, gratis, el código no sale de tu máquina) u `openai` (pago, mejor recall).
- `--model`: default `bge-m3` (Ollama) o `text-embedding-3-small` (OpenAI). Con Ollama hay que bajarlo
  antes: `ollama pull bge-m3`.
- `--dimensions n`: con OpenAI, vectores más cortos.
- `--no-vectors`: solo chunks y BM25, sin llamar a ningún modelo (funciona el modo `bm25`).
- `--rebuild`: reescribe los chunks (los vectores siguen saliendo del caché).
- `--dry-run`: cuenta y estima el costo, sin escribir ni llamar a nada.
- `--max-usd x`: no gastar más que eso; lo que falte queda pendiente.
- `--yes`: no preguntar antes de gastar.

```bash
pnpm codegraph embed .                                   # local, gratis
pnpm codegraph embed . --provider openai --dry-run       # cuánto costaría con OpenAI
pnpm codegraph embed . --provider openai --max-usd 0.05
```

### `search` — buscar por significado
```bash
pnpm codegraph search <repo> "<consulta>" [--mode hybrid|semantic|bm25] [--top n] [--path dir] [--model id] [--json]
```
La misma búsqueda que hace `code_search_semantic`, pero mostrando por qué salió cada resultado: su puesto
en el ranking semántico y en el de BM25, el puntaje y los tiempos (cargar los vectores, embeber la
consulta, buscar).
- `--mode`: `hybrid` (default, combina las dos con RRF), `semantic` (solo vectores) o `bm25` (solo
  palabras: no necesita vectores).
- `--top n`: cuántos resultados (default 8). `--path dir`: solo bajo esa carpeta.
- `--model id`: si el repo tiene vectores de varios modelos, cuál usar (`ollama:bge-m3`,
  `openai:text-embedding-3-small`).
- Las consultas funcionan mejor en inglés y describiendo qué hace el código.

```bash
pnpm codegraph search . "where the repository map decides what fits in the token budget"
pnpm codegraph search . "retry when the provider has no capacity" --mode bm25 --path packages/agent
```

---

## 9. Fase 12: el servidor MCP

MCP (Model Context Protocol) permite que Claude Code, Claude Desktop u otro cliente use las tools de
codegraph. El servidor no responde preguntas: el modelo del cliente decide qué tools llamar.

### `mcp` — arrancar el servidor
```bash
pnpm -s codegraph mcp [repo]
```
Habla por stdio, así que no se usa a mano: lo lanza un cliente. El `-s` es obligatorio (sin él, pnpm
imprime su cabecera en la salida y rompe el protocolo). Un repo por servidor: el argumento, o
`CODEGRAPH_REPO`, o `CLAUDE_PROJECT_DIR` (Claude Code la define con el proyecto abierto).
`code_search_semantic` aparece solo si el repo está embebido con los archivos actuales.

No hace falta correr `codegraph index`: antes de cada llamada, el servidor se fija si los archivos
cambiaron y reindexa en otro proceso. Si tarda más de 3 s, responde con el índice anterior y una nota. Un
repo sin índice se indexa solo en la primera llamada si la carpeta tiene su propio `.git`; si no, hace
falta un primer `pnpm codegraph index <repo>`. Para apagarlo: `CODEGRAPH_AUTO_INDEX=off`. Los detalles y
cuánto cuesta, en `packages/mcp/README.md`.

Para los clientes conviene el lanzador directo, que no depende de pnpm ni del directorio de trabajo:
```bash
node C:\Users\ralph\Projects\codebase_RAG\packages\mcp\bin\codegraph-mcp.mjs <repo>
```

Por HTTP (Streamable HTTP), para clientes que se conectan a una URL:
```bash
pnpm -s codegraph mcp C:\ruta\al\repo --http
pnpm -s codegraph mcp C:\ruta\al\repo --http --port 4000
```
Escucha en `http://127.0.0.1:3333/mcp` (solo esta máquina) hasta Ctrl+C. `--host <dirección>` lo expone
a otra interfaz y avisa: no tiene autenticación. Configuración de clientes y la trampa de Avast en
`packages/mcp/README.md`.

Variables que lee: `CODEGRAPH_HOME`, `CODEGRAPH_SEMANTIC_MODE` (`hybrid`/`semantic`/`bm25`),
`CODEGRAPH_EMBED_MODEL` (qué vectores preferir), `OPENAI_API_KEY` (si los vectores son de OpenAI; también
del `.env`), `OLLAMA_HOST`.

### Configurarlo en Claude Code
En el proyecto que quieras explorar (`claude mcp add` lo guarda por vos):
```bash
claude mcp add --transport stdio codegraph -- node C:\Users\ralph\Projects\codebase_RAG\packages\mcp\bin\codegraph-mcp.mjs C:\ruta\al\repo
```
O a mano, en un `.mcp.json` en la raíz de ese proyecto:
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

### Configurarlo en Claude Desktop (Windows)
En `%APPDATA%\Claude\claude_desktop_config.json` (Settings → Developer → Edit Config), un servidor por
repo, y reiniciar Claude Desktop:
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

### Probarlo sin un cliente
```bash
node node_modules/tsx/dist/cli.mjs packages/mcp/scripts/smoke.ts <repo> "consulta para la búsqueda semántica"
```
Lanza el servidor como lo haría un cliente, lista las tools, llama a cada una y verifica los errores
esperados. (Usá `node …/tsx/dist/cli.mjs` y no `npx tsx`: con la salida redirigida a un archivo, `npx` se
cuelga en esta máquina.)

---

## 10. Scripts de desarrollo (pnpm)

| comando | qué hace |
|---|---|
| `pnpm test` | todos los tests con vitest. Nunca llama a una API (no lee `.env`) |
| `pnpm test:watch` | los tests en modo "watch" (se re-corren al guardar) |
| `pnpm test:live` | solo los tests contra modelos reales: carga `.env` y pone `CODEGRAPH_LIVE=1`. OpenAI con `gpt-5-nano` (otro con `CODEGRAPH_LIVE_OPENAI_MODEL`), Anthropic si hay key, Ollama si responde. Menos de un centavo. `pnpm test:live -t OpenAI` corre solo esa suite |
| `pnpm typecheck` | `tsc --noEmit` en cada paquete (core, embeddings, agent, eval, mcp, cli) |

Para un archivo de tests suelto: `npx vitest run packages/core/test/semantic`.

---

## 11. Limitaciones conocidas de los comandos

- `codegraph tools` lista solo las 6 tools base: `code_search_semantic` no aparece ahí, aunque existe.
- `codegraph tool <repo> code_search_semantic …` hoy responde "the embedding model … is not configured
  here": ese comando no le pasa el proveedor de embeddings a la tool. Para probar la búsqueda semántica
  usá `codegraph search` (misma búsqueda) o el servidor MCP.
- `ask` no tiene opción para sumar `code_search_semantic` (usa las 6 tools base). La única forma de que el
  agente la use es la eval (`--tools …,search_semantic`).
- Mientras `embed` escribe, otro comando que lee el índice semántico puede fallar ("database is locked"):
  esperá a que termine. Con `index` se puede seguir leyendo. Dos `index` del mismo repo a la vez no se
  pisan: el segundo espera sin imprimir nada (por ejemplo, si el servidor MCP está reindexando).
