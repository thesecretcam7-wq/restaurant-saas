# Carta QR y recuperación de acceso — 4 diciembre 2026

## UI/UX de la carta

La ruta `/[restaurante]/carta` conserva las mismas consultas, filtros por
restaurante, disponibilidad, orden, precios y moneda. La presentación se separa
en `QrMenuView`, con CSS Modules limitado a la carta. No se toca el TPV ni la
tienda de pedidos para cambiar su aspecto.

- Dirección final moderna y juvenil: tipografía sans serif de mayor peso,
  blanco mineral, carbón y acentos lima suave. Tarjetas redondeadas, precios
  claros y controles táctiles; respeta el tema claro u oscuro de cada negocio.
- Identidad del restaurante y fotos ya configuradas; sin imágenes ni reseñas
  inventadas. La carta sin fotografías sigue siendo una carta de texto legible.
- Cada categoría es un botón: solo se muestra su contenido, sin una lista
  completa de todas las secciones. Pestañas accesibles con flechas de teclado,
  Home y End; encabezado y selector de categoría permanecen visibles. El cambio
  de categoría es local y no consulta Supabase.
- Nombres y descripciones completos, precios separados de las fotos,
  selección de destacados y opciones desplegables con todos los adicionales.
- Etiquetas en los cinco idiomas disponibles. Sin fuentes remotas, librerías
  nuevas, peticiones extra a Supabase ni suscripciones nuevas.

Verificación con componente real y datos aislados en 320, 390, 768 y 1440 px,
en ambos temas: sin desbordamientos, enlaces de categorías, adicionales,
ausencia de fotos y estado vacío. Inspección adicional de la carta real de
El Cruce desde el servidor local tras recuperar Supabase.

## Incidente de acceso: hechos y límites

Horas de esta sección en UTC. Proyecto `csdooyggiuhzovehykna`.

- Aproximadamente 22:14: la portada pública responde 200, pero acceso, login y
  carta del restaurante responden 503. La comprobación de nube del TPV responde
  504. Auth, REST e incluso una consulta de actividad de PostgreSQL agotan sus
  tiempos. El plano de gestión todavía decía `ACTIVE_HEALTHY`.
- Logs previos muestran `Thread killed by timeout manager` en PostgREST y
  `error finding user: context canceled` en Auth. El panel muestra advertencia
  de Disk IO Budget. Estos datos no identifican por sí solos la causa raíz.
- El reinicio oficial, autorizado previamente por el propietario para recuperar
  el servicio, se confirma en el panel. El estado pasa a `RESTARTING`; no se
  pausa, restaura una copia, borra información ni cambia el plan.
- PostgreSQL vuelve a iniciar a las 22:22:22 UTC. Los sondeos posteriores dan
  200 en Auth, REST, acceso, login y comprobación de nube del TPV.
- La captura SQL de las 22:27 muestra 14 conexiones de cliente inactivas, sin
  acumulación de consultas de cliente activas ni bloqueos. Los slots de
  replicación retienen 56 bytes cada uno en esa captura. Esto describe el estado
  recuperado, no el estado exacto durante el bloqueo.
- `pg_stat_statements` se reinicia a las 22:22:22: sus costes posteriores no
  reconstruyen la carga previa. En los registros edge disponibles de
  21:40–22:15, el máximo por minuto es 74 solicitudes. El último edge disponible
  del intervalo es de 22:05; hay un hueco de observación y no se concluye que no
  hubiese tráfico posterior. No hay prueba de una avalancha por los dos usuarios.
- La comprobación de salud del proveedor después del reinicio devuelve cero
  avisos actuales; no invalida los timeouts comprobados durante el incidente.
- La configuración versionada de Vercel programa notificaciones a las 09:00
  UTC; eso no coincide con este intervalo. No se ve `cron.job` en esta base.

La causa de las caídas diarias permanece **sin confirmar**. Un reinicio o una
mejora aislada no se presentan como una solución definitiva. No se cambia RLS,
el esquema, los datos financieros ni el tamaño de la instancia.

## Corrección segura del cierre

Al guardar, el TPV hacía un GET del corte inmediatamente antes del POST. El POST
ya valida acceso y recalcula los mismos datos. Se elimina únicamente el GET
redundante y se utilizan los totales devueltos por el servidor, como antes.
Se mantienen las comprobaciones de conexión/sincronización, el guardado, la
impresión, los límites de espera y la advertencia de confirmación incierta.
No se cambia la consulta SQL ni se afirma que esta duplicación provocase la caída.

La prueba de navegador cuenta las lecturas justo antes del POST y comprueba
que no se repite el GET. Mantiene además los casos de doble pulsación,
pantalla completa, móvil, errores, impresión y respuesta no confirmada.

## Captura de evidencias

`scripts/diagnose-supabase.mjs` permite una captura local acotada de salud,
memoria, CPU, disco y swap, con tasas entre muestras y archivos JSONL en
`output/supabase-incidents`. Usa las credenciales locales sin imprimirlas ni
guardar datos de clientes. Por defecto hace una sola muestra; limita las
repeticiones a 60 y el intervalo mínimo a un minuto. No se ejecuta en cada TPV
ni añade un sondeo a la aplicación publicada.

Ejemplo: `node scripts/diagnose-supabase.mjs --samples=5 --interval=60000`.
Si se necesita estudiar un nuevo bloqueo, conviene iniciar la captura antes y
conservar los resultados antes de reiniciar, junto con los logs del proveedor.
Las métricas de disco son contadores acumulados: no se interpretan como
consumo del incidente sin calcular el intervalo. Una muestra posterior no
demuestra falta de memoria anterior.

La captura ejecutada de 22:29:32 a 22:33:37 UTC contiene cinco muestras;
Auth, REST y métricas responden 200 en todas. Las primeras tasas observadas
incluyen intercambio con swap y espera de IO, con CPU mayoritariamente
inactiva. Se conserva como pista posterior al reinicio, no como prueba de lo
ocurrido antes. Los JSONL locales no se publican en Git.

Verificación final: 468 pruebas unitarias en 68 archivos; compilación de
producción y TypeScript; ocho combinaciones visuales de carta; cierres reales
de React con API simulada en móvil, ventana y pantalla completa; corte offline
en dos resoluciones con IndexedDB real. Ninguna crea ventas o cierres en producción.

No requiere migraciones ni acciones sobre los datos. El rediseño y la
optimización se publican tras compilar y verificar las pruebas.
