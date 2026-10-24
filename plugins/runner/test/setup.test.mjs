import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('setup replaces an interrupted generated copy, publishes complete isolated data, and limits installs', () => {
  const root = mkdtempSync(join(tmpdir(),'bankan-setup-')), main = join(root,'repo'), wt = join(root,'worktree'), bin = join(root,'bin');
  mkdirSync(main); mkdirSync(bin);
  const git=(...a)=>execFileSync('git',['-C',main,...a],{stdio:'pipe'});
  git('init','-b','main');git('config','user.email','test@invalid');git('config','user.name','Test');
  writeFileSync(join(main,'pnpm-lock.yaml'),'lockfileVersion: 9');git('add','.');git('commit','-m','base');git('worktree','add','-b','test',wt);
  mkdirSync(join(main,'.sst/platform'),{recursive:true});writeFileSync(join(main,'.sst/platform/config.d.ts'),'source');
  mkdirSync(join(wt,'.sst/platform'),{recursive:true});writeFileSync(join(wt,'.sst/platform/incomplete'),'partial');
  const args = join(root,'install-args');
  writeFileSync(join(bin,'pnpm'),`#!/bin/sh\nprintf '%s\\n' "$*" >> '${args}'\necho 10.18.0\n`,{mode:0o755});
  const script = fileURLToPath(new URL('../scripts/pnpm-worktree.sh',import.meta.url));
  const output=execFileSync('bash',[script,'setup'],{cwd:wt,encoding:'utf8',env:{...process.env,HOME:root,PATH:`${bin}:${process.env.PATH}`}});
  assert.match(output,/Ready:/);assert.match(readFileSync(args,'utf8'),/--child-concurrency=2 --network-concurrency=8/);
  assert.equal(existsSync(join(wt,'.sst/platform/incomplete')),false);
  assert.equal(existsSync(join(wt,'.sst/platform/.bankan-copy-complete')),true);
  writeFileSync(join(wt,'.sst/platform/config.d.ts'),'worktree changed');
  assert.equal(readFileSync(join(main,'.sst/platform/config.d.ts'),'utf8'),'source');
});
