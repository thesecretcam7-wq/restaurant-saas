# Revisión adicional de carga y bloqueos — 10 diciembre 2026

Inspección de rutas activas del TPV, sincronización, carritos, cierres,
dashboard, análisis y código heredado. Consultas administrativas de solo lectura;
sin ventas, cierres o carga artificial en producción.

## 1. Guardado de cierre no atómico — prioridad alta

`lib/cash-closing-server.ts:saveCashClosingWithServiceClient` inserta primero
`cash_closings`, después `cash_closing_items` y finalmente actualiza
`cash_bill_payments`, mediante peticiones independientes. Un fallo posterior
al primer paso deja un guardado parcial. La ruta envuelve el guardado en un
Promise.race de 20 segundos; ese límite no revierte operaciones ya confirmadas.

Los índices únicos actuales de estas dos tablas solo cubren sus respectivos
IDs. No hay un índice único por restaurante/venta que impida enlaces repetidos.

Una consulta limitada a los dos restaurantes conocidos encontró en El Cruce
37 order_id vinculados a cuatro cierres distintos cada uno (111 enlaces extra).
Las fechas de cierre van de 2026-07-24 16:47:29 UTC a
2026-07-25 05:13:24 UTC. No se encontraron otros grupos duplicados en esa
consulta. Son enlaces históricos repetidos; no significa que se hayan creado
ventas nuevas duplicadas ni demuestra cómo se originaron esos registros.

Propuesta: guardado transaccional con comprobación tenant_id y una clave de
idempotencia; resolver con el propietario el significado de enlaces históricos
antes de cualquier restricción nueva. No se ejecutan migraciones ni se
eliminan/corrigen históricos como parte de esta revisión.

## 2. Catálogo puede bloquear el TPV tras recibir cabeceras — corregido

`lib/pos-cloud-connectivity.ts:fetchPOSBootstrapWithTimeout` cancelaba el
temporizador al recibir Response, sin esperar al contenido. El llamante
`POSTerminal.fetchMenuData` podía quedarse esperando response.json con el
indicador de petición en curso permanentemente activo.

La prueba con un ReadableStream incompleto falló antes de la corrección.
Ahora se recibe el cuerpo dentro del mismo plazo de ocho segundos; si no
termina, devuelve null y permite usar el catálogo local existente. Se conservan
estado HTTP, cabeceras y datos completos. No se añaden consultas/reintentos.

Validación: 480 pruebas en 70 archivos y compilación TypeScript/Next completas,
con 112 páginas estáticas generadas. No requiere migración.

## 3. Ráfagas de lecturas al recuperar el foco — riesgo de carga

En POSTerminal, el catálogo vuelve a consultarse si lleva 30 segundos sin
actualizarse. `/api/pos/bootstrap` hace seis consultas paralelas. Hay además
actualizaciones independientes de pedidos, cierre pendiente y, cuando está
abierto, el corte. Existen guardas de petición en curso y algunos backoffs;
no se afirma que haya un bucle infinito o una recarga completa de navegador.

El menú ya tiene avisos Realtime y un fallback de cinco minutos. Conviene
medir y coordinar las lecturas del retorno, compartir peticiones idénticas y
revisar la frecuencia del catálogo sin retrasar cambios de precio/stock.
No se cambia esa política a ciegas durante esta revisión.

## 4. Análisis y dashboard releen datos históricos — optimización pendiente

`/api/ai/demand-forecast` obtiene pedidos pagados desde el inicio del mes
anterior (o 30 días, lo que sea anterior), incluidos los items, en páginas de
1000, y calcula de nuevo el cierre pendiente. El dashboard también obtiene
ventas/facturas mensuales y varias tablas auxiliares. Los filtros y plazos
existen, pero no hay una caché de resultado compartida entre visitas al análisis.

No es una consulta infinita: tiene paginación y un plazo global. El coste crece
con ventas y con visitantes. Priorizar agregados o una caché breve por tenant y
periodo, con invalidación definida; comprobar cifras antes y después.

## 5. Escrituras e índices de carritos — candidato para reducir IO

`pos-cart-sync.ts` ya aplica debounce y una deduplicación de confirmaciones de
15 segundos. En el servidor, `mutate_pos_cart` reescribe los campos recibidos
incluso si son iguales al estado almacenado. La tabla tiene cinco índices,
incluido updated_at, que se modifica mediante trigger.

La captura de pg_stat_user_tables mostraba cero actualizaciones HOT en
pos_carts. Modificar una columna indexada impide esa optimización de PostgreSQL.
Esto demuestra un coste posible de mantenimiento de índices, no agotamiento
del presupuesto ni una tasa alta durante la caída. No se toman los contadores
acumulados como tráfico del último minuto.

Priorizar evitar UPDATE sin cambios y revisar planes/uso de índices antes de
eliminar o añadir ninguno. Conservar los bloqueos que evitan resucitar carritos.

Referencia: [PostgreSQL HOT](https://www.postgresql.org/docs/17/storage-hot.html).

## 6. Rutas heredadas excluidas como causa activa

El motor offline genérico tiene listeners sin retirar y reintentos antiguos,
pero no se encontró montado en las rutas actuales: OfflineIndicator tampoco
tiene consumidores. El TPV usa pos-sync, con bloqueo por restaurante entre
pestañas, envío secuencial y parada ante el primer fallo.

El antiguo `/api/pos/cash-closing/pending` lee IDs históricos de cierres y tiene
menos límites, pero el TPV actual llama a `/api/pos/cash-closing?mode=pending`,
que usa la RPC optimizada. No se atribuye la caída al código que no se ha
demostrado que se ejecute.

## Límite de las conclusiones

Se ha reproducido y corregido otro bloqueo del cliente y se han identificado
riesgos concretos de carga e integridad. Ninguno demuestra por sí solo la causa
de la indisponibilidad simultánea de Auth, REST y métricas. El reinicio recuperó
el servicio; investigar el host/pool del proveedor sigue pendiente. Esta revisión
no certifica capacidad para veinte negocios ni modifica el plan o los históricos.
