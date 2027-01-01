import { Worker } from 'node:worker_threads';
import os from 'node:os';
import { writeFileSync } from 'node:fs';

const workerCode = `
const { parentPort, workerData } = require('node:worker_threads');

(async () => {
  const EC = await import('../web/engine/ec.js');
  const K = await import('../web/engine/kangaroo.js');

  function isqrt(n) {
    let x=n, y=(x+1n)/2n;
    while(y<x){x=y;y=(x+n/x)/2n;}
    return x;
  }

  const A=1n<<139n, W=1n<<139n;
  const herdSize=1024, dpBits=26;
  const spacing=isqrt(W)/4n;
  const meanJump=262144n*spacing;
  const jumps=await K.buildJumpTable('puzzle140.com/jumptable/v1',meanJump);
  const Q=EC.pmul(EC.pnew(),A+W/3n);

  const kangaroo=new K.Kangaroo({
    A,W,Q,dpBits,herdSize,jumps,spacing,herdId:workerData.id
  });

  parentPort.postMessage({ready:true});

  parentPort.once('message', () => {
    const start=performance.now();
    for(let i=0;i<workerData.rounds;i++) kangaroo.step(8);
    const elapsed=(performance.now()-start)/1000;
    parentPort.postMessage({
      jumps:kangaroo.jumped.toString(),
      elapsed
    });
  });
})();
`;

writeFileSync(new URL('./worker-bench-temp.cjs',import.meta.url),workerCode);

async function run(count) {
  const rounds=50;
  const workers=Array.from({length:count},(_,id)=>
    new Worker(new URL('./worker-bench-temp.cjs',import.meta.url),{
      workerData:{id,rounds}
    })
  );

  await Promise.all(workers.map(w=>new Promise((resolve,reject)=>{
    w.once('message',resolve);
    w.once('error',reject);
  })));

  const resultsPromise=Promise.all(workers.map(w=>new Promise((resolve,reject)=>{
    w.once('message',resolve);
    w.once('error',reject);
  })));

  const start=performance.now();
  for(const w of workers) w.postMessage('go');

  const results=await resultsPromise;
  const elapsed=(performance.now()-start)/1000;
  const jumps=results.reduce((s,r)=>s+Number(r.jumps),0);

  await Promise.all(workers.map(w=>w.terminate()));

  return {count,jumps,elapsed,speed:jumps/elapsed};
}

console.log('Synchronized parallel benchmark');
console.log('Logical processors:',os.availableParallelism());

for(const count of [1,2,4,8]) {
  const r=await run(count);
  console.log(
    count+' worker(s): '+r.jumps.toLocaleString()+
    ' jumps in '+r.elapsed.toFixed(2)+' sec = '+
    r.speed.toFixed(0)+' jumps/sec'
  );
}
