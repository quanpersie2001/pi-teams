import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,realpathSync,lstatSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,relative,isAbsolute,sep } from 'node:path';
const repo=process.cwd();
const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const fixture=mkdtempSync(join(tmpdir(),'teams-windows-proof-'));
const cwd=join(fixture,'project');mkdirSync(cwd);
process.chdir(cwd);
const root=join(process.cwd(),'.pi','teams');mkdirSync(root,{recursive:true});
const run=(script,args,input)=>execFileSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(repo,'extension-src/pi-teams/pi',script),...args],{encoding:'utf8',input,timeout:30000,maxBuffer:2*1024*1024,windowsHide:true});
try {
 console.log('ROOTS',JSON.stringify({tmp:tmpdir(),fixture,cwd,processCwd:process.cwd(),root,canonicalRoot:realpathSync(root),platform:process.platform,node:process.version}));
 console.log('ACL',run('windows-peer-acl.ps1',['-Path',join(root,'.gc-v1'),'-ProvisionLeaf','-StrictDescendantOwners']));
 const raw=run('windows-cleanup-metadata.ps1',['-Path',root,'-Mode','Batch'],JSON.stringify({paths:[],created:[]}));
 console.log('NATIVE_RAW',raw);
 const value=JSON.parse(raw);
 for(const row of value.paths??[]) {
  const rel=typeof row.path==='string'?relative(root,row.path):null;
  assert.ok(rel!==null&&!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`), 'native proof must retain caller namespace');
  console.log('ROW',JSON.stringify({row,types:Object.fromEntries(Object.entries(row).map(([k,v])=>[k,typeof v])),relative:rel,within:rel!==null&&!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`),absolute:isAbsolute(row.path),rootResolved:resolve(root),rowResolved:resolve(row.path),stat:lstatSync(row.path)}));
 }
} finally {process.chdir(repo);rmSync(fixture,{recursive:true,force:true});}
