// Immutable code snapshots; only the small pointer changes when a drained Runner switches.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, cpSync, copyFileSync, rmSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { dataDir } from './config.mjs';
import { loadState, saveState } from './runs.mjs';

export const runnerRoot = () => process.env.BANKAN_RUNNER_ROOT ?? fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/,'');
const atomic = (path, value) => { writeFileSync(path+'.tmp',JSON.stringify(value,null,2)+'\n');renameSync(path+'.tmp',path); };
const hash = p => createHash('sha256').update(readFileSync(p)).digest('hex');
export function releaseDir(root, id) {
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(id)) throw new Error('Invalid release ID');
  return join(root,'.releases',id,'plugins','runner');
}
const releaseHome = (root,id) => resolve(releaseDir(root,id),'../..');
export function stageRelease(root, source) {
  const id = new Date().toISOString().replace(/[^0-9TZ]/g,'')+'-'+randomUUID().slice(0,8);
  const dir=releaseDir(root,id);mkdirSync(dir,{recursive:true});
  for(const name of readdirSync(source)) {
    if(['.releases','.git','node_modules','config.json','current-release.json','pending-boot.json'].includes(name) || name.endsWith('.tmp')) continue;
    cpSync(join(source,name),join(dir,name),{recursive:true,dereference:false});
  }
  // The existing regression harness tests Bankan's project setup script at its normal repo-relative path.
  const setup=resolve(source,'../../scripts/agent-setup.sh');
  if(existsSync(setup)) {mkdirSync(join(releaseHome(root,id),'scripts'),{recursive:true});copyFileSync(setup,join(releaseHome(root,id),'scripts/agent-setup.sh'));}
  return {id,dir};
}
function files(dir,prefix='') {
  return readdirSync(join(dir,prefix),{withFileTypes:true}).flatMap(e=>{
    const p=join(prefix,e.name);
    if(e.isSymbolicLink()) throw new Error(`Release snapshots cannot contain symlinks: ${p}`);
    return e.isDirectory()?files(dir,p):[p];
  });
}
export function sealRelease(root,id) {
  const dir=releaseDir(root,id);
  const manifest=Object.fromEntries(files(dir).map(p=>[p,hash(join(dir,p))]));
  atomic(join(releaseHome(root,id),'verified.json'),{id,verified_at:new Date().toISOString(),manifest});
}
export function verifyRelease(root,id) {
  const dir=releaseDir(root,id), home=releaseHome(root,id);
  const base=realpathSync(join(root,'.releases'));
  const rel=relative(base,realpathSync(home));
  if(rel.startsWith('..') || isAbsolute(rel)) throw new Error('Release escapes its storage directory');
  const v=JSON.parse(readFileSync(join(home,'verified.json'),'utf8'));
  if(v.id!==id || !v.manifest?.['runner.mjs']) throw new Error('Release has no verification receipt');
  const actual=files(dir).sort(), expected=Object.keys(v.manifest).sort();
  if(JSON.stringify(actual)!==JSON.stringify(expected)) throw new Error('Release files changed after verification');
  for(const p of actual) if(hash(join(dir,p))!==v.manifest[p]) throw new Error(`Release changed after verification: ${p}`);
  return dir;
}
export function activateRelease(root,id) {
  verifyRelease(root,id);
  const pointer=join(root,'current-release.json');
  const previous=existsSync(pointer)?JSON.parse(readFileSync(pointer,'utf8')).release:null;
  if(previous===id) throw new Error('This release is already active');
  // Intent is durable before activation; a failed boot can select the previous release.
  atomic(join(root,'pending-boot.json'),{release:id,previous,attempted:false});
  atomic(pointer,{release:id,previous});
}
export function markReleaseReady(root,id) {
  const pending=join(root,'pending-boot.json');
  if(existsSync(pending) && JSON.parse(readFileSync(pending,'utf8')).release===id) rmSync(pending);
}
export async function launchCurrent(fallback, root=runnerRoot()) {
  const pointer=join(root,'current-release.json'), pending=join(root,'pending-boot.json');
  if(!existsSync(pointer)) return fallback();
  let selected=JSON.parse(readFileSync(pointer,'utf8'));
  const boot=existsSync(pending)?JSON.parse(readFileSync(pending,'utf8')):null;
  if(boot?.attempted) {
    console.error(`Release ${boot.release} did not finish startup; rolling back to ${boot.previous ?? 'source'}`);
    if(boot.previous) {selected={release:boot.previous,previous:null};atomic(pointer,selected);} else {rmSync(pointer);selected=null;}
    const state=loadState(dataDir());
    if(state.update?.status==='starting') {
      state.paused=state.update.was_paused;state.pause_reason=state.update.pause_reason;
      state.update={...state.update,status:'rolled_back',error:'New release failed startup'};saveState(dataDir(),state);
    }
    rmSync(pending);
  } else if(boot) atomic(pending,{...boot,attempted:true});
  if(!selected) return fallback();
  const dir=verifyRelease(root,selected.release);
  process.env.BANKAN_RUNNER_ROOT=root;
  process.env.BANKAN_RUNNER_RELEASE=selected.release;
  process.env.RUNNER_CONFIG ??= join(root,'config.json');
  process.env.BANKAN_PLUGIN_DIR=dir;
  await import(pathToFileURL(join(dir,'runner.mjs')).href);
}
