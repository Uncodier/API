import { describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../../../../../../../', import.meta.url));

describe('assistant workflow build boundary', () => {
  it.each([
    './src/app/api/cron/orphan-plans/workflow.ts',
    './src/app/api/cron/maintenance/workflow.ts',
    './src/app/api/agents/tools/update_repo/workflow.ts',
    './src/app/api/agents/gear/whatsapp/workflow.ts',
    './src/app/api/agents/gear/email/workflow.ts',
    './src/app/api/agents/gear/continuation-workflow.ts',
  ])('keeps trusted routing/storage outside the deterministic %s bundle', entry => {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { build } from 'esbuild';
      import { createNodeModuleErrorPlugin, createPseudoPackagePlugin, createSwcPlugin } from '@workflow/builders';
      const result = await build({ entryPoints: [${JSON.stringify(entry)}], absWorkingDir: process.cwd(),
        bundle: true, write: false, platform: 'neutral', format: 'cjs', target: 'es2022',
        conditions: ['workflow'], mainFields: ['module', 'main'], tsconfig: './tsconfig.json',
        treeShaking: true, metafile: true, logLevel: 'silent', plugins: [createPseudoPackagePlugin(),
          createSwcPlugin({ mode: 'workflow', projectRoot: process.cwd() }), createNodeModuleErrorPlugin()] });
      console.log(JSON.stringify({ inputs: Object.keys(result.metafile.inputs), code: result.outputFiles[0].text }));
    `], { cwd: projectRoot, encoding: 'utf8', timeout: 30000 });
    const { inputs, code } = JSON.parse(output) as { inputs: string[]; code: string };
    expect(inputs).not.toContain('src/lib/services/ai/customer-routing.ts');
    expect(inputs).not.toContain('src/lib/database/supabase-client.ts');
    expect(code).toContain(entry.includes('orphan-plans') ? 'orphanTurn' : 'executionRouting');
    expect(code).not.toContain('node:async_hooks');
  }, 35000);

  it('compiles with the real Workflow plugins without pulling recovery services into the workflow', () => {
    // Run the native compiler outside Jest's VM. No application modules are
    // executed, no .env is loaded, and no database/provider mocks hide imports.
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { build } from 'esbuild';
      import {
        createNodeModuleErrorPlugin, createPseudoPackagePlugin, createSwcPlugin,
      } from '@workflow/builders';

      const result = await build({
        entryPoints: ['./src/app/api/robots/instance/assistant/workflow.ts'],
        absWorkingDir: process.cwd(),
        bundle: true,
        write: false,
        platform: 'neutral',
        format: 'cjs',
        target: 'es2022',
        conditions: ['workflow'],
        mainFields: ['module', 'main'],
        tsconfig: './tsconfig.json',
        treeShaking: true,
        metafile: true,
        logLevel: 'silent',
        plugins: [
          createPseudoPackagePlugin(),
          createSwcPlugin({ mode: 'workflow', projectRoot: process.cwd() }),
          createNodeModuleErrorPlugin(),
        ],
      });
      console.log(JSON.stringify({
        inputs: Object.keys(result.metafile.inputs),
        code: result.outputFiles[0].text,
      }));
    `], { cwd: projectRoot, encoding: 'utf8', timeout: 30_000 });
    const { inputs, code } = JSON.parse(output) as { inputs: string[]; code: string };

    expect(inputs).toContain('src/lib/services/robot-instance/assistant-respawn-policy.ts');
    // The generated workflow must use the source image context, not a stale
    // flattened URL-list builder. No manual edits to generated route bundles.
    expect(inputs).toContain('src/lib/services/robot-instance/assistant-image-content.ts');
    expect(code).toContain('image-entity-v2');
    expect(code).toContain('current_attachment');
    for (const serverModule of [
      'src/lib/services/robot-instance/assistant-respawn.ts',
      'src/lib/services/robot-instance/assistant-recovery.ts',
      'src/lib/services/robot-instance/assistant-recovery-fingerprint.ts',
      'src/lib/database/supabase-client.ts',
      'src/lib/services/ai/customer-routing.ts',
      'src/app/api/robots/instance/assistant/execution-routing.ts',
      'src/app/api/robots/instance/assistant/plan-ownership.ts',
      'src/app/api/robots/instance/assistant/plan-control-store.ts',
      'src/app/api/robots/instance/assistant/plan-control-tools.ts',
    ]) {
      expect(inputs).not.toContain(serverModule);
    }
    // These calls must remain durable step references, not be removed with the
    // server implementations. Volume-based respawn must not be bundled.
    expect(code).not.toContain('//spawnSilentContinueStep");');
    for (const step of [
      'prepareRecoveryStep', 'beginRecoveryStep', 'guardRecoveryStep', 'checkpointRecoveryStep', 'bindDirectPromptAgentStep',
      'processInteractiveAssistantTurn', 'recoverSettledTurnStep', 'pauseInterruptedAssistantStep',
      'getAssistantPlanOwnershipStep',
      'getContinuedPlanStep', 'executePlanStep', 'acquirePlanExecutionLockStep',
    ]) {
      expect(code).toContain('//' + step + '");');
    }
    expect(code).not.toContain('node:crypto');
  }, 35_000);
});