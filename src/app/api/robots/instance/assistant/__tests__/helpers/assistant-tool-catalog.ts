import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import * as contextModule from '@/lib/services/tool-execution-context';

const utilsPath = 'src/app/api/robots/instance/assistant/assistant-tools.ts';

// Execute the actual catalog and router with fail-closed I/O. All unrelated
// catalog factories are inert, so this never imports provider clients or .env.
export function catalog(loadScreenAccess = async (_scope: unknown) => ({ isAdmin: true, blockedScreens: [] }),
  overrides: Record<string, unknown> = {}, routerScreens?: typeof import('@/app/api/agents/tools/router/screen-access')) {
  const dependencies: Record<string, unknown> = {};
  const source = ts.createSourceFile(utilsPath, readFileSync(path.resolve(utilsPath), 'utf8'), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    const bindings = statement.importClause?.namedBindings;
    const exports: Record<string, unknown> = {};
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const name = (element.propertyName ?? element.name).text;
        exports[name] = () => ({ name, description: name, parameters: { type: 'object', properties: {} }, execute: jest.fn() });
      }
    }
    dependencies[specifier] = exports;
  }
  dependencies['@/lib/services/tool-execution-context'] = contextModule;
  dependencies['@/lib/tools/business-policy'] = jest.requireActual('@/lib/tools/business-policy');
  dependencies['@/app/api/agents/tools/router/tool-routing-policy'] = jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy');
  dependencies['@/lib/sales-contracts/tools'] = jest.requireActual('@/lib/sales-contracts/tools');
  dependencies['@/lib/hr/recruitment'] = jest.requireActual('@/lib/hr/recruitment');
  dependencies['@/app/api/agents/tools/router/screen-access'] = routerScreens ?? {
    ...jest.requireActual<typeof import('@/app/api/agents/tools/router/screen-access')>('@/app/api/agents/tools/router/screen-access'),
    loadToolScreenAccess: loadScreenAccess, guardToolScreen: (tool: unknown) => tool,
  };
  // Fragment factories return arrays. Use the native Canvas registration here:
  // it performs no I/O and a plan identity alone must not grant any operations.
  dependencies['@/app/api/agents/tools/canvas/assistantProtocol'] = jest.requireActual('@/app/api/agents/tools/canvas/assistantProtocol');
  dependencies['@/lib/procurement/tools'] = { createProcurementTools: () => [] };
  dependencies['@/lib/hr/tools'] = { createHrTools: () => [] };
  dependencies['@/app/api/agents/tools/requirement_status/assistantProtocol'] = loadRuntimeModule(
    'src/app/api/agents/tools/requirement_status/assistantProtocol.ts', {
      '@/lib/tools/requirement-status-core': {
        createRequirementStatusCore: async () => { throw new Error('Unexpected status persistence'); },
        listRequirementStatusCore: async (args: unknown) => ({ success: true, query: args }),
      },
    });
  dependencies['./command-plan-guard'] = { assertStandaloneCommandPlan: async () => undefined };
  dependencies['@/lib/services/composio-service'] = { getComposioApiKeyForSite: async () => undefined };
  dependencies['@/lib/services/harness-diagnostics/tools'] = {
    refreshHarnessToolManifest: (tools: unknown) => tools,
    createHarnessDiagnosticTools: () => [],
  };
  dependencies['@/app/api/agents/tools/router/assistantProtocol'] = loadRuntimeModule(
    'src/app/api/agents/tools/router/assistantProtocol.ts', {
      './router-wire': jest.requireActual('@/app/api/agents/tools/router/router-wire'),
      '@/lib/tools/platform-knowledge': jest.requireActual('@/lib/tools/platform-knowledge'),
      '@/lib/tools/screen-relevance': jest.requireActual('@/lib/tools/screen-relevance'),
      '@/lib/tools/public-input-schema': jest.requireActual('@/lib/tools/public-input-schema'),
      '@/lib/tools/schema-guidance': jest.requireActual('@/lib/tools/schema-guidance'),
      '@/lib/tools/argument-contract': jest.requireActual('@/lib/tools/argument-contract'),
      './search-context': jest.requireActual('@/app/api/agents/tools/router/search-context'),
      '@/lib/connectors/tool-resolver': jest.requireActual('@/lib/connectors/tool-resolver'),
      './tool-categories': loadRuntimeModule('src/app/api/agents/tools/router/tool-categories.ts', {}),
      './tool-routing-policy': jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy'),
      '@/lib/services/embeddings-service': {},
      '../catalog_commerce/batch-admin-tool': { bindCatalogBatchActor: (tool: unknown) => tool },
      // Provenance is not authority. This suite isolates private context wiring;
      // the real screen policy is tested separately with denied/allowed actors.
      './screen-access': routerScreens ?? {
        loadToolScreenAccess: loadScreenAccess,
        canUseToolScreen: () => true, assertToolScopeArgs: () => {}, guardToolScreen: (tool: unknown) => tool,
      },
    });
  return loadRuntimeModule<typeof import('../../utils')>(utilsPath, { ...dependencies, ...overrides });
}
