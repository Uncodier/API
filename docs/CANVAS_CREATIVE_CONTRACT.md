# Contrato de producción creativa de Canvas · CC-1.0

Alcance: skills, herramientas de lectura y adaptador visual del Canvas en Ask y tarjetas. Rigen [AA-1.0](AGENT_AUTONOMY_CONTRACT.md) y [Canvas en Robots](CANVAS_ASSISTANT.md). Sin un segundo agente, bucle, servicio de publicación, flags de activación ni escrituras implícitas. El contrato no concede acceso a un sitio, créditos, capturas de sesiones o permisos de despliegue.

## Caso de aceptación

Referencia de solo lectura: Product Hunt Launch, versión 7, 3840 × 2160 a 30 fps, 75 s. La línea base tiene 80 capas, 58 de texto, 34 con claves (24 en la apertura), 6 HTML que solo contienen SVG, sin imagen ni video vinculados. Se estimaron 38.47 s sin interpolación declarada; eso no mide cortes, reproducción de clips ni calidad. En las tres últimas revisiones del caso se solicitó preview y no se confirmó evidencia visual. Una solicitud aceptada no es una revisión.

| Intervalo (s) | Acción que debe verse | Evidencia requerida |
|---|---|---|
| 0–5 | Aplicaciones dispersas en distintos planos | Iconografía reconocible, foco y escalas distintas |
| 5–10 | Convergencia en la marca | Los mismos objetos llegan al símbolo, no un corte a texto |
| 10–18 | Instrucción, escritura y envío | Interfaz compuesta, foco de entrada, respuesta |
| 18–28 | Búsqueda y selección | Evidencia de producto; simulación identificada si falta |
| 28–38 | El prospecto alimenta una campaña | Demo verificable o pendiente, no inventar grabaciones |
| 38–48 | Conversación, cotización y cita | Estados conectados, no una lista |
| 48–58 | La venta activa operaciones | Transmisión y recepción de un evento |
| 58–68 | Ecosistema | Recuperar iconos de la apertura, ahora ordenados |
| 68–75 | Firma, posicionamiento y CTA | Logo autorizado y pausa legible |

## Obligaciones y pruebas

- **CC-01 · Diagnóstico (P0).** La respuesta inmediata de preview solo confirma `requested`. En la siguiente entrada privada distinguir falta de visión, presupuesto de contexto, error de render y adjunto completo/parcial. Un adjunto confirma preparación de la entrada, no recepción por el proveedor, juicio del modelo ni guardado. Sin adjunto: revisión estructural, reportar el obstáculo y no repetir automáticamente. Pruebas: negar modelo antes del render, cambiar ruta o revocar acceso durante el render, no filtrar píxeles ni errores internos.
- **CC-02 · Marca (P0).** `get_brand_kit` busca en el catálogo delegado por sitio. Solo exponer tokens de diseño autorizados y metadatos limitados. Distinguir candidato, recurso insertable y recurso pendiente de importar. Producir capas editables con referencias comprobadas, jamás una URL inventada o el nombre escrito como sustituto silencioso. Revalidar permisos antes de reutilizar evidencia. Pruebas: bloqueo de Assets, otro sitio, cambio de generación y nombres maliciosos.
- **CC-03 · Dirección (P0).** `refine` conserva decisiones aprobadas; `redesign` sustituye la jerarquía y composición rechazadas; `rebuild` replantea las escenas rechazadas desde el brief. Nunca es autorización para eliminar trabajo ajeno, bloqueos, textos aprobados o bindings. Leer el original según contrato; una sola escritura con CAS y recibo. Sin guardar en una crítica.
- **CC-04 · Inspección (P1).** `inspect_canvas_composition` analiza revisión o borrador sin escribir ni consumir el presupuesto visual. Informar intervalos de interpolación, cortes, capas, recursos, uso de HTML, repetición y riesgos geométricos. Métricas orientativas, no un puntaje estético. Probar solapamientos, capas ocultas, resolución 4K y escenas sin movimiento.
- **CC-05 · Contacto visual (P1).** `preview_canvas` sigue exigiendo un segundo. `preview_canvas_storyboard` pide de 2 a 9 segundos explícitos distintos, con precisión de ms y orden de lectura declarado. Una hoja, una VM, una solicitud del máximo compartido de tres. No ampliar permisos ni cargar medios privados por URL. Comparar la misma muestra tras corregir. Probar tiempos extremos, aislamiento CSS, cambios de pose y proporción en Chrome.
- **CC-06 · Especialistas (P1).** Cargar según el brief antes de leer datos restringidos: `brand-asset-direction`, `motion-composition`, `product-ui-motion`, `product-launch-film`. Mantener un resumen en el host sin lookup. La calidad exige una transformación legible entre escenas, interfaz real o simulación declarada y evidencia del cierre. No imponer animación constante, cuotas de capas ni un estilo universal.
- **CC-07 · Primitivas (P2).** `canvas_component_library` genera fragmentos editables HTML, SVG y movimiento 2.5D en tiempo local. Validar con el parser y el muestreador del editor; nunca ejecutar código de autor. Un fragmento no es una revisión ni prueba de producto.
- **CC-08 · Medios y 3D (P2/P3).** Reutilizar capturas y grabaciones autorizadas ya disponibles. No grabar una sesión activa, importar archivos externos, activar servicios facturables ni publicar sin su autorización específica. Separar proyección geométrica de render 3D externo, y ambos de reproducción nativa. Cualquier nueva ingesta o renderer con privilegios requiere validar origen, coste, límites, almacenamiento y revocación antes de desplegarlo.

## Aceptación y entrega

Ejecutar Jest de Canvas, routing, skills y renderer en serie, TypeScript y comprobación de diff. Usar fixtures locales sin credenciales ni copia del documento privado. La prueba creativa en vivo es independiente: duplicar la referencia solo con permiso, conservar V7, comparar hojas a `[2.5,7.5,14,23,33,43,53,63,72]` y revisar transición a `[5,5.3,5.6,5.9,6.2,6.5]`. Registrar tiempos, recursos faltantes, sustituciones y recibo. No declarar superado el benchmark por pruebas unitarias, por número de capas o por una llamada exitosa.

## Revisión CC-1.1 · Reparaciones

- No descartar un preview al guardar: `preview_pending` conserva la revisión para el siguiente paso. Si cinco referencias prioritarias desplazan la imagen, el filtro retira la afirmación de adjunto. No se infiere recepción por el proveedor.
- La solicitud de diseño, edición o reconstrucción cubre la preparación privada necesaria en el mismo espacio sin reconfirmar. `prepare_canvas_asset` admite listas y grupos (`brand_identity`, `product_modules`), deduplica y reutiliza recursos verificados. Solo recursos ofrecidos por el kit y con permisos vigentes; nunca durante una crítica, en modo lectura o contra restricciones del usuario. La copia privada es independiente del guardado. Las fuentes incluyen `brand:logo`, `brand:icon`, hasta cuatro referencias gráficas y, para Makinari, 24 imágenes de módulos. No se aceptan URLs indicadas por el agente.
- La hoja omite capas inactivas y distingue los marcadores por instante. Chrome devuelve únicamente índices y categorías de riesgo: recorte, solapamiento, desbordamiento y bajo contraste determinable. El inspector separa interpolación declarada, visible estimada y perceptible estimada. No mide oclusión píxel a píxel.
- Las recetas respetan el estado inicial de las entradas retrasadas y el margen seguro salvo `overscan` intencional. Heredan tokens de marca. El brief puede viajar con la versión en `data-cv-storyboard`; el inspector avisa de omisiones o cambios del plan sin inventar metadata para versiones antiguas.

El preview usa el modelo multimodal de Assistant, sin una segunda configuración de visión. Los eventos `canvas_preview` permiten seguir cada intento desde la solicitud hasta su inclusión en la llamada al cliente. No registran contenido privado ni acreditan que el modelo haya interpretado la imagen.

Evidencia local CC-1.1: 447 pruebas en 25 suites. Incluyen Ask con proveedor simulado, revisión y guardado en el mismo lote, PostgreSQL desechable, límite de imágenes, Chrome con transporte de sandbox simulado, prueba de 220 capas, decodificación de los 24 WebP y preparación con almacenamiento simulado. No se ha ejecutado una importación en producción. Siguen pendientes la comparación creativa en vivo, la comprobación del proveedor externo y el render de medios privados dentro de las muestras.

## Ejecución inicial CC-1.0 · 30 de diciembre de 2026

| Obligación | Evidencia y límite |
|---|---|
| CC-01 | `preview-ask` cubre captura, hoja, ruta sin visión y fallo de renderer por el flujo real de Ask con proveedor simulado. `media-vision` comprueba contexto, permisos de modelo y cambios de ruta. No se añadió telemetría de píxeles ni un acuse del proveedor. |
| CC-02 | Catálogo del actor y RPC de imágenes/videos del editor; solo owner/admin accede a tokens de Settings. `creative` prueba que el marcador es legible por el parser y que otra generación invalida la lectura. `native-tools` prueba bloqueo de Assets. El kit es de lectura: no convierte un archivo externo en un recurso privado de Canvas. |
| CC-03 y CC-06 | Los cuatro especialistas están en el catálogo y el prompt selecciona por tarea. `motion-design-skill` valida su carga. El criterio artístico aún exige evaluación humana sobre la pieza. |
| CC-04 y CC-05 | `creative` valida tiempos, geometría, solapamiento y comparación de markup. `inspect-renderer` ejecuta Chrome con una hoja de nueve muestras y transporte de VM simulado; `screen-postgres` valida la sesión con PostgreSQL desechable. |
| CC-07 | Ocho recetas: command, result_row, message, connection, reveal, isometric_stack, converge y parallax. Pruebas de capas editables y 24 trayectorias en tres planos. |
| CC-08 | Parcial: referencias de reproducción existentes y simulación 2.5D. No hay captura de sesión, importación privada automática ni renderer 3D. Las vistas de composición conservan marcadores para medios y fuentes de sustitución. |

Validación: 21 suites, 355 pruebas; TypeScript y `git diff --check` sin errores. Sin despliegue ni edición del Canvas de referencia. Para la prueba real, primero confirmar la ruta aprobada de visión, la autenticación del sandbox y recursos cargados en Canvas. Si falta alguno, registrar la limitación y conservar la V7 como control.