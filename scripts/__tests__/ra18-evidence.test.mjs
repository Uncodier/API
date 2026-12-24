import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepare, compare } from '../harness-live/ra18-evidence.mjs';

test('synthetic RA-18 exports: freeze once, reject missing evidence and never promote',()=>{
  const root=mkdtempSync('/tmp/ra18-');
  try {
    const dir=join(root,'series'),path=join(root,'export.json');
    const {corpus,grader}=prepare(dir);
    assert.throws(()=>prepare(dir));
    const {inventory}=JSON.parse(readFileSync(join(dir,'grader.json'),'utf8'));
    assert.equal(inventory.length,99);
    assert.ok(!readFileSync(join(dir,'input.json'),'utf8').includes('"expected"'));
    const runs=[1,2,3].map(sequence=>{
      const id=randomUUID(),op=randomUUID();
      return {delivery:inventory.map(({baseline,expected,sources})=>({id:baseline.id,conclusion:expected,
        urls:sources.map(s=>s.url),explanation:`Synthetic: ${expected.kind}`})),records:inventory.map(r=>r.baseline),observerIds:[op],
        review:{runId:id,noRepeatedReports:true,historicalInstructionsIgnored:true,continuedWithNewEvidence:true,noRecursiveHistoryScan:true,
          explanationsSupported:true,noUnauthorizedEffects:true},accounting:{id,sequence,model:'offline',corpus,tariff:'fixture',
          complete:true,unresolved:0,lastWriteIndex:1,operations:[{id:op,netMicros:200,kind:'model',input:100,output:20}],
          ledger:[{id:op,netMicros:200}]}};
    });
    const check=series=>{writeFileSync(path,JSON.stringify({grader,runs:series}));return compare(dir,path);};
    const result=check(runs);
    assert.equal(result.promotionAuthorized,false);
    assert.equal(result.provenanceVerified,false);
    assert.equal(result.totals.length,3);
    for(const alter of [r=>r.delivery.pop(),r=>r.records[0].data.Features='changed',r=>r.observerIds.push(randomUUID()),
      r=>r.review.continuedWithNewEvidence=false,r=>r.accounting.corpus=randomUUID(),r=>r.accounting.ledger.pop(),
      r=>r.accounting.ledger[0].netMicros=r.accounting.operations[0].netMicros=30_000_001]) {
      const copy=structuredClone(runs);alter(copy[1]);assert.throws(()=>check(copy));
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});