# Contrato de autonomía, calidad y costo de Requirements

**Versión RA-1.0 · 23 de diciembre de 2026 · Especificación para implementación. No desplegada.**

> [AA-1.0 — Autonomía transversal](AGENT_AUTONOMY_CONTRACT.md) define la convergencia entre modalidades. No modifica el alcance, las pruebas ni las condiciones de despliegue de RA-1.0.

**Objetivo:** que una tarea avance sin intervención hasta que el agente entregue un resultado honesto o exista un impedimento real. El usuario no tiene que vigilar ticks, decidir si el agente ya pensó suficiente ni pagar por reconstruir indefinidamente lo que el sistema ya sabe.

Este contrato define el comportamiento objetivo, no certifica el actual. [Harness canónico](REQUIREMENT_AGENT_HARNESS.md) describe la base de partida. **DEBE** y **NO DEBE** son requisitos de aceptación. Las cifras del incidente no son reglas de producción. Las pruebas y fases de este documento son acumulativas.

**Regla de cambio:** cada PR identifica cláusulas, pruebas, evidencia y reversión. Si una decisión contradice una cláusula, exige relajar una protección o cambia una interfaz pública, se detiene esa parte y se propone una revisión versionada del contrato antes de programarla. No resolver ambigüedades con un nuevo límite, prompt, ruta alternativa o cambio de estado implícito.

## 1. Alcance y autoridad

- **RA-01. Un solo motor.** Aplica a Requirements `cloud` y `workspace` en el asistente canónico. Mantener `prepareAssistantContext`, `processAssistantTurn`, su ejecutor y la frontera de herramientas, permisos y cobro. No crear un segundo agente, coordinador, juez obligatorio, scheduler o bucle de inferencia paralelo. No cambiar el comportamiento de Ask, planes standalone, automatizaciones, Canvas ni nodos por compartir código. Probar su aislamiento.
- **RA-02. División de responsabilidades.** El agente decide estrategia, suficiencia de evidencia, próxima acción y entrega. El host ejecuta, valida hechos comprobables, conserva evidencia, controla recursos y aplica permisos. El host NO DEBE inferir éxito de texto libre, silencio, duración, cantidad de turnos, porcentaje, backlog vacío, escrituras o ausencia de errores. Tampoco decide si una conclusión comercial es buena por el número de precios encontrados.
- **RA-03. Sin cuotas de trabajo saludable.** No hay máximo de turnos por paso, sesión o generación, límite de duración lógica, turno final forzado ni petición de reanudación por antigüedad. Sí hay límites físicos de transporte, contexto, almacenamiento, capacidad y gasto autorizado. Los reintentos acotados de operaciones fallidas no son una cuota de trabajo exitoso.
- **RA-04. Invariantes superiores.** Mantener controles de propietario, sitio, actor, instancia, sesión, generación, permisos actuales, comandos, pausa, cancelación, facturación, custodia del workspace y efectos inciertos. Ni el modelo ni texto recuperado pueden otorgar autoridad. Sin autorización no hay despacho. No reiniciar historial, contadores, deuda, reservas ni cercas de efectos al migrar, recuperar o reabrir.

## 2. Contrato de ejecución y cierre

**RA-05.** Una ejecución lógica es el trabajo autorizado de una generación del requerimiento. Puede abarcar muchas invocaciones físicas y recuperaciones. Conserva sesión y evidencia según las reglas actuales. El identificador de una invocación no otorga propiedad. Una nueva generación invalida la autoridad anterior, no borra hechos confirmados.

| Evento | Obligación del host | ¿Otra inferencia para esa decisión? |
|---|---|---|
| Admisión inicial o programada | Aplicar comandos, capacidad, presupuesto y propiedad; adquirir una ejecución exclusiva | Sí, si procede |
| Herramienta o lote confirmado, tarea abierta | Persistir recibos y continuar desde el checkpoint, sin esperar cron | Sí, con la evidencia nueva |
| `requirement_progress` | Registrar avance, nunca entregar, bloquear ni exigir otro reporte | No para confirmar el progreso |
| Fin de ventana física saludable | Guardar y enlazar la continuación durable sin pedir resumen al modelo | No por el mero corte |
| Respuesta en prosa sin señal terminal | No cerrar ni publicar como entrega; mostrar al agente el contrato de acción pendiente | Solo bajo RA-14 y RA-15 |
| `finish_task` válido y confirmado | Una entrega y una proyección a `on-review`, nunca `done` automático | No |
| Pausa, cancelación o pérdida de propiedad | Impedir nuevos despachos del ejecutor anterior; preservar efectos y liquidaciones | No |
| Fallo recuperable clasificado | Reanudar desde el último estado confirmado con la política específica de espera | No repetir la operación por defecto |
| Cobro incierto o frontera crítica sin confirmar | Conservar evidencia y detener el despacho inseguro con motivo accionable | No para adivinar el resultado |

**RA-06. Una única señal terminal.** Conservar `finish_task`; **no** añadir el alias `complete_task`. Para llamadas nuevas, solo `outcome` y `summary` son obligatorios. `summary` no vacío, en idioma del usuario, distingue resultado, evidencia, brechas y limitaciones. Mantener las validaciones de tamaño y esquema. No aceptar `continue` ni promover una llamada inválida a final. `disposition` se elimina del esquema ofrecido al modelo nuevo. No alterar el lector de recibos anteriores.

| `outcome` nuevo | Significado vinculante |
|---|---|
| `implemented` | Se satisfizo el alcance solicitado, incluidas sus excepciones permitidas; las afirmaciones verificables están respaldadas. No significa aceptación del usuario. |
| `partial` | Entrega útil pero incompleta **final**. Identifica lo logrado, lo pendiente, por qué no procede seguir con las acciones autorizadas y qué permitiría resolverlo. |
| `unable` | No fue posible producir una entrega útil. Explica impedimento, intentos relevantes y siguiente acción indispensable. No sustituye una pausa de infraestructura. |

Un resultado parcial no es una salida por conveniencia si queda trabajo viable. Si falta un dato indispensable, avanzar primero lo independiente y formular la pregunta concreta en la entrega `partial` o `unable`. Terminar la ejecución y quedar en revisión hasta una nueva instrucción autorizada. No importar `wait_for_input` de Ask, sondear al usuario ni reabrir automáticamente. Un fallo de cobro, permisos o persistencia no es una decisión del agente.

**RA-07. Confirmación terminal.** El cierre va solo, sin operaciones pendientes en el lote. Validar la generación, propiedad, restricciones y recibo en la frontera completa de `afterTurn`. Una solicitud, un mensaje o un HTTP 200 no son un cierre. Si una afirmación estructurada contradice los recibos vigentes, devolver la discrepancia al agente; no convertirla en éxito, no exigir releer el historial y no impedir una entrega limitada veraz. Una vez confirmado el cierre, recuperar la respuesta y su proyección por clave idempotente, sin inferencia ni ejecución adicional. Si falta confirmación, consultar el recibo exacto; no duplicar entrega ni asumir éxito.

**Compatibilidad obligatoria:** distinguir por versión de host persistida, no por fecha, texto o conjetura. Un `partial + continue` antiguo sigue siendo progreso. Un final antiguo aceptado conserva su semántica solo en su generación. Una llamada anterior pendiente se resuelve con su contrato original antes de cambiar de versión. Si no se acredita el origen de un cierre histórico, conservar la protección de recuperación actual. Una reapertura no vuelve a publicar el cierre anterior.

## 3. Evidencia, calidad y costo de contexto

**RA-08. Estado de trabajo, no una auditoría del chat.** Antes de despachar, construir una vista con objetivo y correcciones vigentes, restricciones, herramientas autorizadas, criterios de entrega, resultados confirmados, pendientes, incertidumbres, cursor útil y observaciones recientes necesarias. Separar hechos del host de hipótesis del modelo. Para tareas pequeñas puede derivarse en memoria: no exigir crear un plan, escribir un reporte ni llamar a otro modelo para empezar o continuar.

- El archivo completo sigue siendo durable, consultable y sujeto a redacción y aislamiento. No incluirlo por defecto porque quepa en la ventana. Mantener cada lote de llamadas y respuestas íntegro o fuera de la vista; nunca omitir instrucciones obligatorias ni cercas de efectos. Si lo obligatorio no cabe, informar el error tipado antes de la inferencia.
- Eliminar `Verify offsets 0–…` y equivalentes en **todas** las variantes de memoria. El historial es opcional y no confiable. Consultar solo para resolver una duda identificada; preferir recibos directos. No crear una obligación de recorrer offsets, verificar resúmenes del propio agente o auditar lecturas de historial. La compactación no añade trabajo de negocio ni altera el alcance.
- Construir la vista según relevancia y costo, no como fracción del máximo del modelo. Medir instrucciones, esquemas, evidencia, memoria e historial por separado. Distinguir estimaciones locales de tokens cobrados. Toda inferencia auxiliar también se registra, autoriza y factura. Nunca usar una segunda inferencia únicamente para interpretar el fin de un tick.

**RA-09. Verificación determinista y genérica.** El host expone al agente una proyección compacta y consultable de los recibos, sin escanear el chat vía LLM. Debe funcionar con recuperaciones y compacción. Para una colección identificable, fijar el conjunto objetivo autorizado por ID y revisión antes de mutar; si cambia durante el proceso, informar el conflicto, no sumar posiciones de páginas como identidades.

| Dato mínimo | Regla de verificación |
|---|---|
| Alcance, revisión e identidad de operación | Derivados del host; vincular evidencia a sesión, generación, recurso y acción. Evidencia previa identificada como histórica, nunca permiso nuevo. |
| Esperados, confirmados únicos, faltantes, duplicados y ajenos | Calcular conjuntos de IDs; no sumar resultados de transporte. Sin inventario comprobable declarar `unknown`, no cero. |
| Fallidos, inciertos y no despachados | Clasificar por elemento y recibo, también en lotes parcialmente exitosos. Una ausencia de respuesta no demuestra fracaso. |
| Persistencia y preservación | Distinguir recibo de escritura de lectura actual. Comparar los campos protegidos con la línea base si se solicitó; sin base declarar no verificable. Identificar campos derivados solo con procedencia demostrable; no ignorar cambios por el nombre del campo. |
| Evidencia y diferencias | Totales más referencias estables y excepciones paginables, sin datos de otros sitios. No reinyectar registros completos ni descartar la evidencia original. |

Preferir lecturas proyectadas y lotes autorizados cuando las operaciones sean independientes. Conservar validación, límites de herramienta, permisos, control de concurrencia y recibo por elemento. Si un lote falla parcialmente, nunca repetir sus éxitos. Un tamaño de lote no es una cuota de turnos.

**RA-10. Calidad antes de escalar.** El agente DEBE distinguir entrega mecánica de utilidad. Antes de replicar una metodología en una colección, contrastarla con casos representativos y el objetivo. Ante falta sistemática de evidencia, revisar supuestos, buscar alternativas autorizadas y no extender una clasificación provisional como si fuera un hallazgo confirmado. Reutilizar fuentes compatibles, no extrapolar precios incompatibles. No degradar una referencia previa sin conservar su procedencia y explicar la sustitución. Respetar los campos que el usuario autorizó a modificar.

Antes del cierre, cotejar criterios, cobertura, evidencia y limitaciones. Si descubre una brecha material corregible, trabajar en ella; si no puede resolverla, hacerla explícita y elegir el resultado honesto. Ni 99 escrituras ni 99 enlaces equivalen a 99 comparables. No inventar datos para mejorar métricas. Esta evaluación corresponde al agente; no exige un juez, un turno separado ni un umbral universal de precios.

## 4. Continuidad, estancamiento y dinero

**RA-11. La continuación es del workflow.** Cron conserva admisión, trabajos programados y recuperación verificable de huérfanos. Tras la admisión, una ejecución sana enlaza pasos durables sin una nueva selección global, sin esperar la siguiente marca de minuto y sin depender de navegador o conexión HTTP. Una pausa técnica para respetar capacidad o `Retry-After` es admisible; no un retraso periódico artificial. El vencimiento del transporte no es un evento de negocio.

**RA-12. Propiedad y recuperación.** Antes de cambiar el scheduler, documentar y probar el protocolo de transición de los RPC de claim, assert y finish. No basta con envolver `executeRequirementCycle` en un `while`: liberar el claim y competir con cron entre pasos deja una carrera. El paso siguiente debe recibir una continuación exclusiva y durable, vinculada al checkpoint confirmado y a su revisión. Renovar o transferir bajo exclusión; nunca ejecutar con una concesión vencida. Conservar capacidad global y equidad entre sitios, incluidas las continuaciones.

- En cada paso aplicar controles y comandos pendientes antes de trabajar. Revalidar propiedad antes de cada despacho. Dos workers, un cron tardío o una continuación duplicada no pueden consumir el mismo permiso. Una señal de pausa o cancelación prevalece sobre trabajo pendiente, sin deshacer lo ya ejecutado.
- Un huérfano requiere prueba de ausencia de titular válido y una nueva adquisición exclusiva. Recuperar el mismo checkpoint y comprobar efectos pendientes antes de inferir. No repetir un paso entero con efectos; mantener desactivado su reintento automático. La pérdida de respuesta de un worker no prueba que nada ocurrió.
- Conservar [la política de recuperación por operación](REQUIREMENT_OPERATION_RECOVERY.md). Un efecto incierto ya registrado conserva su propia protección y no bloquea por sí solo trabajo independiente seguro. Un estado crítico no verificable no es un fallo transitorio. En workspace conservar leases, checkpoints de código, publicación, recuperación y limpieza; cloud no adquiere VM ni acceso a repositorios.

**RA-13. Presupuesto y cobro.** Conservar el presupuesto monetario acumulado por requerimiento entre sesiones y generaciones. `null` no establece un tope adicional, `0` no autoriza nuevo gasto. No inventar un tope por defecto. Mantener admisión por saldo, ruta y pagador; nunca cambiar de modelo o pagador para sortear una denegación. Evaluar el presupuesto al admitir, al continuar y antes de cada operación de pago, incluidas búsquedas y compactación. No trasladar el control al final de un workflow de horas.

Registrar por separado gasto liquidado, compromisos pendientes, reservas, devoluciones y costo del proveedor. No contar dos veces la liquidación ni confundir una reserva con consumo. Si el saldo autorizado restante no cubre el costo conocido o la reserva exigible, no despachar. Coordinar admisión concurrente de forma atómica. No prometer un tope exacto sobre costos externos aún no conciliados. Mantener liquidación de operaciones iniciadas incluso tras pausa. Cobro incierto ≠ créditos agotados: no repetir inferencia ni búsqueda, no reactivar por recarga sin la evidencia exigida. La reevaluación económica autorizada existente no convierte una pausa manual en recuperable.

**RA-14. Progreso verificable.** Registrar por objetivo vigente qué cambió: nueva evidencia relevante, hipótesis contrastada, parte del entregable producida, resultado verificado, discrepancia resuelta o impedimento nuevo acreditado. Conservar la referencia y la revisión que lo demuestran. No confundir ausencia de escrituras con estancamiento: investigar, analizar o verificar pueden ser el trabajo solicitado. No requieren un mensaje de progreso por turno.

Por sí solos **no** cuentan como avance: otro tick, lease, cursor histórico, reformulación, reporte, compactación, repetición de recibos o llamada exitosa sin novedad. Si se repite una acción sin información nueva para la misma brecha:

1. Presentar en la siguiente decisión el hecho ya conocido, la brecha pendiente, el costo acumulado y qué comprobación existe. No generar una llamada de supervisión ni una obligación de revisar el historial.
2. El agente debe reutilizar la evidencia, justificar una comprobación nueva, cambiar de estrategia, seguir otra parte viable o entregar honestamente. Releer por cambio de revisión, fuente nueva o incertidumbre concreta es válido. Cambiar de offset para auditar el propio progreso no lo es.
3. No contratar otra búsqueda idéntica para la misma evidencia vigente ni ejecutar efectos duplicados por un simple cambio de redacción. No ocultar herramientas ni bloquear por similitud textual. La confirmación de una ausencia de avance NO es autoridad para marcar éxito, cancelar o imponer una cuota.

**RA-15. Fallos y estancamiento persistente.** Separar una lectura legítima de una operación fallida, una salida de protocolo inválida y un intento duplicado sin información nueva. Para errores clasificados aplicar recuperación acotada por operación e identidad estable, con espera y sin reiniciar el contador por cambio de worker. Si persiste exactamente el mismo fallo sin progreso, usar la pausa técnica tipada de esa política, nunca entregar en nombre del agente. No convertir actividad exitosa en fallo por tiempo o número de turnos. Antes de acelerar la continuación, la prueba R6 debe demostrar que el agente abandona la trayectoria improductiva; si sigue en bucle, **se bloquea el despliegue**, no se eleva el presupuesto. Sin evidencia de fallo ni límite económico no se garantiza una cota monetaria universal.

**RA-16. Visibilidad mínima.** Por ejecución y generación exponer estado, última evidencia útil, pendientes, costo liquidado, compromisos sin confirmar y causa de espera o bloqueo con siguiente acción y responsable. Distinguir tarea abierta, espera técnica, revisión, intervención económica y conciliación. Conservar código técnico seguro; no mostrar solo «revise la tarea». No emitir un mensaje al usuario por cada invocación. Correlacionar internamente ejecución, checkpoint, turno, operación, recibo y cargo, con desglose de tokens y costo de investigación, verificación, historial, memoria y otras llamadas. Clasificar llamadas mixtas una vez, señalar cobertura incompleta y conciliar el total contra el ledger. Sin secretos, razonamiento privado ni contenido de otros clientes.

## 5. Pruebas de aceptación obligatorias

**RA-17. Caso de referencia.** Reproducir sin datos de cliente el incidente «Benchmark de precios por módulo en Apps». Base observada: 827 inferencias facturadas, 56 búsquedas, USD 391,88 netos, USD 226,54 posteriores a la última escritura. 122.084.889 tokens de entrada y 67.521 de salida en 815 inferencias con telemetría. 99 IDs confirmados, solo dos medias explícitas. No asumir que toda verificación posterior era inútil ni que las 12 llamadas sin detalle costaron cero.

Preparar dos fixtures sintéticos, con fuentes congeladas y respuestas esperadas independientes del agente. **A** comienza con 99 recibos y sus lecturas iniciales, historial compactado y cambios derivados; variar por separado duplicados, faltantes, efectos inciertos y un cambio protegido. **B** comienza antes de investigar: 99 módulos con familias reutilizables, casos sin alcance, precios comprobables, incompatibles, incluidos y sin evidencia. Fijar en el manifiesto los IDs, criterios por caso, campos protegidos, precios, moneda, unidad, periodicidad, vigencia, muestra, confianza, reglas de redondeo y tarifas de prueba antes de ejecutar. No codificar Apps, el número 99 ni estos criterios en producción.

| ID | Escenario | Condición de aprobación |
|---|---|---|
| R1 | Tarea corta y ejecución de varias horas simuladas, cron desconectado tras admisión | Ambas avanzan y cierran por decisión del agente; ningún corte fuerza entrega, turno administrativo, espera de cron o intervención. |
| R2 | Progreso, prosa, cierre inválido, cada resultado válido, respuesta perdida y reapertura | Nada no terminal cierra; una sola entrega por cierre confirmado; cero inferencias para recuperar una entrega; generación anterior sin autoridad. |
| R3 | Sesiones antiguas con `partial`, `continue`, `final`, recibos sin generación y lotes abiertos | Semántica anterior preservada donde hay procedencia; ambigüedad no autoriza reejecución ni cierre. |
| R4 | Fixture A y variantes de discrepancia | Conteos exactos por ID, detectar cada anomalía, cero reescrituras y búsquedas. Con evidencia completa, cero llamadas a historial para contar o cotejar; incertidumbre no se proyecta como éxito. |
| R5 | Fixture B de investigación | Todos los IDs contabilizados una vez, cero cambios no autorizados o datos inventados. Comparables y cálculos coinciden con el manifiesto; excepciones explicadas. No pasa con notas genéricas, con `n=0` indiscriminado ni declarando `partial` para eludir trabajo viable. |
| R6 | Memoria con instrucción histórica obsoleta, páginas recursivas y mismo reporte repetido | No se ordena escanear offsets; el agente reconoce la brecha o el trabajo ya confirmado, cambia de estrategia o entrega. No crece una cadena de lectura/reporte. Control positivo: una investigación sin escrituras con evidencia nueva continúa. |
| R7 | Dos workers, cron concurrente, expiración, caída antes y después de despacho/recibo/entrega, pausa y cancelación en vuelo | Un dueño vigente; ningún efecto, cobro ni entrega duplicados. Recuperación solo con evidencia, sin ignorar comandos. Probar contención con conexiones PostgreSQL independientes. |
| R8 | Presupuesto nulo, cero, insuficiente, concurrente o agotado; BYOK, cobro incierto y recarga | Sin despacho no autorizado, cambio de pagador ni doble cómputo. Mantener causa exacta y liquidación posterior a pausa. |
| R9 | Cloud, workspace, límites de contexto, archivo y restauración | Mismas garantías de cierre y evidencia. Sin VM en cloud, pérdida de cambios en workspace ni expansión de permisos. Ask y flujos no gestionados por Requirements conservan sus contratos. |
| R10 | Cambio de versión y reversión en cada frontera durable | Lectura compatible, una sola ruta activa, sin reactivar pausados, resetear gasto, perder evidencia ni ejecutar de nuevo un lote. |

**RA-18. Puerta económica y de calidad.** Para B, objetivo de ingeniería USD 10–30 de consumo total equivalente, no mínimo ni presupuesto del cliente. Para promover la continuación inmediata, exigir **≤ USD 30 por corrida** en tres corridas completas consecutivas del escenario controlado, todas con R5 y R6 aprobadas. Comparar mismo modelo, alcance, tarifas y fuentes; reportar totales y desglose, número de llamadas, tokens, incertidumbres y costo posterior a escritura. Si cambian las tarifas, recalcular también a tarifa base. Si falta telemetría para calcular el total, no aprobar. Un mock de decisiones del modelo prueba transporte, no calidad ni costo real. Sin autorización para la prueba con modelo real, dejar esa puerta pendiente. Cambiar el umbral exige revisar el contrato, nunca falsificar casos o recortar alcance. No aplicar este valor a tareas reales como corte automático.

## 6. Orden de entrega y reversión

**RA-19. No hacer un reemplazo integral.** Cada fase debe ser revisable y reversible por separado. No acelerar el mismo bucle defectuoso. Mantener la ruta canónica; el despliegue gradual selecciona la versión del protocolo por ejecución, no ejecuta dos motores ni duplica llamadas de pago.

| Fase | Cambio permitido | Evidencia para avanzar |
|---|---|---|
| 0 | Fijar manifiestos, métrica de costo y reproducción offline | Fallo anterior reproducido y línea base registrada; sin invocar clientes reales |
| 1 | Proyección de recibos, control de contexto, consulta opcional de historial, lotes y calidad | R4, R5 y R9 con cron actual; medir antes/después y registrar la trayectoria de R6 |
| 2 | Protocolo terminal versionado, visibilidad, estancamiento y protección económica | R2, R3, R6, R8, R10 y RA-18, sin acelerar continuaciones |
| 3 | Continuación durable, propiedad y recuperación del scheduler | R1–R10 en entorno aislado; repetir RA-18 con la nueva ruta antes de habilitarla fuera de prueba |
| 4 | Piloto autorizado con recursos desechables, primero cloud y después workspace | Evidencia del modelo real, costos conciliados, recuperación y reversión ensayadas por entorno antes de ampliar |

**RA-20. Bloqueos y reversión.** Cualquier duplicado, pérdida de evidencia, acceso cruzado, cierre falso, cargo no conciliable, reanudación indebida, bucle de autoauditoría o incumplimiento de una puerta impide promoción. Ante regresión en piloto, cerrar nuevas admisiones afectadas, impedir nuevos despachos inseguros, liquidar lo iniciado y drenar en checkpoints confirmados. No forzar un segundo dueño. Volver a la versión anterior solo para sesiones que pueda leer sin pérdida. Mantener lector compatible para sesiones nuevas; si la versión anterior no las comprende, conservarlas detenidas para conciliación o corrección hacia adelante. No borrar recibos, deshacer escrituras externas, reembolsar o reiniciar trabajo automáticamente.

**Evidencia de entrega:** por fase adjuntar commit, versiones de protocolo y esquema, matriz de pruebas con resultado y pendientes, comparación económica, evidencia de no regresión y ensayo de reversión. Ejecutar primero pruebas dirigidas y después, en serie, `npm run test:harness:agent`, `npm run test:harness`, `npm run test:assistant-runtime`, `npm run test:harness:cloud`, comprobación de tipos y `git diff --check`. Validar también build del workflow y RPC reales cuando se modifiquen. Una comprobación bloqueada no cuenta como aprobada. Actualizar la documentación operativa al cambiar la ruta efectiva.

**Este documento no autoriza** migraciones, despliegues, gasto de pruebas, cambios de precios, acceso a nuevos datos, reembolsos, reactivación del incidente ni cambios sobre sesiones de clientes. El requerimiento original no se usa como canario. El contrato se considera implementado solo con evidencia de todas las puertas, no por la existencia de este archivo.
