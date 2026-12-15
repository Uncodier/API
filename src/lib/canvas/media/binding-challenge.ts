import { createHash } from 'node:crypto'
import { CanvasBindingError, deriveCanvasBindings, type CanvasBinding } from '../binding-manifest'

export type BindingAttestation = {
  p_actor: string; p_site_id: string; p_operation_id: string
  p_digest: string; p_input_hash: string; p_bindings: CanvasBinding[] | null
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const digest = (v: unknown): v is string => typeof v === 'string' && v.length === 64 && /^[0-9a-f]+$/.test(v)
const uuid = (v: string) => v.length === 36 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v)
function unavailable(): never { throw Error('Canvas binding confirmation unavailable.') }

/** Only pass results from the authorized *write RPC*, never the request body or tool arguments.
 * SQL provides the exact final source (including ordered patches) and an opaque operation
 * fingerprint. No JS rebase, JSON canonicalization, network fetch, or HTML serialization. */
export async function resolveBindingChallenge(data: unknown, context: { actor: string; site: string; operation: string },
  attest: (args: BindingAttestation) => Promise<boolean>): Promise<boolean> {
  if (!record(data) || !Object.hasOwn(data, 'binding_required')) return false
  const c = data.binding_required
  if (Object.keys(data).length !== 1 || !record(c) || Object.keys(c).length !== 3 ||
    !Object.hasOwn(c, 'html') || !Object.hasOwn(c, 'input_hash') || !Object.hasOwn(c, 'sha256') ||
    typeof c.html !== 'string' || c.html.length > 262144 || c.html.includes('\0') || /[\uD800-\uDFFF]/u.test(c.html) ||
    !digest(c.input_hash) || !digest(c.sha256) || ![context.actor, context.site, context.operation].every(uuid)) unavailable()
  const bytes = Buffer.from(c.html, 'utf8')
  if (bytes.length > 262144 || createHash('sha256').update(bytes).digest('hex') !== c.sha256) unavailable()
  let bindings: CanvasBinding[] | null
  try { bindings = deriveCanvasBindings(c.html) } catch (error) {
    if (!(error instanceof CanvasBindingError)) unavailable()
    bindings = null // Journal a deterministic rejection for this command; never a partial or empty plan.
  }
  if (!await attest({ p_actor: context.actor, p_site_id: context.site, p_operation_id: context.operation,
    p_digest: c.sha256, p_input_hash: c.input_hash, p_bindings: bindings })) unavailable()
  return true
}
