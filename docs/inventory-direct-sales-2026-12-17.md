# Inventario vinculado al TPV — 17 de diciembre de 2026

## Problema y comportamiento

El Cruce guardaba las entradas y recuentos correctamente, pero sus artículos no
tenían recetas configuradas. Además, crear una venta ya pagada desde el TPV no
llamaba al descuento de recetas. Las pruebas del día dejaban 12 Smirnot ice,
126 Cerveza bote y 113 de 1L Botella, sin ningún descuento automático configurado.

Se añade un control directo, optativo, para artículos que se venden por unidades.
En Inventario aparece **Vincular al TPV**: se selecciona el producto y la cantidad
de almacén que consume cada venta. Incluye búsqueda, teclado virtual numérico y
alfabético, confirmación visible y comprobación tras una respuesta ambigua. El
vínculo activo queda señalado en la lista. La lista se actualiza al regresar a
la pantalla, agrupando eventos durante 30 segundos y respetando formularios
abiertos; no se añade polling ni una suscripción Realtime.

## Transacción, aislamiento e historia

- El descuento se ejecuta en PostgreSQL en la misma transacción que el recibo,
  tanto al insertar una venta pagada como al cobrar una mesa pendiente. Incluye
  subidas offline y cambios del recibo. No depende de una tarea posterior a la
  respuesta ni de añadir llamadas al cobro del navegador.
- Se conserva por pedido/producto la conversión original y el débito aplicado.
  Actualizar dos veces el mismo pago no descuenta de nuevo. Editar cantidades
  aplica solo la diferencia; anular/restaurar/devolver el recibo ajusta una vez.
  Productos que comparten existencias se agregan antes de escribir.
- Los artículos se bloquean en orden estable y se actualizan por diferencia.
  Un fallo al guardar el movimiento revierte también recibo, cantidades y estado.
  No se reutiliza el patrón anterior de leer/modificar/escribir cantidades desde
  varias peticiones de aplicación.
- Un vínculo tiene vigencia temporal. Cambiar la conversión o desactivarlo
  conserva la versión previa para ventas offline anteriores que lleguen después.
  No se recalculan ventas anteriores a su activación.
- Un recuento físico establece `last_counted_at`. No se vuelve a restar una venta
  offline previa que aún no se había aplicado a esas existencias. La fecha se
  comprueba de nuevo después de adquirir los bloqueos, por si se contó mientras
  la venta esperaba. El recuento queda registrado incluso si la diferencia es
  cero; repetir la misma referencia conserva el primer evento y su fecha.
- Si un cobro real supera las existencias, se conserva la venta y se muestra
  stock negativo con aviso de revisión; no se oculta la diferencia limitándola
  a cero. Recibir mercancía puede reducir esa diferencia y Contar la corrige.
- Las recetas de ingredientes existentes mantienen su mecanismo anterior. Un
  producto no puede tener a la vez un vínculo directo activo y una receta:
  el servidor y un trigger evitan el descuento doble. Esto no es una conversión
  de todas las recetas al nuevo mecanismo transaccional.
- Las tablas nuevas tienen RLS y permisos exclusivos de `service_role`. Las API
  comprueban primero el restaurante y permiso de administrador, validan ambos
  extremos del vínculo y limitan las lecturas. El cliente no envía existencias
  calculadas ni puede elegir cantidades finales de almacén.
- Los dos triggers internos son `SECURITY DEFINER` porque también deben funcionar
  al escribir un propietario autorizado por RLS. Están en `eccofood_private`,
  con búsqueda limitada a `pg_catalog`, sin acceso de `anon`/`authenticated` y
  sin RPC pública para invocarlos. Derivan el restaurante de la fila autorizada,
  comprueban padres por `tenant_id` y no modifican importes ni pagos.

## Validación

- 528 pruebas en 81 archivos correctas y compilación Next.js/TypeScript completa.
- PostgreSQL local PGlite: pago inmediato, mesa, reintento, ediciones, anulación,
  restauración, baja del recibo, conversiones históricas, recuento posterior,
  stock negativo, rollback ante fallo tardío y acceso entre restaurantes.
- PGlite serializa conexiones: las pruebas no certifican capacidad concurrente
  del servidor. La protección real se apoya en bloqueos ordenados, diferencias
  atómicas, identidad del pedido y exclusión por producto al cambiar vínculos.
- API: autorización anterior a cualquier operación, cantidades válidas,
  respuestas de conflicto, catálogo paginado y datos privados sin caché pública.
- Navegador real con peticiones simuladas a 390, 1024 y 1366 píxeles: entradas,
  recuento cero, merma, historial, pérdida de confirmación, vínculo/desvínculo,
  teclados virtuales, ausencia de desbordamiento y un solo guardado por pulsación.
- Producción: antes/después de la migración coinciden recuentos y huellas de
  inventario, movimientos y recetas de todos los restaurantes y de las ventas
  históricas comparadas. Se excluye de la huella únicamente la columna nueva.
  No se crean ventas ni movimientos ficticios en producción.
- Los asesores de seguridad, rendimiento y salud completaron sus comprobaciones
  sin nuevas advertencias. Las API de las dos tablas y su relación con Inventario
  se comprobaron en modo de lectura, sin filas de prueba.

## Publicación y activación

Migración aplicada: `20261217180310_atomic_direct_inventory_sales`. Publicar
después la aplicación para mostrar el formulario y los vínculos. La migración
no activa artículos ni modifica las cantidades existentes. Los vínculos de las
tres bebidas revisadas se activan por separado, con una unidad por venta y
conservando las cantidades que tenga cada artículo al activarse.

Las versiones y movimientos se conservan al desvincular. Revertir la interfaz
no requiere borrar tablas ni deshacer recibos. Para detener el control de un
producto, usar la desvinculación autorizada por restaurante; no eliminar su
historial ni cambiar importes. La aplicación anterior sigue siendo compatible
con las tablas y la respuesta del recuento.
