const path=require('node:path'),assert=require('node:assert/strict')
const esbuild=require('esbuild'),puppeteer=require('puppeteer-core')
async function main(){
const bundle=await esbuild.build({entryPoints:[path.join(__dirname,'browser','checkout-confirm-hook.browser.tsx')],bundle:true,platform:'browser',format:'iife',write:false,logLevel:'silent'})
const browser=await puppeteer.launch({executablePath:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',headless:true,args:['--no-sandbox','--disable-extensions','--disable-background-networking','--no-first-run']})
let count=0
async function test(name,fn){
const page=await browser.newPage()
await page.setRequestInterception(true);page.on('request',req=>req.abort())
try{await page.setContent('<html><body><div id="root"></div></body></html>')
await page.addScriptTag({content:bundle.outputFiles[0].text})
await fn(page);count++;console.log('PASS',name)
}finally{await page.close()}}
async function wait(page,n){
await page.waitForFunction(n=>window.calls.length>=n,{timeout:5000},n)
await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,80)))
}
async function settle(page){
await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,120)))
}
try{
await test('StrictMode paid once',async p=>{
 await p.evaluate(()=>window.render('paid','A-1','order-1'));await wait(p,1)
 assert.equal(await p.evaluate(()=>window.calls.length),1)
})
await test('already-paid does not send POST',async p=>{
 await p.evaluate(()=>window.render('already-paid','A-1','order-1'))
 await p.evaluate(()=>new Promise(r=>setTimeout(r,120)))
 assert.equal(await p.evaluate(()=>window.calls.length),0)
})
await test('A then B triggers respective confirmations',async p=>{
 await p.evaluate(()=>window.render('paid','A-1','order-1'));await wait(p,1)
 await p.evaluate(()=>window.render('paid','B-2','order-2'));await wait(p,2)
 assert.deepEqual((await p.evaluate(()=>window.calls)).map(x=>x.id),['order-1','order-2'])
})
await test('transient 500 retries then paid',async p=>{
 await p.evaluate(()=>{window.queue=[{ok:false,status:500},{ok:true,status:200,paymentStatus:'paid'}];window.render('paid','A-1','order-1')})
 await wait(p,2);assert.equal(await p.evaluate(()=>window.calls.length),2)
})
await test('stale A response does not restart A after B',async p=>{
 await p.evaluate(()=>{window.hold=true;window.render('paid','A-1','order-1')});await wait(p,1)
 await p.evaluate(()=>{window.hold=false;window.render('paid','B-2','order-2')});await wait(p,2)
 await p.evaluate(()=>window.pending.splice(0).forEach(res=>res({ok:true,status:200,paymentStatus:'pending'})))
 await p.evaluate(()=>new Promise(r=>setTimeout(r,120)))
 assert.deepEqual((await p.evaluate(()=>window.calls)).map(x=>x.id),['order-1','order-2'])
})
await test('stale A paid reply after A->B does not re-confirm A',async p=>{
 await p.evaluate(()=>{window.hold=true;window.render('paid','A-1','order-1')});await wait(p,1)
 await p.evaluate(()=>{window.hold=false;window.render('paid','B-2','order-2')});await wait(p,2)
 await p.evaluate(()=>window.pending.splice(0).forEach(res=>res({ok:true,status:200,paymentStatus:'paid'})))
 await settle(p)
 const calls=await p.evaluate(()=>window.calls)
 assert.deepEqual(calls.map(x=>x.id),['order-1','order-2'])
 assert.deepEqual(calls.map(x=>x.stamp),['A-1','B-2'])
})
for(const status of [401,403,404]){
await test(`terminal ${status} stops without retry`,async p=>{
 await p.evaluate(s=>{window.queue=[{ok:false,status:s},{ok:true,status:200,paymentStatus:'paid'}];window.render('paid','A-1','order-1')},status)
 await wait(p,1);await settle(p)
 assert.equal(await p.evaluate(()=>window.calls.length),1)
})
}
await test('five pending attempts stop at the bound',async p=>{
 await p.evaluate(()=>{window.queue=Array.from({length:6},()=>({ok:true,status:200,paymentStatus:'pending'}));window.render('paid','A-1','order-1')})
 await wait(p,5);await settle(p)
 assert.equal(await p.evaluate(()=>window.calls.length),5)
})
await test('A->B->A keeps the in-flight A attempt single',async p=>{
 await p.evaluate(()=>{window.hold=true;window.render('paid','A-1','order-1')});await wait(p,1)
 await p.evaluate(()=>{window.hold=false;window.render('paid','B-2','order-2')});await wait(p,2)
 await p.evaluate(()=>window.render('paid','A-1','order-1'))
 await settle(p)
 assert.equal(await p.evaluate(()=>window.calls.length),2)
 await p.evaluate(()=>window.pending.splice(0).forEach(res=>res({ok:true,status:200,paymentStatus:'paid'})))
 await settle(p)
 const calls=await p.evaluate(()=>window.calls)
 assert.deepEqual(calls.map(x=>x.stamp),['A-1','B-2'])
})
console.log('BROWSER_REACT_HOOK_PASS',count+'/'+count)
}finally{await browser.close()}
}
main().catch(err=>{console.error('BROWSER_REACT_HOOK_FAIL',err);process.exitCode=1})
