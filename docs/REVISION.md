# Revisión del backend MIO · 9 de noviembre de 2026

Alcance: contrato e integración con el frontend, autenticación, autorización, sesiones, privacidad, validación, archivos, pedidos, inventario, concurrencia, correo, PostgreSQL, configuración y scripts locales. Se revisó el código y se ejecutaron pruebas contra bases temporales independientes. Los pagos y el correo siguen en el modo local que se acordó.

## Fallos encontrados y corregidos

| Área | Problema encontrado | Corrección y comprobación |
| --- | --- | --- |
| Inventario | Un borrador anterior a una venta podía reponer el stock vendido al guardar otro campo. | Versión del producto comprobada bajo bloqueo de fila; conflictos devuelven409. Pruebas con venta concurrente y dos editores. |
| Autenticación | Verificar código o restablecer contraseña tomaba bloqueos en orden inverso a login/recuperación. | Orden único: usuario, luego token, con revalidación. Intercalados concurrentes reproducibles en PostgreSQL. |
| Configuración de tienda | Guardar el último evento de pago podía sobrescribir ajustes concurrentes del panel, o viceversa. | Actualización atómica del campo y bloqueo de configuración al guardar. Pruebas de ambos intercalados. |
| Correo de acceso | Enlaces y códigos quedaban en texto en el historial de la cola aun después del envío. | Marca sensible y borrado del cuerpo después de enviar o agotar intentos; se conserva para reintentos pendientes. Migración de mensajes existentes. |
| Sesión del panel | Un fallo al cerrar sesión se ocultaba y la interfaz aparentaba salir sin confirmación del servidor. | Se muestra el fallo y se conserva el estado. La salida confirmada limpia datos privados. Respuestas antiguas no restauran estado posterior a una salida o expiración. |
| Historial | Bootstrap cargaba todo el historial y hacía una consulta de líneas por pedido. | Inicio limitado a100, carga conjunta de líneas, métricas globales y listado paginado con filtros y total. |
| Indicadores | Una venta se asignaba a la fecha de creación del pedido aunque se aprobara después. | Totales y semanas usan la aprobación del pago, con zona America/Bogota. |
| Entregas | Se permitía retroceder o reabrir entregas finalizadas. | Transiciones explícitas por modalidad, estados terminales e idempotencia. |
| Consentimiento | El ajuste de aceptación opcional no funcionaba; se podía registrar una versión distinta de la mostrada al comprador. | Versiones legales emitidas por servidor y comprobadas en checkout. Cambiar el texto invalida la aceptación antigua. |
| CMS | El enlace interno `servicios`, ofrecido en el panel, era rechazado al publicar. | Esquema corregido y regresión de publicación. |
| Configuración | Se aceptaban URL de BD con esquema incorrecto, orígenes opacos y puerto SMTP inválido. | Validación estricta de URL, orígenes exactos y puertos; HTTPS obligatorio en producción. |
| Operación | El arranque podía anunciar éxito aunque el frontend hubiera fallado; una desconexión de cliente PostgreSQL inactivo podía terminar Node. | Comprobación de salud de ambos procesos y manejo del evento de error del pool. |
| Privilegios | El rol de ejecución podía alterar o borrar auditoría y modificar versiones de esquema. | Permisos revocados en instalaciones nuevas y migración existente. Pruebas con el rol real `mio_app`. |

## Verificación

- **55 pruebas aprobadas**:23 existentes,13 de negocio,7 de seguridad,6 de configuración y6 adicionales de revisión.
- PostgreSQL temporal y rol real de la API en las nuevas pruebas de integración; los datos del consultorio se conservan.
- SMTP simulado en las pruebas de reintento y limpieza de secretos; no se enviaron correos externos.
- Compilación de producción del frontend aprobada.
- Auditoría npm de dependencias de ejecución del backend:0 vulnerabilidades conocidas reportadas al momento de la revisión.
- Contrato OpenAPI actualizado para versiones, consentimiento, filtros y métricas.
- Migración `001_review_hardening.sql` aplicada al entorno local; frontend, API y Docker reiniciados mediante los scripts del proyecto.
- Navegador real: ingreso y compras paginadas; fallo503 de logout simulado con aviso visible y sesión conservada; respuesta privada retrasada descartada tras limpiar el estado; cierre confirmado que permanece cerrado al recargar.

No se encontraron otros fallos graves concretos en los controles revisados de acceso a pedidos, roles, cookies o archivos. Esta revisión y las pruebas cubren los escenarios documentados; no equivalen a una certificación o una prueba de penetración externa.

## Alcance que sigue pendiente para publicar

El backend está preparado para el entorno local acordado. Para operar públicamente con cobros reales falta integrar y verificar la pasarela elegida, sus eventos firmados y sus credenciales; configurar correo externo y HTTPS/dominio; y completar los textos legales y datos del consultorio. El servidor rechaza habilitar pagos locales en producción. No hay cobros bancarios reales en este entorno.
