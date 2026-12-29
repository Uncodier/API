import { supabaseAdmin } from '@/lib/database/supabase-client';
import { decryptToken } from '@/lib/utils/token-decryption';
import { parseGitBindingFromMetadata, resolveDefaultGitBinding } from '@/lib/services/requirement-git-binding';
import { branchBelongsToRequirement, buildRequirementBranchName } from '@/lib/services/requirement-branch';
import type { HostProfile } from './profile';
import type { RequirementContext, RequirementRun } from './requirement-types';
import { CAPABILITY_MANIFEST } from './capabilities';

/** Repository/runtime configuration comes from existing product records, not a manual V2 profile. */
export async function buildRequirementProfile(run: RequirementRun, context: RequirementContext, sharedRunner = false): Promise<{
  profile: HostProfile; repository: { url: string; ref?: string }; branch: string;
}> {
  const req = context.requirement;
  const binding = parseGitBindingFromMetadata(req.metadata) || resolveDefaultGitBinding(req.type);
  const explicitUrl = req.metadata?.git?.url;
  const url = typeof explicitUrl === 'string' ? explicitUrl : `https://github.com/${binding.org}/${binding.repo}.git`;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Invalid requirement repository binding');
  let branch = buildRequirementBranchName(req.id, req.title);
  const { data: previousStatuses, error: historyError } = await supabaseAdmin.from('requirement_status').select('repo_url')
    .eq('requirement_id', run.requirementId).eq('site_id', run.siteId).eq('instance_id', run.instanceId)
    .not('repo_url', 'is', null).order('created_at', { ascending: false }).limit(10);
  if (historyError) throw new Error('Requirement branch history unavailable');
  const repoPath = parsed.pathname.replace(/\.git$/, '');
  for (const prior of previousStatuses || []) {
    if (typeof prior.repo_url !== 'string') continue;
    try {
      const previous = new URL(prior.repo_url);
      if (previous.username || previous.password || previous.search || previous.hash || previous.origin !== parsed.origin) continue;
      const tree = previous.pathname.indexOf('/tree/');
      if (tree < 0 || previous.pathname.slice(0, tree) !== repoPath) continue;
      const previousBranch = decodeURIComponent(previous.pathname.slice(tree + '/tree/'.length));
      // Checkpoints point to a commit, not a work branch. Keep looking for the
      // existing app branch instead of silently starting again from main.
      if (!branchBelongsToRequirement(previousBranch, req.id) || /[\s\x00-\x1f\x7f\\]/.test(previousBranch)) continue;
      branch = previousBranch;
      break;
    } catch { /* Malformed historical links cannot replace the repository binding. */ }
  }
  const environment: Record<string, string> = {};
  // The objective's workspace must not inherit a different instance owner's configuration.
  const scopedSecrets = supabaseAdmin.from('site_secrets').select('name,encrypted_value').eq('site_id', run.siteId);
  const { data: secrets, error } = await (sharedRunner ? scopedSecrets.is('instance_id', null)
    : scopedSecrets.or(`instance_id.is.null,instance_id.eq.${run.instanceId}`));
  if (error) throw new Error('Requirement runtime configuration unavailable');
  for (const secret of secrets || []) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(secret.name) || /^(?:APPS_|SUPABASE_|NEXT_PUBLIC_APPS_|NEXT_PUBLIC_SUPABASE_|API_KEY$|PATH$|HOME$|NODE_OPTIONS$|GIT_|GITHUB_|VERCEL_|AWS_|OPENROUTER_)/.test(secret.name) ||
      /SERVICE_ROLE|ENCRYPTION_KEY|CRON_SECRET|SERVICE_API_KEY|OPENROUTER_API_KEY/.test(secret.name)) continue;
    const value = secret.encrypted_value ? decryptToken(secret.encrypted_value) : null;
    if (value) environment[secret.name] = value;
  }
  const profile: HostProfile = {
    siteId: run.siteId, userId: run.userId, repositoryUrl: url, requirementId: req.id,
    // All existing safe capabilities are tools. No capability is run automatically.
    allowed: [...CAPABILITY_MANIFEST.implemented.map(entry => entry.name), 'tracking_install', 'source_archive', 'deployment_status'],
    environment,
  };
  if (parsed.hostname === 'github.com' && process.env.GITHUB_TOKEN?.trim()) {
    profile.git = { username: 'x-access-token', password: process.env.GITHUB_TOKEN.trim(), allowPush: true };
  }
  const projectId = binding.kind === 'automation' ? process.env.VERCEL_PROJECT_ID_AUTOMATION : process.env.APPS_VERCEL_PROJECT_ID;
  const token = process.env.VERCEL_TOKEN || process.env.VERCEL_ACCESS_TOKEN;
  if (projectId && token) profile.deployment = { projectId, token, teamId: process.env.VERCEL_TEAM_ID };
  return { profile, repository: { url, ref: binding.default_branch }, branch };
}