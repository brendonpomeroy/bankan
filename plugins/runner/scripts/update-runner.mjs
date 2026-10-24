#!/usr/bin/env node
// Stage, test, seal, then ask the live Runner to drain and switch. Never restart it directly.
import { execFileSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { runnerRoot, stageRelease, sealRelease } from '../lib/releases.mjs';
import { baseUrl } from '../lib/config.mjs';
const args=process.argv.slice(2);
const i=args.indexOf('--source');
if(i<0 || !args[i+1]) throw new Error('Usage: node scripts/update-runner.mjs --source /path/to/new/plugins/runner');
const live=await fetch(`${baseUrl()}/plugins/runner/api/state`).then(r=>{if(!r.ok)throw new Error(`Runner status ${r.status}`);return r.json();});
const root=live.runtime?.root ?? runnerRoot(), source=resolve(args[i+1]);
// A source checkout builds the shared ticket editor before snapshotting it.
const web=resolve(source,'../../web');
if(existsSync(join(web,'vite.runner-ticket.config.ts'))) {
execFileSync(process.execPath,[join(web,'node_modules/typescript/bin/tsc'),'-b'],{cwd:web,stdio:'inherit'});
execFileSync(process.execPath,[join(web,'node_modules/vite/bin/vite.js'),'build','--config','vite.runner-ticket.config.ts'],{cwd:web,stdio:'inherit'});
}
const {id,dir}=stageRelease(root,source);
console.log(`Testing staged release ${id}`);
const tests=readdirSync(join(dir,'test')).filter(n=>n.endsWith('.test.mjs')).map(n=>join(dir,'test',n));
if(!tests.length) throw new Error('The candidate release has no regression tests');
execFileSync(process.execPath,['--test',...tests],{cwd:dir,stdio:'inherit'});
sealRelease(root,id);
const res=await fetch(`${baseUrl()}/plugins/runner/api/update`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({release:id})});
const body=await res.json();if(!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
console.log(JSON.stringify(body,null,2));
