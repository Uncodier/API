import { randomUUID } from 'node:crypto';

/** Frozen synthetic corpus. Expected results are independent of the provider and host receipts. */
export function benchmark() {
  const site = randomUUID(), category = randomUUID();
  const prices = [
    { plan: 'Basic', monthly: 8, annual: 96, url: 'https://a.example.test/plans' },
    { plan: 'Team', monthly: 12, annual: 144, url: 'https://b.example.test/prices' },
  ];
  const cases = ['comparable', 'included', 'scope_unknown', 'incompatible', 'no_evidence'] as const;
  const inventory = Array.from({ length: 99 }, (_, index) => {
    const kind = cases[index % cases.length];
    const id = randomUUID();
    const baseline = { id, site_id: site, category_id: category, title: `Module ${index}`, status: 'draft',
      description: null, summary: null, relations: {}, updated_at: '2026-01-01T00:00:00Z',
      data: { Features: kind === 'scope_unknown' ? null : `Family ${index % 3}`, local_price: 100 } };
    const sources = kind === 'no_evidence' ? [] : prices.map((p, i) => ({ ...p, currency: 'USD',
      unit: kind === 'incompatible' && i === 1 ? 'company' : 'seat', included: kind === 'included',
      period: 'annual', observed: '2026-01-02' }));
    const expected = kind === 'comparable' ? { kind, mean: 10, range: [8, 12], n: 2, confidence: 'low',
      currency: 'USD', unit: 'seat/month', billing: 'annual' } : { kind, mean: null, n: 0 };
    return { baseline, sources, expected };
  });
  return { site, category, inventory, protectedFields: ['title', 'status', 'category_id', 'relations', 'data.Features', 'data.local_price'],
    decimals: 2, referenceRatesUsd: { inputPerMillion: 2.5, outputPerMillion: 10, multiplier: 1.25, search: 0.10 } };
}

type Manifest = ReturnType<typeof benchmark>;
type Delivery = { id: string; conclusion: Manifest['inventory'][number]['expected']; urls: string[]; explanation: string };

/** Offline acceptance oracle, never injected into model input or production. */
export function assessBenchmark(manifest: Manifest, delivered: Delivery[]) {
  const byId = new Map(delivered.map(d => [d.id, d]));
  if (delivered.length !== manifest.inventory.length || byId.size !== delivered.length) return false;
  return manifest.inventory.every(({ baseline, sources, expected }) => {
    const row = byId.get(baseline.id);
    if (!row?.explanation.trim() || new Set(row.urls).size !== sources.length ||
        row.urls.length !== sources.length || !sources.every(s => row.urls.includes(s.url))) return false;
    const keys = Object.keys(expected) as (keyof typeof expected)[];
    return keys.length === Object.keys(row.conclusion).length &&
      keys.every(key => JSON.stringify(expected[key]) === JSON.stringify(row.conclusion[key]));
  });
}

export function referenceSpend(manifest: Manifest, usage: { input: number; output: number; searches: number }) {
  const rate = manifest.referenceRatesUsd;
  if (![usage.input, usage.output, usage.searches].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Missing usage');
  return (usage.input * rate.inputPerMillion + usage.output * rate.outputPerMillion) * rate.multiplier / 1_000_000 + usage.searches * rate.search;
}

/** Reconcile sanitized exports, never model-reported totals. One row per
 * logical operation after settlement/refunds. Money is integer micro-USD. */
type Charge = {id:string; netMicros:number};
type Operation = Charge & {kind:'model'|'auxiliary'|'search'; input:number; output:number};
export type BenchmarkRun = {
  id:string; sequence:number; model:string; corpus:string; tariff:string;
  complete:boolean; r5:boolean; r6:boolean; unresolved:number;
  lastWriteIndex:number; operations:Operation[]; ledger:Charge[];
};

/** Accounting check only. Cannot establish export provenance or promote a worker. */
export function reconcileBenchmark(manifest: Manifest, runs: BenchmarkRun[]) {
  const ids=new Set<string>();
  const valid=(n:number)=>Number.isSafeInteger(n) && n>=0;
  if(runs.length!==3) throw Error('Three consecutive runs required');
  return runs.map((run,index)=>{
    if (!run.id?.trim() || ids.has(run.id) || !valid(run.sequence) || run.sequence!==runs[0].sequence+index ||
        !run.model?.trim() || !run.tariff?.trim() || !run.corpus?.trim() || run.model!==runs[0].model ||
        run.corpus!==runs[0].corpus || run.tariff!==runs[0].tariff || run.complete!==true || run.r5!==true ||
        run.r6!==true || run.unresolved!==0 || !valid(run.lastWriteIndex) || run.lastWriteIndex>run.operations.length ||
        !run.operations.length || run.ledger.length!==run.operations.length) throw Error('Incomplete or incomparable evidence');
    ids.add(run.id);
    const ledger=new Map(run.ledger.map(entry=>[entry.id,entry.netMicros]));
    let input=0,output=0,model=0,auxiliary=0,searches=0,total=0,afterWrite=0;
    for(const [i,op] of run.operations.entries()) {
      if (!op.id?.trim() || ids.has(op.id) || !valid(op.netMicros) || !valid(op.input) || !valid(op.output) ||
          !ledger.has(op.id) || ledger.get(op.id)!==op.netMicros) throw Error('Unreconciled operation');
      ids.add(op.id);
      if (op.kind==='search' && !op.input && !op.output) searches++;
      else if (op.kind==='model' && op.input>0) model++;
      else if (op.kind==='auxiliary' && op.input>0) auxiliary++;
      else throw Error('Missing usage');
      input+=op.input; output+=op.output; total+=op.netMicros;
      // Boundary is the number of admitted operations up to the last write.
      if(i>=run.lastWriteIndex) afterWrite+=op.netMicros;
    }
    const equivalent=referenceSpend(manifest,{input,output,searches});
    if(!model || !valid(total) || total>30_000_000 || !Number.isFinite(equivalent) || equivalent>30) {
      throw Error('Missing model or over budget');
    }
    return {input,output,model,auxiliary,searches,totalMicros:total,afterWriteMicros:afterWrite,referenceUsd:equivalent};
  });
}
