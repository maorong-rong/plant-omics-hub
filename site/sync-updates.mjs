// Standalone: node site/sync-updates.mjs [--watch] [--database-only]
// Only updates the local website. Never commits, pushes, deploys or installs software.
import {readFile,writeFile,rename} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const run=promisify(execFile);
const read=name=>readFile(new URL(name,import.meta.url),'utf8');
const marker=/(<script type="application\/json" id="update-feed">)([\s\S]*?)(<\/script>)/;
const verify=(ok,reason)=>{if(!ok)throw Error(reason)};
const sha=/^[0-9a-f]{40}$/;
const plain=(x,n)=>typeof x==='string' && x.length<=n && !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(x);
const dateOK=d=>typeof d==='string' && /^\d{4}-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().startsWith(d);
const sorted=a=>a.sort((x,y)=>y.date.localeCompare(x.date));
const unique=(list,key)=>[...new Map(list.map(x=>[x[key],x])).values()];
export function embed(html,data){
 verify(marker.test(html),'Missing JSON block in site/index.html');
 const json=JSON.stringify(data).replaceAll('<','\\u003c').replaceAll('>','\\u003e').replaceAll('&','\\u0026');
 return html.replace(marker,(_,open,old,end)=>open+json+end);
}
export async function loadPage(offset){
 // Public metadata only. No cookies, tokens, redirect following, or raw Markdown.
 const url=new URL('http://api.moilab.net/api/v1/changelog');
 url.searchParams.set('limit','20');url.searchParams.set('offset',String(offset));
 const response=await fetch(url,{signal:AbortSignal.timeout(12000),redirect:'error',credentials:'omit'});
 verify(response.ok,'PlantOmicsDB status '+response.status);
 const chunks=[];let size=0;
 for await(const chunk of response.body){
  size+=chunk.length;verify(size<1_500_000,'PlantOmicsDB page too large');chunks.push(chunk);
 }
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function dataEntries(previous,page=loadPage){
 const fresh=[];
 for(let offset=0;offset<2000;){
  const {data,pagination}=await page(offset);
  verify(Array.isArray(data)&&data.length>0&&data.length<=100&&pagination?.offset===offset&&typeof pagination.has_more==='boolean','Incomplete changelog');
  for(const {id,date,version,title,summary} of data){
   verify(typeof id==='string'&&/^[\w.-]{1,160}$/.test(id)&&dateOK(date)&&plain(version,64)&&plain(title,500)&&title.trim()&&plain(summary,5000),'Unexpected changelog entry');
   fresh.push({id,date,version,title,summary});
  }
  offset+=data.length;
  if(!pagination.has_more){
   verify(Number.isSafeInteger(pagination.total)&&pagination.total===offset&&unique(fresh,'id').length===offset,'Inconsistent pagination');
   const firstDate=previous.length ? previous.map(e=>e.date).sort()[0] : fresh.map(e=>e.date).sort().at(-1);
   const retained=fresh.filter(e=>e.date>=firstDate||previous.some(p=>p.id===e.id));
   return sorted(unique([...previous,...retained],'id'));
  }
 }
 throw Error('Increase the changelog pagination limit after review');
}
async function publicPage(page){
 const path='repos/maorong-rong/plant-omics-hub/commits?sha=main&per_page=50&page='+page;
 const {stdout}=await run('gh',['api',path,'--jq','[.[]|{sha:.sha,date:.commit.committer.date,title:(.commit.message|split("\\n")[0])}]'],{timeout:25000,windowsHide:true,maxBuffer:1_000_000});
 return JSON.parse(stdout);
}
export async function softwareEntries(cursor,previous,page=publicPage){
 verify(sha.test(cursor),'Missing public commit baseline');
 let incoming=[];
 for(let i=1;i<=20;i++){
  const items=await page(i);
  verify(Array.isArray(items)&&items.length,'Public baseline not found');
  for(const x of items){
   verify(sha.test(x.sha)&&plain(x.title,1000)&&x.title.trim()&&dateOK(x.date.slice(0,10)),'Invalid public commit');
   if(x.sha===cursor) return {cursor:incoming[0]?.sha||cursor,
    history:unique([...incoming.filter(c=>!/^site\(log\):/i.test(c.title)),...previous],'sha')};
   incoming.push({id:x.sha,sha:x.sha,date:new Date(Date.parse(x.date)+8*3600000).toISOString().slice(0,10),title:x.title.trim(),summary:''});
  }
 }
 throw Error('Public baseline missing; check changes.json and main history');
}
export function compose(history,notes){
 verify(Array.isArray(notes)&&notes.length===unique(notes,'id').length,'Duplicate software note ID');
 for(const n of notes)verify(typeof n.id==='string'&&n.id&&dateOK(n.date)&&[n.title,n.summary,n.enTitle,n.enSummary].every(s=>plain(s,2000)&&s.trim())&&(!n.sha||sha.test(n.sha)),'Invalid bilingual note');
 const linked=new Set(notes.map(n=>n.sha).filter(Boolean));
 return sorted([...history.filter(x=>!linked.has(x.sha)),...notes]);
}
export async function sync({databaseOnly=false}={}){
 const html=await read('index.html');
 const prev=JSON.parse(html.match(marker)?.[2]||'null');
 verify(prev&&Array.isArray(prev.database),'Missing update cache');
 const settings=JSON.parse(await read('changes.json'));
 const next={...prev,history:prev.history||[],cursor:prev.cursor||settings.since};
 const results=await Promise.allSettled([dataEntries(prev.database),databaseOnly?null:softwareEntries(next.cursor,next.history)]);
 let ok=true;
 if(results[0].status==='fulfilled'){
  next.database=results[0].value.map(x=>{
   const match=settings.translations?.find(r=>r.id===x.id && r.enTitle===(x.enTitle||x.title) && r.enSummary===(x.enSummary||x.summary));
   return match ? {...x,...match} : x;
  });
  next.checkedAt=new Date().toISOString();
 }else{ok=false;console.warn('Database unavailable. Retained the prior snapshot and sync timestamp.')}
 if(results[1].status==='fulfilled'){
  if(results[1].value)Object.assign(next,results[1].value);
 }else{ok=false;console.warn('Public commit check failed. Kept previous records. Check gh access and baseline.')}
 next.software=compose(next.history,settings.notes);
 const out=embed(html,next);
 if(out!==html){
  const tmp=new URL('index.html.'+process.pid+'.tmp',import.meta.url);
  await writeFile(tmp,out,{flag:'wx'});await rename(tmp,new URL('index.html',import.meta.url));
 }
 console.log('Product:',next.software.length,'Database:',next.database.length,'Last DB sync:',next.checkedAt||'none');
 return ok;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const watch=process.argv.includes('--watch');
 do{
  const ok=await sync({databaseOnly:process.argv.includes('--database-only')});
  if(!watch){if(!ok)process.exitCode=1;break}
  await delay(60*60*1000);
 }while(watch);
}
