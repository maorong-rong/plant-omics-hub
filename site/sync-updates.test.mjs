import test from 'node:test';
import assert from 'node:assert/strict';
import {dataEntries,softwareEntries,compose,embed} from './sync-updates.mjs';
const db=(id,date)=>({id,date,title:'Test title',summary:'Summary',version:'1.0'});
const page=(data,offset=0,total=data.length)=>({data,pagination:{total,offset,has_more:offset+data.length<total}});
const older=db('past','2026-12-10'),a=db('a','2026-12-14'),b=db('b','2026-12-16');
const head='a'.repeat(40),next='b'.repeat(40);
const commit=(sha,title)=>({sha,date:'2026-12-16T11:30:00Z',title});
test('initial snapshot skips older history; incremental pages deduplicate and correct summaries',async()=>{
 const seed=await dataEntries([],async()=>page([a,older]));
 assert.deepEqual(seed,[a]);
 const patch={...a,summary:'Corrected'};
 const rows=await dataEntries(seed,async offset=>offset===0?page([{...b,reviewed_by:'private',body_md:'omit'}],0,3):page([patch,older],1,3));
 assert.deepEqual(rows,[b,patch]);
 assert.deepEqual(await dataEntries(rows,async()=>page([b])),rows);
});
test('do not replace cache on empty, truncated or malformed pages',async()=>{
 for(const bad of [page([]),page([{...a,date:'2026-02-31'}]),page([a,a]),page([a],1,2)]){
  await assert.rejects(dataEntries([a],async()=>bad));
 }
});
test('HTML from the remote title stays JSON',()=>{
 const attack='</script><script>alert(1)</script>';
 const html=embed('<script type="application/json" id="update-feed"></script>',{attack});
 assert.equal(html.split('</script>').length,2);
 assert.equal(JSON.parse(html.split('>')[1].split('<')[0]).attack,attack);
});
test('public commits stop at the baseline; log publishing skips self, and linked notes replace titles',async()=>{
 const items=[commit(next,'feat: better search'),commit(head,'earlier')];
 const changes=await softwareEntries(head,[],async()=>items);
 assert.equal(changes.history.length,1);
 assert.equal((await softwareEntries(next,changes.history,async()=>items)).history.length,1);
 const note={...b,enTitle:'New search',enSummary:'Details',sha:next};
 assert.deepEqual(compose(changes.history,[note]),[note]);
 const automated=await softwareEntries(head,[],async()=>[commit(next,'site(log): snapshot'),...items.slice(1)]);
 assert.equal(automated.history.length,0);
 assert.equal(automated.cursor,next);
 await assert.rejects(softwareEntries(head,[],async()=>[]));
});
