# Notas de estudio: RAG sobre código

Contexto acumulado de los artículos leídos para construir un **servidor MCP en TypeScript que haga RAG sobre un codebase indexado**, para que los desarrolladores puedan hacerle preguntas al código.

Este README es el punto de entrada para una nueva sesión: leelo primero para saber qué se estudió, qué conceptos ya están claros y cómo están organizadas las notas.

---

## Estructura de la carpeta

```
Notes/
├── README.md                                   ← este archivo (contexto general)
├── Building RAG on codebases Part 1/
│   ├── source-links.txt                        ← link del artículo
│   └── preguntas-rag-codebases-parte1.txt      ← 10 preguntas con respuestas correctas
├── Building RAG on codebases Part 2/
│   ├── source-links.txt
│   └── preguntas-rag-codebases-parte2.txt      ← 10 preguntas con respuestas correctas
├── Embeddings What they are and why they matter/
│   ├── source-links.txt
│   └── preguntas-embeddings.txt
├── Effective context engineering for AI agents/
│   ├── source-links.txt
│   └── preguntas-context-engineering.txt       ← 10 preguntas con respuestas correctas
├── Improving agent with semantic search/
│   ├── source-links.txt
│   └── preguntas-semsearch.txt                 ← 5 preguntas con respuestas correctas
├── Secure codebase indexing/
│   ├── source-links.txt
│   └── preguntas-secure-indexing.txt           ← 5 preguntas con respuestas correctas
├── Building a better repository map with tree sitter/
│   ├── source-links.txt
│   └── preguntas-repomap.txt                   ← 5 preguntas con respuestas correctas
├── Writing tools for AI agents/
│   ├── source-links.txt
│   └── preguntas-writing-tools.txt             ← 5 preguntas con respuestas correctas
└── TO_READ.txt                                 ← artículos pendientes, en orden
```

Convención por artículo: una carpeta con el título del artículo, adentro `source-links.txt` (título + link) y `preguntas-<tema>-parteN.txt` (preguntas de repaso, cada una seguida de su respuesta correcta; no se guardan las respuestas propias).

Forma de trabajo con cada artículo: 1) definiciones importantes (breves, para anotar a mano), 2) apunte que relaciona los conceptos sin repetir definiciones, 3) preguntas de repaso, 4) actualizar este README.

---

## Artículos consumidos

| # | Artículo | Autor / fecha | Tema |
|---|----------|---------------|------|
| 1 | [Building RAG on codebases: Part 1](https://www.lancedb.com/blog/building-rag-on-codebases-part-1) | Sankalp Shubham, LanceDB, nov 2024 | Indexado: por qué RAG, chunking de código con AST / tree-sitter, referencias |
| 2 | [Building RAG on codebases: Part 2](https://www.lancedb.com/blog/building-rag-on-codebases-part-2) | Sankalp Shubham, LanceDB, nov 2024 | Embeddings, base vectorial, retrieval: BM25, reranking, HyDE |
| 3 | [Embeddings: What they are and why they matter](https://simonwillison.net/2023/Oct/23/embeddings/) | Simon Willison, oct 2023 | Qué son los embeddings y sus usos: contenido relacionado, búsqueda, clustering, PCA, CLIP, RAG |
| 4 | [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) | Anthropic Applied AI, sep 2025 | Contexto como recurso finito, retrieval just-in-time / agéntico, tareas de largo plazo |
| 5 | [Improving agent with semantic search](https://cursor.com/es/blog/semsearch) | Cursor, nov 2025 | Grep + semántica > grep solo; evals offline/online; embeddings entrenados con trazas del agente |
| 6 | [Secure codebase indexing](https://cursor.com/es/blog/secure-codebase-indexing) | Cursor, ene 2026 | Reindexado incremental: Merkle tree, cache de embeddings por chunk, reutilizar índices (simhash) |
| 7 | [Building a better repository map with tree sitter](https://aider.chat/2023/10/22/repomap.html) | Aider, oct 2023 | Repo map: firmas clave del repo, grafo def/ref con tree-sitter, ranking, presupuesto de tokens |
| 8 | [Writing effective tools for AI agents](https://www.anthropic.com/engineering/writing-tools-for-agents) | Anthropic, sep 2025 | Diseño de tools para agentes: consolidar, namespacing, respuestas legibles y eficientes, evals |

Ambos describen **CodeQA** (repo en GitHub), un clon simplificado de `@codebase` de Cursor. Está en Python; para el MCP hay que trasladar las ideas a TypeScript (tree-sitter tiene bindings para Node).

---

## Parte 1: Indexado

### El problema
- Un LLM no conoce tu código, así que **alucina** cuando le preguntás por él.
- Las preguntas pueden ser **single-hop** (una fuente) o **multi-hop** (hay que juntar varias fuentes).

### Por qué no ICL (pegar todo el repo en el prompt)
**In-context learning** funciona en repos chicos, pero con repos grandes:
- el rendimiento cae cuando se llena la **ventana de contexto**
- es caro y lento
- la UX es mala (hay que pegar el repo cada vez)
- el código irrelevante distrae al modelo

### La solución: RAG
**Retrieval Augmented Generation**: recuperar solo los fragmentos relevantes y pasárselos al LLM como contexto.

- **Embedding**: vector que representa el significado. Lo parecido queda cerca en el espacio latente.
- **Búsqueda semántica**: se compara el embedding de la pregunta con el de los chunks (**similitud coseno** o producto punto) y se toma el **top-k**.
- **Chunking**: dividir el contenido en fragmentos con sentido propio. Los modelos de embeddings aceptan entre ~1k y 8k tokens.

### Chunking de código
- Cortar el código por tamaño o por tokens rompe la estructura: un método puede quedar partido a la mitad.
- **Syntax-level chunking**: cortar por unidades sintácticas (clases, métodos, funciones, constructores).
- **AST (Abstract Syntax Tree)**: árbol que representa la estructura sintáctica del código. Cada nodo es una construcción (`class_definition`, `function_definition`, `identifier`...).

### Tree-sitter
- Generador de parsers con **parsing incremental**: actualiza solo la parte del árbol que cambió.
- Funciona en muchos lenguajes, es rápido, robusto ante errores de sintaxis y su runtime es C sin dependencias.
- Lo usan Cursor, Aider, VSCode y Neovim. Se eligió en lugar del módulo `ast` de Python porque ese solo sirve para Python.
- Los nombres de nodo cambian según el lenguaje:

  | Lenguaje | Nodo de método o función |
  |---|---|
  | Python | `function_definition` |
  | Java | `method_declaration` |
  | Rust | `function_item` |
  | JS | `method_definition` |

- Hay dos formas de extraer nodos:
  - recorrido recursivo del árbol
  - **queries**: patrones sobre el AST, con **captures** `@` (`@class.name`, `@class.body`, `@class.def`). Se suelen guardar en archivos `.scm`.
- Los editores combinan AST + **LSP**. LSIF se descartó porque es complejo de soportar en varios lenguajes.

### Referencias en todo el codebase
CodeQA recorre el AST con una pila. Por cada `identifier` cuyo nombre coincide con una clase o método conocido, mira el nodo padre:
- `type` / `class_type` / `object_creation_expression`: es una referencia a clase
- `call_expression` / `method_invocation`: es una referencia a método

Por cada referencia guarda archivo, línea, columna y texto.

---

## Parte 2: Embeddings y retrieval

### Completar el indexado
- **Comentarios generados por LLM**: 2 o 3 líneas por método describiendo qué hace. Permiten la **búsqueda por meta-características** ("funciones recursivas"), o sea buscar por lo que el código *hace* y no solo por lo que *es*. A cambio suben el costo y la latencia del indexado (CodeQA los dejó como opcionales).

### Elegir el modelo de embeddings
- Opciones: `text-embedding-3-large` (OpenAI, sequence length de 8.191 tokens), `jina-embeddings-v3`, y open source como `bge-en-v1.5` o `nomic-embed`.
- Criterios:
  - benchmarks (**MTEB**)
  - **sequence length**
  - latencia (API vs. local)
  - costo
  - caso de uso (que el modelo haya visto código en el pre-entrenamiento)
  - **privacidad**
- **Embeddings fine-tuneados**: mejoran la performance en tu dominio.
- Caso Sourcegraph (Cody): abandonó los embeddings porque había que mandar el código a un tercero, mantener los vectores actualizados era complejo y escalar a más de 100k repos era caro.

### Base de datos vectorial: LanceDB
- Es open source, se usa como librería sin API key, y trae integraciones con embeddings y rerankers.
- El **registry de embeddings** genera los vectores automáticamente (en lotes y con reintentos).
- CodeQA usa **dos tablas**: una de métodos y otra de clases/varios (README, etc.), cada una con su metadata y sus referencias.
- Criterios para elegir una base vectorial: integraciones, recall y latencia, costo, facilidad de uso, open o closed source.

### Mejorar el retrieval
La búsqueda solo con embeddings da resultados relevantes, pero con ruido y mal orden.

- **BM25 + búsqueda híbrida**: semántica + keywords. Necesita un **full-text index** y mejora el **recall**.
- **Filtrado por metadata**: un pre-filtro con SQL (fecha, archivo, tipo) antes de la búsqueda semántica, para achicar el espacio de búsqueda.
- **Reranking**: una segunda etapa que reordena el top-k. Modelos: `answerai-colbert-small-v1` (local) y Cohere Rerank 3.

  | | **Bi-encoder** (embeddings) | **Cross-encoder** (reranker) |
  |---|---|---|
  | Cómo procesa | Pregunta y documento por separado, luego producto punto | Pregunta + documento juntos, con cross-attention |
  | Costo | D + Q | D × Q |
  | Velocidad | Rápido (precalculable) | Lento |
  | Precisión | Menor (lo engaña la similitud léxica) | Mayor |

  Patrón: bi-encoder para traer candidatos rápido, cross-encoder para ordenar el top-k.

- **HyDE (Hypothetical Document Embeddings)**: el LLM genera código hipotético que respondería la pregunta, y se busca con ese código. Como cae más cerca del código real en el espacio latente, cierra la **brecha semántica** entre lenguaje natural y código.
  - **HyDE en dos pasos**: HyDE 1 → top 5 → ese contexto entra en HyDE 2 → consulta final más precisa (ya conoce el lenguaje y los nombres reales).

### Flujo completo de CodeQA
```
pregunta con @codebase
  → HyDE 1 (gpt-4o-mini)
  → búsqueda en tabla de métodos y tabla de clases (top 5)
  → HyDE 2 con ese contexto
  → búsqueda vectorial
  → reranking (opcional)
  → top 3 métodos + top 3 clases (con file_path y referencias)
  → LLM (gpt-4o) responde
```
Sin `@codebase` se reusa el contexto anterior (guardado en Redis). Si el LLM no está seguro, le pide al usuario que use `@codebase`.

### Trade-offs y mejoras
- **Latencia**: 10 a 20 s sin reranking y 20 a 30 s con reranking. El cuello de botella es HyDE. Se puede bajar con un LLM más rápido (Groq, Cerebras), embeddings locales, o reemplazando una llamada de HyDE por BM25 sobre un mapa del repo.
- **Precisión**: mejores embeddings o fine-tuneados, y **evals** (por ejemplo Ragas) con un ciclo de feedback.

---

## Embeddings en profundidad (Simon Willison)

- **Dimensiones**: el embedding tiene largo fijo (ej: 1.536 floats) sin importar el largo del texto. Cada número es una coordenada.
- **Similitud coseno**: producto punto / (magnitud A × magnitud B). Mide el ángulo entre vectores; igual = 1.0.
- **Aritmética de vectores** (Word2Vec): germany + paris − france ≈ berlin. Las direcciones del espacio codifican relaciones.
- **Brute-force vs. índice vectorial**: comparar contra todos sirve hasta ~20k embeddings; más allá, un índice (pgvector, FAISS, sqlite-vss).
- **Lock-in del modelo**: embeddings de modelos distintos no son comparables; cambiar de modelo = re-embeber todo.
- **Embeddings query vs. passage** (E5): pregunta y documento se embeben distinto para alinearse mejor (otra forma de atacar la brecha semántica).

### Cómo se conecta
Embedding = posición en un espacio donde cercanía = significado. Buscar lo más cercano a una query es búsqueda semántica; pasárselo al LLM es RAG. Para el MCP: brute-force alcanza en un codebase chico, y elegir el modelo pensando en el lock-in.

---

## Context engineering (Anthropic)

Cambio de paradigma respecto de CodeQA: en vez de un pipeline fijo que pega el top-k en el prompt, el **agente** decide qué cargar usando tools.

- **Context engineering**: curar el conjunto óptimo de tokens en cada turno (prompt, tools, MCP, datos, historial). Iterativo.
- **Agente**: LLM que usa tools de forma autónoma en un loop.
- **Context rot / presupuesto de atención**: a más tokens, peor recuerdo y razonamiento (gradiente, no corte). Atención n², entrenamiento con secuencias cortas.
- **Principio guía**: el set mínimo de tokens de alta señal.
- **Altura correcta del system prompt**: ni if-else rígido ni guía vaga. Mínimo ≠ corto.
- **Toolset mínimo viable**: sin superposición; si un humano no sabe qué tool usar, el agente tampoco.
- **Retrieval just-in-time**: referencias livianas + carga con tools en runtime. Más lento, pero fresco y sin índices viejos.
- **Progressive disclosure**: descubrir de a capas usando metadata (nombre, carpeta, tamaño, fecha).
- **Estrategia híbrida**: precargar algo (CLAUDE.md) + explorar con glob/grep.
- **Largo plazo**: compactación (conversaciones largas), notas estructuradas (desarrollo con hitos), sub-agentes (investigación en paralelo, devuelven 1-2k tokens).
- Modelos más inteligentes → menos ingeniería prescriptiva, pero el contexto sigue siendo finito.

### Cómo se conecta
El context rot obliga a tratar el contexto como escaso. Las tools son a la vez parte del contexto y la vía por la que entra contexto nuevo: de su diseño depende que el just-in-time funcione. Para el MCP: **el servidor ES el conjunto de tools del retrieval just-in-time** → pocas tools sin superposición, resultados cortos con metadata (path, símbolo, líneas), y un repo_map como parte precargada del híbrido.

---

## Búsqueda semántica en agentes (Cursor)

- **Resultado**: grep + semántica > grep solo. +12,5% de precisión promedio (6,5% a 23,5% según el modelo); el beneficio crece en repos de 1.000+ archivos.
- **Eval offline vs A/B test online**: dataset con respuestas conocidas (Cursor Context Bench) vs usuarios reales con el mismo modelo. El online da efectos menores porque no todas las consultas requieren buscar.
- **Code retention**: % del código del agente que el usuario conserva. Mide calidad real (+0,3% general, +2,6% en repos grandes).
- **Embeddings entrenados con trazas del agente**: un LLM juzga en retrospectiva qué debió recuperarse y el embedding se entrena para coincidir con ese ranking.

### Cómo se conecta
Cierra el debate RAG vs búsqueda agéntica: no se elige, el agente usa ambas tools. Grep para nombres exactos, semántica para la brecha semántica ("qué hace" sin saber "cómo se llama"). Para el MCP: las dos tools desde el inicio, evals propias y logs de búsquedas/aperturas como dato para mejorar.

---

## Indexado incremental (Cursor)

- **Merkle tree**: hash por archivo; cada carpeta hashea los de sus hijos. Un cambio altera solo el archivo y sus ancestros; comparando desde la raíz se saltean las ramas iguales.
- **Cache de embeddings por contenido**: embedding guardado por hash del chunk; solo se re-embeben chunks nuevos. Embeber (lo caro) va en segundo plano.
- **Simhash**: resume el repo para encontrar índices parecidos y reutilizarlos entre copias del equipo (~92% de similitud).
- **Pruebas de contenido**: solo se muestran resultados de archivos cuyo hash podés calcular.
- Tiempo a primera consulta p99: 4,03 h → 21 s.

### Cómo se conecta
Merkle tree dice qué cambió → AST lo chunkea → cache por hash evita re-embeber lo igual. Simhash y pruebas de acceso son de producto multiusuario. Para el MCP: Merkle tree + cache por chunk desde el día 1; simhash afuera.

---

## Repo map (Aider)

- **Repo map**: resumen del repo con archivos y firmas clave (clases, funciones, tipos), sin cuerpos (⋮...).
- **Definiciones vs referencias**: dónde se declara vs dónde se usa un símbolo; las extrae tree-sitter con queries `tags.scm`.
- **Grafo de dependencias**: nodos = archivos, aristas = un archivo usa algo definido en otro.
- **Ranking**: prioriza lo más referenciado (el artículo dice "algoritmo de ranking de grafos"; el código usa PageRank).
- **Presupuesto de tokens**: `--map-tokens`, 1k por defecto.
- ctags → tree-sitter: firmas completas, referencias además de definiciones, instalación por pip.

### Cómo se conecta
Es la parte precargada de la estrategia híbrida (equivalente automático del CLAUDE.md): tokens de alta señal, porque las firmas transmiten estructura sin cuerpos. Reutiliza tree-sitter/AST (chunking) y las referencias (CodeQA), ahora para rankear. Para el MCP: repo_map jerárquico (general por módulos + repo_map(path)), el mismo grafo sirve para get_references, actualización incremental con el Merkle tree. No necesita embeddings.

---

## Diseño de tools (Anthropic)

- **Tool = contrato** entre software determinista y agente no determinista: diseñar para el agente, no envolver cada endpoint.
- **Consolidar**: una tool para el flujo completo (schedule_event) en vez de primitivas (list_users + list_events + create_event); búsqueda puntual en vez de listar todo.
- **Namespacing**: prefijos por servicio/recurso (asana_search, jira_search).
- **Contexto legible**: nombres en vez de UUIDs (mejor precisión, menos alucinaciones). **response_format** concise/detailed elegido por el agente (72 vs 206 tokens).
- **Eficiencia de tokens**: paginación, filtros, truncado avisando cómo afinar (Claude Code: 25k tokens máx.). **Errores accionables** con ejemplo de input válido.
- **Descripciones**: como para un compañero nuevo; parámetros sin ambigüedad (user_id, no user).
- **Ciclo**: prototipo → evals realistas multi-paso verificables → leer transcripciones → refactorizar con el agente → validar con set separado. Métricas: precisión, tiempo, llamadas, tokens, errores.

### Cómo se conecta
Aplicación práctica de context engineering: las tools son la vía por la que entra el contexto, y acá está cómo hacer que sea de alta señal. Consolidar evita superposición; response_format/paginación/truncado cuidan el presupuesto de atención; nombres legibles reducen alucinaciones; las evals cierran el ciclo (como en Cursor).

---

## Cómo se conecta todo (visión general)

```
INDEXADO (Parte 1 + inicio de la Parte 2)
  código → tree-sitter → AST → chunks (clases/métodos) + referencias
         → (opcional) comentarios generados por LLM
         → embeddings → base vectorial (tablas + metadata)

CONSULTA (Parte 2)
  pregunta → HyDE (cierra la brecha semántica)
           → búsqueda híbrida (embeddings + BM25) / filtro por metadata
           → reranking con cross-encoder
           → top-k + referencias → LLM → respuesta
```

Idea central: **la calidad de la respuesta depende de la calidad de los chunks y del retrieval**. Cada técnica de la Parte 2 mejora la precisión, pero suma latencia y costo.

Actualización 2026 (context engineering): el pipeline fijo pasa a ser **agéntico**. El LLM del cliente orquesta y el MCP expone tools (repo_map, search_semantic híbrida, grep, find_symbol, get_references, read_file). La generación final la hace el cliente, no el servidor.

---

## Implicancias para el MCP en TypeScript (notas abiertas)
- Usar tree-sitter con bindings de Node (`web-tree-sitter` o `tree-sitter`) para hacer el chunking por AST.
- Decidir el modelo de embeddings: API o local, según la privacidad del código del proyecto.
- LanceDB tiene SDK para TypeScript.
- Pipeline mínimo viable: AST, chunks, embeddings, búsqueda vectorial. Después sumar BM25, reranking y HyDE según cómo den la precisión y la latencia.
- El MCP no genera la respuesta: devuelve chunks con metadata y el LLM del cliente responde. HyDE puede delegarse al cliente vía la descripción de la tool.
- Diseñar pocas tools sin superposición, con descripciones que dejen claro cuándo usar cada una (ej: search_semantic = por significado; grep = texto/símbolo exacto).
- repo_map como primera tool (no necesita embeddings): grafo def/ref de tree-sitter + ranking por referencias + presupuesto de tokens; jerárquico para repo grande. Reutilizar el grafo para get_references.
- Diseño de tools (Anthropic): prefijo code_; tools que resuelvan preguntas, no primitivas; respuestas con path/símbolo/líneas (no IDs internos); response_format concise/detailed; límite de resultados y truncado con instrucciones; errores accionables; evals midiendo precisión, llamadas, tokens y errores.
- Grep + search_semantic desde el MVP (Cursor). Armar un set de evals propio y loguear qué busca y abre el agente.
- Codebase grande: índice ANN (no brute-force), repo_map jerárquico, reindexado incremental desde el día 1 (Merkle tree + cache de embeddings por hash de chunk, embeber en segundo plano). Medir el código real con scc antes de dimensionar.

---

## Instrucciones para mantener este README

**Después de cada nuevo artículo consumido, agregar su información a este README** para que una sesión nueva sepa qué se estudió y en qué punto está el aprendizaje. Pasos:

1. Crear la carpeta `Notes/<Título del artículo>/` con `source-links.txt` y `preguntas-<tema>-parteN.txt` (siguiendo la convención de arriba).
2. Agregar una fila a la tabla **Artículos consumidos**.
3. Agregar una sección nueva con los conceptos clave del artículo: definiciones breves y cómo se relacionan con lo anterior.
4. Actualizar **Cómo se conecta todo** si el artículo agrega o cambia una etapa del pipeline.
5. Actualizar **Implicancias para el MCP** si surge una decisión o una idea aplicable al proyecto.
6. Actualizar la **Estructura de la carpeta**.
