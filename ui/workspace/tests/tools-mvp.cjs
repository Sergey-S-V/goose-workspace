const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const assert = require('node:assert/strict');

(async () => {
  const root = path.resolve(__dirname,'../../..');
  const fixture = path.join(root,'target',`tools-mvp-${randomUUID()}`);
  const project = path.join(fixture,'project'); fs.mkdirSync(project,{recursive:true});
  fs.mkdirSync(path.join(project,'.git')); fs.writeFileSync(path.join(project,'.gitignore'),'ignored.txt\n');
  fs.writeFileSync(path.join(project,'a.txt'),'alpha\nbeta\ngamma\n');
  fs.writeFileSync(path.join(project,'ignored.txt'),'alpha hidden\n');
  fs.writeFileSync(path.join(project,'binary.bin'),Buffer.from([0,0xff,1]));
  const executable = path.join(fixture,'agent.exe');
  fs.copyFileSync(path.join(root,'target/debug/goose-workspace-portable.exe'),executable);
  let modelRequests = 0;
  const server = http.createServer(async (req,res) => {
    if(req.method==='GET') {
      if(req.url==='/page') {res.writeHead(200,{'content-type':'text/html'});return res.end('<html><title>Fixture</title><script>SECRET_SCRIPT</script><style>SECRET_STYLE</style><h1>Hello &amp; world</h1><p>Body</p></html>');}
      if(req.url==='/browser') {res.writeHead(200,{'content-type':'text/html'});return res.end('<!doctype html><html><title>Browser fixture</title><body><h1>JavaScript works</h1><button onclick="document.getElementById(\'count\').innerText=\'Clicked\'">Increment</button><p id="count">Not clicked</p><input aria-label="Name" oninput="document.getElementById(\'value\').innerText=this.value"><p id="value"></p><a href="/page">Next page</a><div style="height:1800px"></div><p>Bottom</p></body></html>');}
      if(req.url==='/binary') {res.writeHead(200,{'content-type':'application/octet-stream'});return res.end('binary');}
      res.writeHead(200,{'content-type':'application/json'});return res.end('{"data":[{"id":"fast"},{"id":"slow"}]}');
    }
    let raw='';for await(const data of req)raw+=data;
    const input=JSON.parse(raw); modelRequests++;
    if(input.model==='slow')await new Promise(resolve=>setTimeout(resolve,2000));
    if(res.destroyed)return;
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(`data: ${JSON.stringify({id:randomUUID(),object:'chat.completion.chunk',created:1,model:input.model,choices:[{index:0,delta:{role:'assistant',content:'Subagent local mock result'},finish_reason:null}]})}\n\n`);
    res.write(`data: ${JSON.stringify({id:'end',object:'chat.completion.chunk',created:1,model:input.model,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/API_KEY|TOKEN|SECRET/.test(key)));
  const child=spawn(executable,['--agent'],{cwd:root,windowsHide:true,env:{...env,GOOSE_DISABLE_SESSION_NAMING:'true'}});
  const pending=new Map();let next=0,diagnostics='';child.stderr.on('data',data=>diagnostics+=data);
  readline.createInterface({input:child.stdout}).on('line',line=>{
    let value;try{value=JSON.parse(line)}catch{return;}
    const item=pending.get(value.id);if(!item)return;pending.delete(value.id);clearTimeout(item.timeout);
    value.error?item.reject(new Error(JSON.stringify(value.error))):item.resolve(value.result);
  });
  child.once('exit',code=>{for(const item of pending.values()){clearTimeout(item.timeout);item.reject(new Error(`Exited ${code}: ${diagnostics.slice(-2000)}`));}pending.clear();});
  const rpc=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++next;const timeout=setTimeout(()=>{pending.delete(id);reject(new Error(`Timed out ${method}`))},45000);
    pending.set(id,{resolve,reject,timeout});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  });
  const ext=(name,params)=>rpc('_goose/unstable/'+name,params);
  try {
    await rpc('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'tools-mvp-test',version:'1'}});
    const connection=(await ext('providers/connections/save',{name:'Tools mock',protocol:'openai',baseUrl:base+'/v1',model:'fast',models:['fast','slow'],token:'local-fixture-only'})).connection;
    const makeSession=async()=>rpc('session/new',{cwd:project,mcpServers:[],_meta:{provider:connection.id,model:'fast',client:'goose-workspace'}});
    const session=await makeSession();const other=await makeSession();
    const available=(await ext('tools/list',{sessionId:session.sessionId})).tools;
    const tools=new Map(available.map(tool=>[tool.name.replace(/^.*__/,''),tool.name]));
    for(const name of ['read_file','search_files','search_text','apply_patch','process_start','process_poll','process_write','process_stop','web_fetch','web_search','spawn_agent','list_agents','wait_agent','send_message','interrupt_agent','browser_open','browser_snapshot','browser_click','browser_type','browser_press','browser_scroll','browser_screenshot','browser_close'])assert.ok(tools.has(name),`Missing ${name}`);
    const invoke=async(name,args={},sessionId=session.sessionId,expectError=false)=>{
      const extensionName=['spawn_agent','list_agents','wait_agent','send_message','interrupt_agent'].includes(name)?'summon':'developer';
      const response=await ext('tools/call',{sessionId,extensionName,name:tools.get(name),arguments:args});
      const text=response.content.filter(item=>item.type==='text').map(item=>item.text).join('\n');
      assert.equal(response.isError,expectError,`${name}: ${text}`);
      try{return JSON.parse(text)}catch{return text}
    };
    assert.equal(await invoke('read_file',{path:'a.txt',line:2,limit:1}),'2: beta');
    let found=await invoke('search_text',{query:'ALPHA',glob:'*.txt'});
    assert.deepEqual(found.matches.map(item=>item.path),['a.txt']);assert.equal(found.matches[0].line,1);
    found=await invoke('search_files',{glob:'*.txt'});assert.deepEqual(found.matches.map(item=>item.path),['a.txt']);
    assert.equal((await invoke('search_text',{query:'a',max_results:1})).truncated,true);
    await invoke('search_text',{query:'[',regex:true},session.sessionId,true);
    await invoke('apply_patch',{patch:'*** Begin Patch\n*** Update File: a.txt\n@@\n alpha\n-beta\n+BETA\n gamma\n*** Add File: nested/new.txt\n+new\n*** End Patch'});
    assert.equal(fs.readFileSync(path.join(project,'a.txt'),'utf8'),'alpha\nBETA\ngamma\n');
    assert.equal(fs.readFileSync(path.join(project,'nested/new.txt'),'utf8'),'new\n');
    await invoke('apply_patch',{patch:'*** Begin Patch\n*** Add File: must-not-exist.txt\n+new\n*** Update File: a.txt\n@@\n-missing\n+bad\n*** End Patch'},session.sessionId,true);
    assert.ok(!fs.existsSync(path.join(project,'must-not-exist.txt')));
    await invoke('apply_patch',{patch:'*** Begin Patch\n*** Add File: ../escape.txt\n+bad\n*** End Patch'},session.sessionId,true);
    assert.ok(!fs.existsSync(path.join(fixture,'escape.txt')));
    fs.writeFileSync(path.join(project,'crlf.txt'),'one\r\ntwo\r\n');
    await invoke('apply_patch',{patch:'*** Begin Patch\n*** Update File: crlf.txt\n*** Move to: moved.txt\n@@\n one\n-two\n+TWO\n*** Delete File: nested/new.txt\n*** End Patch'});
    assert.equal(fs.readFileSync(path.join(project,'moved.txt'),'utf8'),'one\r\nTWO\r\n');
    assert.ok(!fs.existsSync(path.join(project,'crlf.txt')));assert.ok(!fs.existsSync(path.join(project,'nested/new.txt')));
    console.log('Read/search: ranges, numbering, globs, ignored/binary files, limits. Patch: multi-file, failed validation leaves files unchanged, traversal, CRLF, move/delete: OK');
    const proc=await invoke('process_start',{command:'powershell -NoProfile -NonInteractive -Command "$line = [Console]::ReadLine(); Write-Output (\'reply:\' + $line)"'});
    await invoke('process_poll',{process_id:proc.process_id},other.sessionId,true);
    await invoke('process_write',{process_id:proc.process_id,data:'hello\n',close_stdin:true});
    let status,cursor=0,output='';
    for(let index=0;index<10;index++) {status=await invoke('process_poll',{process_id:proc.process_id,offset:cursor,wait_ms:1000});output+=status.output;cursor=status.next_offset;if(status.status!=='running'&&!status.has_more)break;}
    assert.equal(status.status,'exited');assert.equal(status.exit_code,0);assert.ok(output.includes('reply:hello'),output);
    assert.equal((await invoke('process_poll',{process_id:proc.process_id,offset:cursor})).output,'');
    const sleeper=await invoke('process_start',{command:'powershell -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 30"'});
    await invoke('process_stop',{process_id:sleeper.process_id});
    for(let index=0;index<10;index++){status=await invoke('process_poll',{process_id:sleeper.process_id,wait_ms:500});if(status.status!=='running')break;}
    assert.equal(status.status,'stopped');
    console.log('Processes: stdin, close stdin, incremental output without duplicates, exit code, chat ownership, stop: OK');
    const page=await invoke('web_fetch',{url:base+'/page',max_chars:1000});assert.ok(page.text.includes('Hello & world'));assert.ok(!page.text.includes('SECRET_'));
    await invoke('web_fetch',{url:'file:///C:/Windows/win.ini'},session.sessionId,true);
    await invoke('web_fetch',{url:base+'/binary'},session.sessionId,true);
    console.log('Web fetch: HTML text/entities, script/style removal, source URL, scheme/content-type checks: OK');
    assert.equal((await invoke('browser_snapshot',{include_elements:false})).opened,false,'UI discovery must not launch a browser');
    let browser=await invoke('browser_open',{url:base+'/browser'});
    assert.equal(browser.title,'Browser fixture');assert.ok(browser.text.includes('JavaScript works'));
    const view=await invoke('browser_snapshot',{include_elements:false});assert.equal(view.opened,true);assert.equal(view.title,browser.title);assert.equal(view.url,browser.url);assert.ok(!Object.hasOwn(view,'elements'));
    await invoke('browser_snapshot',{},other.sessionId,true);
    const increment=browser.elements.find(element=>element.label==='Increment');assert.ok(increment);
    browser=await invoke('browser_click',{element_ref:increment.ref});assert.ok(browser.text.includes('Clicked'));
    browser=await invoke('browser_type',{selector:'input',text:'Typed from tool',clear:true});assert.ok(browser.text.includes('Typed from tool'));
    await invoke('browser_press',{key:'Tab'});
    await invoke('browser_scroll',{delta_y:600});
    const shot=await ext('tools/call',{sessionId:session.sessionId,extensionName:'developer',name:tools.get('browser_screenshot'),arguments:{}});
    assert.equal(shot.isError,false);assert.ok(shot.content.some(item=>item.type==='image'&&item.mimeType==='image/png'&&item.data.length>100));
    browser=await invoke('browser_click',{selector:'a'});assert.ok(browser.url.endsWith('/page'));
    browser=await invoke('browser_back');await invoke('browser_wait',{wait_ms:100});
    browser=await invoke('browser_snapshot');assert.ok(browser.url.endsWith('/browser'));
    await invoke('browser_close');await invoke('browser_snapshot',{},session.sessionId,true);
    assert.equal((await invoke('browser_snapshot',{include_elements:false})).opened,false);
    console.log('Real isolated Chromium: JS page, refs, click, type, key, scroll, image screenshot, links/history, close, chat isolation: OK');
    if(process.argv.includes('--internet')) {
      const search=await invoke('web_search',{query:'Rust programming language official documentation',max_results:3});
      assert.ok(search.results.length>0);assert.ok(search.results.every(item=>/^https?:/.test(item.url)));
      console.log('Live public web search: OK');
    }
    const worker=await invoke('spawn_agent',{instructions:'Return a brief result without using tools.',max_turns:2});
    assert.equal(worker.status,'running');assert.ok(worker.agent_id);
    await invoke('wait_agent',{agent_id:worker.agent_id,wait_ms:1},other.sessionId,true);
    let result;
    for(let index=0;index<20;index++){result=await invoke('wait_agent',{agent_id:worker.agent_id,wait_ms:1000});if(result.status!=='running')break;}
    assert.equal(result.status,'completed',JSON.stringify(result));assert.ok(result.result.includes('Subagent local mock result'));
    assert.ok((await ext('agents/list',{sessionId:session.sessionId})).agents.some(item=>item.agent_id===worker.agent_id&&item.status==='completed'));
    const slow=await invoke('spawn_agent',{instructions:'Return a brief result.',model:'slow',max_turns:3});
    const queued=await invoke('send_message',{agent_id:slow.agent_id,message:'Use the word updated in your answer.'});assert.equal(queued.message_queued,true);
    await invoke('interrupt_agent',{agent_id:slow.agent_id});
    for(let index=0;index<20;index++){result=await invoke('wait_agent',{agent_id:slow.agent_id,wait_ms:500});if(result.status!=='running')break;}
    assert.equal(result.status,'stopped');
    const resumed=await invoke('send_message',{agent_id:slow.agent_id,message:'Continue and finish.'});assert.equal(resumed.status,'running');
    for(let index=0;index<20;index++){result=await invoke('wait_agent',{agent_id:slow.agent_id,wait_ms:1000});if(result.status!=='running')break;}
    assert.equal(result.status,'completed',JSON.stringify(result));
    assert.ok(modelRequests>0);
    console.log('Background agents: spawn, wait/result, UI status endpoint, ownership, message queue, interrupt/resume: OK (local mock model only)');
    await rpc('session/delete',{sessionId:other.sessionId});
    const listing=await rpc('session/list',{_meta:{types:['user','acp']}});
    assert.ok(!listing.sessions.some(entry=>entry.sessionId===other.sessionId));
    await assert.rejects(rpc('session/load',{sessionId:other.sessionId,cwd:project,mcpServers:[]}));
    assert.ok(fs.existsSync(path.join(project,'a.txt')));
    const running=await invoke('spawn_agent',{instructions:'Return one line.',model:'slow',max_turns:2});
    await rpc('session/delete',{sessionId:session.sessionId});
    assert.ok(!(await rpc('session/list',{_meta:{types:['user','acp']}})).sessions.some(entry=>entry.sessionId===session.sessionId));
    await assert.rejects(ext('agents/list',{sessionId:session.sessionId}));
    assert.ok(running.agent_id);
    console.log('Chat deletion: removed from history, cannot reload, project files preserved, background work stopped: OK');
  } finally {
    if(child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
