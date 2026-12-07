---
name: makinari-rrhh
description: RRHH / recursos humanos. Operaciones por lotes de empleados, contratos laborales, asistencias y correcciones. Human resources employee roster imports, employment contract templates, attendance history, open shifts and independent correction review. Not payroll payments or the personal clock.
types: ['automation', 'task', 'integration']
---

# RR. HH. en el asistente de instancia

Usa `tools` con `action="list"`, `category="hr"` y, antes de llamar, `action="describe"` con el nombre exacto. Solo para un administrador autorizado en su propia conversación autenticada. El skill no concede permisos. Si la herramienta no aparece o se deniega el acceso, usa la pantalla privada de RR. HH.; **no** sustituyas el flujo por SQL, CRM, `transactions`, Gear ni un conector externo.

| Herramienta | Uso y límites |
| --- | --- |
| `hr_employees` | `list` cuenta coincidencias en la página del directorio. `roster_preflight` cuenta resultados por estado antes de `roster_import`. Revisa los conflictos en RR. HH.; no fusiones personas por nombre ni actives membresías. |
| `hr_contracts` | Solo el propietario. `list` cuenta contratos en una página filtrada por estado. `assign_template` asigna condiciones de una plantilla ya revisada al empleado indicado. Verifica la plantilla, fechas y tarifa con el responsable; no deduzcas salarios ni generes pagos. |
| `hr_attendance` | `open_shifts` y `employee_punches` cuentan turnos y marcas en las páginas consultadas. No devuelven horarios ni calculan horas pagables. Para fichar, dirige al empleado al reloj personal. |
| `hr_corrections` | `list` cuenta solicitudes. `request` propone un cambio a una marca conocida, con `request_id` estable. `review` registra la decisión explícita de un revisor independiente. Una solicitud no es aprobación; `pending_adjustment` no modifica una nómina cerrada. |

## Lotes y confirmación

1. Determina la acción, los registros exactos y la cantidad solicitada. No adivines UUID ni trates una página de resultados como toda la plantilla. Ante ambigüedad, detente. Envía `action` e `items` (1–25 objetos, todos de la misma acción). `employee_punches` admite hasta cinco empleados distintos por llamada; las demás lecturas paginadas usan un solo filtro. No envíes sitio, actor, roles ni credenciales.
2. Para preparar una escritura, omite `apply` o usa `apply=false`. El servidor guarda el lote exacto; **todavía no hay cambios en RR. HH.** Resume la operación, su alcance y la cantidad sin repetir nombres, IDs, correos, importes ni motivos sensibles. Si el usuario no reconoce la selección, no pidas confirmación: usa la pantalla privada. En otro caso, pídele que envíe la **frase exacta** de `confirmation_message` en un nuevo mensaje de la misma conversación antes de diez minutos. Solo hay un borrador vigente por conversación. No confirmes por él; un «sí» genérico no sirve.
3. Solo después de ese mensaje llama a la misma herramienta con **solo** `action` y `apply=true`, por ejemplo `{"action":"review","apply":true}`. No envíes `items`, la frase, IDs ni datos del historial: el servidor obtiene el borrador del mensaje autenticado. No generes otra previsualización para confirmar una anterior. Si el resultado es incierto, reconcilia en la pantalla privada antes de cualquier nuevo intento. Cada lote se aplica entero o no se aplica; no trunques una selección ni prepares el lote siguiente antes de terminar el anterior.
4. No pidas documentos de identidad, datos bancarios, GPS, QR, biometría ni expedientes en el chat. Para datos que no deban entrar en el historial de conversación o en el modelo, utiliza la interfaz privada; no vuelques filas a mensajes, archivos compartidos ni herramientas de terceros.
5. Informa solo conteos y estados agregados. `count` en una lectura corresponde a las filas de las páginas consultadas, no a un total global. Si se piden registros individuales, ofrece la pantalla de `details_screen`; no intentes reconstruirlos por consultas sucesivas ni por otra herramienta.