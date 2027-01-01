import { chromium } from '/home/claude/.npm-global/lib/node_modules/playwright/index.mjs';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';

const MIME={'.html':'text/html','.js':'text/javascript','.json':'application/json','.wgsl':'text/plain'};
const srv=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  let p=join('/home/claude/crackit/web', u.pathname==='/'?'index.html':u.pathname);
  if(!existsSync(p)){res.writeHead(404);return res.end('nf');}
  res.writeHead(200,{'content-type':MIME[extname(p)]||'text/plain'});
  res.end(readFileSync(p));
});
await new Promise(r=>srv.listen(8080,r));

const b=await chromium.launch({args:['--no-sandbox']});
const page=await b.newPage();
const errors=[], logs=[];
page.on('pageerror',e=>errors.push('PAGEERROR: '+e.message));
page.on('console',m=>{ if(m.type()==='error') errors.push('CONSOLE: '+m.text()); logs.push(m.text()); });

// stub the backend
await page.route('**/api/config', r=>r.fulfill({json:{
  puzzle:140, targetPubkey:'031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640',
  targetAddress:'1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo',
  intervalStart:(1n<<139n).toString(), intervalWidth:(1n<<139n).toString(),
  spacing:((1n<<69n)/4n).toString(), meanJump:((1n<<18n)*((1n<<69n)/4n)).toString(),
  dpBits:32, herdSize:64,
  fingerprint:JSON.parse(readFileSync('/home/claude/crackit/web/engine/jumptable.json')).fingerprint }}));
await page.route('**/api/stats', r=>r.fulfill({json:{jumpsTotal:12345678,activeHerds:3,dpsStored:42,solved:null}}));
await page.route('**/api/herd', r=>r.fulfill({json:{herdId:7, config:{
  puzzle:140, targetPubkey:'031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640',
  intervalStart:(1n<<139n).toString(), intervalWidth:(1n<<139n).toString(),
  spacing:((1n<<69n)/4n).toString(), dpBits:32, herdSize:64,
  fingerprint:JSON.parse(readFileSync('/home/claude/crackit/web/engine/jumptable.json')).fingerprint }}}));
await page.route('**/api/dp', r=>r.fulfill({json:{accepted:1,solved:false}}));

await page.goto('http://localhost:8080/');
await page.waitForTimeout(1200);
console.log('page title      :', await page.title());
console.log('config loaded   :', (await page.textContent('#k-fp')).slice(0,20));

await page.fill('#addr','bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t');
await page.click('#start');
await page.waitForTimeout(9000);

console.log('herd            :', await page.textContent('#k-herd'));
console.log('self test       :', (await page.textContent('#k-self')).trim());
console.log('jump rate       :', await page.textContent('#s-rate'));
console.log('engine          :', await page.textContent('#s-engine'));
console.log('progress shown  :', await page.textContent('#s-prog'));
const logtext = await page.textContent('#log');
console.log('--- app log ---\n'+logtext.split('\n').slice(0,8).join('\n'));
console.log('--- errors ---'); console.log(errors.length?errors.join('\n'):'(none)');
await b.close(); srv.close();
process.exit(errors.length?1:0);
