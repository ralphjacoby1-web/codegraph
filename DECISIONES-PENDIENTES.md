# Decisiones pendientes de revisión (fases 10 a 12)

> Trabajo hecho sin supervisión. Cada decisión dice qué elegí, qué alternativas había, por qué y qué
> tendrías que revisar. El resumen va arriba de todo cuando termine.

## Gasto en APIs pagas (tope duro: US$ 2,00)

| # | qué | estimado (dry-run) | real | acumulado |
|---|---|---|---|---|
| — | (todavía nada) | | | US$ 0,0000 |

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
  `fase-11` antes de correr nada (commit "Fase 11: dataset semántico…"). Hash del dataset completo al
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
