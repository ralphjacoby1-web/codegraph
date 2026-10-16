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

- Monorepo pnpm (`packages/core`, `packages/cli`, `packages/mcp-server`), ESM, TypeScript estricto, Node 20+ (Node 20 ya no tiene soporte: cuando se suba a >= 24.15 conviene pasar el índice a `node:sqlite`).
- `core` no hace `console.log`: devuelve datos; el formateo es responsabilidad del adaptador.
- En desarrollo los paquetes se consumen desde `src/` (sin build); `tsx` ejecuta y `tsc --noEmit` chequea tipos.
- Paths de repo siempre relativos y con `/`, también en Windows.
- Tests con vitest; los fixtures de repos se generan en un directorio temporal (no se commitean), porque un `.gitignore` o `node_modules` dentro del fixture interferiría con el git del propio proyecto.
- Comentarios de código en inglés, con docstrings (JSDoc) que expliquen qué hace cada parte y por qué: el código se lee también para aprender. Los textos que imprime el CLI quedan en español.

## Comandos

- `pnpm codegraph files <path|url>` — fase 1: lista los archivos indexables de un repo.
- `pnpm codegraph ast <repo> <archivo> [--depth n] [--json]` — fase 2: árbol sintáctico (tree-sitter) o fallback por líneas.
- `pnpm codegraph symbols <repo> [archivo] [--json]` — fase 3: con archivo, outline de sus definiciones; sin archivo, resumen del repo (por kind, por lenguaje, parciales, tiempo).
- `pnpm codegraph refs <repo> [archivo] [--symbol <id|nombre>] [--json]` — fase 4: con archivo, referencias salientes agrupadas por símbolo; con `--symbol`, las entrantes; sin nada, resumen (estrategias, lenguajes, externas, sin resolver, más referenciados, tiempo).
- `pnpm codegraph index <repo> [--rebuild] [--json]` — fase 5: indexa en SQLite (incremental) e imprime archivos nuevos/cambiados/sin cambios/borrados/fallidos, parseados, totales y tiempos por etapa. `--stats` lee el índice sin indexar; `--verify` compara lo guardado con el cálculo en memoria.
- `pnpm codegraph rank <repo> [--files] [--top n] [--focus <archivo|símbolo> ...] [--include-focus] [--json]` — fase 6: ranking por PageRank leído del índice. Sin opciones, top de símbolos (score, kind, nombre, refs entrantes, path; para contenedores, el total con miembros); `--files`, top de archivos; `--focus`, ranking personalizado con la columna de cambio respecto del global (por defecto omite los nodos del foco).
- `pnpm codegraph map <repo> [--tokens n] [--focus <archivo|símbolo> ...] [--path dir] [--docs] [--tests down|exclude|include] [--tokenizer approx|cl100k|o200k] [--json]` — fase 7: mapa del repo (archivos y firmas más importantes según el ranking, sin cuerpos) dentro de un presupuesto de tokens (1024 por defecto). Imprime el mapa tal como iría en un prompt y abajo, separadas, las estadísticas: tokens contra presupuesto (y el conteo cl100k real), archivos, símbolos (+ contexto), score del último que entró, nodos leídos y tiempo.
- `files`, `ast`, `symbols` y `refs` siguen calculando en memoria (son de debug de cada fase); solo `index` escribe; `rank` y `map` solo leen del índice.
- `pnpm test` / `pnpm typecheck`

## Parsing (fase 2)

- `web-tree-sitter` y las gramáticas están fijadas a versión exacta: el ABI del `.wasm` de cada gramática tiene que estar en el rango que acepta el runtime. Actualizar es una decisión explícita; `test/parsing/grammars.test.ts` carga todas como guardia.
- `pnpm.onlyBuiltDependencies: []`: los paquetes de gramáticas traen un install script nativo (`node-gyp-build`) que no usamos; solo usamos su `.wasm`.
- Solo `packages/core/src/parsing/treeSitter.ts` importa `web-tree-sitter`. Fuera de `parsing/` circulan solo los tipos de `parsing/types.ts`.
- `ParsedTree` incluye `source`: las palabras clave anónimas (`export`, `default`, `const`…) no están en el árbol y las fases siguientes las necesitan.

## Símbolos (fase 3)

- Solo definiciones. Referencias/usos son la fase 4 y la persistencia la fase 5.
- Reglas propias escritas como datos (`symbols/rules/<lenguaje>.ts`) sobre `SyntaxNode`, no las queries `tags.scm`: esas cubren menos (Java sin enums/records/constructores/campos), no dan contenedor, firma, visibilidad ni docs, y corren sobre el árbol nativo. Agregar un lenguaje = una tabla nueva + registrarla en `rules/index.ts`; `extract.ts` no cambia.
- El recorrido es una lista de lo permitido: solo entra a nodos `transparent` y a los `membersField` de los contenedores, nunca a cuerpos de función. Por eso no salen variables locales ni funciones anidadas.
- El tipo se llama `CodeSymbol` (no `Symbol`, que taparía el global de JS).
- Id estable `path#qualifiedName<sufijo>:kind`, sin números de línea. Java agrega siempre los tipos de parámetros (`App.run(int)`) para las sobrecargas; las colisiones restantes llevan `~2`, `~3`… por orden de aparición.
- `exported` tiene criterio por lenguaje: TS/JS `export`/`module.exports` (miembros: clase visible y no private/#); Java `public` o miembro de interfaz, y contenedor visible; Python sin `_` inicial (dunders públicos) y contenedor visible.
- Archivos sin gramática: `status: "unsupported"` y cero símbolos. No se adivina con regex. Con errores de sintaxis: `status: "partial"` con lo extraído de las partes sanas (los nodos ERROR se recorren).
- JS/CommonJS: `exports.x = function`, `obj.x = function`, `X.prototype.y = function` (contenedor `X` si existe) y `module.exports = function` cuentan como definiciones; `const x = require(...)` no (es un import).
- Docs: `/** */` como hermano inmediato anterior (se tolera una línea en blanco) o docstring de Python; se guarda la primera oración (máx. 200 caracteres).

## Referencias (fase 4)

- Dos pasos puros: `extractReferences(parsed, fileSymbols)` por archivo (sintáctico: referencias crudas + tabla de imports; recibe los símbolos del mismo archivo para `fromSymbolId` y para no contar los nombres de las definiciones) y `resolveReferences(symbols, fileRefs)` a nivel repo. `extractRepoReferences` parsea cada archivo una sola vez.
- Tipos de referencia: `call` (incluye decoradores), `type` (anotaciones, genéricos, `new`, anotaciones Java), `extends`, `implements`, `import` (un nombre por binding, también re-exports), `use` (el resto).
- Reglas por lenguaje en `refs/rules/<lenguaje>.ts`: datos (calls, members, contexts, scopes, builtins, genericMethods) + funciones para lo que no es tabla (`readImports`, `readModuleInfo`, `resolveModule`). El extractor y el resolver no cambian al agregar un lenguaje.
- Estrategias, de más segura a menos: `local` → `import` → `member` (this/self/super, `Clase.miembro`, miembros sin calificar en Java, cuerpo de clase en Python; busca en superclases del repo) → `package` (Java) → `external` (módulo externo o builtin) → `name` (heurística) → `ambiguous` / `unresolved` con `reason`. Nada se descarta en silencio.
- Heurística por nombre: solo para `obj.m()` con `obj` de tipo desconocido, solo contra MÉTODOS exportados, solo si hay uno; con varios → `ambiguous` con `candidates`. Nunca para nombres genéricos de la stdlib (`get`, `push`, `append`…: `genericMethods`), ni para nombres sueltos (sin import no pueden ser de otro archivo).
- Lecturas de propiedades sobre receptores desconocidos (`obj.length`) no se emiten: sin tipos no hay forma de resolverlas. Las escrituras (`self.x = …`, `exports.y = …`) tampoco son usos.
- Scopes: una pila por función (parámetros, locales, `for`, `catch`, `with … as`, parámetros de tipo `<T>`); granularidad de función, no de bloque. Un nombre local tapa a los globales y no se emite.
- Sobrecargas Java: se elige por cantidad de argumentos; si quedan varias, la primera y el resto en `candidates`. Redefiniciones Python: gana la última.
- Fuera de la fase (anotado): inferencia de tipos, alias de tsconfig (`reason: "alias"`), paquetes del workspace por nombre (`@codegraph/core` sale externo), parameter properties de TS y atributos de instancia de Python (no son símbolos → `member-not-found`), scopes de bloque, imports dinámicos.

## Índice (fase 5)

- SQLite con `node-sqlite3-wasm` (SQLite compilado a WASM con un VFS sobre `fs`): nada nativo, funciona en Node 20. Solo `store/sqlite/driver.ts` importa la librería; pasar a `node:sqlite` (Node >= 24.15, nativo) es reescribir ese archivo. No soporta WAL: se usa el journal clásico (transacciones atómicas igual, sin lectores concurrentes a una escritura).
- El resto del código habla con la interfaz `SymbolStore` / `SnapshotReader` (`store/types.ts`), asíncrona a propósito (un backend de red como Postgres no puede ser sincrónico).
- Separación estricta: `indexRepo` es la única función que parsea y escribe. Las lecturas (`openIndex`) nunca indexan: si no hay snapshot para el repo y su commit actual, `IndexNotFoundError` dice qué comando correr.
- `repoId`: URL normalizada (`github.com/owner/repo`, igual que el caché de clones); path local → `local:<path absoluto normalizado>` (no el remote: dos checkouts no se pisan). Snapshot = `repoId` + commit (`""` sin git) + `dirty`. Reindexar el mismo commit reemplaza su snapshot.
- Base: un archivo por repo en `~/.codegraph/index/` (o `CODEGRAPH_HOME`, u opción `dbPath`), nunca dentro del repo indexado. Es dato derivado: si cambia `SCHEMA_VERSION`, la base se recrea.
- Schema: `extractions` (contenido: por hash + lenguaje + versión, JSON comprimido, sin path) separado de las tablas del snapshot (`snapshots`, `snapshot_files`, `symbols`, `refs`, todas con `snapshot_id`; FKs diferidas) e `index_runs` (métricas de cada corrida).
- La extracción se guarda SIN el path (ids locales `#Foo.bar:method`) y se rehidrata al cargar: el mismo contenido en otro path (renombre, copia) sale del caché. Clave: `(hash, language, EXTRACTOR_VERSION)`.
- `EXTRACTOR_VERSION` (`indexing/extraction.ts`): SUBIRLA cuando cambie la salida de parsing/symbols/refs; si no, el caché devuelve resultados viejos.
- Incremental: se clasifica cada archivo contra el snapshot base; si el commit ya está indexado y nada cambió, no se resuelve ni se escribe. Si algo cambió, la resolución se recalcula sobre TODO el repo desde el caché (es global: cambiar A cambia referencias de quien importa A) — medido: ~0,04 s en express. Escritura en UNA transacción.
- Retención: 5 snapshots por repo; las extracciones que ningún snapshot usa se borran a los 7 días de su último uso (deshacer un cambio sale del caché).
- Escritura con copia sombra: el snapshot se escribe en `<base>.tmp` (una transacción) y solo si todo sale bien se renombra sobre la base (reemplazo atómico). Motivo: con `node-sqlite3-wasm`, SQLite nunca aplica el `-journal` de un proceso que murió (el VFS informa nuestro propio lock como ajeno), así que una transacción grande interrumpida dejaba la base corrupta (pasó con microsoft/TypeScript). Si igual aparece una base dañada, `indexRepo` la borra y reindexa (es dato derivado).
- Locks: `node-sqlite3-wasm` bloquea creando la carpeta `<base>.lock`; si el proceso muere queda huérfana. El driver registra cada proceso en `<base>.owners/<pid>` y al abrir borra el lock si ningún dueño está vivo. Con `node:sqlite` nada de esto hace falta (locks y journal reales del sistema operativo): es otra razón para migrar cuando se suba a Node 24.
- Toda columna que sea FK hijo necesita índice (`symbols(snapshot_id, container_id)`): sin él, borrar un snapshot grande es cuadrático.
- Clones con `core.longpaths=true` (Windows limita las rutas a 260 caracteres; repos como microsoft/TypeScript lo superan).
- Límite conocido: los recorridos son recursivos; archivos con expresiones anidadas miles de niveles (tests de estrés) fallan con "Maximum call stack size exceeded" y quedan como `failed` sin frenar el indexado.

## Ranking (fase 6)

- PageRank propio (`rank/pagerank.ts`, power iteration, sin dependencias): damping 0,85, tolerancia L1 1e-9, máx. 100 iteraciones. Nodos colgantes y masa "fugada" vuelven por el vector de personalización (suma 1). Determinista: nodos y aristas ordenados, desempate por id.
- Pesos (`rank/weights.ts`): por par origen→destino, fuerza = Σ √count (sublineal) y confianza = kind × strategy × factores, promediada por fuerza. La confianza NO se renormaliza: una arista con confianza c transmite solo c de su parte y el resto fuga al teleport. Motivo: PageRank normaliza por nodo de origen, así que multiplicar los pesos de todas las aristas de un nodo no cambia nada (medido: bajar `type` sin fuga no movía el top).
- Confianzas: local/import/member/package 1, `name` 0,25; call/use/extends/implements/import 1, `type` 0,3 (sin ajuste, el top 8 de este repo eran todos tipos); referencias dentro del mismo archivo × 0,5 (cortan el "embudo" de helpers internos; Aider directamente las ignora); desde tests × 1 (penalizarlos bajaba APIs reales como `parseSource`). `ambiguous`/`unresolved`/`external` no tienen target y no entran al grafo.
- Se descartan: recursión, referencias de un miembro a su propio contenedor, y un `import` si el mismo archivo ya usa ese destino de otra forma (es la misma dependencia contada dos veces; los imports solos —barrels, efectos— quedan).
- Nivel superior: las referencias sin `fromSymbolId` salen de un nodo `file:<path>` (`GraphEdge.fromKind: "file"`). En express son el 87% de las referencias resueltas a símbolo.
- Contenedores: sin aristas miembro→contenedor (convertían a `Resolver`, 1 referencia, en el #1). Se expone `totalScore` = score + miembros (sesgado al tamaño: cada miembro trae su piso de teleport). Idea para la fase 7: elegir métodos por `score` y mostrar la cabecera de su clase como contexto.
- Archivos: PageRank aparte sobre `fileGraph()` con los mismos pesos (sin aristas internas). Sumar los scores de los símbolos favorece a los archivos grandes.
- Global guardado al indexar (`rank_scores`, `rank_edges`, `snapshots.rank_version`; SCHEMA 4): +3 s al indexar TypeScript, lectura instantánea. Personalizado al consultar sobre `rank_edges` (sin reagrupar el millón de referencias): ~3 s en TypeScript contra 6-8 s. `RANK_VERSION` (subirla al cambiar pesos): `codegraph index` recalcula solo el ranking si los archivos no cambiaron; leer un ranking de otra versión da error pidiendo reindexar.
- Personalización: teleport = 0,5 foco (cada ítem por igual, un archivo reparte entre su nodo y sus símbolos) + 0,5 uniforme. `excludeFocus` omite los nodos del foco y numera entre el resto (Aider tampoco pone en el mapa lo que ya está en el chat).
- Límites conocidos: el embudo cruzado de archivos (una función muy usada le pasa casi todo a la única que llama: `createApplication → app.init` en express); repos dominados por datos de test (microsoft/TypeScript: fixtures y baselines) rankean esos datos arriba — haría falta configurar exclusiones por repo; `@codegraph/core` sale externo (fase 4), así que el CLI depende "solo" de `shared.ts` y `home.ts` sube por embudo.

## Mapa (fase 7)

- `buildRepoMap(reader, options)` (`map/repoMap.ts`) solo lee del índice: nunca parsea ni indexa. Devuelve `{ text, files, stats }`: el texto listo para el prompt y el mismo contenido como datos (`MapFile` → `MapSymbol` con línea, profundidad, firma, `reason: "rank" | "context"`, scores y orden de elección), para que los adaptadores nunca parseen el texto.
- Formato: cabecera `path:`; `línea│firma` con dos espacios por nivel de anidamiento; `⋮` = definiciones del archivo omitidas (como Aider); `» doc` con `--docs` (solo en los elegidos). Cada línea depende solo de su símbolo, no de sus vecinas: eso permite saber su costo antes de renderizar.
- Firmas acortadas (`mapSignature`): valor de constantes/variables/campos ≤ 60 caracteres, de alias de tipo ≤ 100 (el valor ES el tipo), línea ≤ 140; listas de parámetros colapsadas `( a, b, )` → `(a, b)`.
- Candidatos (`map/candidates.ts`): ranking global (guardado) o personalizado con `excludeFocus` (el foco no aparece: ya está frente al modelo). Factores del mapa sobre el score: no exportado × 0,5 (detalle de implementación: en el prototipo aparecían `str`, `git`); tests, ejemplos y fixtures × 0,2 (`--tests down`, por defecto; `exclude` los saca, `include` los trata igual). Constantes, variables y campos solo si son exportados; los nodos `file:` nunca.
- Fusión perezosa: el ranking se lee por páginas (`rankScores` con `offset`/`pathPrefix`) y como todo factor es ≤ 1, un candidato ya visto cuyo score del mapa supera el último score leído se puede emitir (nada sin leer le gana). Se lee solo lo que el mapa necesita. La secuencia no depende del tamaño de página (test).
- Presupuesto y monotonía: el costo de cada candidato se calcula ANTES de renderizar (sus líneas nuevas, contando contenedores y cabecera de archivo, cada una por separado, + una reserva de `⋮` por línea y por archivo) y es una COTA SUPERIOR del render si el contador es subaditivo. Se toma el prefijo más largo de la secuencia que entra y se corta en el primer candidato que no entra, sin saltear: con más presupuesto el prefijo es más largo, así que el mapa incluye todo lo de antes (monotonía por construcción). Saltear rompería eso. Al final se verifica `countTokens(text)` y, si un contador no subaditivo lo pasara, se sacan símbolos del final (red de seguridad). Aider hace búsqueda binaria sobre la cantidad de símbolos: se acerca más al presupuesto, pero su render no es monótono (agregar un símbolo puede sacar un `⋮`).
- `countTokens` inyectable; por defecto `approxTokens = ceil(caracteres / 3)`: medido, cl100k/o200k dan 3,3–3,7 caracteres por token en mapas de este repo y de express, así que sobreestima ~10–22% (un margen a propósito; un test lo verifica). Texto no ASCII (docs en CJK) necesita un tokenizer real. `js-tiktoken` es dependencia solo del CLI (`--tokenizer` y el conteo cl100k de las estadísticas); en core es devDependency para los tests.
- Archivos por importancia = orden de su primer símbolo elegido (no el PageRank de archivos): así crecer el presupuesto solo agrega archivos al final. Dentro del archivo, símbolos por línea.
- Un miembro elegido sin su contenedor lleva la cabecera del contenedor como contexto (con su costo). Si el contenedor sale después en la secuencia, entra gratis (ya tiene línea): por eso un "contexto" solo sobrevive si en el medio hay un candidato que no entró.
- Store: `rankScores(graph, { limit, offset, pathPrefix })` (prefijo = rango sobre `node_id` para símbolos y nodos `file:`; filtro grueso, el mapa aplica la regla exacta `dir` o `dir/…`) y `symbolsById(ids)` en lote.
- Medido: este repo y express ~40–100 ms; TypeScript 0,2 s global, 0,09 s con `--path`, 4,8 s personalizado (PageRank completo, como en la fase 6).
- Límites conocidos: la API pública de core (`indexRepo`, `openIndex`) no sube porque el CLI la usa vía `@codegraph/core` (sale externa, fase 4) y lo que domina son los tipos; miembros privados muy usados dentro de su clase se cuelan con × 0,5 (`private get id` del reader); alias en la misma sentencia (`res.type = res.contentType = …`) salen como dos líneas; en repos dominados por datos de test (TypeScript: `testdata/`) × 0,2 no alcanza para sacarlos del todo.
