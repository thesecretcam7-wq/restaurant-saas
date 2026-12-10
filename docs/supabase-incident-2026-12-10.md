# Incidente del 10 de diciembre de 2026 y retorno a la pestaña

Horas UTC; sumar una hora para Madrid.

El propietario observa fallos al volver a una pestaña que había dejado en
segundo plano. Se investigan por separado la renovación de sesión en el
navegador y la indisponibilidad de los servicios del proveedor.

## Estado antes del reinicio

- 19:13:30: Auth, REST y métricas no contestan en ocho segundos desde el equipo
  de diagnóstico. No se trata únicamente del indicador de conexión de un TPV.
- PostgreSQL todavía responde a la consulta administrativa de 19:13:38.
  Arrancó por última vez el 7 de diciembre a las 22:27:42 UTC.
- La captura muestra cinco conexiones: PostgREST, pgbouncer, administrador,
  exportador y la consulta de gestión. No hay transacciones inactivas retenidas
  ni consultas esperando locks en esa captura. **No reproduce las siete
  transacciones retenidas del incidente anterior.**
- Los logs de 18:40–19:14 muestran fallos de carga de esquema y consulta de
  versión de PostgREST por SQLSTATE 57014. Auth falla al buscar refresh tokens,
  incluso al conectar desde su servicio a PostgreSQL en localhost. Esto no es
  una prueba de contraseña incorrecta ni de desconexión de la red del cliente.
- Las estadísticas acumuladas desde el 7 de diciembre siguen mostrando pocas
  lecturas físicas y cero bloques temporales en las consultas principales
  inspeccionadas. No describen por sí solas el minuto de la caída.

Se solicita el reinicio oficial alrededor de las 19:15–19:16 UTC, con la
autorización existente para recuperar el servicio. El plano de gestión confirma
RESTARTING. No se cambian plan, RLS ni datos financieros. A las 19:17 todavía
no responde la API; el reinicio solicitado no implica recuperación confirmada.

Capturas locales, fuera de Git:
`output/supabase-incidents/2026-12-10T19-13-30.242Z.jsonl` y
`output/supabase-incidents/2026-12-10T19-17-43.991Z.jsonl`.

## Fallo de código reproducido

La aplicación arrancaba el refresco automático del SDK y también gestionaba
manualmente online/offline/visibilitychange con llamadas asíncronas no
serializadas a startAutoRefresh y stopAutoRefresh. La inicialización del SDK
también puede instalar su propio manejador de visibilidad después de una
llamada manual temprana.

Reproducción aislada con el SDK instalado, sin conexión a Supabase:

1. Inicializar un cliente con refresco automático desactivado y sin sesión.
2. Ejecutar dos startAutoRefresh simultáneamente.
3. Se crean dos intervalos.
4. Ejecutar stopAutoRefresh: permanece un intervalo sin cancelar.

Los intervalos duplicados pueden acumularse y generar trabajo de recuperación
innecesario. Esta reproducción demuestra un fallo de ciclo de vida del cliente;
no demuestra que esos intervalos sean la causa única de la caída del servidor.

## Corrección

- Inicializar el cliente con autoRefreshToken=false; un único controlador de
  la aplicación se encarga del refresco proactivo.
- Esperar a initialize antes de tomar el control: start/stop eliminan entonces
  el manejador de visibilidad que instaló el SDK.
- Serializar start/stop, ignorar estados repetidos y aplicar el último estado
  online/visible si cambia mientras hay una transición en curso.
- Conservar el comportamiento de renovación, credenciales persistidas y acceso
  entre restaurantes. No se añade polling ni se realizan escrituras de negocio.
- Un error de inicialización no dispara un bucle de reintentos; un evento
  posterior puede volver a intentarlo.

Pruebas con el SDK real verifican 30 ciclos de retorno/ocultación, diez avisos
simultáneos por ciclo, un solo intervalo activo y ninguno al ocultarse. Otra
prueba comprueba que una sesión persistida próxima a caducar se renueva una
sola vez y conserva sus nuevas credenciales.

Referencia: [gestión de autoRefresh en Supabase](https://supabase.com/docs/reference/javascript/auth-startautorefresh).

No requiere migración ni cambios de plan. La investigación de infraestructura
permanece abierta; no se ha enviado el informe de soporte pendiente de permiso.

## Validación

- Compilación de producción correcta, TypeScript y 112 páginas estáticas.
- Pruebas con el SDK real: sin acceso a la base de datos de producción.
- Regresión de sesión offline: el token persistido se conserva tras fallos
  temporales; siguen pasando las pruebas existentes de protección de red.
- No se han realizado ventas ni cierres de prueba en producción.
