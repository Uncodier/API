// Only live host code can mark evidence. Enumerable symbol survives the
// request builder's shallow copies, never JSON, checkpoints or provider fields.
const preview=Symbol('private-preview');
export function markPreview<T extends object>(part:T):T {
  return Object.assign(part,{[preview]:true});
}
export function isPreview(part:unknown){
  return !!part && typeof part==='object' && preview in part;
}