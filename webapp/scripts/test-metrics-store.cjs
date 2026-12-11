const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {test} = require('node:test');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, '../src/lib/stores/metrics-ws.ts'),'utf8');
const transpiled = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,strict:true},reportDiagnostics:true});
assert.equal(transpiled.diagnostics.length,0);
const good = {entities:[],pools:[],scale_sets:[]};
function fixture() {
  let now=0,id=0;
  const timers = new Map(), listeners = new Map(), sockets = [];
  let failNext = false;
  function timer(fn,delay,repeat=false) {const i=++id; timers.set(i,{fn,at:now+delay,delay,repeat}); return i;}
  function advance(ms) {
    const end=now+ms;
    for(;;) {
      let next=[...timers].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];
      if(!next)break;
      const [i,t]=next; now=t.at;
      if(t.repeat)t.at+=t.delay; else timers.delete(i);
      t.fn();
    }
    now=end;
  }
  class Socket {
    static CONNECTING=0;static OPEN=1;static CLOSING=2;static CLOSED=3;
    constructor(){if(failNext){failNext=false;throw Error('fixture constructor failure');}this.readyState=0;this.closed=0;sockets.push(this);}
    open(){this.readyState=1;this.onopen?.();}
    message(value=good){this.onmessage?.({data:JSON.stringify(value)});}
    close(){this.closed++;this.readyState=2;}
    remoteClose(){this.readyState=3;this.onclose?.({code:1006});}
    error(){this.onerror?.();}
  }
  function writable(initial){let v=initial;const subscribers=new Set();return {subscribe(fn){subscribers.add(fn);fn(v);return()=>subscribers.delete(fn);},set(next){v=next;for(const fn of subscribers)fn(v);}};}
  const exported={};
  const context={exports:exported,require(name){assert.equal(name,'svelte/store');return {writable,readonly:x=>({subscribe:x.subscribe})};},WebSocket:Socket,
    window:{location:{protocol:'http:',host:'fixture.invalid'},setTimeout:(fn,delay)=>timer(fn,delay),addEventListener:(name,fn)=>listeners.set(name,fn)},
    setTimeout:(fn,delay)=>timer(fn,delay),clearTimeout:i=>timers.delete(i),setInterval:(fn,delay)=>timer(fn,delay,true),console:{error(){}},Math:Object.assign(Object.create(Math),{random:()=>0})};
  vm.runInNewContext(transpiled.outputText,context,{filename:'metrics-ws.js'});
  const store=exported.metricsStore;let sample,state;
  store.subscribe(v=>sample=v);store.connectionState.subscribe(v=>state=v);
  return {store,sockets,advance,listeners,failConstructor(){failNext=true;},get sample(){return sample;},get state(){return state;}};
}
function start(){const f=fixture();f.sockets[0].open();f.sockets[0].message();assert.notEqual(f.sample,null);return f;}
test('current socket accepts snapshot',()=>{let f=start();assert.equal(f.state,'connected');});
test('remote close invalidates previous sample',()=>{let f=start();f.sockets[0].remoteClose();assert.equal(f.state,'disconnected');assert.equal(f.sample,null);});
test('reopen without new sample is not live',()=>{let f=start();f.sockets[0].remoteClose();f.advance(1000);f.sockets[1].open();assert.equal(f.state,'connected');assert.equal(f.sample,null);});
test('retired socket message cannot become current sample',()=>{let f=start();let old=f.sockets[0];old.remoteClose();f.advance(1000);f.sockets[1].open();old.message();assert.equal(f.sample,null);});
test('late close and error cannot retire replacement',()=>{let f=start();let old=f.sockets[0];old.remoteClose();f.advance(1000);f.sockets[1].open();f.sockets[1].message();old.remoteClose();old.error();assert.equal(f.state,'connected');assert.notEqual(f.sample,null);});
test('silent open socket expires receipt at 15 seconds',()=>{let f=start();f.advance(14999);assert.notEqual(f.sample,null);f.advance(1);assert.equal(f.state,'connected');assert.equal(f.sample,null);});
test('fresh sample extends receipt deadline',()=>{let f=start();f.advance(10000);f.sockets[0].message();f.advance(5000);assert.notEqual(f.sample,null);f.advance(10000);assert.equal(f.sample,null);});
test('invalid envelope invalidates receipt',()=>{let f=start();f.sockets[0].message({});assert.equal(f.sample,null);});
test('invalid JSON invalidates receipt',()=>{let f=start();f.sockets[0].onmessage({data:'invalid'});assert.equal(f.sample,null);});
test('valid later snapshot recovers from malformed receipt',()=>{let f=start();f.sockets[0].message({});f.sockets[0].message();assert.notEqual(f.sample,null);});
test('error and later close do not duplicate reconnect',()=>{let f=start();let old=f.sockets[0];old.error();old.remoteClose();assert.equal(f.sample,null);f.advance(1000);assert.equal(f.sockets.length,2);f.sockets[1].open();f.advance(3000);assert.equal(f.sockets.length,2);});
test('old connection timer does not close replacement',()=>{let f=fixture();let old=f.sockets[0];old.readyState=2;f.advance(5000);f.store.connect();f.advance(5000);assert.equal(f.sockets[1].closed,0);});
test('manual disconnect ignores pending online callback',()=>{let f=start();f.listeners.get('online')();f.store.disconnect();f.advance(2000);assert.equal(f.sockets.length,1);assert.equal(f.state,'disconnected');assert.equal(f.sample,null);});
test('manual disconnect ignores late message from former socket',()=>{let f=start();let old=f.sockets[0];f.store.disconnect();old.message();assert.equal(f.sample,null);});
test('constructor failure is reported disconnected',()=>{let f=start();f.sockets[0].remoteClose();f.failConstructor();f.advance(1000);assert.equal(f.state,'disconnected');assert.equal(f.sample,null);});
