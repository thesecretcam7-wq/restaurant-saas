# Protección de cierres y reducción de carga — 10 diciembre 2026

## Alcance y datos conservados

La actualización protege operaciones futuras. No borra ventas, facturas,
carritos ni cierres, y no reconcilia automáticamente los enlaces repetidos de
julio. Las migraciones no contienen actualizaciones de importes históricos.
Se mantienen el plan y RLS, y el acceso permanece acotado a cada restaurante.

## Cierre transaccional e identificación de reintentos

- El cálculo sigue realizándose en el servidor después de autorizar al usuario
  para el tenant. El cliente no puede enviar sus propios totales.
- Una RPC guarda cabecera, enlaces de ventas, facturas y confirmación de la
  solicitud en una transacción. Si un paso falla, los anteriores se revierten.
- El bloqueo se limita al restaurante. Ventas y facturas se bloquean en orden
  estable y se comprueba su revisión antes de guardar. Si ya están cerradas o
  cambiaron desde la lectura, se rechaza la operación sin un cierre parcial.
- El TPV conserva un UUID por tenant y modo en localStorage hasta recibir una
  confirmación válida. Navegar, perder conexión o recargar no descarta ese UUID.
- Un reintento devuelve el cierre originalmente confirmado. No sobrescribe el
  recuento de efectivo aunque el usuario haya cambiado el formulario después
  de una respuesta incierta. El TPV indica que recuperó la confirmación original.
- Las confirmaciones se almacenan en una tabla con RLS habilitada y permisos
  exclusivos del service_role; el endpoint vuelve a autorizar cada consulta.
- La lectura versionada conserva el contrato de la RPC antigua y añade
  updated_at para comprobar revisiones. Los clientes anteriores siguen pudiendo
  leer su función original.
- Las facturas del corte se paginan sin el límite silencioso anterior de 500.
  Se mantienen los cierres sin ventas y las consultas de corte offline.

## Historial repetido y protección de nuevas inserciones

La columna nullable pos_guarded queda NULL en los enlaces existentes. El índice
único por tenant/venta solo incluye nuevas filas marcadas por el trigger.
Este comprueba también el restaurante de venta y cierre y rechaza enlaces
nuevos a ventas que ya figuraban en cierres históricos. Así se protege el futuro
sin eliminar los 37 pedidos con enlaces repetidos del 24–25 de julio.

## Lecturas y carga del TPV

- Catálogo, análisis, cortes GET y lecturas mensuales del dashboard comparten
  consultas idénticas que estén en curso, con claves por tenant y parámetros.
  No se reutilizan resultados financieros completados como una caché temporal.
- Cada petición privada se autoriza antes de compartir datos. Cancelar una
  pestaña no corta la lectura de otra; cuando no quedan consumidores, se cancela
  el trabajo. Los plazos y el tamaño del mapa son acotados.
- Al recuperar el foco se agrupan los eventos duplicados y se escalonan pedidos,
  cortes y catálogo. Los avisos Realtime siguen actualizando cambios y los
  temporizadores se cancelan al salir de la pantalla.
- El análisis solo descarga items de los últimos treinta días; las filas más
  antiguas de la comparativa mensual contienen los campos necesarios para sus
  totales. No se suprimen ventas ni se altera la ventana temporal.
- Un carrito idéntico devuelve su confirmación sin UPDATE, sin tocar updated_at
  ni sus índices. Se mantienen los bloqueos, ámbitos de tenant y sesión, y la
  protección que evita recuperar un carrito ya abandonado.

## Verificación y límites

Se utiliza PostgreSQL local PGlite, como dependencia de desarrollo, para probar
las migraciones con datos ficticios. No se realizan ventas ni cierres sintéticos
en producción. PGlite serializa conexiones: las pruebas no son una medida de
capacidad ni una simulación de veinte negocios. En PostgreSQL real, la exclusión
se apoya además en bloqueos transaccionales y un índice único para nuevas filas.

Pruebas relevantes:

- fallo al final del cierre: cero cabeceras, enlaces o confirmaciones parciales;
- misma solicitud repetida: una confirmación, importes originales intactos;
- rechazo de otro tenant, revisión cambiada o venta ya cerrada;
- cálculo real del servidor y llamada RPC contra la base local;
- conservación de importes e impuestos, incluidos los totales de entregas;
- enlaces históricos idénticos antes/después de aplicar la migración;
- treinta estados de carrito idénticos conservan la misma fecha de escritura;
- diez arranques simultáneos de catálogo: seis consultas en vez de sesenta;
- cancelación entre consumidores y de las seis lecturas al salir del catálogo,
  sin conservar resultados financieros antiguos;
- equivalencia de la comparación mensual y lectura de 501 facturas completas.

La causa de la indisponibilidad conjunta de Auth, REST y métricas todavía no está
demostrada. Estos cambios corrigen los defectos reproducidos y reducen trabajo;
no sustituyen la investigación del host/pool de Supabase ni garantizan que la
infraestructura no vuelva a fallar.

## Resultado de la validación

- 502 pruebas de Vitest en 77 archivos superadas.
- Compilación Next.js, TypeScript y 112 páginas estáticas completadas.
- Migraciones aplicadas: 20261210202617_atomic_pos_cash_closing y
  20261210202630_skip_unchanged_pos_cart_writes.
- Comparación en producción, de solo lectura y con la misma instantánea SQL:
  las funciones vieja/nueva devuelven 114/114 registros en El Cruce y 16/16 en
  Parrilla Burgers. EXCEPT ALL en ambos sentidos confirma igualdad de todos los
  campos previos; la nueva añade únicamente la revisión updated_at.
- RLS confirmado en la tabla de confirmaciones; anon/authenticated no pueden
  ejecutar la RPC de guardado ni leer dichas confirmaciones. Service_role sí.
- Índice único de nuevas filas válido; 37 pedidos con enlaces históricos
  repetidos conservados. Cero cierres de prueba creados en producción.

## Despliegue y recuperación

Aplicar las dos migraciones aditivas antes de publicar la aplicación. La primera
crea la RPC de cierre, la lectura versionada, la tabla privada de confirmaciones
y la protección de futuras inserciones. La segunda evita UPDATE idénticos de
carritos. Ambas fijan un lock_timeout local de tres segundos para evitar esperar
indefinidamente por bloqueos; no cambian timeouts globales.

Conservar los registros de confirmación y las nuevas marcas aunque se revierta
la aplicación. No ejecutar DROP, DELETE o una limpieza del historial como plan
de recuperación. La función previa de carritos sigue versionada en
20261112203253_server_pos_cart_mutations.sql. Una reversión del endpoint de cierre
reintroduciría su antiguo guardado por pasos; debe corregirse o deshabilitarse
ese guardado antes de permitir reintentos bajo la versión anterior.
