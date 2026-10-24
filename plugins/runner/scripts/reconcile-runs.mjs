#!/usr/bin/env node
// Dry run by default. Apply only while the Runner is paused and idle.
import { readFileSync, writeFileSync, renameSync, readdirSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { correctedRun, outcomeLabels } from '../lib/failures.mjs';
import { dataDir, baseUrl } from '../lib/config.mjs';
import { client } from '../lib/bankan.mjs';

const apply = process.argv.includes('--apply');
const data = dataDir(), url = baseUrl(), api = client(url);
const status = await fetch(`${url}/plugins/runner/api/state`).then(r=>{if(!r.ok)throw new Error(`Runner status ${r.status}`);return r.json();});
if (!status.state.paused || status.running.length) throw new Error('Pause the Runner and wait for all active workers before reconciling history.');
const backup = join(data, 'reconciliation-backups', new Date().toISOString().replaceAll(':','-'));
const latest = new Map(), summary = { apply, history: [], tickets: [], skipped: [] };
const save = (path, text) => {
  if (!apply) return;
  mkdirSync(backup,{recursive:true});
  copyFileSync(path, join(backup,path.startsWith(join(data,'runs')) ? path.split('/').at(-1) : `${path.split('/').at(-2)}-run.json`));
  writeFileSync(path+'.reconcile.tmp',text,{mode:0o600});renameSync(path+'.reconcile.tmp',path);
};
for (const name of readdirSync(join(data,'runs')).filter(n=>n.endsWith('.jsonl'))) {
  const path = join(data,'runs',name);
  const original = readFileSync(path,'utf8');
  const rows=original.trim().split('\n').filter(Boolean).map(JSON.parse);
  const corrected=rows.map(r=>{
    const next=correctedRun(r);
    if (JSON.stringify(next)!==JSON.stringify(r)) {
      summary.history.push({ticket:r.ticket,run_id:r.run_id,outcome:next.outcome,reason:next.reason});
      if (r.run_id && /^[a-zA-Z0-9-]+$/.test(r.run_id)) {
        const artifact=join(data,'artifacts',r.run_id,'run.json');
        if(existsSync(artifact)) save(artifact,JSON.stringify({...JSON.parse(readFileSync(artifact,'utf8')),...next},null,2)+'\n');
      }
    }
    const prev=latest.get(r.ticket);if(!prev || next.started>prev.started) latest.set(r.ticket,next);
    return next;
  });
  const text=corrected.map(r=>JSON.stringify(r)).join('\n')+'\n';
  if(text!==original) save(path,text);
}
for (const [id,r] of latest) {
  const t=await api.ticket(id);
  if(t.lease || (t.branch && r.branch && t.branch!==r.branch)) {summary.skipped.push(id);continue;}
  // A closed ticket may have been reviewed manually since a failed attempt.
  const project=await api.project(r.project ?? id.slice(0,id.lastIndexOf('-')));
  const closed=['completed','canceled'].includes(project.statuses.find(s=>s.name===t.status)?.category);
  const labels=outcomeLabels(t.labels ?? [],closed ? {outcome:'success'} : r);
  if(JSON.stringify(labels)!==JSON.stringify(t.labels ?? [])) {
    summary.tickets.push({id,before:t.labels,after:labels});
    if(apply) {
      const current=await api.ticket(id);
      if(current.updated!==t.updated || JSON.stringify(current.labels ?? [])!==JSON.stringify(t.labels ?? [])) {summary.skipped.push(id);continue;}
      mkdirSync(backup,{recursive:true});
      writeFileSync(join(backup,'ticket-labels.json'),JSON.stringify(summary.tickets,null,2)+'\n',{mode:0o600});
      await api.update(id,{labels});
    }
  }
}
if (apply) {mkdirSync(backup,{recursive:true});writeFileSync(join(backup,'audit.json'),JSON.stringify(summary,null,2)+'\n',{mode:0o600});}
console.log(JSON.stringify({...summary,backup:apply?backup:null},null,2));
