---
name: makinari-rrhh
description: RRHH / recursos humanos. Empleados, contratos laborales, asistencias y correcciones. Vacantes, reclutamiento, candidatos, entrevistas, ofertas y contratación. HR jobs, recruitment, applications, hiring, employee onboarding, employment contract templates and attendance. Not payroll payments or the personal clock.
types: ['automation', 'task', 'integration']
---

# RR. HH. en el asistente de instancia

Usa `tools` con `action="list"`, `category="hr"` y, antes de llamar, `action="describe"` con el nombre exacto. Solo para un administrador autorizado en su propia conversación autenticada. El skill no concede permisos. Si la herramienta no aparece o se deniega el acceso, usa la pantalla privada de RR. HH.; **no** sustituyas el flujo por SQL, CRM, `transactions`, Gear ni un conector externo.

| Herramienta | Uso y límites |
| --- | --- |
| `hr_employees` | `list` cuenta coincidencias en la página del directorio. `roster_preflight` cuenta resultados por estado antes de `roster_import`. Revisa los conflictos en RR. HH.; no fusiones personas por nombre ni actives membresías. |
| `hr_contracts` | Solo el propietario. `list` cuenta contratos por página. `assign_template` asigna condiciones revisadas con `employee_id` y `template_id` conocidos. `onboard`, si aparece, combina alta directa y asignación. No genera PDF ni envía a firma. |
| `hr_attendance` | `open_shifts` y `employee_punches` cuentan turnos y marcas en las páginas consultadas. No devuelven horarios ni calculan horas pagables. Para fichar, dirige al empleado al reloj personal. |
| `hr_corrections` | `list` cuenta solicitudes. `request` propone un cambio a una marca conocida, con `request_id` estable. `review` registra la decisión explícita de un revisor independiente. Una solicitud no es aprobación; `pending_adjustment` no modifica una nómina cerrada. |

## Jobs y contratación desde Recruitment

- `hr_jobs.list` cuenta vacantes abiertas, no plazas. `hr_applications.stage_counts` y `overdue`, `hr_candidates.pool_counts`, `hr_interviews.upcoming` y `feedback_due`, `hr_offers.expiring` y `handoff_pending` son agregados. `null` oculta grupos menores de cinco; no significa cero. Ofrece la ruta `path` devuelta. No reconstruyas registros ni clasifiques candidatos.
- Para crear una vacante, revisa primero el anuncio público, sin datos de candidatos. Si existe `hr_jobs.create_draft`, usa campos directos `slug`, `title`, `description`, `department`, `location`, `branch` (nombre exacto de sucursal activa) y `capacity`. No uses `items`. Muestra el contenido propuesto y `confirmation_message` literal; espera la frase exacta en otro mensaje antes de diez minutos y llama solo con `{"action":"create_draft","apply":true}`. Solo `saved:true` acredita un borrador. La publicación se revisa en Jobs. Si falta la acción, entrega el texto para revisión, sin decir que se guardó.
- **«Acepta/contrata a esta persona»**: distingue la respuesta del candidato de la confirmación del alta por RR. HH. `hr_offers.review_hire` abre exclusivamente ofertas aceptadas pendientes de alta. `hr_offers.review_contract` abre altas con oferta aceptada que todavía no tienen contrato vinculado. En ambas acciones el único filtro opcional es `opening` (slug exacto, por ejemplo `{"action":"review_hire","opening":"soporte-madrid"}`). No inventes slugs ni pases nombres, correos o UUID. Si desconoces la vacante, omite el filtro.
- Comparte el `path` literal como enlace. La búsqueda por nombre, la selección de candidatura y la verificación de la identidad se hacen exclusivamente en la pantalla privada. Tras confirmar el alta desde esa lista, si hay permiso de contratos, la web abre la revisión de condiciones para la misma candidatura; el usuario debe verificarlas y asignarlas. Si la versión cambió, vuelve a abrir la lista; no cambies de persona ni reconstruyas el enlace. Una ruta no acredita alta, aceptación ni contrato. Nunca aceptes por el candidato ni uses el alta directa para eludir Recruitment.

## Alta directa fuera de Recruitment

1. Para **una persona nueva sin candidatura**, pasa `name`, `email` y `branch` (UUID conocido o `null`) a `hr_employees.roster_preflight` dentro de `items`. Si no hay exactamente un `new`, no continúes automáticamente.
2. Solo alta: `hr_employees.roster_import`. Alta **y** contrato laboral solicitados juntos: si está disponible, usa **en lugar de importar** `hr_contracts.onboard` con un único elemento que añade `template` (etiqueta exacta revisada), `starts`, `ends` (fecha o `null`), `rate` y `reason`. Verifica unidad, tarifa y fechas; no deduzcas salarios. Con confirmación se crean juntos o ninguno. No da acceso al reloj ni envía invitaciones de firma. No reimportes tras un fallo.
3. Para un contrato comercial usa `makinari-commerce`, no herramientas laborales.

## Lotes y confirmación de empleados, contratos laborales y correcciones

1. Determina la acción, los registros exactos y la cantidad solicitada. No adivines UUID ni trates una página de resultados como toda la plantilla. Ante ambigüedad, detente. Envía `action` e `items` (1–25 objetos, todos de la misma acción). `employee_punches` admite hasta cinco empleados distintos por llamada; las demás lecturas paginadas usan un solo filtro. No envíes sitio, actor, roles ni credenciales.
2. Para preparar una escritura, omite `apply` o usa `apply=false`. El servidor guarda el lote exacto; **todavía no hay cambios en RR. HH.** Resume la operación, su alcance y la cantidad sin repetir nombres, IDs, correos, importes ni motivos sensibles. Si el usuario no reconoce la selección, no pidas confirmación: usa la pantalla privada. En otro caso, pídele que envíe la **frase exacta** de `confirmation_message` en un nuevo mensaje de la misma conversación antes de diez minutos. Solo hay un borrador vigente por conversación. No confirmes por él; un «sí» genérico no sirve.
3. Solo después de ese mensaje llama a la misma herramienta con **solo** `action` y `apply=true`, por ejemplo `{"action":"review","apply":true}`. No envíes `items`, la frase, IDs ni datos del historial: el servidor obtiene el borrador del mensaje autenticado. No generes otra previsualización para confirmar una anterior. Si el resultado es incierto, reconcilia en la pantalla privada antes de cualquier nuevo intento. Cada lote se aplica entero o no se aplica; no trunques una selección ni prepares el lote siguiente antes de terminar el anterior.
4. No pidas documentos de identidad, datos bancarios, GPS, QR, biometría ni expedientes en el chat. Para datos que no deban entrar en el historial de conversación o en el modelo, utiliza la interfaz privada; no vuelques filas a mensajes, archivos compartidos ni herramientas de terceros.
5. Informa solo conteos y estados agregados. `count` en una lectura corresponde a las filas de las páginas consultadas, no a un total global. Si se piden registros individuales, ofrece la pantalla de `details_screen`; no intentes reconstruirlos por consultas sucesivas ni por otra herramienta.