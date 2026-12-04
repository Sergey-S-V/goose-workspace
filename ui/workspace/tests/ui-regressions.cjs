const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../../..');
const ts = require(path.join(root, 'ui/node_modules/typescript'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const findings = [];
const versions = {};
const children = node => !node || typeof node !== 'object' ? [] : [node.props?.children].flat(Infinity).filter(Boolean);
function all(node, match) {
  if (Array.isArray(node)) return node.flatMap(item => all(item, match));
  if (!node || typeof node !== 'object') return [];
  return [...(match(node) ? [node] : []), ...children(node).flatMap(child => all(child, match))];
}
function text(node) { return typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(text).join('') : children(node).map(text).join(''); }
function component(filename, exportName, api) {
  const hooks = [], effects = []; let cursor = 0;
  const storage = new Map();
  const react = {
    useMemo(callback, deps) { const index=cursor++; const prev=hooks[index]; if(!prev || deps.some((v,i)=>v!==prev.deps[i])) hooks[index]={deps,value:callback()}; return hooks[index].value; },
    useRef(initial) { const index=cursor++; if(!(index in hooks)) hooks[index]={current:initial===null?{clientHeight:100,querySelector:()=>null}:initial}; return hooks[index]; },
    useState(initial) { const index = cursor++; if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
      return [hooks[index], next => { hooks[index] = typeof next === 'function' ? next(hooks[index]) : next; }]; },
    useEffect(callback, deps) { const index = cursor++; const previous = hooks[index];
      if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) {
        previous?.cleanup?.(); hooks[index] = { deps }; effects.push(() => { hooks[index].cleanup = callback(); });
      } },
  };
  const exports = {};
  const source = fs.readFileSync(path.join(root, filename), 'utf8');
  const hash = createHash('sha256').update(source).digest('hex');
  versions[filename] = [...new Set([...(versions[filename] ?? []), hash])];
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  vm.runInNewContext(compiled, { exports, crypto: { randomUUID }, console, document: {activeElement:null},
    setTimeout:api.setTimeout ?? setTimeout, clearTimeout:api.clearTimeout ?? clearTimeout,
    localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)},
    ResizeObserver: class { observe(){} disconnect(){} }, atob: value=>Buffer.from(value,'base64').toString('binary'),
    require(name) {
      if(api.modules?.[name]) return api.modules[name];
      if(name.endsWith('.css')) return {};
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx: (type, props, key) => ({ type, props, key }), jsxs: (type, props, key) => ({ type, props, key }), Fragment: 'fragment' };
      if (name === 'lucide-react') return new Proxy({}, { get: (_, key) => `icon:${String(key)}` });
      if (name === '@tauri-apps/api/core') return { invoke: api.invoke ?? (async () => 'E:/audit/workspace-data') };
      if (name === './agent') return { ext: api.ext };
      if (name === './CustomProviderForm') return { CustomProviderForm: 'CustomProviderForm' };
      if (name === 'react-markdown') return { default: 'Markdown' };
      if (name === 'remark-gfm') return { default: () => {} };
      throw new Error(`Unexpected require: ${name}`);
    },
  });
  return { storage, render(props) { cursor = 0; return exports[exportName](props); }, async flush() { while(effects.length) effects.shift()(); await tick(); } };
}


(async()=>{
 const diff='diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
 const props={session:{sessionId:'test',cwd:'E:/test'},task:{id:'snap'},turns:[],running:false,onComment(){}};
 const p=component('ui/workspace/src/DiffPanel.tsx','DiffPanel',{invoke:async c=>c==='comments_read'?[]:diff});
 p.render(props);await p.flush();let t=p.render(props);await p.flush();t=p.render(props);
 all(t,n=>n.type==='button'&&n.props.title==='Комментарий к строке')[0].props.onClick();t=p.render(props);
 assert.equal(all(t,n=>n.type==='textarea').length,1);
 all(t,n=>n.type==='textarea')[0].props.onChange({target:{value:'Keep editor'}});t=p.render(props);
 assert.equal(all(t,n=>n.type==='textarea')[0].props.value,'Keep editor');
 const calls=[];let host='http://localhost:4567';let closed=0;
 const s=component('ui/workspace/src/Settings.tsx','Settings',{ext:async(method,params)=>{
 calls.push({method,params});if(method==='providers/connections/list')return{connections:[]};
 if(method==='config/remove')host='';
 if(method==='providers/config/read')return{fields:[{key:'LMSTUDIO_HOST',isSecret:false,isSet:!!host,value:host}]};return{};
 }});
 const sp={providers:[{providerId:'lmstudio',providerName:'LM Studio'}],onClose(){closed++},onSaved:async()=>{}};
 s.render(sp);await s.flush();t=s.render(sp);await s.flush();t=s.render(sp);
 all(t,n=>n.type==='input')[0].props.onChange({target:{value:''}});t=s.render(sp);
 all(t,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});await tick();await tick();
 assert.ok(calls.some(c=>c.method==='config/remove'&&c.params.key==='LMSTUDIO_HOST'));assert.equal(host,'');
 t=s.render(sp);all(t,n=>n.type==='select')[0].props.onChange({target:{value:'__new__'}});t=s.render(sp);await s.flush();t=s.render(sp);
 all(t,n=>n.type==='CustomProviderForm')[0].props.onBusyChange(true);t=s.render(sp);
 all(t,n=>n.type==='button'&&n.props['aria-label']==='Закрыть настройки')[0].props.onClick();assert.equal(closed,0);
 all(t,n=>n.props?.role==='dialog')[0].props.onKeyDown({key:'Escape',preventDefault(){},stopPropagation(){}});assert.equal(closed,0);
 all(t,n=>n.type==='CustomProviderForm')[0].props.onBusyChange(false);t=s.render(sp);
 all(t,n=>n.type==='button'&&n.props['aria-label']==='Закрыть настройки')[0].props.onClick();assert.equal(closed,1);
 let resolveRead;
 const stale=component('ui/workspace/src/Settings.tsx','Settings',{ext:async(method,params)=>{
 if(method==='providers/connections/list')return{connections:[]};
 if(params?.providerId==='lmstudio')return new Promise(r=>resolveRead=r);
 return{fields:[{key:'ANTHROPIC_API_KEY',isSecret:true,isSet:true}]};}});
 const pp={...sp,providers:[{providerId:'anthropic',providerName:'Anthropic'},{providerId:'lmstudio',providerName:'LM Studio'}]};
 stale.render(pp);await stale.flush();t=stale.render(pp);
 all(t,n=>n.type==='select')[0].props.onChange({target:{value:'lmstudio'}});t=stale.render(pp);
 assert.equal(all(t,n=>n.type==='input').length,0,'old fields must disappear before effects');
 await stale.flush();t=stale.render(pp);assert.equal(all(t,n=>n.type==='form').length,0);
 resolveRead({fields:[]});await tick();
 const src=fs.readFileSync(path.join(root,'ui/workspace/src/terminalStream.ts'),'utf8');const exports={};
 vm.runInNewContext(ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,Uint8Array,atob:v=>Buffer.from(v,'base64').toString('binary')});
 let output='history';let cursor=7;const append=(text,end)=>{cursor=exports.appendTerminalChunk(cursor,{data:Buffer.from(text).toString('base64'),offset:end},v=>output+=Buffer.from(v).toString());};
 append('history',7);append('ory-live',12);append('-live',12);append('!',13);
 assert.equal(output,'history-live!');assert.equal(cursor,13);
 let deleted=0;
 const row=component('ui/workspace/src/SessionRow.tsx','SessionRow',{});
 const rowProps={session:{sessionId:'delete-me',title:'Fixture'},selected:false,running:false,disabled:false,onSelect(){},onDelete:async()=>{deleted++}};
 t=row.render(rowProps);all(t,n=>n.type==='button'&&n.props['aria-label']==='Удалить чат Fixture')[0].props.onClick();
 t=row.render(rowProps);assert.equal(deleted,0,'trash opens confirmation before deleting');
 all(t,n=>n.type==='button'&&text(n)==='Удалить')[0].props.onClick();await tick();assert.equal(deleted,1);
 t=row.render({...rowProps,running:true});assert.equal(all(t,n=>n.type==='button'&&n.props['aria-label']==='Удалить чат Fixture')[0].props.disabled,true);
 const store=require('./store-harness.cjs')();const old=store.chat('deleted');old.queue.push({id:'q',text:'stale',state:'queued'});
 store.forgetChat('deleted');store.receiveUpdate('',{sessionId:'deleted',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'late'}}});
 assert.equal(store.chat('deleted').messages.length,0);assert.equal(store.chat('deleted').queue.length,0);
 console.log('Chat deletion UI: confirmation, running task guard, cache/queue cleanup, late event suppression: OK');
 const timers=new Map();let timerId=0,remotePage=null;
 const browser=component('ui/workspace/src/BrowserPanel.tsx','BrowserPanel',{
 setTimeout:callback=>{timers.set(++timerId,callback);return timerId},clearTimeout:id=>timers.delete(id),
 ext:async(method,params)=>{
   if(method==='tools/list')return{tools:[{name:'browser_snapshot'},{name:'browser_screenshot'}]};
   assert.equal(method,'tools/call');
   if(params.name==='browser_snapshot'){
     assert.equal(params.arguments.include_elements,false,'background synchronization must preserve element refs');
     assert.equal(params.arguments.include_image,true);
     return{content:[{type:'text',text:JSON.stringify(remotePage?{...remotePage,revision:'test',image:{mime:'image/png',data:'AA=='}}:{opened:false})}]};
   }
   return{content:[{type:'image',mimeType:'image/png',data:'AA=='}]};
 }});
 const bp={sessionId:'browser-sync'};browser.render(bp);await browser.flush();t=browser.render(bp);
 assert.equal(all(t,n=>n.type==='img').length,0);
 const poll=async()=>{const entry=[...timers].at(-1);assert.ok(entry,'poll must continue while browser is closed');timers.delete(entry[0]);entry[1]();await tick();await tick();};
 remotePage={opened:true,url:'https://example.test/wiki',title:'Opened by agent'};
 await poll();t=browser.render(bp);
 assert.equal(all(t,n=>n.type==='img').length,1,'agent-opened page must appear without a button click');
 assert.equal(all(t,n=>n.props?.['aria-label']==='Адрес страницы')[0].props.value,remotePage.url);
 remotePage={opened:true,url:'https://example.test/redirect',title:'Redirected'};
 await poll();t=browser.render(bp);assert.equal(all(t,n=>n.type==='img')[0].props.alt,'Redirected');
 let address=all(t,n=>n.props?.['aria-label']==='Адрес страницы')[0];address.props.onFocus();address.props.onChange({target:{value:'https://typing.test'}});
 await poll();t=browser.render(bp);assert.equal(all(t,n=>n.props?.['aria-label']==='Адрес страницы')[0].props.value,'https://typing.test','polling must preserve address editing');
 remotePage=null;await poll();t=browser.render(bp);assert.equal(all(t,n=>n.type==='img').length,0,'agent closing the browser must clear the preview');
 console.log('Browser auto-sync: idle discovery, agent open, redirects/title/image, address editing, close, no element-ref refresh: OK');
 console.log('UI regressions: diff editor, reset API address, pending save/Escape guard, stale provider fields, terminal overlap: OK');
})().catch(e=>{console.error(e);process.exitCode=1});
