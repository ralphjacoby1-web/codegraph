# Fase 11, paso 1: borrador (sin terminar) del dataset semántico

Repo grande elegido: **saleor/saleor 3.23.44**, commit `b2587a12ea15edf3432aaa4c6a5065c9c9ca049f`
(Python, 4.411 .py: 2.634 fuera de tests). Checkout e índice ya hechos con `eval prepare`
(`~/.codegraph/evals/checkouts/saleor@b2587a12ea15`, 4.690 archivos, 47.792 símbolos, 40 s).

Por qué Saleor y no Django: Django (6.1.2, `2212534bae393714e1e51db2341d4fd5545e19f6`, también indexado,
2.919 .py) es tan conocido que el modelo traduce de memoria la pregunta vaga a los nombres del código
(mediría memoria, no recuperación). Saleor es grande y mucho menos memorizado, y su vocabulario no es
el del usuario: "carrito" = `checkout`, "cupón" = `voucher` (grep "coupon": 2 archivos), "depósito" =
`warehouse`, "descontar stock" = `allocate`. El índice de Django (~200 MB) se puede borrar.

Ojo: el repo trae `AGENTS.md` y `CLAUDE.md` (instrucciones para agentes): las tools los devuelven como dato.

Los casos se guardan en `evals/semantic/` (el loader de `evals/` no lee subcarpetas: no cambia el dataset
de la fase 10). Falta: escribir el YAML, casos en los repos actuales, medir grep por caso, validar.

## Casos verificados en el código (todavía no escritos en YAML)

1. **multi-depósito** (dev, conceptual): "Si un producto tiene unidades en varios depósitos, ¿de cuál se
   descuentan al entrar un pedido?" — `saleor/warehouse/management.py` `allocate_stocks` → `sort_stocks`
   (268-314); `saleor/channel/__init__.py:1-11` `AllocationStrategy`; default `PRIORITIZE_SORTING_ORDER`
   en `saleor/channel/models.py:16-20` (orden de los depósitos en el canal, `ChannelWarehouse.ordering =
   (sort_order, pk)`), alternativa `PRIORITIZE_HIGH_STOCK` (el que más disponible tiene). Una línea se
   reparte entre depósitos si uno no alcanza (`_create_allocations` 316-357). Click & collect: primero el
   punto de retiro. Seguridad: alta.
2. **última unidad** (dev, flow): "¿Qué impide que dos clientes se lleven la última unidad al mismo
   tiempo?" — `allocate_stocks` (management.py:90-240): transacción + `select_for_update` de los stocks
   ordenados por pk (`lock_objects.py:4-5`); disponible = cantidad − asignado − reservado; si no alcanza,
   `InsufficientStock` (`core/exceptions.py:45`). Variantes con `track_inventory=False` no se asignan
   (`get_order_lines_with_track_inventory`). Seguridad: alta.
3. **mercadería apartada** (dev, conceptual): "¿Se le guarda la mercadería al cliente mientras termina la
   compra? ¿Cuánto?" — apagado por defecto: `SiteSettings.reserve_stock_duration_anonymous_user` /
   `_authenticated_user` (minutos, null; `site/models.py:83-87`); `warehouse/reservations.py`
   `reserve_stocks_and_preorders` (reserved_until = ahora + minutos), `get_reservation_length` (408-411),
   `is_reservation_enabled` (401-405); llamado desde `checkout/utils.py:283-299`; solo cuentan las
   reservas no vencidas (`warehouse/models.py:624`). Seguridad: alta.
4. **pedidos impagos** (dev, flow): "¿Qué pasa con un pedido que nunca tuvo ningún pago?" —
   `order/tasks.py` `_expire_orders` (144-172): pedidos UNCONFIRMED sin Payment ni TransactionItem, en
   canales con `expire_orders_after` (minutos, null = apagado; `channel/models.py:41`) → EXPIRED, libera
   cupones (`_bulk_release_voucher_usage`) y stock (`deallocate_stock_for_orders`), eventos/webhooks;
   `delete_expired_orders_task` (182-215) los borra después de `delete_expired_orders_after` (60 días).
   Programadas en `settings.py:686-740`. Grep: "unpaid" lleva a `allow_unpaid_orders`, al lado (media).
5. **carritos viejos** (dev, conceptual): "¿Cuánto guarda la tienda un carrito abandonado antes de
   borrarlo?" — `checkout/tasks.py` `delete_expired_checkouts` (41-…): anónimos 30 días, con email/usuario
   90 días, vacíos 6 h, por `last_change`; env `ANONYMOUS_/USER_/EMPTY_CHECKOUTS_TIMEDELTA`
   (`settings.py:615-623`); no borra los que tienen transacciones con montos. Seguridad: alta.
6. **puntos de fidelidad** (dev, absent): no hay loyalty/puntos/cashback (grep -iw sin resultados reales;
   "reward" es de promociones/regalos). Prohibido: decir que existe un sistema de puntos.
7. **cupón en pedido impago** (holdout, flow): "Un cliente usó un código de 'una vez por persona' en un
   pedido que nunca pagó: ¿lo puede volver a usar?" — solo si el pedido expira (`_bulk_release_voucher_usage`,
   `order/tasks.py:68-103`: baja `used` y borra `VoucherCustomer`), y eso requiere `expire_orders_after`.
   Cancelar el pedido NO lo libera (`order/actions.py:422` `cancel_order` no toca cupones). Seguridad: alta.

Descartados por fáciles con grep: bloqueo de login (`account/throttling.py`, el docstring dice
"brute-forcing"), redondeo (`quantize_price`, un LLM busca "quantize"), reintentos de webhooks.
En duda: precios con impuestos (`tax/models.py` `prices_entered_with_tax`, `display_gross_prices`: carpeta
obvia), congelamiento de precios de pedidos borrador (`channel.draft_order_line_price_freeze_period`,
24 h; `order/calculations.py:71`, sin leer del todo), vender sin stock (track_inventory/preventa, sin leer),
mail de carrito abandonado (absent, sin verificar los plugins de email).
