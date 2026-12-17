# Inventario sencillo por producto

La vista inicial muestra los artículos con descuento automático, sus existencias
y un botón **Añadir unidades**. Permite elegir un producto ya creado en el menú
y añadir una cantidad entera; no pide crear otro producto, definir medidas,
costes ni realizar una vinculación separada. La búsqueda y las cantidades tienen
teclado virtual. El ejemplo visible distingue sumar entradas de contar todo.

**Más opciones** conserva los ingredientes, medidas diferentes, recuentos,
mermas, datos de almacén e historial. En el menú del artículo se puede usar
**Corregir cantidad actual** para fijar un recuento en vez de sumar mercancía.

## Guardado y protección

`receive_product_stock` usa una transacción para encontrar o crear únicamente
el artículo de almacén, activar un descuento de una unidad por venta y registrar
la entrada. Reutiliza el vínculo activo o un único artículo con el mismo nombre
dentro del restaurante. No elige entre duplicados ni sustituye conversiones,
recetas, medidas o existencias de significado desconocido. Solo infiere unidades
para una fila vacía, sin movimientos, coste ni medida establecidos.

Un pequeño registro privado por restaurante y referencia evita sumar de nuevo
una entrada cuya respuesta se perdió, incluso tras recargar, vender, cambiar el
nombre o desvincular el producto. Un reintento no vuelve a activar un vínculo
desactivado posteriormente. Un fallo revierte entrada, vínculo y referencia.
Las API requieren autorización del restaurante antes de usar la conexión de
servicio; la función es SECURITY INVOKER, con búsqueda fija, ejecución exclusiva
de servicio y RLS sobre el registro. No hay lecturas de órdenes históricas en
este nuevo flujo, polling ni suscripciones adicionales.

La migración añade un registro y una función. No modifica filas anteriores,
cantidades, ventas, facturas, pagos ni configuraciones de otros restaurantes.
El descuento de nuevas ventas conserva la transacción y la protección frente
a reintentos y sincronización offline implementadas anteriormente.

## Validación

- 547 pruebas en 82 archivos correctas; compilación Next.js/TypeScript completa.
- PostgreSQL local: entrada, descuento al pagar, conservación del histórico,
  recuperación tras desvinculación, creación solo de almacén, rechazo de
  unidades ambiguas, recetas/conversiones/duplicados y aislamiento multiempresa.
- API y cliente: autorización anterior a las lecturas/escrituras, catálogo
  paginado, cantidades enteras, identidad del operador y referencia persistida.
- Navegador real a 390, 1024 y 1366 píxeles: entrada sin vinculación aparte,
  teclados virtuales, doble pulsación y recuperación después de recargar.
  También se mantienen las pruebas previas de recetas, cajas y recuentos.
- Las pruebas de escritura usan datos locales o peticiones simuladas. No se
  registran ventas ni entradas ficticias en los negocios reales.

Migración aplicada: `20261217183330_simple_product_stock_receipts`.
La comparación antes/después conserva las filas y huellas del inventario,
movimientos, recetas e histórico de ventas de todos los restaurantes. No hay
nuevas advertencias de seguridad, rendimiento ni salud tras la migración.
Publicar la aplicación después de aplicar la migración.
El nuevo flujo es optativo; los vínculos anteriores siguen siendo compatibles.
