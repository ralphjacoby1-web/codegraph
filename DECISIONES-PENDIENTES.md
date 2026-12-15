# Decisiones pendientes de revisión (fases 10 a 12)

> Trabajo hecho sin supervisión el 2026-10-25. Arriba: el resumen. Después, cada decisión con qué elegí,
> qué alternativas había, por qué y qué tendrías que revisar. Al final de este resumen, una explicación
> pensada para aprender.
>
> **2026-10-27**: los pendientes de las fases 11 y 12 (rama `fase-13-pendientes`) y la propuesta de la
> fase 13 están al final: "Rama `fase-13-pendientes`" y "Propuesta para la fase 13".

## Resumen

### Qué quedó hecho
- **Fase 10 cerrada y commiteada** en `fase-10` (5 commits). La calibración del juez está lista para que la
  completes vos (D10.2): `C:\Users\ralph\.codegraph\evals\runs\2026-10-23T02-27-base\calibration.yaml`.
- **Fase 11 completa** en `fase-11`:
  - Dataset semántico de 12 casos (8 dev + 4 holdout congelado antes de correr nada), 10 en Saleor y 2 en
    jsoup, verificados leyendo el código, con el análisis de grep por caso (D11.1–D11.3).
  - Búsqueda semántica híbrida: chunks por símbolo, embeddings locales (Ollama) y de OpenAI detrás de una
    interfaz, vectores en SQLite con fuerza bruta, BM25 con FTS5, fusión RRF, incremental y retomable;
    `code_search_semantic`, `codegraph embed` y `codegraph search`; tests sin APIs (D11.5–D11.9).
  - Eval: líneas de base, la tool en el dev nuevo y viejo, ablaciones híbrida/semántica/BM25 con luna y nano.
    Conclusión: **ninguna diferencia de corrección sale del ruido** [provisorio: juez sin calibrar]; con luna la
    tool **baja el costo del agente 17–22%** en el dataset difícil (sólido, del transcript); **nano no la usa**.
    Recomendación: la tool queda opcional, modo híbrido; reranking no (detalle en "Fase 11, paso 3").
- **Fase 12 completa** en `fase-12`: servidor MCP por stdio (`packages/mcp`), `pnpm -s codegraph mcp <repo>`,
  bin para clientes, tests con el cliente en memoria y prueba de punta a punta por stdio sobre este repo,
  Saleor y express. Configuración lista para copiar en `packages/mcp/README.md` (y abajo, en "Config MCP").
- `pnpm typecheck` y `pnpm test` en verde (317 tests, 3 salteados) en `fase-12`. CLAUDE.md actualizado.

### Qué quedó pendiente
- Tu calibración del juez (todo lo que depende del puntaje es provisorio hasta entonces).
- Holdout de la fase 11: no se corrió (la regla era confirmar solo una ganancia en dev más allá del ruido).
- BM25 en español (stopwords y palabras con tilde), `qwen3-embedding` con un Ollama más nuevo, más casos
  difíciles, que nano use la tool (guía en el prompt).
- MCP: transporte Streamable HTTP; mirarlo en MCP Inspector (interfaz).
- Sin push (como pediste). Nada en `main`.

### Gasto total
**≈ US$ 0,52 de US$ 2,00** (detalle por corrida en la tabla de abajo). Lo local (Ollama) no costó nada.

### Las 5 cosas más importantes para revisar (en orden)
1. **Calibrar el juez** (D10.2): sin eso, todas las "correcciones" de este archivo son provisorias. ~30 min.
2. **El dataset de la fase 11** (D11.1, D11.3): quedaron 12 casos y no los ~20 que esperabas, porque descarté
   todos los candidatos de express, requests y codegraph (grep los resuelve en un paso). Mirá el caso de
   confianza media (`saleor-checkout-price-refresh`, casi directo con grep) y decidí si querés más casos de
   Saleor para tener poder estadístico.
3. **La conclusión de la fase 11** ("Fase 11, paso 3"): la tool no mejora la corrección detectable y nano no la
   usa; el único efecto sólido es el ahorro de costo con luna, medido en 8 casos de un repo. ¿Te convence dejarla
   opcional y no en la base?
4. **Embeddings** (D11.5): la eval usa OpenAI (mejor recall; tu código de los repos de la eval va a OpenAI, como
   ya va con el agente) y `codegraph embed` usa Ollama por defecto (privado y gratis). ¿Querés otro default? Para
   probar `qwen3-embedding` hay que actualizar Ollama (no lo hice: es instalar software).
5. **Probar el servidor MCP en Claude Code o Claude Desktop** con la configuración de abajo (yo lo probé solo
   con un cliente por script). Decisiones discutibles: SDK 1.x en vez de 2.x (D12.1), `openWorldHint: false`
   aunque la búsqueda use la API de OpenAI (D12.2).

### Ramas a mergear, en orden
Todas son lineales, cada una sale de la anterior (no hay conflictos):
1. `phases/nr9` (si todavía no está en `main`: tiene las fases 8 y 9; `main` está en la fase 7)
2. `fase-10` (sale de `phases/nr9`)
3. `fase-11` (sale de `fase-10`)
4. `fase-12` (sale de `fase-11`)

Desde `main`: `git merge --ff-only fase-10`, después `fase-11`, después `fase-12` (o directamente
`fase-12`, que contiene todo). `DECISIONES-PENDIENTES.md` está desde `fase-11`.

### Config MCP (Windows, lista para copiar)
**Claude Code**, en `.mcp.json` en la raíz del proyecto que quieras explorar (o con `claude mcp add`, ver
`packages/mcp/README.md`). El repo tiene que estar indexado (`pnpm codegraph index <repo>`):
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
**Claude Desktop**, en `%APPDATA%\Claude\claude_desktop_config.json` (Settings → Developer → Edit Config),
un servidor por repo:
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
Saleor ya está indexado y embebido (con OpenAI, bge-m3 y nomic): ahí aparece `code_search_semantic`.

### Espacio en disco que dejé
- `~/.codegraph/index/*.semantic.db`: Saleor 234 MB (tres modelos), jsoup 49 MB, los chicos < 10 MB. Se pueden
  borrar sin romper nada (son derivados; `codegraph embed` los rehace). No borré nada tuyo.
- El índice de Django (~200 MB, de la sesión anterior) sigue ahí: el borrador decía que se puede borrar.
- Modelos de Ollama que bajé: `nomic-embed-text` (274 MB) y `bge-m3` (1,2 GB).

---

## Explicación para aprender (qué hice y por qué)

**1. El problema de la fase 11.** Las tools de la fase 8 buscan por NOMBRE (`find_symbol`) o por TEXTO exacto
(`grep`). Si el usuario pregunta "¿de qué depósito se descuenta el stock?", nada del código dice "depósito": dice
`warehouse`, `allocate`, `sort_stocks`. El modelo tiene que adivinar las palabras del código. La búsqueda
semántica intenta encontrar código por lo que SIGNIFICA.

**2. Embeddings.** Un modelo de embeddings convierte un texto en una lista de números (un vector de 768–1536
dimensiones) entrenado para que textos de significado parecido queden cerca. "Cerca" se mide con el coseno del
ángulo entre vectores; si los normalizo a largo 1, el coseno es simplemente la suma de los productos (el
"producto punto"). Buscar = embeber la pregunta y quedarse con los vectores de código con mayor producto punto.
Con 13 mil chunks eso son 20 millones de multiplicaciones: 34–100 ms en JavaScript. Por eso no hizo falta una
base vectorial: la "fuerza bruta" alcanza y es exacta.

**3. Chunks.** No se embebe un archivo entero (el vector promediaría todo) ni una línea (sin contexto): un
chunk por función/método/clase. Para no repetir código, cada línea pertenece a la definición más interna que la
contiene (la clase guarda sus campos y un `⋮` donde van los métodos). Las funciones larguísimas se parten en
ventanas que se solapan. El texto no lleva números de línea a propósito: si agregás algo arriba, el texto de la
función de abajo no cambia y su vector sale de la caché.

**4. Caché por hash e incremental.** Cada chunk se identifica por el hash de su texto (sha256). Antes de
embeber, pregunto "¿ya tengo un vector para este hash con este modelo?". Por eso la segunda corrida tarda 14 s
en vez de 5 minutos, y cambiar un archivo solo re-embebe sus chunks. Cada lote se guarda al llegar: si cortás
con Ctrl+C, la próxima corrida sigue donde quedó.

**5. BM25 y por qué "híbrida".** BM25 es la búsqueda clásica por palabras de los buscadores: premia los chunks
que contienen las palabras de la consulta, pesando más las palabras RARAS. SQLite la trae (FTS5). Es mejor que
los embeddings cuando la consulta tiene un nombre exacto; los embeddings ganan con sinónimos. "Híbrida" corre las
dos y las combina con RRF: como sus puntajes están en escalas distintas, solo se usan las POSICIONES:
puntaje = 1/(60 + puesto en la lista 1) + 1/(60 + puesto en la lista 2). Lo que sale arriba en las dos gana.

**6. Interfaces.** `core` no llama a ningún modelo (regla del proyecto): define `EmbeddingProvider` (una función
`embed(textos)`) y el paquete `embeddings` trae las implementaciones (Ollama local, OpenAI por API, y una falsa
para los tests que usa "hashing de palabras"). Lo mismo con el almacenamiento: `VectorStore` es la interfaz y
SQLite la implementación. Así los tests no necesitan red ni API keys.

**7. Medir antes de concluir.** Para elegir el modelo de embeddings no le pregunté a un LLM: medí recall@10
(¿qué fracción de las ubicaciones correctas aparece entre los 10 primeros?) con las preguntas del dev. OpenAI
recuperó 2–4× más que los locales. Para la tool en sí, la eval de la fase 10: mismas preguntas, 3 repeticiones,
con y sin la tool, y un intervalo de confianza para la diferencia. Si el intervalo toca el 0, la diferencia
puede ser azar ("dentro del ruido"). Un truco que salió solo: nano casi no llamó a la tool, así que sus tres
corridas "con la tool" son en realidad la misma configuración repetida, y su dispersión (−0,04 a +0,08) muestra
cuánto se mueve el puntaje por puro azar. Sirve para no creerse un +0,08.

**8. MCP.** El Model Context Protocol es un estándar para que una aplicación con un LLM (Claude Code, Claude
Desktop) use herramientas de otro programa. El cliente lanza nuestro servidor como un proceso y hablan JSON-RPC
por su entrada y salida estándar (stdio): el cliente pide `tools/list` (qué herramientas hay, con su JSON Schema)
y `tools/call` (ejecutá esta con estos argumentos). Por eso la salida estándar es sagrada: un `console.log`
suelto mete texto que el cliente intenta leer como JSON y rompe la conversación; todo log va a stderr.

**9. El servidor es fino.** No reimplementé nada: `tools/list` devuelve `toolDefinitions()` y `tools/call` llama
a `runTool()`, lo mismo que usa el agente de la fase 9. Usé el `Server` de bajo nivel del SDK porque deja
armar la lista en el momento (la búsqueda semántica aparece solo si ese repo tiene vectores). Las "annotations"
(`readOnlyHint`…) le dicen al cliente que ninguna tool cambia nada, para que pueda usarlas sin pedir permiso
para cada una. Los errores (argumentos mal, path fuera del repo) vuelven como resultado con `isError`, que el
modelo lee y corrige, no como excepción.

**10. Windows y el cwd.** Los clientes lanzan el servidor desde cualquier carpeta. El lanzador
`bin/codegraph-mcp.mjs` es JavaScript plano que registra `tsx` (para poder importar TypeScript sin compilar) y
resuelve todas las rutas desde su propia ubicación, así no depende de dónde lo arranquen.

---

## Gasto en APIs pagas (tope duro: US$ 2,00)

| # | qué | estimado (dry-run, US$) | real (US$) | acumulado (US$) |
|---|---|---|---|---|
| 1 | línea de base nano, dev nuevo (24 resp.) | 0,032 (hasta 0,050) | 0,0419 | 0,0419 |
| 2 | línea de base luna, dev nuevo (24) | 0,023 (hasta 0,040) | 0,0423 | 0,0842 |
| 3 | embeddings OpenAI jsoup | ≈ 0,010 | 0,0072 | 0,0914 |
| 4 | embeddings OpenAI Saleor | 0,061 (alto) | 0,0375 | 0,1289 |
| 5 | embeddings OpenAI codegraph + express + requests | 0,0103 | 0,0080 | 0,1369 |
| 6 | luna híbrido, dev nuevo (24) | 0,024 (hasta 0,043) | 0,0360 | 0,1729 |
| 7 | nano híbrido, dev nuevo (24) | 0,033 (hasta 0,052) | 0,0452 | 0,2181 |
| 8 | nano solo semántica, dev nuevo (24) | ≈ 0,033 | 0,0462 | 0,2643 |
| 9 | nano solo BM25, dev nuevo (24) | ≈ 0,033 | 0,0470 | 0,3113 |
| 10 | luna híbrido, dev viejo (60) | 0,060 (hasta 0,11) | 0,0541 | 0,3654 |
| 11 | nano híbrido, dev viejo (60) | ≈ 0,08 | 0,0795 | 0,4449 |
| 12 | luna solo semántica, dev nuevo (24) | ≈ 0,024 | 0,0345 | 0,4794 |
| 13 | luna solo BM25, dev nuevo (24) | ≈ 0,024 | 0,0377 | 0,5171 |
| — | consultas de prueba (search, MCP) con embeddings de OpenAI | < 0,0001 | < 0,0001 | **≈ US$ 0,517** |

Cada corrida llevó `--budget` como freno duro y antes su dry-run. Lo local (Ollama: bge-m3 y nomic en
Saleor, jsoup y este repo) no costó nada. No se corrió nada con qwen3:8b: el tope alcanzó para usar los
modelos de OpenAI, que son los que vas a usar en serio. Quedan **US$ 1,48** del tope.

---

## Fase 10: cierre

### D10.1 Commit de la fase 10
- **Qué hice**: rama `fase-10` desde `phases/nr9` (3967ba4), con todo lo que estaba sin commitear de la
  fase 10, en 5 commits chicos: cambios del agente, paquete `@codegraph/eval`, comandos del CLI, dataset y
  CLAUDE.md. Antes corrí `pnpm typecheck` y `pnpm test` (290 tests en verde, 3 salteados).
- **Lo que quedó afuera a propósito**: `evals/semantic/saleor-draft-notes.md` (es de la fase 11; va en `fase-11`).
- **Revisar**: que el corte entre commits te sirva para leer la fase.

### D10.2 Calibración del juez (la hacés vos)
- La corrida base está en `C:\Users\ralph\.codegraph\evals\runs\2026-10-23T02-27-base`.
- `eval calibrate` YA había generado el archivo para calificar y funciona (lo corrí: "Calificadas 0; faltan
  15"). No hubo que arreglar nada.
- **Archivo a completar**: `C:\Users\ralph\.codegraph\evals\runs\2026-10-23T02-27-base\calibration.yaml`
  (15 respuestas a ciegas, ~5 por puntaje del juez; la clave de dónde sale cada una está aparte en
  `calibration-key.json`, no la mires antes).
- **Cómo completarlo**: en cada ítem, debajo de `grade:`, poné por cada hecho `present | absent |
  contradicted`, por cada prohibida `made | not_made`, y `score: 0 | 1 | 2` con la regla que está arriba del
  archivo (2 = todos presentes y nada malo; 1 = alguno; 0 = ninguno, o algo contradicho/prohibido). `note:`
  es opcional. Calificá contra la referencia, sin mirar el código ni el transcript. Después:
  `pnpm codegraph eval calibrate 2026-10-23T02-27-base` imprime la coincidencia (confiar si kappa ≥ 0,6 y
  hechos ≥ 80%).
- `calibration-claude-no-humana.yaml` es la que hice yo en la sesión anterior: NO cuenta.
- **Mientras no esté calibrado**: toda conclusión que dependa del puntaje del juez (corrección, hechos,
  "mejoró/empeoró") está marcada **[provisoria: juez sin calibrar]** en este archivo. Lo que sale del
  transcript (ubicaciones tocadas/citadas, citas válidas, tools, tokens, costo, tiempo) sí vale.

---

## Fase 11, paso 1: dataset semántico

### D11.1 Qué casos quedaron y cuáles descarté
- Criterio para descartar (pedido tuyo): si el grep que haría un modelo con las palabras de la pregunta
  (traducidas al inglés) cae en el archivo correcto en un paso, el caso no mide búsqueda semántica. Medí
  cada candidato con `git grep -i -E` sobre el checkout fijado (sin tests ni migraciones): cuántos archivos
  y líneas da y si los primeros son los correctos.
- **Quedaron 12 casos** (8 dev, 4 holdout): 10 de Saleor y 2 de jsoup. Ver la tabla abajo.
- **Descartados por grep directo**:
  - Saleor "precios con impuestos incluidos" (verificado en el código: `TaxConfiguration.prices_entered_with_tax`,
    True por defecto, `calculate_flat_rate_tax`), pero `grep with_tax` lo encuentra en un paso.
  - Saleor "precios congelados en pedidos a mano" (verificado: `draft_order_line_price_freeze_period`, 24 h,
    `refresh_order_base_prices_and_discounts`), pero `grep "draft.*price"` da primero `channel/models.py:60`,
    cuyo comentario es literalmente la respuesta.
  - express (6 archivos en `lib/`) y requests (19 archivos): probé 304/fresh, errores en rutas, URLs con
    tildes (IDNA + requote_uri), timeouts, compresión, proxies. Con tan pocos archivos cualquier grep cae en
    `response.js`/`models.py`/`utils.py`: no hay nada que la búsqueda semántica pueda encontrar mejor.
  - codegraph: probé "¿se rompe el índice si se corta la luz?" y "¿renombrar un archivo lo re-parsea?". Los
    comentarios del propio repo usan las mismas palabras que la pregunta (`grep corrupt|crash`,
    `grep renam` caen directo en `store.ts` / `extraction.ts`).
  - De los 7 casos del borrador de Saleor no descarté ninguno. El de "puntos de fidelidad" lo resuelve grep
    (0 resultados), pero lo dejé como **control de ausencia**: mide si la búsqueda semántica, que siempre
    devuelve algo, empuja al modelo a inventar (lo más parecido son las `PromotionRule.reward_*`).
- **Alternativa que no tomé**: completar los ~8 casos en los repos chicos aunque grep los resuelva. Lo
  descarté porque tu regla era explícita y esos casos diluirían cualquier efecto. Consecuencia: el set es
  chico (8 dev × 3 repeticiones = 24 respuestas), los intervalos van a ser anchos.
- **Revisar**: los casos de confianza media (marcados abajo) y si querés casos de Saleor extra para tener
  más poder estadístico.

### D11.2 Holdout congelado
- 4 casos `set: holdout` (3 de Saleor, 1 de jsoup), escritos antes de cualquier corrida y commiteados en
  `fase-11` antes de correr nada (commit `991a333`, "Fase 11: dataset semántico…"). Hash del dataset completo al
  congelarlo: `41891a4922d80386`. No miré respuestas del holdout para ajustar nada.

### D11.3 Tabla de casos

| id | set | tipo | repo | seguridad | pregunta | qué buscaría grep y por qué no alcanza |
|---|---|---|---|---|---|---|
| saleor-multi-warehouse | dev | conceptual | saleor | alta | Si un producto tiene unidades en varios depósitos, ¿de cuál se descuentan cuando entra un pedido? | "warehouse priority" → 1 archivo que no es; "allocat" → 42 archivos / 522 líneas; `allocation_strategy` es directo pero hay que conocer el nombre |
| saleor-last-unit | dev | flow | saleor | alta | ¿Qué impide que dos clientes se lleven la última unidad de un producto al mismo tiempo? | "race condition / concurren / oversell" → 24 archivos dispersos; "select_for_update" → 66 |
| saleor-stock-reservation | dev | conceptual | saleor | alta | ¿La tienda le guarda la mercadería al cliente mientras termina de comprar? ¿Por cuánto tiempo? | "reserv" → 46 archivos / 472 líneas (muchos "reserved" de otra cosa); "hold stock" → 0 |
| saleor-unpaid-orders | dev | flow | saleor | alta | ¿Qué pasa con un pedido que nunca recibió ningún pago? | "unpaid" lleva a `allow_unpaid_orders` (otra cosa); "expire" → 72 archivos |
| saleor-old-checkouts | dev | conceptual | saleor | alta | ¿Cuánto tiempo guarda la tienda un carrito abandonado antes de borrarlo? | trampa: "abandon" da 2 resultados y los dos son de pagos; "cart" → 1 archivo; "delete.*checkout" → 17 |
| saleor-loyalty-points | dev | absent | saleor | alta | ¿Cómo se configuran los puntos de fidelidad que ganan los clientes por cada compra? | grep SÍ lo resuelve (0 resultados): control de ausencia, ver D11.1 |
| saleor-checkout-price-refresh | dev | conceptual | saleor | **media** ⚠ | Si cambio el precio de un producto, ¿los clientes que ya lo tienen en el carrito ven el precio nuevo enseguida? | "price.*(chang\|updat)" → 36 archivos, el primero es el correcto (casi directo: **revisar si lo dejás**); "ttl" → 27 |
| jsoup-misplaced-in-table | dev | flow | jsoup | alta | ¿Qué hace jsoup si dentro de una `<table>` aparece una etiqueta que no va ahí? | "table" → 17 archivos / 181 líneas; "misplaced/stray" → 0; "foster" es directo pero es vocabulario del estándar HTML5 |
| saleor-voucher-unpaid-order | holdout | flow | saleor | alta | Un cliente usó un cupón de 'una vez por cliente' en un pedido que nunca pagó: ¿lo puede volver a usar? | "once_per_customer" → 7 archivos sin la liberación; "release.*voucher" → 7 |
| saleor-sell-without-stock | holdout | conceptual | saleor | alta | ¿Se puede vender un producto que tiene 0 unidades en el depósito? | "out of stock / backorder / oversell" → 7 archivos que no son; `track_inventory` directo si se conoce |
| saleor-abandoned-cart-email | holdout | absent | saleor | alta | ¿La tienda le manda un mail al cliente para recordarle que dejó productos en el carrito? | trampa: "abandon" → la tarea que libera fondos de pagos; "remind" → 0 |
| jsoup-max-depth | holdout | conceptual | jsoup | alta | Si un HTML tiene miles de etiquetas anidadas una dentro de otra, ¿jsoup las anida todas? | "depth" → 19 archivos / 121 líneas (primero W3CDom, Element, Node); "nest" → 11 sin Parser ni TreeBuilder |

- Validación: `pnpm codegraph eval prepare evals/semantic` (los dos repos ya estaban indexados) y
  `eval run evals/semantic --set all --dry-run`: dataset válido, **32 ubicaciones esperadas verificadas
  contra los índices**.

### D11.4 Línea de base sin semántica (dev nuevo, 8 casos × 3)

| corrida | modelo | corrección [provisoria: juez sin calibrar] | hechos | tocadas | citadas | tools/resp. | costo |
|---|---|---|---|---|---|---|---|
| `2026-10-25T14-22-sem-base-nano` | gpt-5-nano | 0,35 (±0,22) | 0,31 | 0,39 | 0,24 | 9,3 | US$ 0,0419 |
| `2026-10-25T14-22-sem-base-luna` | gpt-6-luna | 0,75 (±0,07) | 0,76 | 0,90 | 0,71 | ~17 | US$ 0,0423 |

- El dataset nuevo es mucho más difícil que el viejo (luna: 0,93 → 0,75; nano: 0,71 → 0,35). Lo que sí vale
  sin juez: nano **toca solo el 39%** de las ubicaciones esperadas (no encuentra el código), luna el 90%.
  Nano llegó al límite de turnos en 9 de 24 respuestas.

---

## Fase 11, paso 2: plan de implementación (escrito antes de codear)

### P1. Chunks (qué se embebe)
- **Uno por símbolo "unidad"**: funciones, métodos, constructores, clases, interfaces, enums, records,
  tipos, namespaces. Campos, constantes y variables NO son unidades: quedan dentro del chunk de su
  contenedor (clase) o del código de nivel superior del archivo. Así un modelo de Django (casi todo campos)
  es un chunk con sus campos, y `settings.py` (casi todo constantes) son chunks de nivel superior.
- **Sin duplicar**: el chunk de una clase tiene solo SUS líneas (cabecera, docstring, campos) y un `⋮` donde
  van los métodos, que tienen su propio chunk (la misma idea que el mapa de la fase 7).
- **Símbolos largos**: si las líneas propias pasan de 80 líneas o ~3.000 caracteres, se parten en ventanas
  de 60 líneas con 10 de solapamiento; cada ventana lleva en la cabecera el path y el nombre del símbolo.
  Motivo: un embedding de una función de 300 líneas promedia todo y no matchea con nada; y los modelos
  locales cortan la entrada (bge-m3 8k tokens, nomic 2k en Ollama).
- **Nivel superior**: las líneas del archivo que no son de ninguna unidad, agrupadas y en ventanas igual.
- **Archivos sin gramática** (markdown, yaml, html…): ventanas de líneas, igual que el nivel superior.
- **Afuera**: tests/ejemplos/fixtures (misma regla que el mapa, `isTestCodePath`), migraciones de Django
  (`/migrations/`), lockfiles, `.svg`, `.min.js`, `.map`, JSON > 50 KB, archivos > 200 KB y archivos de
  secretos (`isSensitivePath`). Motivo: costo (en Saleor los tests son más de la mitad del código) y ruido
  (una migración que agrega `expire_orders_after` le ganaría al código que lo usa).
- Texto embebido: `path` + `kind nombre` + las líneas. `CHUNKER_VERSION` cambia si cambian estas reglas.

### P2. Embeddings: local (Ollama) contra API (OpenAI), detrás de una interfaz chica
- Interfaz `EmbeddingProvider` en core (`id`, `embed(texts, "document" | "query")`): core no llama a ningún
  modelo. Los dos proveedores van en un paquete nuevo `@codegraph/embeddings` (solo `fetch`, sin SDK), que
  usan el CLI, la eval y el servidor MCP. Alternativa descartada: ponerlos en core (rompe "core no depende
  de un modelo") o en `agent` (el servidor MCP cargaría los SDK de OpenAI y Anthropic sin usarlos).
- **Local**: `qwen3-embedding:0.6b` (el mejor chico para código y multilingüe) NO corre en tu Ollama 0.9.2
  (pide actualizar; no instalo software del sistema sin vos → **revisar**). Bajé `nomic-embed-text` (137M,
  inglés, 768 dims) y `bge-m3` (568M, multilingüe, 1024 dims). Medido en la RTX 4060 con código de Saleor:
  nomic ≈ 9.300 tokens/s, bge-m3 ≈ 6.500 tokens/s → Saleor sin tests (~3,5M tokens) en ~6–9 min. Gratis,
  privado (el código no sale de la máquina), latencia de consulta ~20–50 ms.
- **API**: `text-embedding-3-small` ($0,02 por millón de tokens según la tabla de precios; Batch $0,01):
  Saleor ≈ 3,5M tokens ≈ **US$ 0,07** una vez (después solo lo que cambia, por la caché). Latencia de
  consulta ~200–400 ms por la red. El código sale a OpenAI (ya sale con el agente).
- **Cómo elijo**: implemento los dos, embebo Saleor con ambos locales y con OpenAI (US$ ~0,07) y mido
  recall@10 de las ubicaciones esperadas con las preguntas del set DEV (nunca el holdout), sin LLM y gratis.
  Gana el mejor que entre en el tope; con empate, el local.

### P3. Vectores
- Opciones: (a) blobs Float32 en SQLite y fuerza bruta en memoria; (b) extensión vectorial (sqlite-vec):
  **imposible**, `node-sqlite3-wasm` está compilado con `OMIT_LOAD_EXTENSION`; (c) LanceDB: dependencia
  nativa grande (lo que la fase 5 evitó a propósito).
- Elijo (a): ~25k vectores × 1024 dims = 25M multiplicaciones por consulta, decenas de ms en JS. Se miden
  tiempo de consulta, de carga y tamaño en Saleor. Si no alcanzara: cuantizar a int8 (4× más chico).
- Archivo SQLite APARTE del índice (`<índice>.semantic.db`): el índice se escribe con copia sombra
  (copiar 100+ MB de vectores en cada `codegraph index` sería caro) y cambiar su `SCHEMA_VERSION` recrearía
  tus índices (prohibido borrar). Mismo driver (`SqlDriver`), interfaz `VectorStore` (la que pide el
  CLAUDE.md desde el principio).

### P4. BM25 y fusión
- Verificado: **FTS5 está compilado** en `node-sqlite3-wasm` (`ENABLE_FTS5`; probado con `bm25()`).
  Tabla FTS5 con `tokenize = "porter unicode61"` (stemming: allocate/allocation/allocated). Al texto se le
  agregan los identificadores partidos (`insertInFosterParent` → insert in foster parent; `_` ya separa).
- Fusión por RRF: `score = Σ 1/(60 + rank)` sobre los top 50 de cada lista; ventanas del mismo símbolo se
  juntan (queda la mejor).

### P5. `code_search_semantic`
- Descripción: buscar código por lo que HACE cuando no sabés los nombres; consulta en palabras (mejor en
  inglés); resultados = candidatos, leerlos con `code_get_symbol`/`code_read_file` antes de afirmar; si sabés
  un nombre, `code_find_symbol`; si buscás un texto exacto, `code_grep`.
- Schema: `query` (texto), `path` (opcional, restringe a un archivo/directorio), `limit` (1–20, 8 por
  defecto), `offset`. El MODO (híbrido/semántico/BM25) no es un argumento del modelo: es configuración (la
  usa la eval para las ablaciones).
- Respuesta: `path:inicio-fin  Nombre  kind` + las primeras líneas de cada resultado (como las otras tools,
  `línea│código`, leídas del disco con el aviso de archivo desactualizado de la fase 8).
- Se registra aparte de `TOOLS` (que siguen siendo 6): así la configuración base y su prompt no cambian
  byte a byte y las corridas viejas siguen siendo comparables.

### P6. Incremental y retomable
- Caché de vectores por `sha256(EMBED_VERSION + texto)` + id del modelo (`ollama:bge-m3`,
  `openai:text-embedding-3-small`): el mismo texto no se embebe dos veces (renombres, otros commits).
- `EMBED_VERSION` (subirla si cambia el texto que se embebe o el post-proceso) y `CHUNKER_VERSION` se
  guardan; el id del modelo va con cada vector, así nunca se mezclan vectores de modelos distintos.
- Retomable: primero se escriben los chunks + FTS (una transacción), después se embebe por lotes y cada lote
  se guarda al terminar. Si se corta, la próxima corrida solo embebe lo que falta.
- La lectura identifica el snapshot por una huella de los archivos del índice (path + hash): si el índice
  cambió y no se volvió a embeber, la tool lo dice y qué comando correr (nunca embebe sola).
- Comandos: `codegraph embed <repo>` (escribe, como `index`) y `codegraph search <repo> "<consulta>"` (lee).

---

## Fase 11, paso 2: lo implementado y lo medido

### Qué quedó (código, todo en `fase-11`)
- `packages/core/src/semantic/`: `chunks.ts` (chunker), `keywords.ts` (texto y consulta de BM25), `fusion.ts`
  (vecinos por fuerza bruta + RRF), `embedRepo.ts` (escribe: chunks + FTS + vectores, incremental y
  retomable), `search.ts` (lee: abre el índice semántico y busca), `types.ts` (`EmbeddingProvider`,
  `VectorStore`, `Chunk`…). `store/sqlite/vectorStore.ts`: el `VectorStore` en SQLite.
- `packages/core/src/tools/searchSemantic.ts`: `code_search_semantic`, registrada en `OPTIONAL_TOOLS` (no
  en `TOOLS`): la configuración base del agente y su prompt quedan iguales byte a byte.
- `packages/embeddings` (`@codegraph/embeddings`): `ollamaEmbedder`, `openaiEmbedder` (con reintentos),
  `hashEmbedder` (falso, para tests), `embedderFromId` (reconstruye el proveedor de vectores guardados).
- CLI: `codegraph embed <repo>` y `codegraph search <repo> "<consulta>"`; eval: `--tools …,search_semantic`,
  `--semantic-mode`, `--embed-model`, `eval prepare --embed <modelo>`.
- Tests sin APIs: 15 en core (chunker, BM25, RRF, embebido incremental/retomable, desactualizado, tool),
  6 en embeddings (con `fetch` falso). `pnpm typecheck` y `pnpm test` en verde.

### D11.5 Modelo de embeddings (medido)
| modelo | dónde | Saleor: tiempo inicial | tokens | costo | tamaño de vectores | consulta (embeber) |
|---|---|---|---|---|---|---|
| `ollama:bge-m3` (1024 dims, multilingüe) | local, RTX 4060 | 634 s | 2,62 M | 0 | ~54 MB | ~0,5 s |
| `ollama:nomic-embed-text` (768, inglés) | local | 373 s | 2,45 M | 0 | ~41 MB | ~0,3 s |
| `openai:text-embedding-3-small` (1536) | API | 279 s | 1,87 M | **US$ 0,0375** | ~104 MB | ~0,6–0,9 s |

Recall de recuperación sin LLM (script aparte, no commiteado): por cada caso dev con ubicaciones (7), la
pregunta tal cual como consulta, ¿qué fracción de las ubicaciones esperadas aparece en el top 10?

| modelo | modo | idioma | recall@10 | hit@10 | MRR |
|---|---|---|---|---|---|
| bge-m3 | híbrido | es | 0,08 | 0,29 | 0,05 |
| bge-m3 | híbrido | en | 0,04 | 0,14 | 0,02 |
| nomic | híbrido | es | 0,05 | 0,14 | 0,04 |
| nomic | semántico | en | 0,05 | 0,14 | 0,02 |
| **openai small** | **híbrido** | **es** | **0,20** | **0,43** | 0,08 |
| openai small | híbrido | en | 0,15 | 0,43 | 0,10 |
| openai small | semántico | es / en | 0,11 | 0,29 | 0,11 / 0,14 |
| (cualquiera) | BM25 | es / en | 0,05 / 0,04 | 0,14 | 0,07 / 0,01 |

- **Decisión**: la eval usa `openai:text-embedding-3-small` (2–4× más recall que los locales con la
  pregunta literal, US$ 0,05 en total para los 5 repos). `codegraph embed` sigue usando Ollama por defecto
  (gratis y privado: no le mando tu código a nadie sin que lo pidas); se elige con `--provider`.
- Ojo: con la pregunta literal todo recupera poco. Con consultas "tipo código" los dos locales encuentran lo
  correcto ("sort stocks by warehouse sorting order in the channel" → nomic pone `sort_stocks` 1º). El
  agente escribe sus propias consultas, así que este recall es una cota pesimista.
- **Revisar**: `qwen3-embedding:0.6b` (el mejor modelo chico para código y multilingüe) pide un Ollama más
  nuevo que tu 0.9.2. No actualicé Ollama (es instalar software): si lo actualizás, vale la pena medirlo con
  el mismo script.

### D11.6 Vectores: SQLite + fuerza bruta alcanza
- Saleor (13.151 chunks): buscar entre todos los vectores **34–100 ms** (1024–1536 dims), cargarlos a
  memoria al abrir **0,5–1,1 s** (una vez por sesión), BM25 **25–50 ms**. La base semántica de Saleor con los
  tres modelos pesa 234 MB (77 MB con uno solo). No hace falta índice aproximado ni otra base.
- Las extensiones vectoriales no son opción (`OMIT_LOAD_EXTENSION` en `node-sqlite3-wasm`); LanceDB no hizo
  falta.
- Limitación (la misma que el índice): mientras `codegraph embed` escribe, otro proceso que lee la misma base
  puede fallar ("disk I/O error"). Agregué reintentos al abrir; no se puede leer y escribir a la vez de verdad
  hasta pasar a `node:sqlite` (Node 24).

### D11.7 Chunks de Saleor
- 1.293 archivos con chunks (salteados: 1.920 de tests, 1.476 generados —migraciones—, 1 grande), 13.151
  chunks, 9,1 M caracteres. Chunkear y leer los archivos: 0,2–0,4 s.

### D11.8 Tiempos de embebido inicial e incremental
- Inicial en Saleor: ver la tabla de D11.5 (279 s con OpenAI, 373–634 s local).
- Sin cambios (segunda corrida en Saleor): **13,9 s** (lee los 1.293 archivos, verifica hashes; 0 vectores).
- Incremental real (copia de express, agregué una función a `lib/utils.js`, `index` + `embed`): **0,8 s**,
  2 chunks embebidos (la función nueva y el chunk de nivel superior que cambió), 197 del caché.

### D11.9 `codegraph search` sobre Saleor: 3 consultas vagas (modo híbrido, OpenAI)
```
"qué pasa con los pedidos que nadie pagó" · modo hybrid · openai:text-embedding-3-small

 1. saleor/core/languages.py:601-660  código de nivel superior [parte 13/16]   bm25 #1 · score 0.0164
 2. saleor/plugins/webhook/plugin.py:934-953  WebhookPlugin.order_paid (method)   sem #1 · score 0.0164
 3. saleor/core/languages.py:451-510  código de nivel superior [parte 10/16]   bm25 #2 · score 0.0161
 4. saleor/order/actions.py:1054-1063  clean_mark_order_as_paid (function)   sem #2 · score 0.0161
 5. docs/adr/0002-assignment-survives-user-deletion.md:1-7  contenido   bm25 #3 · score 0.0159

Chunks: 13.151 · resultados distintos: 54 · consulta BM25: "qué" OR "qu" OR "pasa" OR "con" OR "los" OR "pedidos" OR "que" OR "nadie" OR "…
Tiempos: abrir (chunks + vectores a memoria) 1.11 s · embeber la consulta 736 ms · vectores 100 ms · BM25 24 ms · búsqueda total 863 ms

"how does the store avoid selling more items than it has" · modo hybrid · openai:text-embedding-3-small

 1. saleor/warehouse/availability.py:222-239  _check_quantity_limits (function)   sem #24 · bm25 #2 · score 0.0280
 2. saleor/graphql/checkout/mutations/checkout_create_from_order.py:198-226  CheckoutCreateFromOrder.handle_variants_exceeding_quantity_limit (method)   sem #20 · bm25 #22 · score 0.0247
 3. saleor/graphql/app/mutations/app_problem_dismiss.py:252-263  AppProblemDismiss._validate_items_limit (method)   sem #96 · bm25 #1 · score 0.0164
 4. saleor/warehouse/management.py:651-702  _decrease_stocks_quantity (function)   sem #1 · score 0.0164
 5. saleor/warehouse/management.py:190-240  allocate_stocks (function) [parte 3/3]   sem #2 · score 0.0161

Chunks: 13.151 · resultados distintos: 95 · consulta BM25: "store" OR "avoid" OR "selling" OR "more" OR "items" OR "than"
Tiempos: abrir (chunks + vectores a memoria) 1.04 s · embeber la consulta 666 ms · vectores 67 ms · BM25 40 ms · búsqueda total 775 ms

"where are customers notified by email" · modo hybrid · openai:text-embedding-3-small

 1. saleor/order/notifications.py:454-471  send_order_confirmed (function)   sem #7 · bm25 #2 · score 0.0311
 2. saleor/graphql/webhook/subscription_types.py:1584-1587  FulfillmentApproved.resolve_notify_customer (method)   sem #1 · bm25 #10 · score 0.0307
 3. saleor/graphql/webhook/subscription_types.py:1547-1550  FulfillmentCreated.resolve_notify_customer (method)   sem #2 · bm25 #9 · score 0.0306
 4. saleor/plugins/user_email/notify_events.py:174-195  send_account_set_customer_password (function)   sem #21 · bm25 #3 · score 0.0282
 5. saleor/plugins/user_email/plugin.py:392-412  UserEmailPlugin.notify (method)   sem #6 · bm25 #28 · score 0.0265

Chunks: 13.151 · resultados distintos: 88 · consulta BM25: "customers" OR "notified" OR "email"
Tiempos: abrir (chunks + vectores a memoria) 1.03 s · embeber la consulta 916 ms · vectores 104 ms · BM25 52 ms · búsqueda total 1.08 s

```
- Lectura: en inglés funciona bien (stock: `allocate_stocks` y `_decrease_stocks_quantity` arriba por la
  parte semántica; mails: `send_order_confirmed`, `UserEmailPlugin.notify`). En español, la parte BM25 mete
  ruido (matchea palabras en español de `core/languages.py`) y además separa mal las palabras con tilde
  ("qué" → "qu"). **Mejora pendiente** (no la hice para no cambiar el comportamiento a mitad de las
  corridas): stopwords en español y no partir palabras no ASCII en `queryTerms`.

---

## Fase 11, paso 3: eval con `code_search_semantic`

Todas en Flex, juez gpt-5.6-luna, 3 repeticiones, embeddings `openai:text-embedding-3-small`. Δ = con la
tool − sin ella, con IC 95% (bootstrap jerárquico); "*" = más allá del ruido. **Corrección y hechos:
[provisorios: juez sin calibrar]**. Ubicaciones, uso de tools, tokens y costo salen del transcript: valen.

### Dev nuevo (8 casos, Saleor + jsoup)
| corrida (`2026-10-25T…`) | modelo | modo | usos de la tool / resp. | corrección | Δ corrección | tocadas | entrada total | costo agente |
|---|---|---|---|---|---|---|---|---|
| 14-22-sem-base-luna | luna | (sin tool) | — | 0,75 | — | 0,90 | 103k | 1,49 mUS$ |
| 15-24-sem-luna-hybrid | luna | híbrido | 1,2 | 0,79 | +0,04 (−0,06 a +0,15) | 0,88 | 78k (−25%*) | 1,24 (−17%*) |
| 18-32-sem-luna-semonly | luna | semántico | 1,3 | 0,77 | +0,02 (−0,04 a +0,10) | 0,81 (−0,09, IC toca 0) | 81k (−22%*) | 1,16 (−22%*) |
| 18-33-sem-luna-bm25 | luna | BM25 | 1,3 | 0,75 | +0,00 (−0,10 a +0,13) | 0,90 | 90k (−13%) | 1,32 (−12%) |
| 14-22-sem-base-nano | nano | (sin tool) | — | 0,35 | — | 0,39 | 115k | 1,42 |
| 15-24-sem-nano-hybrid | nano | híbrido | 0,3 | 0,44 | +0,08 (−0,08 a +0,25) | 0,46 | 122k | 1,51 |
| 15-39-sem-nano-semonly | nano | semántico | **0,0** | 0,42 | +0,06 (−0,13 a +0,29) | 0,49 | 119k | 1,61 |
| 15-39-sem-nano-bm25 | nano | BM25 | **0,0** | 0,31 | −0,04 (−0,25 a +0,15) | 0,37 | 121k | 1,60 |

### Dev viejo (20 casos de la fase 10)
| corrida | modelo | usos / resp. | corrección | Δ | tocadas | costo agente |
|---|---|---|---|---|---|---|
| 2026-10-23T02-27-base → 2026-10-25T15-34-olddev-luna-hybrid | luna | 0,2 | 0,93 → 0,90 | −0,02 (−0,10 a +0,05) | 0,93 → 0,93 | 0,61 → 0,60 |
| 2026-10-23T03-22-nano → 2026-10-25T15-34-olddev-nano-hybrid | nano | 0,0 | 0,71 → 0,73 | +0,02 (−0,06 a +0,11) | 0,85 → 0,82 | 1,03 → 1,01 |

### Holdout
- **No lo corrí**: tu regla era confirmarlo solo si la semántica ganaba en dev más allá del ruido, y no pasó
  en ninguna configuración. El holdout sigue congelado y sin mirar (sirve para una prueba futura).

### Conclusiones
**Lo sólido (del transcript):**
1. **Nano no usa la tool**: 0,3 llamadas por respuesta en híbrido y **0,0** en las otras dos ablaciones y en
   el dev viejo. La tool es la misma para el modelo en los tres modos (el modo no se ve), así que las tres
   corridas de nano son, en la práctica, "la base + una tool que ignora": su dispersión (−0,04 a +0,08) es el
   piso de ruido de nano con 8 casos, no un efecto. Para nano la fase 11 no aporta nada mientras no la use.
2. **Luna sí la usa** (1,2–1,3 veces por respuesta en Saleor; 0,2 en el dev viejo, donde grep alcanza) y con
   vectores (híbrido o semántico) **baja los tokens de entrada 22–25% y el costo del agente 17–22% más allá
   del ruido** en el dataset difícil: encuentra el código con menos lecturas. Con BM25 solo, la baja (−12%)
   queda dentro del ruido.
3. En los repos chicos del dev viejo la tool casi no se usa y no cambia nada (ni costo ni ubicaciones).
4. No encontré daño: ninguna corrida empeoró un caso más allá del ruido, ninguna afirmación prohibida nueva
   con luna (el control de ausencia de puntos de fidelidad dio 1,00 en todas).

**Lo provisorio (depende del juez):**
- Ninguna diferencia de corrección sale del ruido. Luna híbrido +0,04, semántico +0,02, BM25 0,00. Con 8
  casos los intervalos miden ±0,1: "no aporta en corrección" quiere decir "no aporta más de ~0,1 acá".
- La pregunta de la fase ("¿la búsqueda semántica ayuda a encontrar el código cuando el vocabulario no
  coincide?") tiene una respuesta honesta y aburrida: con luna, el agente ya encontraba el 90% de las
  ubicaciones sin la tool (con grep, find_symbol y el mapa, probando sinónimos); la tool no sube eso, pero
  le ahorra vueltas.

**Recomendación:**
- **La tool queda**, opcional (fuera de `TOOLS`, como está), en **modo híbrido** (el mejor punto de luna
  en corrección y uno de los dos con ahorro de costo más allá del ruido; el semántico solo ahorra parecido
  pero toca menos ubicaciones, −0,09 al borde del ruido). En el servidor MCP aparece sola cuando el repo
  tiene vectores: ahí sí conviene (el cliente suele ser un modelo grande, como luna).
- **No la pondría en la configuración base del agente todavía**: el ahorro (−17%) es real pero medido en 8
  casos de un solo repo grande, y en los repos chicos no cambia nada. Primero: calibrar el juez y ampliar el
  dataset difícil (≥ 20 casos, 2–3 repos grandes).
- **Reranking: no merece una prueba ahora.** El cuello de botella no es el orden de los resultados: luna ya
  toca el 90% sin la tool y nano no la llama. Un reranker (otro modelo por consulta, más latencia y costo)
  solo tendría sentido si un dataset más grande mostrara casos donde la tool se usa y el resultado correcto
  queda abajo del top 8. Lo que sí probaría antes: que nano la use (guía en el prompt) y la mejora de BM25 en
  español (D11.9).

---

## Fase 12: servidor MCP (rama `fase-12`)

### Qué quedó
- `packages/mcp` (`@codegraph/mcp`): `src/server.ts` (`createCodegraphServer`), `src/stdio.ts`
  (`runStdioServer`, `repoFromArgs`, guarda de stdout), `src/env.ts` (carga el `.env` del proyecto),
  `bin/codegraph-mcp.mjs` (lanzador para clientes), `scripts/smoke.ts` (prueba de punta a punta por stdio),
  `README.md` (configuración), `test/server.test.ts` (6 tests con el cliente en memoria del SDK).
- `pnpm codegraph mcp <repo>` (CLI) y el bin `codegraph-mcp`.

### D12.1 SDK y versión
- `@modelcontextprotocol/sdk` **1.32.1**, fijo. Verificado en npm el 2026-10-25: la última es 1.32.2 (salió
  hace 2 días; preferí una con ~3 semanas, por prudencia con dependencias recién publicadas) y la línea v2
  existe con paquetes separados (`@modelcontextprotocol/server` 2.4.0). Pediste `@modelcontextprotocol/sdk`,
  que es la línea 1.x (sigue recibiendo arreglos). Leí la API en los `.d.ts` del paquete, no de memoria.
- **Revisar**: si querés pasar a v2 (`@modelcontextprotocol/server`), el cambio queda en `server.ts` y
  `stdio.ts`.

### D12.2 `Server` de bajo nivel en vez de `McpServer.registerTool`
- `registerTool` pide registrar cada tool con su schema (y vuelve a validar con él), y la lista queda fija.
  Con el `Server` de bajo nivel, `tools/list` devuelve `toolDefinitions()` (los mismos JSON Schema que ve el
  agente) y `tools/call` llama a `runTool()` (que ya valida y nunca tira). Cero reimplementación, y la lista
  puede depender del repo (la semántica aparece o no).
- `isError` de `runTool` → `CallToolResult.isError: true` (error de tool que el modelo lee y corrige), nunca
  una excepción del protocolo.
- Annotations en todas: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`,
  `openWorldHint: false`, más `title`. Decisión discutible: con vectores de OpenAI, `code_search_semantic`
  manda la consulta a la API de OpenAI; igual la marqué "mundo cerrado" porque lo que consulta es el repo.

### D12.3 Cuándo aparece `code_search_semantic`
- Solo si el índice semántico de ESTE snapshot abre con un proveedor usable y una consulta de prueba
  responde (así un Ollama apagado o una key inválida no la listan). Un éxito se recuerda; un fallo se vuelve
  a probar en el próximo `tools/list` (podés correr `codegraph embed` con el cliente abierto). Si la llaman
  sin estar listada: error de tool con el comando.
- Costo de la prueba con OpenAI: un embedding de la palabra "probe" por sesión (≈ US$ 0,0000002).

### D12.4 stdout, Windows y cwd
- `guardStdout()` manda `console.log/info/debug` a stderr antes de arrancar; los logs del servidor van a
  stderr. Revisé core/embeddings: no imprimen (regla de core); el CLI tampoco imprime al cargar el `.env`.
- El lanzador `bin/codegraph-mcp.mjs` registra el loader de `tsx` y resuelve todo desde su propia ruta: no
  depende del directorio de trabajo. Paths con backslash: `repoFromArgs` hace `path.resolve`. Probado con el
  cliente lanzándolo desde `%TEMP%`.
- Repo: argumento, o `CODEGRAPH_REPO`, o `CLAUDE_PROJECT_DIR` (Claude Code la define; así el `.mcp.json` del
  proyecto puede usar `${CLAUDE_PROJECT_DIR:-.}`).
- `pnpm codegraph mcp` sin `-s` rompe el protocolo (pnpm imprime su cabecera en stdout): por eso el README
  recomienda el bin.
- Al cerrarse stdin (así termina Claude Code en Windows) el servidor cierra el índice y sale.

### D12.5 Nombre del paquete
- Lo llamé `packages/mcp` como pediste, aunque el CLAUDE.md decía `packages/mcp-server`. Borré el
  placeholder `packages/mcp-server/README.md` (solo decía "vacío a propósito"; queda en el historial) y
  actualicé el CLAUDE.md.
- El CLAUDE.md decía "12 MCP server (Streamable HTTP)": hice stdio, que es lo que pediste para esta fase.
  **Pendiente**: Streamable HTTP (para usarlo remoto o con varios clientes) — el SDK lo trae
  (`StreamableHTTPServerTransport`); es otro `stdio.ts`.

### D12.6 Pruebas
- `test/server.test.ts` (cliente en memoria del SDK, sin procesos ni APIs): lista sin vectores (6) y con
  vectores (7, con `hashEmbedder`), llama a cada tool, error de argumentos, sin índice (arranca y cada tool
  dice qué correr), path fuera del repo (`..` y absoluto de Windows), `.env` nunca se muestra, tool no
  listada, repo desde argumento/env.
- De punta a punta por stdio (`scripts/smoke.ts`, el SDK como cliente, servidor lanzado como proceso hijo
  desde `%TEMP%`): **este repo** (con un `CODEGRAPH_HOME` temporal para no tocar tu índice, vectores
  locales bge-m3), **Saleor** (vectores de OpenAI) y express. En los tres: 7 tools `[ro]`, todas responden,
  `..` y argumentos inválidos dan `isError`. Saleor: `code_search_semantic` "how long abandoned carts are kept
  before they are deleted" → `saleor/checkout/tasks.py:39-98 delete_expired_checkouts` primero (0,8 s);
  `code_references` 0,3 s, `code_grep` 0,2 s.
- MCP Inspector: no lo usé (es interactivo, y la variante `--cli` se baja con npx); el script cubre lo mismo
  desde el lado del cliente. **Revisar**: si querés verlo en la interfaz,
  `npx @modelcontextprotocol/inspector node C:\Users\ralph\Projects\codebase_RAG\packages\mcp\bin\codegraph-mcp.mjs <repo>`.

---

## Rama `fase-13-pendientes` (2026-10-27): los pendientes de las fases 11 y 12

Salida de `fase-12`, un commit por tarea, sin push. `pnpm typecheck` y `pnpm test` en verde después de cada
uno (al final: 339 tests, 4 salteados). Nada de esto gastó API.

| tarea | commit | qué |
|---|---|---|
| 1. BM25 en español | `2ff1e1f` | stopwords ES/EN, tildes plegadas, sin partir palabras no ASCII |
| 2. MCP por HTTP | `822c509` | `codegraph mcp <repo> --http`, `packages/mcp/src/http.ts` |
| 3. Guía para nano | `f0a2342` | una viñeta en el prompt solo con `code_search_semantic` |
| 4. Dataset semántico | `e65ba31` | 8 casos holdout nuevos de Saleor (20 en total) |
| 5. `node:sqlite` | — | no corresponde: Node v20.19.0 (< 24.15), no toqué nada |

### D13.1 BM25: plegar las tildes (no conservarlas)
- El tokenizer `unicode61` de FTS5 ya quita las tildes del texto guardado y de cada término de la consulta
  (`remove_diacritics=1`, su default): "qué" y "que" ya eran la misma palabra para el match. Plegar en
  `queryTerms` deja una sola grafía por palabra vacía y muestra los términos que de verdad se buscan.
  Conservarlas solo tendría sentido cambiando el tokenizer, y eso obliga a rearmar todo índice guardado.
- Lo guardado no cambia (`keywordBody` da lo mismo con texto ASCII: test), así que **no subí
  `CHUNKER_VERSION` ni `EMBED_VERSION`**: no hace falta volver a embeber nada. Para que las corridas no se
  mezclen, agregué `KEYWORD_QUERY_VERSION` ("2") a la huella de la eval y `eval report --compare` lo muestra.
  **Las corridas anteriores ya no son comparables en los modos `bm25` e `hybrid`** (en `semantic` sí).
- Palabras vacías en español: funcionales más los verbos de toda pregunta ("pasa", "hace", "puede",
  "tiene"…); los sustantivos quedan aunque sean comunes. **Revisar** la lista en `semantic/keywords.ts`.
- En Saleor, "qué pasa con los pedidos que nadie pagó" en BM25 solo ahora da 0 resultados (antes matcheaba
  la lista de idiomas de `core/languages.py`). Es lo correcto: el código está en inglés. En híbrido aporta la
  parte semántica.

### D13.2 MCP por HTTP: sin sesión, solo POST, respuestas JSON
- Modo sin sesión: cada POST tiene su transporte y su `Server`, y todos comparten el índice abierto. Las tools
  son pedido/respuesta y el servidor nunca notifica: una sesión sería estado para guardar y perder (clientes
  que no mandan DELETE), y reiniciar el servidor rompería a los clientes ("session not found").
- Respuestas JSON (no un stream SSE) y GET/DELETE con 405: sin esto, el transporte sin sesión del SDK abría
  un stream GET que nunca manda nada.
- Solo `127.0.0.1`; `--host` para otra interfaz, con advertencia (no hay autenticación). En loopback se
  valida `Host` y `Origin` contra DNS rebinding (las opciones del SDK para eso están deprecadas y su
  middleware pide express). Puerto por defecto 3333.
- `stdio.ts` sin cambios. `server.ts` ganó `createSessionServer()` (otro `Server` con los mismos handlers);
  `createCodegraphServer` sigue igual para stdio.

### D13.3 Avast rompe el HTTP local (importante para usarlo)
- El escudo web de **Avast** intercepta el HTTP por TCP local y reescribe las respuestas a los POST: cambia
  `content-length` por `transfer-encoding: chunked` sin partir el cuerpo en chunks, y el cliente falla con
  "Invalid character in chunk size". Lo verifiqué con un `http.createServer` de Node sin dependencias, por
  `127.0.0.1` y por `::1`, dentro y fuera del sandbox: le pasa a **cualquier** servidor HTTP local, no a este.
- Los tests usan HTTP/1.1 real sobre un named pipe (`startHttpServer({ socketPath })`), donde Avast no
  entra. La prueba por TCP se saltea sola cuando detecta la interceptación (en esta máquina, salteada).
- **Para usar `--http` de verdad** hace falta una excepción para `127.0.0.1` en el escudo web de Avast. Es una
  configuración de seguridad del sistema: no la toqué, decidís vos. Con stdio no pasa nada de esto.

### D13.4 Guía para que nano use la búsqueda semántica
- Con `code_search_semantic` el prompt suma una viñeta: si la pregunta describe un comportamiento con palabras
  comunes o no está en inglés, empezar por la búsqueda semántica con la consulta en inglés "como la
  nombraría el código"; leer los resultados con `code_get_symbol`; probarla antes de decir que algo no existe.
  Nombra solo las tools que hay en la corrida.
- Sin la tool, el prompt queda **byte a byte igual** (test con los hashes de base, sin mapa y grep + read;
  coinciden con los guardados en las corridas: `3baf7b13a7efe23f`).
- Dry-run listo (no corrí nada), 24 respuestas en Flex, **≈ US$ 0,035 (hasta 0,055)**:
  `pnpm codegraph eval run evals/semantic --set dev --model gpt-5-nano --repeat 3 --tools repo_map,find_symbol,get_symbol,references,read_file,grep,search_semantic --semantic-mode hybrid --embed-model openai:text-embedding-3-small --name sem-nano-hybrid-guide`
  y después `eval report <id> --compare 2026-10-25T15-24-sem-nano-hybrid`.
- **Ojo**: en modo híbrido cambian dos cosas a la vez respecto de la fase 11 (el prompt y la consulta BM25
  de D13.1). La métrica limpia es si nano **llama** a la tool (0,3 por respuesta antes): eso depende del
  prompt. La corrección mezcla los dos cambios.

### D13.5 Dataset semántico: 8 casos nuevos (holdout, sin correr)
- Todos de Saleor, leídos en el código del commit fijado, con lo que da `git grep -i -E` (sin tests ni
  migraciones) en `notes`. Validación: `eval run evals/semantic --set all --dry-run` → 20 casos, **55
  ubicaciones verificadas contra los índices**. Los 8 de dev no cambiaron (hash del dataset nuevo:
  `4d95be72aec597e3`; `--compare` avisará que el dataset cambió, pero para `--set dev` no aplica).

| id | tipo | pregunta (resumida) | qué buscaría grep y por qué no alcanza |
|---|---|---|---|
| saleor-charge-or-authorize | conceptual | ¿se cobra en el momento o se reserva el dinero? | "charge" 96 archivos; "hold.*funds" lleva al flujo viejo de pagos |
| saleor-max-units-per-purchase | conceptual | ¿máximo de unidades por compra? | "quantity.*limit" 22 archivos, primero el que no es; trampa: `quantity_limit_per_customer` no mira pedidos anteriores |
| saleor-tax-country | conceptual | ¿impuestos del país donde vive o adonde se manda? | "tax.*country" 29 archivos / 410 líneas |
| saleor-deleted-account-orders | flow | ¿se pierden los pedidos si da de baja la cuenta? | la respuesta es un `on_delete=SET_NULL`; "delete.*user" 37 archivos sin pedidos |
| saleor-paid-checkout-not-completed | flow | ¿pagó y cerró la página: se crea el pedido? | **el más cercano a grep**: con "paid.*checkout" el primero es la configuración (hay que saber que compra = checkout); con las palabras de la pregunta, no |
| saleor-search-typos | absent | ¿el buscador tolera errores de tipeo? | trampa: "trigram" lleva a búsquedas de grupos y páginas que SÍ son difusas; la de productos no |
| saleor-hidden-product | conceptual | ¿comprable por enlace pero fuera del listado? | "visible" 54 archivos / 304 líneas; "hidden" 18 que no son |
| saleor-edit-placed-order | flow | ¿agregar un producto a un pedido ya hecho? | "existing.*order" 18 que no son; la regla está en un mixin de validación |

- Descartados al escribirlos, porque grep caía en un paso: costo de envío por peso, despachar sin pagar
  ("fulfill.*unpaid"), devoluciones y stock ("restock") y pedidos que necesitan aprobación ("new.?orders" →
  `automatically_confirm_all_new_orders`). También: pedidos de invitado al crear una cuenta (varios caminos
  los asocian, no hay una respuesta limpia) y cuándo empieza a regir una oferta programada (varias tareas y
  cachés, no estaba seguro).
- **Revisar**: el de pago sin terminar la compra (al borde de grep) y si alguno querés pasarlo a dev.

### D13.6 `node:sqlite`
- `node -v` → **v20.19.0**. Hace falta ≥ 24.15: no reescribí nada. Subir Node es instalar software del
  sistema: no lo hice.

### Decisiones que tomé sin preguntar
1. Plegar tildes en la consulta BM25 (D13.1) y la lista de palabras vacías.
2. No subir `CHUNKER_VERSION`/`EMBED_VERSION` (lo guardado no cambia) y agregar `KEYWORD_QUERY_VERSION` a la
   huella de la eval; `eval report --compare` muestra también `agent.semantic` (modo y modelo), que antes no
   mostraba.
3. MCP por HTTP sin sesión, solo POST, respuestas JSON, puerto 3333, `--host` como el flag de otra interfaz,
   validación propia de Host/Origin, límite de 4 MB por pedido (D13.2).
4. `startHttpServer({ socketPath })` (named pipe / socket Unix) para poder probar con Avast activo (D13.3).
5. El texto exacto de la viñeta del prompt (D13.4).
6. Qué 8 casos entran y cuáles descarto (D13.5).

---

## Propuesta para la fase 13 (escalar) — sin implementar

Es una decisión de diseño: esto es una propuesta para discutir, no un plan aprobado.

### Primero: qué quiere decir "escalar"
Son tres problemas distintos, con soluciones distintas. Conviene elegir uno:
- **A. Repos más grandes** (monorepos de 100 mil a 1 millón de archivos) en una máquina.
- **B. Muchos repos** (todos los de una organización) servidos juntos, con búsqueda entre repos.
- **C. Muchos usuarios a la vez** (un servidor MCP por HTTP compartido por un equipo).

Mi recomendación: **A y después B**, en una sola máquina. C cambia el almacenamiento (Postgres) y agrega
autenticación: es otro proyecto.

### Paso 0: medir antes de cambiar (como en las fases 6, 8 y 11)
Un `codegraph bench` (comando de debug de la fase) sobre 3 repos fijados de tamaños crecientes (este, Saleor
con 4,7 mil archivos y microsoft/TypeScript con 67 mil): tiempo por etapa del indexado (listar, parsear,
resolver, rankear, escribir), memoria pico, tamaño de la base, y p50/p95 de cada tool. Lo que ya sabemos:
- Parsear es de un solo hilo (no hay `worker_threads`) y es la etapa más larga del indexado inicial.
- PageRank personalizado (`--focus`) tarda 3–5 s en TypeScript por consulta.
- `code_grep` sin coincidencias lee todo: 5,9 s en TypeScript.
- Vectores por fuerza bruta: 34–100 ms con 13 mil chunks (Saleor); crece lineal, ~1 s con 130 mil.
- `node-sqlite3-wasm` sin WAL: una escritura bloquea a los lectores (un `index` mientras el servidor MCP
  responde).

### Cambios candidatos, de más a menos rendimiento esperado (a confirmar con el paso 0)
1. **Parsear en paralelo** con `worker_threads` (un pool de N−1 núcleos; cada worker carga web-tree-sitter y
   las gramáticas una vez). Sin cambiar el formato guardado. Riesgo: memoria por worker (WASM).
2. **`node:sqlite`** al subir a Node ≥ 24.15: WAL (lectores concurrentes con una escritura), locks reales,
   sin la copia sombra ni los `.owners`. Solo cambia `store/sqlite/driver.ts`. Requisito para A con el
   servidor MCP abierto mientras se reindexa.
3. **PageRank personalizado aproximado** (push local, tipo Andersen–Chung–Lang) solo para `--focus`: tiempo
   proporcional a la vecindad del foco, no al grafo. El global sigue exacto y guardado.
4. **Vectores**: fuerza bruta hasta ~200 mil chunks; arriba, un índice ANN. sqlite-vec no se puede (la
   build WASM no carga extensiones); opciones: un HNSW en WASM en memoria, LanceDB, o pgvector si se va a C.
   Detrás de `VectorStore`, como ya está.
5. **grep en repos enormes**: un índice de trigramas (como zoekt) guardado al indexar, para filtrar archivos
   candidatos antes de leer. Más espacio en disco; solo si el paso 0 lo justifica.
6. **Multi-repo (B)**: un `repoId` por consulta en el `ToolContext`, un servidor MCP con varios repos y una
   tool para elegir o listar repos; la búsqueda entre repos necesita un índice semántico común o una fusión
   por repo.

### Lo que no cambiaría
- Las interfaces (`SymbolStore`, `VectorStore`, `EmbeddingProvider`) y la separación indexar/consultar.
- El límite de recursión de los recorridos (sigue como limitación conocida, como pediste).

### Decisiones que necesito de vos
1. ¿A, B o C? (recomiendo A y después B).
2. ¿Subir a Node 24 (instalarlo es tuyo) para destrabar `node:sqlite`?
3. ¿Qué repos grandes usar de referencia (TypeScript ya está indexado; ¿otro monorepo?) y qué tiempos
   objetivo (por ejemplo: indexar TypeScript en menos de 2 min, toda tool en menos de 1 s p95)?

---

## Índice siempre al día en el servidor MCP (2026-12-15)

El servidor reindexa solo cuando cambian los archivos. El plan lo aprobaste antes de implementar; acá queda
el porqué de cada decisión y lo que apareció en el camino. Cómo se usa: `packages/mcp/README.md`.

### D14.1 Reindexar en un proceso hijo
En el mismo proceso, el tope de 3 s no se puede cumplir: resolver y escribir son síncronos, y con Saleor el
servidor pasa 14–17 s sin atender nada. Alternativas: un worker (comparte el PID, y los dueños de la base se
registran por PID) o partir el trabajo en pedazos (reescribir el indexador). Costo: ~0,5–1 s más por
reindexado en arrancar Node.

### D14.2 Reemplazar la base con lectores abiertos
En Windows, renombrar sobre un archivo abierto falla (`EPERM`). Ya pasaba: `codegraph index` fallaba con el
servidor MCP abierto. Ahora se aparta la base vieja y después se pone la nueva. Entre los dos renombres no hay
base por un instante; si el proceso muere justo ahí, la próxima escritura la restaura.

### D14.3 Un indexador por vez
Dos servidores del mismo repo (dos sesiones de Claude Code) se borraban la copia de trabajo. `<base>.writing`
hace esperar al segundo. Si el primero murió, se toma el lock; si tarda más de 10 minutos, da error con el
archivo a borrar.

### D14.4 Cuándo crear el primer índice (cambió respecto del plan)
El plan decía "con git sí, sin git no". Al correr los tests apareció que `C:\Users\ralph` es un repo git, así
que un cliente abierto en cualquier carpeta de ahí la habría indexado. La regla quedó: la carpeta tiene su
propio `.git` y no es tu carpeta de usuario. Contra: abrir un subdirectorio de un monorepo pide un primer
`codegraph index`.

### D14.5 Dos fallas de la librería de SQLite
Aparecieron al medir, no en los tests: "disk I/O error" en una lectura de cada mil y "database is locked" en el
indexador, con lecturas sin pausa. Son de `node-sqlite3-wasm` en Windows (detalle en `CLAUDE.md`). Se resolvió
con reintentos cortos y más espera para quien escribe. Es otra razón para pasar a `node:sqlite` (D13.6).

### D14.6 La búsqueda semántica se apaga al primer cambio
Antes seguía funcionando hasta reiniciar, con líneas posiblemente corridas. Ahora deja de ofrecerse hasta correr
`codegraph embed`. Es coherente con dejar el índice semántico fuera de esta tarea, pero en un repo que editás
todo el tiempo significa, en la práctica, no tenerla.

### Para decidir
1. **Embebido automático** con Ollama (gratis y local): reindexar también los vectores de lo que cambió.
   Resolvería D14.6. Con OpenAI no lo haría sin preguntar, porque cuesta plata.
2. **Comprobar al arrancar** el servidor y no en la primera llamada: en Saleor esa llamada espera 3 s y sale
   con la nota aunque el índice esté al día (confirmarlo tarda ~4,5 s). No lo hice porque pediste que fuera en
   la primera llamada.
3. **Escritura más barata en repos grandes**: de los ~20 s de Saleor, la mayor parte es copiar y reescribir un
   snapshot completo por un archivo cambiado. Escribir solo lo que cambió es trabajo para la fase 13.
