import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { askLevels } from '@/lib/services/ai/ask-brain';

const id = z.string().uuid();
const text = z.string().min(1).max(200);
const scope = z.object({
  userId: id, siteId: id, instanceId: id, requestId: id, session: id, grant: id,
  device: z.string().regex(/^[\w-]{59}$/), expires: z.number().int(),
}).strict();
const start = z.object({ type: z.literal('ask'), scope, challenge: id,
  message: z.string().min(1).max(32000), effort: z.enum(askLevels).optional() }).strict();
const address = z.object({ runId: text, action: id, turn: id, revision: z.number().int().positive(),
  operation: id, call: text, challenge: id }).strict();
const receipt = z.discriminatedUnion('status', [
  z.object({status:z.literal('ok'), output:z.string().max(12000)}).strict(),
  z.object({status:z.literal('denied')}).strict(), z.object({status:z.literal('unknown')}).strict(),
]);
const result = z.object({ type: z.literal('result'), scope, address, next: id, receipt }).strict();
export type DesktopScope = z.infer<typeof scope>;
export type DesktopSession = { scope: DesktopScope; challenge: string; revision: number };
export type Address = z.infer<typeof address>;
export type DesktopResult = z.infer<typeof result>;

// Compact JWS, a single protected algorithm, no caller-supplied key URL or policy.
const header = Buffer.from(JSON.stringify({alg:'EdDSA',typ:'JWT'})).toString('base64url');
function signingKey() {
  const key = createPrivateKey({key:Buffer.from(process.env.DESKTOP_SIGNING_KEY ?? '', 'base64'), format:'der', type:'pkcs8'});
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Desktop signing unavailable');
  return key;
}
export function signProposal(payload: object, key: KeyObject = signingKey()) {
  const data = `${header}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  return `${data}.${sign(null,Buffer.from(data),key).toString('base64url')}`;
}

export function verifyDevice(token: unknown) {
  if (typeof token !== 'string' || token.length > 200000) throw Error('Invalid proof');
  const [protectedHeader, body, signature, ...extra] = token.split('.');
  if (protectedHeader !== header || !body || !signature || extra.length) throw Error('Malformed proof');
  const data = z.discriminatedUnion('type',[start,result]).parse(JSON.parse(Buffer.from(body,'base64url').toString()));
  const key = createPublicKey({key:Buffer.from(data.scope.device,'base64url'),format:'der',type:'spki'});
  const now = Date.now();
  if (key.asymmetricKeyType !== 'ed25519' || data.scope.expires <= now || data.scope.expires > now + 900000 ||
      !verify(null,Buffer.from(`${header}.${body}`),key,Buffer.from(signature,'base64url'))) throw Error('Invalid device proof');
  return data;
}

export function admitDesktop(body: Record<string,unknown>, userId: string): DesktopSession {
  const proof = verifyDevice(body.proof);
  if (proof.type !== 'ask' || proof.scope.userId !== userId || proof.scope.instanceId !== body.instance_id ||
      proof.scope.siteId !== body.site_id || proof.scope.requestId !== body.request_id || proof.message !== body.message ||
      proof.effort !== body.reasoning_effort || body.workspace_provider !== 'desktop' || body.activity !== 'ask' ||
      Object.keys(body).some(k => !['proof','user_id','instance_id','site_id','request_id','message','activity','workspace_provider','reasoning_effort'].includes(k))) {
    throw Error('Invalid Desktop request');
  }
  signingKey();
  return {scope:proof.scope,challenge:proof.challenge,revision:1};
}