# Mesas del TPV durante una interrupción de servicio

## Causa comprobada

`POSTerminal` rechazaba expresamente enviar y editar mesas cuando `navigator.onLine` era falso. Con internet disponible pero Supabase caído, el envío dependía del POST al servidor y revertía el carrito al fallar. La cola offline existente solamente representaba ventas ya cobradas; reutilizarla para comandas pendientes habría alterado el corte.

## Cambio

- Guardado transaccional de comandas y modificaciones en IndexedDB, separado por restaurante. No se vacía el carrito hasta confirmar la escritura local.
- Identidad de borrador conservada en el carrito y marca de transferencia en la mesa: una recarga entre guardar y vaciar no vuelve a enviar los productos.
- Recuperación de mesas y de su carrito desde el mismo dispositivo cuando no hay conexión. Se conservan cantidades, precios y notas originales.
- Sincronización mediante el bucle y la espera progresiva existentes, sin otro polling ni suscripciones. Un envío ambiguo conserva su referencia y su instantánea original; las ediciones posteriores esperan a confirmar ese envío.
- Bloqueo entre pestañas durante la sincronización cuando Web Locks está disponible. Las transacciones de IndexedDB y la comprobación de la base local rechazan ediciones antiguas de otra pestaña.
- Los cambios de cuentas existentes comprueban su contenido y la versión `updated_at`; el PATCH compara esa versión también en la escritura. Un cambio o cobro desde otro dispositivo conserva la copia local para revisión, sin sobrescribirlo.
- Las copias de cuentas cobradas se retiran del listado local con una marca persistente que una lectura antigua no puede reactivar. No se borra el registro de ventas del servidor.
- Los contadores indican cambios pendientes: las comandas sin cobrar no se añaden a la cola de ventas pagadas ni al importe del corte. El bloqueo del cierre por ventas pendientes sigue contando solamente ventas ya cobradas.
- La creación de una mesa local exige poder comprobar su referencia idempotente. No utiliza el fallback antiguo que insertaba sin esa referencia. Las solicitudes interrumpidas liberan el bloqueo en memoria.

## Verificación

Pruebas unitarias de transferencias, aislamiento por restaurante, fallos de almacenamiento, reintentos con respuesta perdida, cambios durante una subida, conflictos, conservación de precios y notas, versiones de servidor y ausencia de escrituras sobre cuentas cobradas.

`scripts/verify-pos-table-recovery.mjs` utiliza Chromium e IndexedDB reales, con API y pagos simulados. Comprueba recuperación y cobro del pedido original, lecturas antiguas, eliminaciones rápidas, cuentas ya cobradas, carritos antiguos, recuperación sin servidor y envío/recarga/reconexión/cobro de una única comanda.

No se ejecutan ventas de prueba en producción ni se modifican cuentas históricas.

## Publicación y límites

No requiere migración nueva. Utiliza el almacén IndexedDB existente, `orders.offline_client_id` y el índice único por restaurante/referencia ya instalados. No cambia RLS, planes, impuestos ni pagos históricos.

Las mesas guardadas sin conexión están disponibles en ese navegador/dispositivo. Se comparten con otros TPV después de sincronizar. No borrar los datos del navegador si hay cambios pendientes. El cobro de una mesa existente sigue requiriendo confirmación de conexión; este cambio no crea un segundo circuito financiero offline para cuentas ya abiertas.

Los conflictos se muestran con el detalle de la copia local para revisión. No se resuelven sobrescribiendo automáticamente una cuenta de la nube. El guardado local mejora la continuidad del TPV, pero no demuestra ni resuelve por sí solo la causa de la caída de Supabase.
