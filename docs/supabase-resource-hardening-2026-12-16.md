# Reducción de carga de Supabase — 16 de diciembre de 2026

## Diagnóstico confirmado y alcance

Supabase respondió al caso SU-598813 el 15 de diciembre, a las 22:27 de Madrid.
Según sus métricas del incidente, el saldo de ráfaga de disco llegó a 0 %, la
espera de I/O alcanzó 84,7 %, el disco del sistema estuvo ocupado un 82 % y
el uso de swap llegó a 525 MB sobre una instancia con 431 MB de RAM. El
proveedor descartó la saturación de conexiones como factor de esa caída.
Esto identifica agotamiento de recursos; no identifica una consulta concreta
como desencadenante de todos los incidentes.

El usuario decidió conservar el plan Free y optimizar primero. No se contrató
Pro/Micro, no se cambió la configuración del host y no se reinició el proyecto.
La ampliación recomendada por soporte queda fuera de esta intervención.

## Cambios aplicados

1. La lectura versionada `get_unclosed_cash_orders_for_closing` vuelve a usar
   SQL fijo con `EXECUTE ... USING`, igual que la RPC original optimizada en
   noviembre. La versión añadida en diciembre había vuelto a `LANGUAGE sql`.
   Se conservan columnas, parámetros, filtros, orden, límites, revisiones y
   autorización exclusiva del servidor. No se concatena entrada del usuario.
2. Se optimizaron 18 políticas en diez tablas de catálogo, inventario,
   reservas, clientes, auditoría e impresoras. Solo se envolvió la identidad
   constante en `(select auth.uid())`; se mantienen roles, comandos,
   predicados, comprobaciones implícitas de escritura y RLS.
3. Se retiraron tres índices secundarios exactamente duplicados de
   `order_items`: `idx_order_items_created_at`, `idx_order_items_order_id` y
   `idx_order_items_tenant_id`. Permanecen sus equivalentes sin esos sufijos.
   La migración comprueba tabla, claves, operadores, opciones, predicados,
   validez y ausencia de restricciones dependientes antes de retirar cada uno.
   Rechaza una pareja distinta y limita la espera por bloqueo a tres segundos.
   Se evita mantener tres copias adicionales de índices en cada inserción.
4. La portada pública evita consultar ventas para visitantes sin una cookie
   de sesión de ese proyecto: RLS ya devolvía cero filas a esos visitantes.
   Con cookie se conserva el cliente SSR y la consulta anterior, con filtro
   por restaurante, últimos 30 días y máximo de 500 pedidos. La cookie solo
   permite intentar una lectura: no autoriza ni eleva permisos. No se comparte
   ni se almacena en caché un resultado financiero.
5. Se añadió un monitor local de solo lectura con plazo máximo, exclusión de
   instancias duplicadas y muestras cada cinco minutos. Recoge salud de Auth,
   una lectura REST de cero filas y métricas permitidas del host. Calcula tasas
   de espera de I/O, ocupación por dispositivo, intercambio de memoria y OOM.
   No confunde memoria comprometida con RAM residente, ni contadores acumulados
   con actividad reciente. No conserva cuerpos de errores, SQL, credenciales ni
   etiquetas arbitrarias del exportador. No envía correos ni reinicia servicios.

No se añadieron índices nuevos por las advertencias de claves foráneas sin
examinar un plan que los justificase. No se cambiaron políticas internas de
Supabase ni procesos de Realtime, ni se alteraron estados históricos de cocina.

## Verificación

- 508 pruebas en 79 archivos correctas; seis pruebas adicionales del monitor.
- TypeScript y compilación Next.js correctos, con 112 páginas estáticas.
- PostgreSQL local con datos ficticios: equivalencia de lecturas, fechas,
  páginas y límites; aislamiento entre restaurantes; duplicados históricos
  conservados; migraciones repetibles; rechazo ante índices diferentes y
  rechazo al intentar trasladar inventario a otro restaurante.
- Se repitieron 14 pruebas relevantes después de sincronizar los identificadores
  de migración con el historial real de Supabase.
- Producción, solo lectura: seis comparaciones `EXCEPT ALL` en ambos sentidos
  entre la RPC y su SELECT de referencia coinciden, incluyendo segunda página
  y filtro de pago, para El Cruce y Parrilla Burgers. Se utilizó la misma
  instantánea SQL para cada comparación.
- Recuentos, importes, impuestos y huellas agregadas de filas anteriores al
  15 de diciembre coinciden antes/después en ventas, productos vendidos,
  facturas pagadas, cierres y sus vínculos. La fecha excluye ventas que los
  negocios puedan estar registrando durante la revisión. No se escribieron
  ventas, facturas ni cierres de prueba en producción.
- Visibilidad real antes/después idéntica en las diez tablas para ambos
  propietarios, una identidad ajena y un visitante anónimo. El catálogo
  público mantiene su visibilidad pública anterior.
- Asesores: `auth_rls_initplan` baja de 47 a 29; desaparecen los tres avisos
  de índices duplicados. Los otros avisos no se dan por resueltos; no todos
  prueban carga relevante para el incidente.
- Acceso, catálogo, salud y RPC de corte de ambos comercios responden HTTP 200.
- Navegador aislado: corte consultable sin guardar, un guardado por pulsación,
  teclados táctiles, pantalla completa, móvil, errores visibles, reintento y
  confirmación ambigua sin reintento automático.
- Sincronización real de IndexedDB con API simulada: 20 negocios, 40 pestañas y
  200 ventas conservadas ante caída y respuesta ambigua, sin duplicados al
  recuperar el servicio. No es una prueba de capacidad real de Supabase.

## Rendimiento: resultados y límites

Las estadísticas acumuladas desde el 7 de diciembre mostraban 1.587 llamadas
a la lectura versionada, 169,13 ms de media y 268,4 segundos totales. No son
una medida del último minuto. Los registros del intervalo de 24 horas revisado
mostraron 306 llamadas a esa RPC, 2.918 a órdenes y 4.002 a restaurantes.

Una muestra acotada de la ventana del 16 de noviembre al 17 de diciembre pasó
de 277,198 a 85,741 ms en El Cruce y de 25,977 a 69,664 ms en Parrilla Burgers.
Los resultados son idénticos, pero los tiempos son variables: no se atribuye
un porcentaje general de mejora a estas dos muestras, afectadas por caché,
planificación y actividad del host. La reducción de mantenimiento de índices,
comprobaciones de identidad y consultas públicas vacías sí es estructural.

Antes de los cambios se observó aproximadamente 50–53 % de RAM disponible.
La primera muestra del monitor posterior tenía 56,9 % disponible y unos
314 MiB de swap ocupada. La ocupación de swap por sí sola no prueba intercambio
activo. Hace falta comparar sus tasas en actividad normal y durante un pico;
no se garantiza estabilidad permanente ni capacidad para veinte negocios en Nano.

## Migraciones y despliegue

Aplicadas en producción, con los mismos identificadores del repositorio:

- `20261216190748_restore_versioned_closing_custom_plans`
- `20261216190755_optimize_catalog_inventory_auth_initplans`
- `20261216191229_remove_verified_duplicate_order_item_indexes`

La aplicación anterior es compatible con estas migraciones. Revertir la
aplicación no requiere borrar ninguna tabla, restaurar duplicados ni modificar
importes. Las comprobaciones de esquema detienen una migración ante diferencias.

El monitor se inició en este ordenador el 16 de diciembre a las 20:15 de Madrid,
con fin previsto el 20 de diciembre a las 20:15. Solo registra mientras el
ordenador está encendido, conectado y el proceso sigue activo. No es un servicio
de vigilancia permanente ni una alerta remota. Sus archivos y evidencia local
se guardan en `output/supabase-incidents/`, excluidos de este commit.

Para otra captura acotada, desde la raíz y con las credenciales locales ya
configuradas: `node scripts/monitor-supabase.mjs --hours=96`. Si queda un archivo
de bloqueo tras un apagado, comprobar primero el PID registrado y que el monitor
ya no está activo antes de retirarlo. No iniciar monitores duplicados ni aumentar
la frecuencia durante una caída.
