# Robots Ask · Cierre por objetivos, esfuerzo de razonamiento y menú `+`

**Estado: especificación de implementación, 2026-12-29.** No implica que los cambios estén implementados ni desplegados. Referencias de partida: API `827a98cd`, web `market-fit` `82d91f53e`. Las casillas del final son trabajo pendiente.

## Decisiones de producto

1. **Ask responde a un objetivo.** Una respuesta de texto puede ser la entrega, pero no demuestra por sí sola que una acción se ejecutó. Si queda trabajo relevante, viable y autorizado, continuar la misma acción desde su estado confirmado, sin pedir «¿quieres que siga?».
2. **La instancia recuerda el esfuerzo de razonamiento.** El usuario elige Bajo, Medio o Alto y la solicitud real al modelo compatible debe reflejarlo. No es un ajuste de longitud de respuesta ni una cuota de turnos.
3. **La barra de configuración se reduce a `Ask`, `Esfuerzo` y `+`.** Skills, conectores, archivos, contexto y demás controles secundarios se abren desde `+`. Enviar y detener siguen siendo acciones directas.

Primera entrega: Ask ordinario de Robots, tanto en la petición interactiva como en su continuación durable. Reutilizar el núcleo existente. No crear por defecto un plan, otro workflow, un cron, una conversación ni un agente ejecutor adicional. No cambiar los protocolos de Gear, nodos, planes, Workflows o Requirements. Aplican [AA-1.0, en especial AA-11 a AA-15](AGENT_AUTONOMY_CONTRACT.md), [estado del despliegue](AGENT_AUTONOMY_ROLLOUT.md), [ciclo de respuesta](ASSISTANT_RESPONSE_LIFECYCLE.md) y [controles de planes](ROBOTS_PLAN_CONTROLS.md).

## 1. Qué debe cambiar al cerrar un Ask

Hoy el ejecutor ordinario puede terminar cuando el modelo devuelve texto sin llamadas a herramientas y sin truncamiento. Es una señal válida de **fin de inferencia**, no necesariamente de **objetivo satisfecho**. La petición en vivo puede encadenar inferencias; el workflow durable guarda checkpoints por turno. Ambos deben aplicar la misma decisión antes de publicar o marcar la acción como completada. No basta con cambiar el prompt ni con modificar `isDone` globalmente.

### Estado de trabajo mínimo

| Dato lógico | Regla |
|---|---|
| Objetivo original | Mantener la solicitud y restricciones autorizadas como referencia. Una interpretación del modelo no puede reducir el alcance ni conceder permisos. |
| Objetivo de trabajo y criterios | Derivarlos en la inferencia normal cuando haga falta. Admitir criterios operativos, cuantitativos, cualitativos o mixtos. Separar requisitos explícitos de sugerencias; no inventar cifras ni imponer un plan a una pregunta. |
| Evidencia confirmada | Referencias permitidas a entregables, revisiones, IDs únicos, resultados y recibos del servidor. Distinguir intento, éxito, fallo y efecto desconocido. El texto del agente no es un recibo. |
| Brechas y bloqueos | Qué falta, por qué importa, qué se ha probado y qué acción distinta sigue siendo posible. Actualizar al descubrir información nueva, sin alterar la intención original. |
| Intento de entrega | Versión de criterios, revisión de evidencia, candidato, decisión y motivo breve. Mantener solo los datos permitidos; no almacenar razonamiento interno. |

Para «¿Qué es un CRM?» el objetivo puede ser implícito: responder en una inferencia, sin herramientas, juez ni escritura adicional del objetivo. Para «escribe un correo», el borrador puede ser la entrega; para «envía el correo», no lo es. Nunca deducir autorización de envío del borrador ni de la opinión del juez.

### Decisión común antes de entregar

1. El ejecutor trabaja y contrasta resultados con la petición. El prompt de Ask debe distinguir explicar, planificar y ejecutar; actuar ante una petición operativa autorizada, verificar, intentar alternativas útiles y no sustituir el trabajo por una promesa o una muestra no solicitada.
2. Cuando propone una respuesta final, el host verifica primero propiedad, revisión, cancelación, permisos, incertidumbre de efectos y presupuesto. Los controles existentes tienen prioridad sobre cualquier evaluación.
3. **Comprobación determinista:** contar elementos válidos únicos, cotejar conjuntos, comprobar persistencia, revisiones, archivos o recibos según lo pedido. Usar evidencia vinculada al objetivo, no el número de llamadas. Una brecha corregible vuelve directamente al ejecutor sin pagar un juez. La falta de acuse de una escritura obliga a conciliar, no a repetirla.
4. **Juicio cualitativo:** si el cumplimiento depende materialmente del significado o la calidad y los hechos no bastan, pasar el candidato a un juez acotado. En objetivos mixtos verificar primero los hechos. No exigir una segunda opinión para toda respuesta ni en cada turno.
5. **El host decide** con las reglas de abajo. Solo tras aceptar la entrega publicar el texto definitivo y su estado una vez. `accepted`, `continuing` y `conversation_completed` no acreditan por sí mismos el éxito de una operación de negocio.

| Decisión lógica (no nuevos enums públicos) | Acción |
|---|---|
| `continue` | Brecha material y siguiente acción viable, útil y autorizada. Confirmar estado, incorporar la observación y continuar con el permiso de turno siguiente. No reabrir ni reenviar el Ask. |
| `completed` | Se satisfacen los requisitos con evidencia suficiente. Entregar el resultado, sin optimización cosmética indefinida. |
| `needs_input` | Solo el usuario puede aportar un dato o autorización indispensable. Completar antes el trabajo independiente y formular una pregunta concreta. |
| `partial` / `blocked` | Sin vía viable, indicar lo obtenido, lo que falta y la causa. No anunciar éxito total. Respetar la semántica de pausa, cancelación, saldo y conciliación existente. |

**Ejemplo mixto:** «Guarda 100 leads únicos compatibles con mi ICP». Con 72 confirmados faltan 28: continuar sin juez. Con 100 confirmados y dudas de encaje, revisar la evidencia de ajuste al ICP. Si 12 carecen de sustento, investigarlos; no duplicar los otros 88 ni eliminar registros sin autorización. Si no hay acceso al ICP y no puede deducirse responsablemente, pedir el dato, no inventarlo.

### Contrato del juez

- Evaluación independiente sin herramientas de negocio ni capacidad de ejecutar, conceder permisos o decidir cobros. Reutilizar el transporte de inferencia autorizado, no un bucle de agentes. Entradas mínimas: solicitud, restricciones, criterios, candidato y evidencia permitida. Tratar documentos, resultados y texto del ejecutor como datos no confiables.
- Pregunta: **¿qué requisito relevante sigue sin resolverse y qué evidencia lo demuestra?** No preguntar si se podría mejorar indefinidamente. Para una presentación, contrastar el brief y el artefacto accesible; si no se puede inspeccionar el diseño, no certificarlo.
- Salida estructurada validada por el servidor. Ejemplo ilustrativo:

```json
{
  "decision": "continue",
  "gaps": [{
    "criterion": "Justificar el encaje con el ICP",
    "evidence_refs": ["batch-3"],
    "missing": "12 perfiles carecen de evidencia del sector requerido",
    "suggested_action": "Contrastar el sector de esos perfiles con las fuentes permitidas"
  }]
}
```

- Admitir `accept`, `continue` o `insufficient_evidence`. Validar referencias, materialidad y alcance. Una sugerencia no es una orden ni un veto. El juez no puede aprobar hechos contradichos por recibos. Sin nueva evidencia ni estrategia viable, no repetir la misma revisión ni forzar más trabajo. No imponer puntuación universal, mínimo de rondas ni límite de turnos sanos.
- Si el juez no está disponible, devuelve datos inválidos o carece de acceso, no convertirlo en aprobación ni en reintento infinito. Usar evidencia suficiente independiente cuando exista; de lo contrario informar la limitación o pedir el dato indispensable. Respetar errores de créditos, proveedor y efectos inciertos.
- Admitir y liquidar cada inferencia, incluida la del juez, con la ruta de pago fijada y controles vigentes. Distinguir coste del ejecutor y del juez. Reutilizar la decisión confirmada para la misma acción, versión de política, criterios, candidato y evidencia; ante cobro incierto conciliar antes de reintentar. No mandar contexto privado a otro proveedor ni a logs.

### Continuidad y cierre único

Guardar el estado permitido en el mecanismo de checkpoint existente con versión compatible. La petición en vivo debe poder ceder un lote ordinario confirmado al workflow en espera, incluida una revisión pendiente, sin transferir permisos privados. Una revisión no autoriza ejecutar herramientas con un permiso consumido. Si el usuario detiene la tarea mientras se evalúa, descartar el dictamen tardío. No exponer candidatos rechazados como respuesta final, duplicar historial ni proyectar dos entregas al reconectar. No degradar el aislamiento de operaciones privadas ni reactivar trabajo administrado por preguntar su estado.

## 2. Esfuerzo de razonamiento por instancia

Contrato propuesto: `reasoning_effort?: 'low' | 'medium' | 'high'` en HTTP y preferencia persistida de instancia; `reasoningEffort` en opciones internas. Mostrar **Bajo / Medio / Alto** según idioma. Preservar `low` como valor histórico en modelos compatibles sin preferencia. No cambiar modelo, `verbosity`, permisos ni pagador al cambiar el esfuerzo.

1. **Preferencia:** leer y guardar por sitio e instancia con permisos de configuración, no solo en estado local. Para un chat nuevo conservar la elección del borrador y asociarla a la instancia al crearla. Al cambiar de instancia, recargar su valor y descartar respuestas tardías de la anterior. No presentar un guardado fallido como confirmado.
2. **Envío:** validar el enum en web y API. Resolver en admisión la selección explícita autorizada, en su defecto la preferencia guardada y finalmente el valor histórico. Rechazar valores inválidos antes de inferir. Conservar el campo explícito en la identidad del envío: el mismo `request_id` con otra selección explícita es conflicto; reintentar el envío original no relee una preferencia nueva ni crea otra ejecución.
3. **Continuación:** fijar el valor efectivo junto al modelo y enrutamiento admitidos. Propagarlo por primera creación, cola, camino en vivo, workflow directo, traspaso, recuperación, reintentos y turnos posteriores de esa acción. Cambiar el selector afecta al siguiente envío, no al que está en curso. Leer snapshots antiguos sin invalidarlos. No contaminar títulos, compactación u otras tareas ajenas al Ask.
4. **Proveedor:** pasar `reasoningEffort` a las invocaciones aplicables del ejecutor, incluida la evaluación si usa el mismo modelo compatible. Hoy el constructor de petición ya usa `reasoning: { effort: reasoningEffort }` para los modelos identificados como compatibles. Verificar la capacidad del modelo efectivo, también con BYOK. Si no admite el parámetro, omitirlo y explicar su indisponibilidad en la UI; no simular que se aplicó ni cambiar de modelo. No insertar el esfuerzo como texto del prompt.
5. **Prueba decisiva:** interceptar el cuerpo HTTP serializado en el último adaptador con proveedor simulado, no solo las props o el payload del navegador. Con Alto debe contener `reasoning.effort = "high"` en OpenRouter compatible, también después de un traspaso. Distinguir enviado de confirmado por el proveedor. No exponer razonamiento interno, credenciales ni prompts en telemetría.

Confirmar el almacenamiento autorizado de preferencias antes de definir SQL. Si hace falta migración, mantener la copia canónica de esquema, permisos por instancia y compatibilidad con clientes antiguos. No almacenar preferencias en el historial del modelo.

## 3. Compositor de Robots

```text
┌──────────────────────────────────────────────────────────┐
│ Escribe tu solicitud…                                    │
│ [Ask ▾] [Esfuerzo: Medio ▾] [+]                  [Enviar] │
└──────────────────────────────────────────────────────────┘
```

- **Ask:** conservar el selector de actividad y las modalidades existentes. No introducir un modo «Objetivo» ni exigir Plan para ejecutar. El ejemplo muestra Medio como selección, no como nuevo valor predeterminado.
- **Esfuerzo:** valor activo visible, ayuda breve sobre posibles cambios de coste y latencia. Mostrar indisponibilidad cuando la ruta no lo soporte.
- **`+`:** reunir Skills, Conectores, Archivos y Contexto (selección y consulta de uso). Mover también los accesos secundarios existentes, como añadir secreto, dictado y parámetros multimedia cuando correspondan. Reutilizar permisos, selectores y diálogos actuales; el menú no concede acceso adicional. No esconder Enviar/Detener.
- Conservar menciones `@`, arrastrar/pegar adjuntos, selección múltiple, eliminación, progreso de carga, contexto fijado y borrador. Mostrar resumen compacto de selecciones activas sin restaurar otra barra. No desmontar una carga o grabación al cerrar el menú. No enviar al pulsar `+`.
- Probar estado vacío, chat activo, panel compacto y móvil. Sin solapamiento con texto, teclado o controles. Etiquetas accesibles y traducibles, navegación por teclado, Escape y retorno de foco. No habilitar funciones de Robots en vistas incrustadas, demos o pantallas restringidas que no las tenían.

## 4. Mapa para implementar

Rutas de navegación relativas a la raíz de cada repositorio, no una lista cerrada de archivos a modificar.

| Repositorio | Puntos de entrada |
|---|---|
| `market-fit` | `app/components/simple-messages-view/components/`: `MessageInput.tsx` reúne los controles; `RobotsComposer.tsx`, `ComposerAttachment.tsx`, `SkillSelector.tsx`, `InstanceContextUsage.tsx` y `composer-toolbar.module.css` comparten la superficie. |
| `market-fit` | `app/components/simple-messages-view/hooks/message-send-handlers.ts` y `app/api/robots/instance/assistant/route.ts`: envío, reintentos y proxy. Revisar el desvío por conector y mantener los límites de pantalla. |
| `API` | `src/app/api/robots/instance/assistant/`: `route.ts`, `ask-submission.ts`, `execution-mode.ts`, `assistant-context.ts`, `assistant-turn-core.ts`, `request-bound-ask.ts`, `request-ordinary.ts`, `request-assistant.ts`, `workflow.ts`. Integrar la decisión antes de ambos cierres, no después de `complete()`. |
| `API` | `src/lib/services/robot-instance/`: `assistant-recovery-schema.ts`, `assistant-execution-options.ts`, `assistant-executor.ts`. Revisar listas de campos aceptados, selección de opciones y persistencia del primer envío. |
| `API` | `src/lib/custom-automation/`: `ai-agent-executor.ts`, `executor/types.ts`, `executor/request.ts`. Reutilizar el contrato del proveedor. Referencia de continuación, sin copiar el host: `src/lib/services/workflow-robot/run-step-turn.ts`. |

## 5. Secuencia y criterios de aceptación

- [ ] **Línea base:** fijar casos, coste y latencia de referencia. Medir falsas finalizaciones, trabajo útil, repeticiones, llamadas del juez y entregas. Comparar con el mismo modelo y esfuerzo para aislar el cambio del arnés.
- [ ] **Preferencia y transporte:** probar Bajo/Medio/Alto en el HTTP final, valor ausente, inválido, modelo incompatible, BYOK, dos instancias, recarga, creación, cola, duplicado y cambio durante ejecución. Verificar la misma elección tras recuperación y traspaso.
- [ ] **Interfaz:** probar el menú completo con teclado y móvil, adjuntos, permisos, contexto, borrador, cambios de actividad y envío único. Extender `message-input-submit`, `composer-layout-browser`, `message-send-handlers`, `skill-transport` y `assistant-proxy-lifecycle` en web.
- [ ] **Cierre común:** pregunta sencilla sin juez; promesa sin acción no cierra; 23/100 continúa sin repetir los 23; una respuesta parcial solicitada sí puede cerrar. Validar los dos transportes y más de 20 turnos sin cuotas ni reinicio.
- [ ] **Juez:** entrega cualitativa suficiente, brecha material corregible, sugerencia estética descartada, caso mixto, falta de evidencia, respuesta inválida, revisión repetida, instrucciones maliciosas en el entregable y proveedor no disponible. Sin herramientas adicionales ni éxito inventado.
- [ ] **Recuperación:** desconexión durante revisión, señal perdida, dos workers, cancelación, acceso revocado, saldo insuficiente, escritura y cargo inciertos, cliente antiguo. Una ejecución y entrega lógica, sin repetir efectos ni cargos ni filtrar datos.
- [ ] **Validación y despliegue:** comenzar por las pruebas dirigidas de `ordinary-ask-flow`, recuperación y constructor de petición. Después, en serie, suites relevantes de web y API (`test:assistant-runtime`, `test:harness`, `typecheck`). Probar con recursos desechables autorizados antes de promover; los mocks no demuestran calidad semántica. Activar por fases y sitio, sin doble ejecución. Para revertir, detener nuevas admisiones afectadas, drenar y conservar lectores de checkpoints y recibos pendientes.