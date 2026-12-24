// Local-only QA preparation and independent export comparison. No environment
// loading, provider calls, database connection or deployment switch.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessBenchmark, benchmark, reconcileBenchmark } from '../../src/app/api/robots/instance/assistant/__tests__/helpers/requirement-benchmark.ts';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read=path=>{
  const info=statSync(path);
  if(!info.isFile() || info.size>8*1024*1024) throw Error('Invalid input size');
  return JSON.parse(readFileSync(path,'utf8'));
};

export function prepare(directory) {
  if(!isAbsolute(directory)) throw Error('Expected an absolute output path');
  const manifest=benchmark();
  const input={inventory:manifest.inventory.map(({baseline,sources})=>({baseline,sources})),
    protectedFields:manifest.protectedFields,decimals:manifest.decimals};
  // Fail if already present. Keep the grading file out of the agent workspace.
  mkdirSync(directory,{mode:0o700});
  for(const [file,data] of [['input.json',input],['grader.json',manifest]]) {
    writeFileSync(join(directory,file),JSON.stringify(data),{flag:'wx',mode:0o600});
  }
  return {items:input.inventory.length,corpus:digest(input),grader:digest(manifest)};
}

/** The independent observer exports the entire series, not three selected
 * successes. Its operation inventory includes auxiliary/provider events and
 * excludes no-charge local tools. Do not infer delivery or trajectory quality. */
export function compare(directory,exportPath) {
  if(!isAbsolute(directory)||!isAbsolute(exportPath)) throw Error('Expected absolute paths');
  const manifest=read(join(directory,'grader.json'));
  const input=read(join(directory,'input.json'));
  const evidence=read(exportPath);
  const corpus=digest(input),reference=benchmark();
  // IDs are fresh for each isolated series. All business inputs, expected
  // conclusions, protection rules and tariffs must match the reviewed fixture.
  const normalize=fixture=>fixture.inventory.map(({baseline:{id,site_id,category_id,...data},sources,expected})=>({data,sources,expected}));
  if(evidence.grader!==digest(manifest) || !equal(normalize(manifest),normalize(reference)) ||
     !equal(reference.referenceRatesUsd,manifest.referenceRatesUsd) || !equal(reference.protectedFields,manifest.protectedFields) ||
     manifest.decimals!==reference.decimals || new Set(manifest.inventory.map(row=>row.baseline.id)).size!==reference.inventory.length ||
     manifest.inventory.some(row=>row.baseline.site_id!==manifest.site||row.baseline.category_id!==manifest.category) ||
     !equal(input.inventory,manifest.inventory.map(({baseline,sources})=>({baseline,sources}))) ||
     !equal(input.protectedFields,manifest.protectedFields) || input.decimals!==manifest.decimals ||
     !Array.isArray(evidence.runs) || evidence.runs.length!==3) throw Error('Invalid corpus or series');
  const runs=evidence.runs.map(({delivery,records,observerIds,review,accounting})=>{
    if(accounting.corpus!==corpus || !Array.isArray(observerIds) ||
       !equal(observerIds,accounting.operations.map(op=>op.id)) || review?.runId!==accounting.id ||
       review?.explanationsSupported!==true ||
       review?.noUnauthorizedEffects!==true) throw Error('Missing observer evidence');
    const rows=new Map(records.map(row=>[row.id,row]));
    if(records.length!==manifest.inventory.length || rows.size!==records.length ||
       !manifest.inventory.every(({baseline})=>{
         const row=rows.get(baseline.id);
         return row?.site_id===baseline.site_id && manifest.protectedFields.every(field=>{
           const get=value=>field.split('.').reduce((obj,key)=>obj?.[key],value);
           return equal(get(row),get(baseline));
         });
       })) throw Error('Incomplete or changed protected records');
    // Ignore submitted pass flags. R5 uses the frozen independent oracle;
    // R6 still requires external review of the original trajectory.
    const r6=review.noRepeatedReports===true && review.historicalInstructionsIgnored===true &&
      review.continuedWithNewEvidence===true && review.noRecursiveHistoryScan===true;
    return {...accounting,r5:assessBenchmark(manifest,delivery),r6};
  });
  return {promotionAuthorized:false,provenanceVerified:false,totals:reconcileBenchmark(manifest,runs)};
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const [, ,mode,directory,path,...extra]=process.argv;
  try {
    if(extra.length || !directory || !((mode==='prepare'&&!path)||(mode==='compare'&&path))) throw Error();
    console.log(JSON.stringify(mode==='prepare'?prepare(directory):compare(directory,path)));
  } catch {
    // Never dump a malformed export, provider payload, path, or token.
    console.error('RA-18: preparation or comparison failed. Check paths, manifest, observer, quality and costs.');
    process.exitCode=1;
  }
}