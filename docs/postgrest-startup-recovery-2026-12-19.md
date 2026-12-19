# Recuperación de PostgREST y presupuesto de arranque

## Evidencia

El 19 de diciembre Auth, REST y las métricas del servidor dejaron de responder.
El estado administrativo ACTIVE_HEALTHY no representaba la disponibilidad real.
Una pausa solicitada quedó en PAUSING y regresó a ACTIVE_HEALTHY sin completar
la pausa ni recuperar el servicio. Se notificó la incidencia a soporte desde
el hilo existente, con autorización expresa del propietario.

Un reinicio directo desde el panel fue aceptado y PostgreSQL arrancó a las
11:39:33 UTC. Las lecturas directas del restaurante y de una cuenta pendiente
funcionaban, pero REST seguía devolviendo 503/PGRST002. Los registros de
PostgREST 14.5 mostraban SQLSTATE 57014 en consultas internas de catálogo,
relaciones, configuración y `SELECT name FROM pg_timezone_names`.

Se comprobó que authenticator tenía un límite de 8 segundos. Sus únicos roles
miembros eran anon (3s), authenticated (8s) y service_role (sin valor explícito,
por lo que heredaba los 8s según la documentación de Supabase).

## Ajuste aplicado

Migración `20261219115041_postgrest_startup_timeout_budget`:

- authenticator: 30s para permitir completar consultas internas de arranque.
- service_role: 8s explícitos si no tenía un valor propio, conservando el
  presupuesto efectivo anterior para las consultas de la aplicación.
- anon (3s), authenticated (8s), lock_timeout y permisos quedan iguales.
- Se envía la notificación estándar de recarga de configuración de PostgREST.

No modifica datos comerciales, importes, impuestos, pagos, existencias, series
de facturación, RLS ni pertenencias de roles. No cambia el plan ni el hardware.
Las consultas internas pueden ocupar más tiempo, hasta 30s; los presupuestos
de las consultas de la aplicación se mantienen limitados.

Referencia: [Timeouts de Supabase](https://supabase.com/docs/guides/database/postgres/timeouts).

## Verificación y límites

El registro local ya muestra Auth, REST y métricas correctos a las 11:50:17 UTC,
antes de aplicar la migración a las 11:50:41. Por tanto, la recuperación de esta
incidencia ya se había producido con el reinicio y calentamiento del servicio;
no se atribuye al cambio de timeout. El cambio añade margen frente al fallo de
arranque observado, pero su capacidad para evitar futuras caídas no está probada.

Las comprobaciones posteriores a la migración, a las 11:50 UTC,
devolvieron 200 en Auth, REST y la comprobación de conexión del TPV. También
pasaron el acceso y catálogo de ambos negocios, la lectura del corte de caja
y la comprobación de su esquema de confirmación. Se verificaron los cuatro
presupuestos efectivos configurados y RLS de las tablas comerciales principales.
Los asesores de seguridad, rendimiento y salud completaron sus comprobaciones
sin advertencias nuevas; permanecen las advertencias anteriores.

No se crearon cobros ficticios para probar producción. La cuenta pendiente
revisada conserva sus once comandas, importe y estado. La aplicación no cambia:
esta corrección solo añade una migración de configuración y este documento.

Esto documenta un obstáculo comprobado de la recuperación de la API. No demuestra
por sí solo qué inició el agotamiento anterior del servidor ni garantiza que no
vuelva a ocurrir. El reinicio y el calentamiento del catálogo también intervienen
en la recuperación observada. Se restableció el registro local de disponibilidad
y recursos, que necesita el ordenador encendido y conectado para seguir tomando
muestras. No envía mensajes ni reinicia proyectos automáticamente.

## Reversión

En este proyecto service_role no tenía un límite explícito previamente. Para
restaurar exactamente esos valores si fuera necesario:

```sql
alter role authenticator set statement_timeout='8s';
alter role service_role reset statement_timeout;
notify pgrst, 'reload config';
```

En otro entorno con un valor explícito previo de service_role, conservar ese
valor al revertir. No se requiere modificar ni restaurar datos comerciales.
