/** Request-local information flow, independent of the operation names. The host
 * supplies the destination identity (never an ID parsed out of model output).
 * A batch is generated before any of its calls execute. A later inference is
 * different: even its reasoning, call IDs and choice of arguments may disclose
 * an earlier restricted result. Never forward these rows to another destination.
 */
export class RequestDataView {
  private exposed?: symbol;
  private batchSource?: symbol;
  private isolateNext = false;
  private cleanPrefix: any[] = [];
  private batchStart = 0;
  private resumeAt?: number;
  private current: any[] = [];

  prepare(messages: any[]) {
    if (this.isolateNext) {
      this.resumeAt = messages.length;
      this.exposed = undefined;
      this.isolateNext = false;
    }
    this.batchSource = this.exposed;
    this.batchStart = messages.length;
    this.current = messages;
    if (this.resumeAt === undefined) return messages;
    return [...this.cleanPrefix, {role:'user', content:
      'Host: restricted work is isolated. Use only the original request and the visible evidence. Continue independent work if requested. Never replay earlier actions. Do not infer the hidden outcome.'},
      ...messages.slice(this.resumeAt)];
  }

  /** Use only for targets freshly authorized by the owning adapter. */
  admit(destination?: symbol) {
    if (this.batchSource && destination !== this.batchSource) {
      this.isolateNext = true;
      return false;
    }
    return true;
  }

  restrict(source: symbol) {
    if (this.exposed && this.exposed !== source) throw Error('Conflicting restricted sources');
    if (!this.exposed) {
      this.cleanPrefix = [...this.cleanPrefix, ...this.current.slice(this.resumeAt ?? 0, this.batchStart)];
      // When re-entering a restricted scope, never recover omitted rows.
      if (this.resumeAt !== undefined) this.resumeAt = this.batchStart;
    }
    this.exposed = source;
  }

  canUse(source: symbol) { return this.batchSource === source; }
  hasRestrictedResult() { return this.exposed !== undefined; }
}