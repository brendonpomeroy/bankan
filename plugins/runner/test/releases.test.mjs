import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageRelease, sealRelease, verifyRelease, releaseDir, activateRelease, launchCurrent, markReleaseReady } from '../lib/releases.mjs';
import { Runner } from '../lib/service.mjs';
import { workflowFor } from '../lib/workflow.mjs';

function fixture(code='globalThis.__releaseLoaded="old";') {
  const root=mkdtempSync(join(tmpdir(),'bankan-releases-')),source=join(root,'source');mkdirSync(source);
  writeFileSync(join(source,'runner.mjs'),code);writeFileSync(join(source,'config.json'),'private config');
  const staged=stageRelease(root,source);sealRelease(root,staged.id);
  return {root,source,...staged};
}
const read=p=>JSON.parse(readFileSync(p,'utf8'));
test('staging excludes personal config and rejects modified or unverified releases',()=>{
  const f=fixture();assert.equal(existsSync(join(f.dir,'config.json')),false);assert.equal(verifyRelease(f.root,f.id),f.dir);
  writeFileSync(join(f.dir,'runner.mjs'),'changed');assert.throws(()=>verifyRelease(f.root,f.id),/changed/);
  assert.throws(()=>releaseDir(f.root,'../escape'),/Invalid/);
});
test('update drains active workers before switching and preserves pause intent',async()=>{
  const f=fixture();const old=process.env.BANKAN_RUNNER_ROOT;process.env.BANKAN_RUNNER_ROOT=f.root;
  try {
    let switched=false;const runner=new Runner({api:{},dataDir:join(f.root,'data'),onUpdateReady:()=>{switched=true;}});runner.soon=()=>{};
    runner.running.set('T-1',{phase:'implementation'});
    assert.equal(runner.requestUpdate(f.id).active_workers,1);assert.equal(switched,false);
    assert.equal(runner.running.size,1);assert.equal(runner.state.paused,true);assert.equal(runner.state.update.was_paused,false);
    assert.throws(()=>runner.resume(),/draining/);assert.throws(()=>runner.requestUpdate(f.id),/pending/);
    runner.running.delete('T-1');await runner.schedule();
    assert.equal(switched,true);assert.equal(runner.state.update.status,'starting');assert.equal(read(join(f.root,'current-release.json')).release,f.id);
    assert.equal(read(join(f.root,'data/state.json')).update.status,'starting');
  } finally {if(old===undefined)delete process.env.BANKAN_RUNNER_ROOT;else process.env.BANKAN_RUNNER_ROOT=old;}
});
test('failed startup rolls back to the prior verified release without starting any jobs',async()=>{
  const f=fixture();activateRelease(f.root,f.id);markReleaseReady(f.root,f.id);
  writeFileSync(join(f.source,'runner.mjs'),'throw new Error("broken release");');
  const next=stageRelease(f.root,f.source);sealRelease(f.root,next.id);activateRelease(f.root,next.id);
  const env={...process.env};process.env.BANKAN_PLUGIN_DATA=join(f.root,'data');
  mkdirSync(process.env.BANKAN_PLUGIN_DATA);writeFileSync(join(process.env.BANKAN_PLUGIN_DATA,'state.json'),JSON.stringify({paused:true,update:{status:'starting',was_paused:false,pause_reason:null}}));
  try {
    await assert.rejects(launchCurrent(()=>assert.fail('fallback'),f.root),/broken release/);
    await launchCurrent(()=>assert.fail('fallback'),f.root);
    assert.equal(globalThis.__releaseLoaded,'old');assert.equal(read(join(f.root,'current-release.json')).release,f.id);
    const state=read(join(process.env.BANKAN_PLUGIN_DATA,'state.json'));assert.equal(state.update.status,'rolled_back');assert.equal(state.paused,false);
  } finally {for(const k of Object.keys(process.env))if(!(k in env))delete process.env[k];Object.assign(process.env,env);}
});
test('Runner-owned helper paths are pinned to the executing generation',()=>{
  const env={...process.env};process.env.BANKAN_RUNNER_ROOT='/canonical/runner';process.env.BANKAN_RUNNER_RELEASE='v1';
  try {
    const cfg={projects:{T:{workflow:{setup:{argv:['bash','/canonical/runner/scripts/pnpm-worktree.sh','setup']}}}}};
    const wf=workflowFor(cfg,{project:'T'});
    assert.notEqual(wf.setup.argv[1],cfg.projects.T.workflow.setup.argv[1]);
    assert.ok(wf.setup.argv[1].endsWith('/scripts/pnpm-worktree.sh'));
    assert.equal(cfg.projects.T.workflow.setup.argv[1],'/canonical/runner/scripts/pnpm-worktree.sh');
  } finally {for(const k of Object.keys(process.env))if(!(k in env))delete process.env[k];Object.assign(process.env,env);}
});

test('a new generation acknowledges readiness and restores the prior queue state',async()=>{
  const f=fixture(),env={...process.env},data=join(f.root,'data');mkdirSync(data);
  const config=join(f.root,'config.json');writeFileSync(config,JSON.stringify({projects:{}}));
  process.env.BANKAN_RUNNER_ROOT=f.root;process.env.BANKAN_RUNNER_RELEASE=f.id;process.env.RUNNER_CONFIG=config;
  activateRelease(f.root,f.id);
  writeFileSync(join(data,'state.json'),JSON.stringify({paused:true,pause_reason:'updating',update:{status:'starting',release:f.id,was_paused:false,pause_reason:null}}));
  const runner=new Runner({api:{follow:()=>{}},dataDir:data});
  try {
    await runner.start();assert.equal(runner.state.update.status,'complete');assert.equal(runner.state.paused,false);
    assert.equal(existsSync(join(f.root,'pending-boot.json')),false);
    assert.equal(read(join(data,'state.json')).paused,false);
  } finally {await runner.stop();for(const k of Object.keys(process.env))if(!(k in env))delete process.env[k];Object.assign(process.env,env);}
});

test('scheduler clears legacy preparation failure counts while keeping intervention gates', async()=>{
  const f=fixture(), old=process.env.RUNNER_CONFIG, config=join(f.root,'config.json');
  writeFileSync(config,JSON.stringify({projects:{T:{repo:f.root}}}));process.env.RUNNER_CONFIG=config;
  const tickets=[
    {id:'T-1',status:'Todo',labels:['runner:failed','runner:setup-failed']},
    {id:'T-2',status:'Todo',labels:['runner:failed','runner:worktree-failed']},
    {id:'T-3',status:'Todo',labels:['runner:failed','runner:agent-failed']},
  ];
  const runner=new Runner({api:{project:async()=>({statuses:[{name:'Todo',category:'unstarted'}]}),tickets:async()=>tickets},dataDir:join(f.root,'data')});
  runner.ensureFields=async(_,p)=>p;runner.recovered=true;runner.state.paused=true;
  runner.state.failures={'T-1':2,'T-2':2,'T-3':1};
  try {
    await runner.schedule();
    assert.deepEqual(runner.state.failures,{'T-3':1});
    assert.equal(runner.last.needs_you.length,2);
    assert.equal(runner.last.ready[0].id,'T-3');
    assert.equal(runner.last.ready[0].attempt,2);
    assert.deepEqual(tickets[0].labels,['runner:failed','runner:setup-failed']);
  } finally {if(old===undefined)delete process.env.RUNNER_CONFIG;else process.env.RUNNER_CONFIG=old;}
});
