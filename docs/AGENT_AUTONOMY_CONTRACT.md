# AA-1.0 — Contrato común de ejecución autónoma

**23 de diciembre de 2026 · Especificación de implementación, no desplegada.**

Seguimiento: [inventario, evidencia local y bloqueos de promoción](AGENT_AUTONOMY_ROLLOUT.md).

**Decisión:** un solo mecanismo de continuación, recuperación y control del gasto. Cada modalidad conserva quién puede ordenar el trabajo, qué constituye una entrega y dónde se entrega. **Canvas es una herramienta más, no una modalidad.** La herramienta elegida nunca decide qué ejecutor corre.

Este contrato amplía la arquitectura, no el alcance del despliegue de [RA-1.0](REQUIREMENT_AUTONOMY_CONTRACT.md). RA-01 sigue aislando el cambio de Requirements. AA autoriza diseñar y probar la convergencia por separado; no traslada los RPC de Requirements, `finish_task`, `on-review` ni el umbral de USD 30 a otros productos. Ante una incompatibilidad con permisos, custodia de datos, cobros o efectos previos, detener esa parte y revisar el contrato antes de cambiar la garantía. No resolverla introduciendo otro ejecutor.

## 1. Qué se unifica

**AA-01 · Un ciclo de decisión.** Entrada autorizada → cargar estado confirmado → preparar contexto y catálogo → inferir → ejecutar herramientas autorizadas → confirmar resultados y gasto → continuar, esperar un evento legítimo o entregar. Reutilizar el núcleo canónico y sus pasos durables. Los adaptadores traducen identidad, permisos, almacenamiento y resultado; no mantienen bucles propios de inferencia, prompts de control paralelos ni presupuestos independientes. No exigir una misma tabla ni una migración masiva de sesiones.

**AA-02 · Dos clases de identidad.** La unidad lógica se identifica por sitio, actor, modalidad, acción u ocurrencia y, si aplica, instancia, plan, paso, nodo y destino. La propiedad física se acredita con generación, revisión del checkpoint y permiso de ejecución de un solo uso. El servidor deriva ambos conjuntos. Una herramienta, el contenido del prompt, una URL, un nombre de pantalla o la presencia de un ID no crean autoridad. Dos acciones distintas de un mismo usuario no se deduplican por texto.

**AA-03 · Continuación normal.** Un resultado no terminal confirmado habilita directamente el siguiente paso durable en la misma unidad lógica. La transición debe consumir exclusivamente la revisión esperada y no dejar una ventana en la que cron y workflow puedan ejecutar el mismo trabajo. Un corte físico, la antigüedad, el número de turnos y el crecimiento del historial no justifican pausa, cancelación, resumen obligatorio, respuesta final ni nueva acción. Una tarea breve puede responder directamente, sin crear plan, requerimiento o proceso adicional.

| Hecho confirmado | Decisión permitida | Prohibido |
|---|---|---|
| Trabajo viable y checkpoint confirmado | Continuar ahora bajo propiedad válida | Esperar el siguiente minuto, crear otro mensaje o invocar recuperación |
| Espera con causa y fecha/evento | Temporizador durable, señal o cola con revalidación al despertar | Hacer inferencias para sondear o mantener vivo el trabajo |
| Rechazo transitorio previo al despacho demostrado | Reintento acotado de esa operación, con espera y permiso consumible | Repetir el lote, cambiar pagador o reiniciar intentos al cambiar de worker |
| Efecto, cargo o envío de resultado incierto | Conciliar por la identidad original; continuar solo trabajo independiente seguro | Interpretar timeout como fallo seguro, repetir o inventar éxito |
| Pérdida de propietario, pausa, cancelación o acceso revocado | Frenar nuevos despachos afectados y liquidar lo ya iniciado | Revivir por cron, por otro mensaje o por cambio de herramienta |
| Resultado terminal aceptado, entrega pendiente | Proyectar o entregar el mismo resultado con clave estable | Rehacer la tarea o inferir otra respuesta |

**AA-04 · Trabajo saludable no es recuperación.** Eliminar la dependencia normal de `MAX_TURNS = 20` → `spawnSilentContinueStep` en las rutas que pasan por `runAssistantWorkflow`. No basta con borrar la constante o sustituirla por un `while` en una petición HTTP. Mantener las esperas por proveedor, límites físicos y cierres no reanudables legítimos. Conservar los bucles por checkpoint que ya funcionan en planes y workflows; extraer el mecanismo común mediante pruebas de equivalencia, no envolverlos en otro bucle.

## 2. Qué no se unifica

**AA-05 · La modalidad de entrada determina la entrega, no la herramienta.**

| Modalidad | Identidad y finalización que deben conservarse |
|---|---|
| [Ask](ASSISTANT_RESPONSE_LIFECYCLE.md) | Admisión idempotente por acción y `request_id`, respuesta conversacional válida y recibo de entrega. Una consulta de estado no arranca trabajo administrado. Conserva reglas de cola, interrupción y reemplazo explícito. |
| [Gear WhatsApp/email](GEAR_INDEPENDENT_TURNS.md) | Mensaje verificado e independiente, proyecto, canal y destinatario vinculados. Un mensaje posterior no cancela el anterior. Separar resultado calculado de entrega externa confirmada. Recuperar por el adaptador del canal original, no por Ask genérico. |
| [Plan manual o programado](ROBOTS_PLAN_CONTROLS.md) | Inicio explícito o inscripción autorizada, plan y paso exactos. `plan_result` conserva su semántica, incluidas las restricciones de cancelación. Solo un paso completado libera dependencias; `needs_input` conserva el checkpoint. No tratar el corte `exhausted` heredado como final. |
| [Workflow ordinario](WORKFLOW_TURN_CONTINUATION.md) | Ocurrencia materializada, versión, paso, intento, dependencias y efectos. Mantener `ready/running/reported` y la separación entre reporte y proyección. El agente no cancela el calendario ni termina otras ocurrencias. |
| Nodo, conector y pre-respuesta | Conservar identidad y revisión de entradas, cardinalidad de salidas, concesión del conector, destino y contrato de publicación. No convertir un texto conversacional en salida estructurada, envío o autorización. |
| [Requirement cloud/workspace](REQUIREMENT_AGENT_HARNESS.md) | RA-1.0 gobierna generación, presupuesto, herramientas, cierre terminal y revisión. Un plan administrado pertenece al requerimiento; no se ejecuta además como standalone. Se conservan las condiciones de promoción de [RA-18](REQUIREMENT_AUTONOMY_ROLLOUT.md). |

Si una conversación delega trabajo, registrar una única transferencia autorizada al dueño de destino. El origen puede confirmar la admisión, no el resultado. Consultar el estado no vuelve a delegar. Los cargos y efectos se atribuyen una vez, sin copiar permisos de origen.

## 3. Canvas y cualquier otra herramienta

**AA-06 · Cero bifurcaciones del motor por herramienta.** Canvas entra por el catálogo y enrutador ordinarios, igual que Records. Sus operaciones pueden tener esquemas distintos. No crear un agente Canvas, modo privado Canvas, catálogo paralelo, workflow, cron, memoria, política de continuación, sesión conversacional, finalizador o pagador propios. La misma regla vale para cada herramienta futura. Una skill aporta conocimiento; no cambia la ejecución. Ni abrir el editor ni llamar a una herramienta obliga a usarla en el siguiente turno.

**AA-07 · Eliminar el acoplamiento actual, no sus garantías.** La [implementación actual de Canvas](CANVAS_ASSISTANT.md) no es el diseño objetivo. En la migración:

1. Quitar de la ruta común las decisiones por `canvas_hint`, `canvas_private`, nombre de operación o detección de documento que cambien el bucle, sustituyan el catálogo, bloqueen herramientas ajenas o determinen el cierre. Revisar `request-bound-ask`, `request-assistant`, `request-tools`, `assistant-tools` y el adaptador de pantalla. No mover el mismo condicional a otro archivo.
2. El editor puede aportar una referencia de recurso, versión, selección o posición. Es contexto, no credencial. Si hay destino fijado, no cambiarlo ni degradar a una edición sin vínculo. Las rutas `/canvas` y `/screen` pueden mantenerse como traducción de entrada y salida para clientes antiguos, sin ejecutar el modelo por separado. Los campos heredados de respuesta son proyecciones, nunca la autoridad de cierre.
3. Mantener en el adaptador de la herramienta las reglas del recurso: permisos, versión esperada, capas bloqueadas, validación, revisión guardada, transcripción y costos de medios. Una revisión guardada confirma esa escritura; no finaliza el encargo. Un conflicto no se resuelve con una sobreescritura silenciosa.
4. Permitir `Records → Canvas → Records` y otras combinaciones autorizadas, incluso dentro de un lote si no hay dependencias. Un error o falta de acceso afecta a esa operación y sus dependientes, no al catálogo entero. Una pérdida global de propiedad o facturación sí conserva su efecto global. No habilitar herramientas indiscriminadamente para todos los canales.

**AA-08 · Privacidad por dato y destino, no por nombre de herramienta.** Aplicar a todas las herramientas una política común de acceso, retención y transferencia. Antes de cada despacho verificar origen, actor, destino, propósito autorizado, revisión y vigencia. No enviar material privado, ni una transformación que lo revele, a otra herramienta, canal o proveedor sin permiso comprobado. La decisión se aplica en el servidor, no mediante instrucciones al modelo.

- Separar resultados utilizables solo en memoria, referencias opacas reautorizables y recibos persistibles. No guardar credenciales, pruebas efímeras, contenido privado, parches, audio, frames o respuestas restringidas en historial compartido, checkpoints, logs ni embeddings. Preservar las restricciones actuales hasta demostrar aislamiento equivalente.
- Si el modelo vio datos restringidos y no se puede probar que una acción posterior es segura, reconstruir una vista autorizada sin ese material antes de permitir la acción independiente, o denegar esa transferencia. No confiar en una etiqueta del modelo ni abrir otro agente. Una operación que exige credencial viva se ejecuta solo mientras exista; sin ella, solicitar autorización solo si es indispensable. Nunca persistir el bearer para que un worker sobreviva.
- Una migración que simplemente elimine el bloqueo de herramientas sin probar la protección de datos **no pasa**. Tampoco pasa una solución que prohíba toda herramienta posterior a Canvas. Si no se cumplen ambos extremos, no promover esa ruta.

## 4. Menos cron, sin perder trabajo

**AA-09 · El disparador normal es el evento.** Cada adaptador conserva la admisión inicial y la autoridad de su cola. Persistir la intención antes de delegar; si hay dos sistemas, usar entrega durable con deduplicación por identidad. Consumir una señal dos veces no duplica trabajo. Una señal perdida se recupera desde evidencia persistida, nunca a partir de texto o de la mera edad del proceso.

| Cron actual | Sustitución normal | Responsabilidad residual permitida |
|---|---|---|
| `requirements-apps` | Activación autorizada y continuación por checkpoint de RA | Calendario, capacidad, comandos y recuperación verificada. Conservar reintentos de publicación Git independientes hasta migrarlos. |
| `assistant-respawn` | Continuación inmediata y temporizadores durables de rechazo seguro | Trabajo realmente abandonado con permiso válido; respetar identidad Gear, nodos y restricciones de sesión. No rescatar un efecto en vuelo. |
| `orphan-plans` | Evento de inscripción explícita y del fin de la acción creadora; continuación por paso | Inscripciones perdidas o recuperación de lectura acreditada. Nunca adoptar planes arbitrarios. |
| `pending-work` | Señal al encolar o liberar la instancia, con adquisición exclusiva y orden por instancia | Reparar una señal perdida sin duplicar la admisión ni adelantar mensajes. |
| `workflows` | Eventos y continuación directa de la ocurrencia ya creada | Calendarios, disparadores que exijan sondeo y entrega pendiente de conectores. No suprimir el procesamiento de la cola de salida. |

**AA-10 · Retiro medible.** No crear un cron por modalidad o herramienta. Reutilizar infraestructura durable. Consolidar la detección residual en un barrido acotado de candidatos vencidos solo donde sea compatible; cada adaptador revalida la propiedad y aplica su política. No convertirlo en un supervisor que llama al modelo. Un permiso vencido solo identifica un candidato, no autoriza repetir. No reclamar trabajo con propietario vivo, espera vigente, entrega incierta o bloqueo manual. Ninguna ejecución sana debe necesitar el barrido para avanzar.

Antes de retirar o espaciar un cron, inventariar todas sus responsabilidades, medir latencia y costo actuales, probar el reemplazo con el cron apagado en aislamiento y demostrar recuperación de señales perdidas. La observación en paralelo es de solo lectura, sin segunda inferencia, escritura, envío ni cobro. Retirar solo la función ya sustituida. El objetivo es **cero ticks de continuación normal**, no cero calendarios o cero recuperación.

## 5. Memoria, calidad y economía comunes

**AA-11 · Contexto de trabajo.** Mantener instrucciones vigentes, correcciones autorizadas, objetivo, criterios de aceptación, referencias permitidas, resultados confirmados, brechas y lotes recientes completos. No cargar dos veces la misma conversación ni usar la capacidad máxima del modelo como objetivo de consumo. Consultar evidencia histórica solo para una duda concreta. No convertir compacción, cursores o reportes en tareas. Una referencia de otra acción, sitio o canal no se reutiliza sin autorización actual.

**AA-12 · Evidencia y calidad.** Los adaptadores aportan recibos estructurados por operación y elemento, distinguibles de propuestas y mensajes. Usar software para contar, cotejar conjuntos, comparar revisiones y comprobar persistencia; sin evidencia declarar desconocido. El agente contrasta la utilidad con el objetivo, prueba métodos antes de escalarlos y corrige brechas viables. No repetir un efecto confirmado ni una búsqueda pagada idéntica con evidencia vigente. Un cambio legítimo de alcance o vigencia admite una nueva decisión; nunca elude una incertidumbre. Si no hay avance, presentar brecha, costo y evidencia ya disponible para cambiar de estrategia o entregar honestamente. No imponer turnos de supervisión ni extrapolar el éxito de una escritura a toda la tarea.

**AA-13 · Dinero y trazabilidad.** Antes de cada gasto, incluidas inferencias auxiliares, búsquedas y medios, validar pagador, saldo, presupuesto aplicable y compromisos en una operación de admisión segura ante concurrencia. Mantener tarifas y políticas de cada modalidad; no crear un presupuesto implícito ni depender de un ID de Requirement. Separar reserva, liquidación, devolución y costo externo pendiente. Un cargo incierto no es saldo insuficiente. Medir por unidad lógica y modalidad: tiempo útil y en espera, turnos, contexto por componente, tokens reales y estimados por separado, actividad sin avance, recuperaciones y causa, duplicados evitados, gasto neto, resultado y entrega. No registrar material privado. Exponer último resultado útil, pendientes y motivo accionable de pausa sin publicar un mensaje por tick.

## 6. Pruebas y orden de migración

**AA-14 · Pruebas obligatorias.** Para cada modalidad aplicable probar la ruta real con dependencias externas simuladas y una prueba autorizada en recursos desechables antes de promover. Las pruebas negativas deben demostrar ausencia de despacho, mutación, nueva inferencia o cobro donde corresponda. Un mock del modelo no demuestra calidad.

| ID | Prueba de aceptación |
|---|---|
| A1 | Tarea corta y otra de más de 20 turnos con varios cortes físicos, sin cron después de la admisión: cero respawns por volumen, cero pausas por cuota, una entrega lógica. |
| A2 | Dos workers y un barrido tardío compiten por la misma revisión en conexiones independientes: solo uno avanza. Perder la confirmación tras un efecto o envío no lo repite. |
| A3 | Gear recibe dos mensajes y una consulta de estado mientras escribe: no se cancelan entre sí, no repiten trabajo, cada respuesta va a su destino original. Ask duplicado con igual identidad no arranca dos veces. |
| A4 | Plan manual, inscrito y administrado por Requirement: solo el dueño correcto avanza; pausa, cancelación, solicitud de dato, reapertura y recuperación respetan los recibos previos. |
| A5 | Workflow y nodo: recuperar `reported` sin inferir, no relanzar `running` incierto, conservar dependencias, salidas y destino. Un evento duplicado no crea dos ocurrencias. |
| A6 | En Ask, Gear, plan, workflow y Requirement con permisos equivalentes: `Records → Canvas → Records` mantiene identidad, ciclo, herramientas autorizadas y cierre de origen. Sin permisos, falla solo la operación afectada. Repetir con otra herramienta para detectar excepciones por nombre. |
| A7 | Probar dato privado seguido de envío externo no autorizado, revocación durante el turno, pérdida de credencial, edición en conflicto y caída tras guardar. Cero fugas o reescrituras. Una operación independiente permitida sigue disponible. |
| A8 | Desactivar cada cron sustituido por separado. Simular señal perdida, pausa, temporizador, cola con dos mensajes, agenda, conector y publicación pendiente. Ningún trabajo perdido, duplicado o adelantado; ninguna inferencia de sondeo. |
| A9 | Comparar con la línea base por modalidad: mismo modelo, tarifas, entradas y calidad esperada. Rechazar costos sin conciliar, autoauditoría, cobro duplicado, éxito falso o degradación. Probar saldo insuficiente, BYOK, concurrencia y gastos en vuelo. |
| A10 | Migrar y revertir con ejecuciones activas y antiguas. Un único escritor por acción, lectores compatibles, sin perder permisos, checkpoints, entregas, reservas ni efectos. Ausencia de procedencia no autoriza reanudar. |

**AA-15 · Fases reversibles.** Cada fase exige evidencia, pruebas negativas y reversión antes de ampliar. No publicar todo junto.

1. Inventariar por entrada y canal los límites, propietarios, gastos, funciones de cron y rutas especiales. Fijar escenarios, calidad mínima, latencia y presupuesto de prueba antes de medir. Registrar qué pruebas aplican y justificar cada exclusión.
2. Extraer la proyección de contexto, recibos, medición y política de acceso por dato. Ensayar A6–A7 antes de retirar el aislamiento global de Canvas. Probar herramientas mezcladas y el cliente antiguo. Ningún cambio de velocidad aún.
3. Verificar el protocolo común con planes y workflows ya durables. Migrar las continuaciones de Ask y Gear por separado y después los nodos elegibles. Respetar las puertas independientes de RA. No activar aceleración sin A1–A10 aplicables, evidencia de calidad y gasto real dentro del presupuesto acordado para esa modalidad.
4. Sustituir sondeos normales por eventos; retirar cada responsabilidad duplicada tras A8 y observación sin efectos. Piloto por modalidad y sitio, sin doble ejecución. Ante una regresión frenar nuevas admisiones afectadas, drenar y conciliar; volver solo a lectores compatibles.

Cada cambio debe indicar cláusulas, adaptador, versiones de esquema/protocolo, pruebas y métricas antes/después. El contrato no autoriza gasto real, despliegues, migraciones de datos, retiro de cron ni reactivación de sesiones. **No declarar la migración completa mientras una acción sana dependa de un cron para continuar o una herramienta imponga un modo de ejecución.**
