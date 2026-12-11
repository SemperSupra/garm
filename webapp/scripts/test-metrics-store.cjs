const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {test} = require('node:test');
const path = require('node:path');
const ts = require('typescript');
function transpile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const { diagnostics, outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, strict: true },
    reportDiagnostics: true,
  });
  assert.equal(diagnostics.length, 0);
  return outputText;
}
const outputs = {
  metricsStore: transpile(process.argv[2] || path.join(__dirname, '../src/lib/stores/metrics-ws.ts')),
  websocketStore: transpile(process.argv[3] || path.join(__dirname, '../src/lib/stores/websocket.ts')),
};
const good = {entities:[],pools:[],scale_sets:[]};
function fixture(storeName = 'metricsStore', authenticated = true) {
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
    constructor(url){if(failNext){failNext=false;throw Error('fixture constructor failure');}this.url=url;this.readyState=0;this.closed=0;this.sent=[];sockets.push(this);}
    open(){this.readyState=1;this.onopen?.();}
    message(value=good){this.onmessage?.({data:JSON.stringify(value)});}
    close(){this.closed++;this.readyState=2;}
    remoteClose(){this.readyState=3;this.onclose?.({code:1006});}
    error(){this.onerror?.();}
    send(value){this.sent.push(JSON.parse(value));}
  }
  function writable(value) {
    const subscribers = new Set();
    const set = next => {
      value = next;
      for (const fn of subscribers) fn(value);
    };
    return {
      subscribe(fn) { subscribers.add(fn); fn(value); return () => subscribers.delete(fn); },
      set,
      update(fn) { set(fn(value)); },
    };
  }
  const authStore = writable({isAuthenticated: authenticated});
  const exported={};
  const context={exports:exported,require(name){if(name==='./auth.js')return {authStore};assert.equal(name,'svelte/store');return {writable,readonly:x=>({subscribe:x.subscribe})};},WebSocket:Socket,navigator:{onLine:true},
    window:{location:{protocol:'http:',host:'fixture.invalid'},setTimeout:(fn,delay)=>timer(fn,delay),addEventListener:(name,fn)=>listeners.set(name,fn)},
    setTimeout:(fn,delay)=>timer(fn,delay),clearTimeout:i=>timers.delete(i),setInterval:(fn,delay)=>timer(fn,delay,true),console:{error(){}},Math:Object.assign(Object.create(Math),{random:()=>0})};
  vm.runInNewContext(outputs[storeName],context,{filename:storeName+'.js'});
  const store=exported[storeName];let sample,state;
  if (storeName === 'metricsStore') {
    store.subscribe(v=>sample=v);store.connectionState.subscribe(v=>state=v);
  } else {
    store.subscribe(v => {sample=v.lastEvent;state=v.connected ? 'connected' : 'disconnected';});
  }
  return {store,sockets,advance,listeners,setAuthenticated(value){authStore.set({isAuthenticated:value});},failConstructor(){failNext=true;},get sample(){return sample;},get state(){return state;}};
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

for (const [name, endpoint] of [['metricsStore', 'metrics'], ['websocketStore', 'events']]) {
  test(`${endpoint}: import, explicit connect and offline recovery are silent before sign-in`, () => {
    const f = fixture(name, false);
    f.store.connect();
    f.listeners.get('online')();
    f.advance(45000);
    assert.equal(f.sockets.length, 0);
    assert.equal(f.state, 'disconnected');

    f.setAuthenticated(true);
    f.setAuthenticated(true);
    assert.equal(f.sockets.length, 1);
    assert.match(f.sockets[0].url, new RegExp('/api/v1/ws/' + endpoint + '$'));
    f.sockets[0].open();
    assert.equal(f.state, 'connected');
  });

  test(`${endpoint}: sign-out closes the exact socket and discards late callbacks`, () => {
    const f = fixture(name);
    const old = f.sockets[0];
    old.open();
    old.message();
    assert.notEqual(f.sample, null);
    f.listeners.get('online')();
    f.setAuthenticated(false);
    assert.equal(old.closed, 1);
    old.open();
    old.message();
    old.error();
    old.remoteClose();
    f.advance(45000);
    assert.equal(f.sockets.length, 1);
    assert.equal(f.sample, null);
    assert.equal(f.state, 'disconnected');

    f.setAuthenticated(true);
    f.sockets[1].open();
    old.remoteClose();
    assert.equal(f.state, 'connected');
    assert.equal(f.sample, null);
  });

  test(`${endpoint}: sign-out cancels a scheduled reconnect`, () => {
    const f = fixture(name);
    f.sockets[0].open();
    f.sockets[0].remoteClose();
    f.setAuthenticated(false);
    f.advance(2000);
    assert.equal(f.sockets.length, 1);
    f.setAuthenticated(true);
    assert.equal(f.sockets.length, 2);
  });

  test(`${endpoint}: an old online callback cannot reconnect a new session early`, () => {
    const f = fixture(name);
    f.sockets[0].open();
    f.listeners.get('online')();
    f.setAuthenticated(false);
    f.setAuthenticated(true);
    f.sockets[1].open();
    f.advance(1900);
    f.sockets[1].remoteClose();

    f.advance(100);
    assert.equal(f.sockets.length, 2);
    f.advance(900);
    assert.equal(f.sockets.length, 3);
  });
}

test('events: a listener registered before sign-in receives events only after sign-in', () => {
  const f = fixture('websocketStore', false);
  const received = [];
  const unsubscribe = f.store.subscribeToEntity('pool', ['update'], event => received.push(event));
  assert.equal(f.sockets.length, 0);
  f.setAuthenticated(true);
  f.sockets[0].open();
  assert.deepEqual(f.sockets[0].sent[0].filters, [{ 'entity-type': 'pool', operations: ['update'] }]);
  f.sockets[0].message({ 'entity-type': 'pool', operation: 'update' });
  assert.equal(received.length, 1);
  f.setAuthenticated(false);
  f.sockets[0].message({ 'entity-type': 'pool', operation: 'update' });
  assert.equal(received.length, 1);
  unsubscribe();
});
