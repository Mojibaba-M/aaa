import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';
import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable, collisionCandidates, verifyKey } from '../web/engine/kangaroo.js';

const S = {
  bits: 32, herdSize: 8, herdCount: 4, dpBits: 8, maxRounds: 1500, trials: 9,
  masterSeed: 'puzzle140-herd-offset-translation-v2-20261225',
  herdIdBases: [0, 4, 8],
  note: 'Balanced run order: each cohort appears in each execution position exactly three times.'
};
const hash = (s) => createHash('sha256').update(s).digest('hex');
function isqrt(n) { let x=n, y=(x+1n)>>1n; while(y<x){x=y;y=(x+n/x)/2n;} return x; }
function median(a) { const s=[...a].sort((x,y)=>x-y), m=s.length>>1; return s.length%2?s[m]:(s[m-1]+s[m])/2; }
function avg(a) { return a.reduce((x,y)=>x+y,0)/a.length; }
function secretFor(A,W,t) { return A + (BigInt('0x'+hash(`${S.masterSeed}:secret:${t}`)) % W); }
async function runOne(trial, secret, Q, herdIdBase) {
  const A=1n<<31n, W=1n<<31n, sqrtW=isqrt(W), spacing=sqrtW/4n;
  const meanJump=32n*spacing;
  const seed=`${S.masterSeed}:same-jump-table:trial-${trial}`;
  const jumps=await buildJumpTable(seed,meanJump);
  const cfg={A,W,Q,dpBits:S.dpBits,herdSize:S.herdSize,jumps,spacing};
  const kangaroos=[];
  for(let h=0;h<S.herdCount;h++) kangaroos.push(new Kangaroo({...cfg,herdId:herdIdBase+h}));
  const startOf=(r)=>{
    const g=BigInt(r.herdId)*BigInt(S.herdSize)+BigInt(r.index);
    const base=g*spacing;
    return r.tame ? W/2n+base : base;
  };
  const store=new Map(); let jumpsDone=0,dps=0,found=null,rounds=0;
  const started=performance.now();
  for(let round=0;round<S.maxRounds && found===null;round++){
    rounds++;
    for(const kang of kangaroos){
      const records=kang.step(8); jumpsDone+=8*S.herdSize;
      for(const dp of records){
        dps++; let bucket=store.get(dp.x); if(!bucket){bucket=[];store.set(dp.x,bucket);}
        for(const prev of bucket){
          if(prev.tame===dp.tame) continue;
          const tame=dp.tame?dp:prev,wild=dp.tame?prev:dp;
          for(const candidate of collisionCandidates(tame,wild,cfg,startOf)){
            if(verifyKey(candidate,Q)){found=candidate;break;}
          }
          if(found!==null) break;
        }
        bucket.push(dp); if(found!==null) break;
      }
      if(found!==null) break;
    }
  }
  return {trial,herdIdBase,solved:found===secret,jumps:jumpsDone,dps,rounds,seconds:(performance.now()-started)/1000};
}

console.log('HERD OFFSET TRANSLATION A/B EXPERIMENT v2');
console.log(`bits=${S.bits}, activeKangaroos=${S.herdSize*S.herdCount}, spacing=sqrt(W)/4`);
console.log('meanJump/spacing=32, matching the 32 active synthetic kangaroos');
console.log(`cohorts=${S.herdIdBases.join(', ')}, trials=${S.trials}, maxRounds=${S.maxRounds}`);
console.log('Same secret and identical jump table within each paired trial. Balanced execution order. No network/API/browser/DB.');
const results=[];
for(let t=1;t<=S.trials;t++){
  const A=1n<<31n,W=1n<<31n,secret=secretFor(A,W,t),Q=EC.pmul(EC.pnew(),secret);
  const rotation=(t-1)%3;
  const order=[...S.herdIdBases.slice(rotation),...S.herdIdBases.slice(0,rotation)];
  console.log(`\nTRIAL ${t}/${S.trials} order=${order.join(' -> ')}`);
  for(const base of order){
    const r=await runOne(t,secret,Q,base); r.orderPosition=order.indexOf(base)+1; results.push(r);
    console.log(`base=${base} ${r.solved?'SOLVED':'FAILED'} jumps=${r.jumps} DPs=${r.dps} rounds=${r.rounds} time=${r.seconds.toFixed(2)}s`);
  }
}
console.log('\nSUMMARY');
for(const base of S.herdIdBases){const rows=results.filter(r=>r.herdIdBase===base),vals=rows.map(r=>r.jumps);console.log(`base=${base} solved=${rows.filter(r=>r.solved).length}/${rows.length} medianJumps=${median(vals)} meanJumps=${Math.round(avg(vals))}`);}
for(const base of S.herdIdBases.slice(1)){
  const ratios=[];for(let t=1;t<=S.trials;t++){const x=results.find(r=>r.trial===t&&r.herdIdBase===0),y=results.find(r=>r.trial===t&&r.herdIdBase===base);if(x?.solved&&y?.solved)ratios.push(y.jumps/x.jumps);}
  console.log(`paired median ratio base${base}/base0=${ratios.length?median(ratios).toFixed(4):'n/a'} (${ratios.length}/${S.trials} paired solved)`);
}
const orderSummary=Object.fromEntries([1,2,3].map(p=>[p,results.filter(r=>r.orderPosition===p).length]));
console.log(`Execution-position balance: ${JSON.stringify(orderSummary)}`);
console.log('Interpretation: scaled 32-bit diagnostic only; not a 140-bit performance proof.');
await writeFile(new URL('./sweep-herd-offset-translation-v2-results.json',import.meta.url),JSON.stringify({settings:S,results},null,2));
console.log('Saved: tools/sweep-herd-offset-translation-v2-results.json');
