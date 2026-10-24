import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('ticket lists show ten by default, preserve expansion on refresh, and provide an accessible toggle',()=>{
  const html=readFileSync(new URL('../page.html',import.meta.url),'utf8');
  const nodes=new Map();const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',insertAdjacentHTML(_,value){this.innerHTML+=value;}});return nodes.get(id);};
  const context={document:{getElementById:get,addEventListener(){},documentElement:{removeAttribute(){}}},window:{addEventListener(){},parent:{document:{documentElement:{getAttribute(){return null;}}}}},location:{pathname:'/plugins/runner',origin:'http://localhost',href:'http://localhost/plugins/runner'},URL,fetch:async()=>{throw new Error('offline fixture');},setInterval(){},console};
  runInNewContext(html.match(/<script>([\s\S]*)<\/script>/)[1]+`;this.view={rows,expandedLists,apiUrl};`,context);
  const items=Array.from({length:13},(_,i)=>({id:`T-${i+1}`,title:`Ticket ${i+1}`}));
  context.view.rows(items,'ready','Empty');
  assert.equal((get('ready').innerHTML.match(/class="row"/g)||[]).length,10);assert.match(get('ready').innerHTML,/Show more \(3\)/);assert.match(get('ready').innerHTML,/aria-expanded="false"/);
  context.view.expandedLists.add('ready');context.view.rows(items,'ready','Empty');context.view.rows(items,'ready','Empty');
  assert.equal((get('ready').innerHTML.match(/class="row"/g)||[]).length,13);assert.match(get('ready').innerHTML,/Show less/);
  assert.equal(context.view.apiUrl('api/worktrees'),'http://localhost/plugins/runner/api/worktrees');
});

test('worktree HTTP checks return scan status without waiting for disk measurement',async()=>{
  const {serveWeb}=await import('../lib/web.mjs');let scans=0;
  const runner={startWorktreeScan(){scans++;this.lastWorktrees=[];},worktreeSnapshot(){return {worktrees:[],merged_branches:[],checking:true,stage:'metadata'};}};
  const server=serveWeb(runner,0,{listen:false});
  const request=url=>new Promise(resolve=>server.emit('request',{method:'GET',url},{writeHead(status){this.status=status;},end(body){resolve({status:this.status,...JSON.parse(body)});}}));
  const first=await request('/api/worktrees?refresh=1');assert.equal(first.status,200);assert.equal(first.checking,true);assert.equal(scans,1);
  await request('/api/worktrees');assert.equal(scans,1);
});
