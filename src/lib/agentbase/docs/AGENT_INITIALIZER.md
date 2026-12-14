# AgentInitializer - Documentación

El `AgentInitializer` es un componente fundamental del framework Agentbase que se encarga de inicializar los agentes, configurar los servicios de procesamiento de comandos y establecer los event listeners necesarios para el funcionamiento del sistema.

## Descripción General

`AgentInitializer` implementa el patrón singleton para asegurar que solo exista una instancia del inicializador en toda la aplicación. Coordina la configuración de los procesadores, el servicio de comandos y el sistema de eventos.

## Flujo de Ejecución

El flujo correcto de ejecución gestionado por AgentInitializer es:

1. Llega comando con agent_id
2. Se buscan datos del agente (en DB o procesador predefinido)
3. Se genera agent_background
4. Se evalúan herramientas
5. Se ejecutan herramientas
6. Se generan resultados de targets
7. Se guarda comando y termina el flujo

## Inicialización

```typescript
import { AgentInitializer } from '@/lib/agentbase/services/agent/AgentInitializer';

// Obtener la instancia singleton
const agentInitializer = AgentInitializer.getInstance();

// Inicializar el sistema
agentInitializer.initialize();
```

El método `initialize()` realiza las siguientes acciones:

1. Configura los procesadores disponibles usando `ProcessorConfigurationService`
2. Crea una instancia de `CommandProcessor`
3. Configura los event listeners para procesar comandos
4. Configura el `CommandCache` con el mismo event emitter que `CommandService`

## Componentes Gestionados

### Procesadores
El AgentInitializer gestiona un registro de procesadores (agentes) disponibles:

```typescript
private processors: Record<string, Base> = {};
```

Estos procesadores se configuran utilizando el `ProcessorConfigurationService`.

### CommandService
El inicializador crea y mantiene una instancia de `CommandService` que se utiliza para todas las operaciones relacionadas con comandos.

```typescript
private commandService: CommandService;
```

### CommandProcessor
El `CommandProcessor` se encarga de la ejecución real de los comandos y es configurado por el AgentInitializer.

```typescript
private commandProcessor!: CommandProcessor;
```

### AgentBackgroundService
El AgentInitializer utiliza el `AgentBackgroundService` para generar los backgrounds de los agentes.

```typescript
private agentBackgroundService: AgentBackgroundService;
```

## Event Listeners

El AgentInitializer configura event listeners para eventos clave:

- `commandCreated`: Maneja la creación de comandos, añadiendo el agent_background si es necesario y procesando el comando

## Métodos Principales

### executeCommand
Permite ejecutar comandos de forma síncrona:

```typescript
// Crear un comando
const command = {
  task: 'Analizar texto',
  userId: 'user123',
  agentId: 'research_agent'
};

// Ejecutar el comando
const result = await agentInitializer.executeCommand(command);
```

Este método:
1. Verifica y genera el agent_background si es necesario
2. Envía el comando para su procesamiento 
3. Espera a que el procesamiento se complete o falle
4. Retorna el resultado del comando

### getCommandService
Proporciona acceso al CommandService gestionado por el inicializador:

```typescript
const commandService = agentInitializer.getCommandService();
```

## Integración con Agent Background

El AgentInitializer trabaja estrechamente con el `AgentBackgroundService` para generar y gestionar los backgrounds de los agentes:

1. Cuando llega un comando con `agent_id` pero sin `agent_background`, el inicializador solicita la generación del background
2. El background generado se almacena en el comando y en la caché
3. El background se preserva durante todo el procesamiento del comando

### Visual references in generated backgrounds

`AgentService` reads `sites` by `id` and `settings` by `site_id`; `DataFetcher.getSiteInfo` forwards both rows to `BackgroundBuilder`. The brand section reads `settings.branding.visual_references`: one optional `logo`, one `icon` and the first four `artwork` slots. Each must contain a lowercase UUID-v4 `.webp` filename. Links use only the configured Supabase origin and the site UUID from the returned rows. They point to `assets/brand-references/<site UUID>/<filename>` in public Storage. Building the prompt does not fetch, verify, attach or inspect these images.

- **Robots Ask:** `loadAssistantAgentContext` builds the active Growth Robot's background. Ordinary turns include it in the system prompt. `fitInstanceRequest` does not clip that prompt: it can omit marked historical user input or reject the request for overflow. Cron/repo callers of `generateAgentBackground` use the same builder.
- **Scoped prompts:** `WORKFLOW MODE` skips the agent background; native plan steps replace the parent system prompt. The dedicated screen assistant uses its own selected screen context. Brand links are not injected as node inputs or image attachments.
- **Zavu Voice:** the shared brand section competes for space in the provider's budget, so links may be excerpted or omitted. The pinned voice business brief is for business identity and offerings, not visual references. Existing command backgrounds and provider-stored voice prompts are not retroactively rewritten.
- **Writes:** the `site_settings` agent tool merges branding text without accepting changes to upload-owned references. A conflicting row version fails the write; reread settings before retrying. This is not a database-wide concurrency guarantee for other writers.

## Manejo de Errores

El inicializador implementa un robusto sistema de manejo de errores:

- Si ocurre un error durante la generación del agent_background, se registra y se marca el comando como fallido
- Si ocurre un error durante el procesamiento, se actualiza el estado del comando a 'failed' con el mensaje de error
- Se implementan mecanismos de retry para comandos que fallan por razones temporales

## Migración de Processor a Agent

El sistema ha migrado del concepto de "Processor" a "Agent", manteniendo la compatibilidad con código anterior. El `AgentInitializer` es la evolución del antiguo `ProcessorInitializer` y mantiene compatibilidad con código que aún utiliza la interfaz anterior.

### Compatibilidad Legacy

El código antiguo que utiliza `ProcessorInitializer` se redirige internamente a `AgentInitializer`:

```typescript
import { ProcessorInitializer } from '@/lib/agentbase/services/processor/ProcessorInitializer';

// Aunque se usa la interfaz antigua, internamente utiliza AgentInitializer
const processorInitializer = ProcessorInitializer.getInstance();
processorInitializer.initialize();
```

## Consideraciones de Rendimiento

- El sistema está optimizado para manejar muchos comandos simultáneamente
- La caché de comandos y backgrounds mejora significativamente el rendimiento
- El patrón singleton asegura que no haya duplicación de recursos 