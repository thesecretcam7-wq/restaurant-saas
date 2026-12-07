# Incidente de acceso — 7 diciembre 2026

Proyecto: `csdooyggiuhzovehykna`, región `eu-central-1`. Horas en UTC.

## Captura antes de reiniciar

- 22:17: la portada de Eccofood devuelve 200, acceso del restaurante 503 y
  `/api/pos/cloud-health` 504 con `Supabase timeout`.
- 22:18:30: Auth, REST y endpoint de métricas no responden dentro de ocho
  segundos. El plano de gestión todavía muestra `ACTIVE_HEALTHY`.
- PostgreSQL responde de forma intermitente a las inspecciones; otras
  inspecciones terminan por timeout de conexión. Su arranque anterior era
  2026-12-04 22:22:22 UTC.
- La captura de actividad de 22:18:42 muestra siete clientes inactivos y siete
  conexiones dentro de transacciones: seis `idle in transaction` y una
  `idle in transaction (aborted)`. No hay consultas activas ni esperas de locks
  en esa captura. Esto no demuestra que nunca las hubiera durante el intervalo.
- Una inspección adicional identifica esas siete conexiones como usuario
  `authenticator`, aplicación `PostgREST 14.5`. Las transacciones no abortadas
  tenían edades de 112 a 276 segundos y sus últimas sentencias eran la
  preparación `select set_config(...)`; la abortada tenía `ABORT`. Todas
  mostraban `backend_xid IS NULL`. No se terminaron sesiones individualmente.
- Los logs previos incluyen `PGRST003: Timed out acquiring connection from
  connection pool` y SQLSTATE `57014: canceling statement due to statement
  timeout`, incluso para lecturas pequeñas de `tenants` y configuración.
- Antes del reinicio se conservaron estadísticas acumuladas: la consulta RPC
  principal de órdenes/cierre tenía 868 llamadas, 166.946,4 ms acumulados,
  máximo de 1.711,6 ms, 101 bloques leídos y cero bloques temporales escritos.
  La lectura principal de órdenes tenía 3.448 llamadas, 92.587 ms acumulados,
  máximo de 2.757,1 ms y 393 bloques leídos. Estos totales abarcan desde el
  reinicio del 4 de diciembre; no son consumo del minuto del fallo.

La evidencia identifica indisponibilidad de conexiones en el servicio de datos
y transacciones inactivas retenidas durante el bloqueo. No establece por qué
PostgREST quedó en ese estado, ni prueba agotamiento de memoria, del presupuesto
de disco o una consulta concreta como causa raíz.

## Recuperación

Se utilizó el reinicio oficial desde el panel, con la autorización previa del
propietario para recuperar el servicio. El plano de gestión confirmó
`RESTARTING`. No se cambiaron roles, RLS, índices, timeouts globales, datos
financieros o plan; no se vació ninguna cola local del TPV.

PostgreSQL inició de nuevo a las 22:27:42 UTC. Hubo un intervalo adicional de
arranque de PostgREST con PGRST002 (caché de esquema no disponible); los logs
confirman que dicha caché cargó a las 22:29:15 UTC. Por eso no se declaró
recuperado el servicio solo por el estado ACTIVE_HEALTHY del plano de gestión.

A las 22:29–22:30 se comprobaron respuestas 200 en Auth, REST, métricas,
acceso de El Cruce, login de administración, acceso de Parrilla Burgers y
comprobación de nube de ambos TPV. La captura SQL de 22:30:30 registra cero
transacciones inactivas retenidas y cero esperas de locks. No se hicieron
ventas ni cierres de prueba en producción. La recuperación no establece una
solución definitiva para la causa de los incidentes recurrentes.

## Informe preparado para soporte de Supabase

### Patrón de aproximadamente tres días

El propietario señala recurrencia de unos tres días. El incidente registrado
el 4 de diciembre y el del 7 encajan con aproximadamente 72 horas. Dos puntos
no demuestran una periodicidad fija ni identifican su causa.

Comprobación de 2026-12-07 23:21 UTC (8 de diciembre, 00:21 en Madrid):
Auth, REST y métricas responden 200; no se observan transacciones retenidas.
PostgREST mantiene diez conexiones inactivas de unos 52 minutos de edad.
`max_connections` es 60. Los valores consultados de
`idle_in_transaction_session_timeout` e `idle_session_timeout` son cero;
las configuraciones de los roles inspeccionados solo muestran límites de
sentencias de 3/8 segundos, sin un límite adicional para transacciones
inactivas. No se modifican esos parámetros. Una sentencia limitada y una
transacción inactiva son condiciones diferentes.

La captura de memoria posterior al reinicio muestra 411,3 MiB totales,
223,7 MiB disponibles, 293,8 MiB en swap y cero OOM kills en el contador
observado. No demuestra qué sucedió antes del bloqueo. La búsqueda en código
no localiza un temporizador explícito de 72 horas que explique el fallo.

Solicitar al proveedor también la configuración efectiva del ciclo de vida
del pool de PostgREST (`db-pool-max-lifetime` y límites de inactividad), su
consumo de memoria por proceso a lo largo de los días y los timeouts de
transacciones. La configuración de entorno de ese proceso no se puede deducir
de la configuración SQL de un rol. No se aplica un cambio global sin validar
su comportamiento sobre las operaciones del SaaS.

Incidente recurrente en el proyecto anterior: Auth, REST y métricas se atascan
simultáneamente aunque el plano de gestión diga ACTIVE_HEALTHY. Durante el
incidente se observan siete conexiones de PostgREST 14.5 retenidas en
transacciones inactivas, normalmente justo después de `set_config`, y errores
PGRST003 en lecturas pequeñas. Solicitamos revisar el estado del proceso
PostgREST, sus conexiones, memoria/cgroup, presión de IO y registros de
infraestructura del intervalo 2026-12-07 22:00–22:23 UTC, y contrastar con el
incidente previo del 2026-12-04. No solicitamos aumento de plan ni cambios de
permisos. No se adjuntan credenciales ni datos de clientes.

Este informe está preparado localmente. **No se ha enviado a terceros.**

Evidencia detallada local, fuera de Git:
`output/supabase-incidents/2026-12-07/before-restart.json` y
`output/supabase-incidents/2026-12-07T22-18-30.505Z.jsonl`.

Referencia técnica: [pool de conexiones de PostgREST](https://docs.postgrest.org/en/v14/references/connection_pool.html).

## Investigación posterior y límites de la conclusión

Se revisaron las funciones públicas de carritos, inventario y cierre: no se
localizó un bucle explícito ni excepciones 40001/40P01 en ellas. Los pocos
rollbacks observados después del reinicio no apoyan una tormenta de reintentos
por serialización en ese intervalo. Esto no descarta cualquier fallo del proceso.
El SDK instalado reintenta 503/520 y errores de red, pero no HTTP 500; no se
introduce una supuesta corrección de reintentos de 500.

Los logs del 7 de diciembre muestran cancelaciones por timeout desde las
19:53 UTC y errores de adquisición de pool desde las 20:32 UTC. La degradación
precede al aviso del usuario. El mensaje `Thread killed by timeout manager`
también aparece con el servicio recuperado: su frecuencia no se considera
por sí sola una prueba de caída o de consultas de negocio fallidas.

La consulta posterior de `pg_stat_database` no muestra archivos temporales
en ninguna base de datos. No reproduce el problema de desbordamiento del
exportador comunicado por otro usuario en la incidencia pública #52457 de
Supabase. No se modifica `work_mem` ni se desactiva el exportador.

En el panel, las cuotas mensuales visibles estaban por debajo del límite:
base de datos 15 %, almacenamiento 31 %, egress 9 %, logs ingeridos 37 %.
El aviso de fin del período de gracia no demuestra una restricción activa.
Las gráficas de cuatro horas consultadas no mostraban saturación del número
total de conexiones, IOPS o throughput; su agregación puede ocultar ráfagas.
El pool de PostgREST puede agotarse aunque el límite total de PostgreSQL no.

La reserva de memoria sí aparece marcada como SEVERE. Una muestra directa
a las 23:38 UTC registra Committed_AS=1.386.926.080 bytes y
CommitLimit=1.289.392.128 bytes, unos 233 MB disponibles, unos 300 MB en swap
y cero OOM kills observados. La reserva supera el límite calculado incluso
con Auth/REST funcionando; no basta para atribuir la caída a falta de RAM.
El valor de memoria comprometida y la RAM residente no son intercambiables.

La captura de 23:39 UTC muestra las diez conexiones de PostgREST inactivas
fuera de transacción; las conexiones del resto de servicios también están
inactivas, salvo la consulta administrativa de diagnóstico.

### Cambios de diagnóstico

- Registros del servidor `[supabase-failure]` al recibir fallos reales de Auth
  o lecturas REST: servicio, tipo, duración, estado HTTP y, cuando estén
  disponibles, código de error y UUID de correlación del proveedor.
- Se excluyen URL, query string, tenant, usuarios, credenciales, cuerpos y
  mensajes de error. Máximo un registro por servicio/tipo cada minuto por
  instancia; los reintentos contestados localmente no generan registros.
- Las escrituras, las respuestas HTTP y la política de reintentos conservan
  su comportamiento. Un fallo del registrador no se propaga al TPV.
- El capturador manual añade memoria comprometida/límite, memoria disponible,
  swap, códigos y correlación; elimina etiquetas no autorizadas del exportador
  y no calcula tasas atravesando un reinicio del host.
- `docs/operations/supabase-readonly-snapshot.sql` permite capturar actividad y
  contadores una sola vez, con límites locales y sin datos de clientes.

No se ha establecido una causa raíz ni se promete evitar otra caída con estas
trazas. Falta correlacionar el próximo bloqueo o los datos internos históricos
del proveedor con memoria por proceso, presión de disco y estado del pool.
La revisión del proveedor solicitada en el borrador sigue pendiente de envío
y de autorización. No hay un monitor de 72 horas instalado ni reinicios
automáticos. No se requiere migración para estos cambios.

Referencia: [memoria en los informes de Supabase](https://supabase.com/docs/guides/observability/reports#memory-commitment).

### Validación de los cambios

- 474 pruebas de Vitest en 69 archivos superadas: incluyen acceso, ventas,
  cierres, stock, carritos, sincronización y aislamiento de restaurantes.
- Tres pruebas adicionales del capturador (`node --test
  scripts/__tests__/supabase-metrics.test.mjs`) superadas: etiquetas privadas,
  distinción reserva/RAM y contadores reiniciados.
- `npm run build` completado, comprobación TypeScript y 112 páginas estáticas.
- Siete rutas comprobadas sobre la compilación local de producción: portada,
  planes, restaurante, menú, carta, acceso y login devolvieron 200.
- El SQL de captura se ejecutó en una transacción de solo lectura y rollback.
- Tres muestras de 23:42–23:44 UTC: Auth, REST y métricas respondieron 200 en
  las nueve comprobaciones. Reserva/límite 107,4–108,2 % con el servicio
  respondiendo: no se interpreta ese porcentaje como causa confirmada.

Estas verificaciones no reproducen una retención de conexiones tras tres días
ni certifican capacidad para veinte negocios. No se hicieron ventas, pagos,
cierres ni pruebas de carga en producción.
