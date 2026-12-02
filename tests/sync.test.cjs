const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const source = html.slice(html.indexOf('  // ---------- sync via'), html.indexOf('  // ---------- camera ----------'));
const clone = value => JSON.parse(JSON.stringify(value));
const empty = () => ({v:1, shopNames:{}, fbs:null, fbo:{epoch:0,del:{},items:[]},
  gtin:{},bc:{},boxnum:{},req:{},second:{fbs:null,req:{}},ozon:null});
function response(status, data = {}, headers = {}) {
  return {status,ok:status >= 200 && status < 300,
    headers:{get:key => headers[key.toLowerCase()] ?? null},
    json:async () => clone(data), clone:() => response(status,data,headers)};
}
function harness(options = {}) {
  let now = options.now || 1800000000000, sequence = 0, rev = 1;
  let local = empty(), injected = options.failure;
  const timers = new Map(), requests = [], elements = new Map();
  const storage = options.storage || new Map([['kiz-sync-v1',JSON.stringify({token:'test-token',gist:'test-gist'})]]);
  const {second,ozon,...legacy} = empty();
  const files = {'kiz-sync.json':{content:JSON.stringify(legacy)},'kiz-shop2.json':{content:JSON.stringify(second)}};
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const element = id => {
    if (!elements.has(id)) elements.set(id,{textContent:'',value:'',addEventListener(name,fn) { this[name] = fn; }});
    return elements.get(id);
  };
  const context = vm.createContext({Date:Clock,Promise,Map,Set,JSON,Math,Number,Object,String,Error,
    window:{},navigator:{onLine:true},document:{hidden:false,addEventListener(){}},
    localStorage:{getItem:key => storage.get(key) || null,setItem:(key,value) => storage.set(key,value)},
    setTimeout:(fn,ms) => { const id=++sequence; timers.set(id,{fn,at:now+ms}); return id; },
    clearTimeout:id => timers.delete(id),
    setInterval:(fn,ms) => { const id=++sequence; timers.set(id,{fn,at:now+ms,interval:ms}); return id; },
    $:element,render(){},fail(message){throw Error(message);},note(){},uuid:() => 'aaaa-bbbb',
    ozon:{mergeCloud(){}},
    getLocal:() => clone(local),
    mergeTestRemote:remote => {
      const codes=new Map([...remote.fbo.items,...local.fbo.items].map(item => [item.kiz,item]));
      local.fbo.items=[...codes.values()];
    },
    fetch:async (url,opts) => {
      const method=opts.method || 'GET';
      requests.push({url,method,at:now,headers:{...opts.headers},body:opts.body});
      if (injected) { const value=injected; injected=null; return value; }
      if (url.includes('?per_page=')) return response(200,[{id:'test-gist',description:'kiz-scanner-sync',created_at:'2026-01-01',files}]);
      assert.equal(url,'https://api.github.com/gists/test-gist');
      if (method==='PATCH') {
        for (const [name,value] of Object.entries(JSON.parse(opts.body).files)) {
          if (value===null) delete files[name]; else files[name]=value;
        }
        rev++; return response(200,{id:'test-gist',files});
      }
      if (opts.headers['If-None-Match']===String(rev)) return response(304);
      return response(200,{id:'test-gist',public:false,files},{etag:String(rev)});
    }
  });
  vm.runInContext(source + `
    localDoc = () => getLocal(); mergeRemote = remote => mergeTestRemote(remote);
    this.api = {syncNow,scheduleSync,gh,initSync,gistFiles,getCfg:() => syncCfg};
  `,context);
  async function flush() { for(let i=0;i<60;i++) await Promise.resolve(); }
  async function advance(ms) {
    const end=now+ms;
    await flush();
    for(let count=0;count<10000;count++) {
      const next=[...timers].filter(([,t]) => t.at<=end).sort((a,b) => a[1].at-b[1].at)[0];
      if (!next) { now=end; await flush(); return; }
      const [id,t]=next; now=t.at;
      if(t.interval) t.at+=t.interval; else timers.delete(id);
      t.fn(); await flush();
    }
    throw Error('Timer loop did not settle');
  }
  return {api:context.api,storage,requests,elements,files,advance,flush,
    now:() => now,
    scan(code) { local.fbo.items.push({kiz:code,t:now}); context.api.scheduleSync(); },
    inject(value) { injected=value; },
    remoteScan(code) { const d=JSON.parse(files['kiz-sync.json'].content); d.fbo.items.push({kiz:code,t:now}); files['kiz-sync.json'].content=JSON.stringify(d); rev++; },
    local:() => clone(local)};
}

test('all inline scripts and service worker parse', () => {
  for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
  new vm.Script(fs.readFileSync(path.join(__dirname,'../sw.js'),'utf8'));
});

test('continuous scanning batches uploads, bounds reads, and retains all scans', async () => {
  const h=harness(); h.api.initSync(); await h.flush();
  for(let i=0;i<150;i++) { h.scan('code-'+i); await h.advance(2000); }
  await h.advance(75000);
  const reads=h.requests.filter(r => r.method==='GET' && !r.url.includes('?per_page='));
  const writes=h.requests.filter(r => r.method==='PATCH');
  assert.ok(reads.length<=26,`unexpected reads: ${reads.length}`);
  assert.ok(writes.length<=6,`unexpected writes: ${writes.length}`);
  for(let i=1;i<writes.length;i++) assert.ok(writes[i].at-writes[i-1].at>=60000);
  assert.equal(JSON.parse(h.files['kiz-sync.json'].content).fbo.items.length,150);
  assert.equal(h.requests.filter(r => r.url.includes('?per_page=')).length,1);
});

test('unchanged remote data uses ETags and sends no empty updates', async () => {
  const h=harness(); h.api.initSync(); await h.advance(60000);
  assert.equal(h.requests.filter(r => r.method==='PATCH').length,0);
  assert.ok(h.requests.some(r => r.headers['If-None-Match']==='1'));
  assert.ok(h.requests.every(r => !/[?&](t|chz)=/.test(r.url)));
});

test('remote scans and local pending scans are merged before the next batch', async () => {
  const h=harness(); h.api.initSync(); await h.flush();
  h.scan('local-1'); await h.advance(15000);
  h.scan('local-2'); h.remoteScan('remote-1'); await h.advance(75000);
  const codes=JSON.parse(h.files['kiz-sync.json'].content).fbo.items.map(x=>x.kiz).sort();
  assert.deepEqual(codes,['local-1','local-2','remote-1']);
});

test('secondary limit ignores an unrelated hourly reset and blocks manual and pairing requests', async () => {
  const h=harness();
  h.inject(response(403,{message:'You have exceeded a secondary rate limit.'},{'x-ratelimit-remaining':'4800','x-ratelimit-reset':String(h.now()/1000+1380)}));
  h.api.initSync(); await h.flush();
  assert.equal(h.api.getCfg().blockedUntil-h.now(),60000);
  const count=h.requests.length;
  for(let i=0;i<20;i++) await h.elements.get('syncnow').click();
  await assert.rejects(h.api.gh('/gists/test-gist',{method:'PATCH',body:'{}'}),e=>e.waitMs===60000);
  h.scan('during-pause'); await h.advance(59000);
  assert.equal(h.requests.length,count);
  assert.equal(h.local().fbo.items.length,1);
  await h.advance(1000);
  assert.ok(h.requests.length>count);
  assert.equal(JSON.parse(h.files['kiz-sync.json'].content).fbo.items[0].kiz,'during-pause');
});

test('cooldown survives reload and is shared with another tab', async () => {
  const first=harness(), second=harness({storage:first.storage,now:first.now()});
  first.inject(response(429,{}, {'retry-after':'120'}));
  await first.api.syncNow();
  await second.api.syncNow();
  assert.equal(second.requests.length,0);
  const reloaded=harness({storage:first.storage,now:first.now()});
  reloaded.api.initSync(); await reloaded.advance(119000);
  assert.equal(reloaded.requests.length,0);
  await reloaded.advance(1000);
  assert.ok(reloaded.requests.length>0);
});

test('primary limit waits for reset and repeated secondary limits back off', async () => {
  const h=harness();
  h.inject(response(403,{message:'API rate limit exceeded'},{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(h.now()/1000+1380),'retry-after':'60'}));
  await h.api.syncNow();
  assert.equal(h.api.getCfg().blockedUntil-h.now(),1381000);
  const s=harness();
  s.inject(response(429)); await s.api.syncNow();
  s.inject(response(429)); await s.advance(60000);
  assert.equal(s.api.getCfg().blockedUntil-s.now(),120000);
});

test('manual refresh cannot bypass the upload interval', async () => {
  const h=harness(); h.api.initSync(); await h.flush();
  h.scan('first'); await h.advance(15000);
  h.scan('second');
  for(let i=0;i<10;i++) { await h.elements.get('syncnow').click(); await h.advance(1000); }
  assert.equal(h.requests.filter(r=>r.method==='PATCH').length,1);
  await h.advance(60000);
  assert.equal(JSON.parse(h.files['kiz-sync.json'].content).fbo.items.length,2);
});

test('phone signaling mutations are serialized and spaced', async () => {
  const h=harness();
  const tasks=Array.from({length:3},(_,i)=>h.api.gh('/gists/test-gist',{method:'PATCH',body:JSON.stringify({files:{['cz-offer-'+i+'.json']:{content:'{}'}}})}));
  await h.advance(3000); await Promise.all(tasks);
  assert.deepEqual(h.requests.map(r=>r.at-h.requests[0].at),[0,1000,2000]);
});

test('ordinary access errors do not become rate-limit pauses', async () => {
  const h=harness(); h.inject(response(403,{message:'Resource not accessible'})); await h.api.syncNow();
  assert.equal(h.api.getCfg().blockedUntil || 0,0);
  assert.match(h.elements.get('syncinfo').textContent,/Нет доступа/);
});
