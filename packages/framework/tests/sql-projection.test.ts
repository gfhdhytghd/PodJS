import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {nextD64,checkD64,commitSqlCas,readSqlKeysetPage,stableSqlTriggers} from '../src/sql-projection';
const fixture=()=>{const raw=new Database(':memory:');return {raw,db:{query:async(q:string,p:readonly unknown[]=[])=>raw.query(q).all(...p as any[]) as Record<string,unknown>[],transaction:async(ss:{sql:string;params?:readonly unknown[]}[])=>{raw.transaction(()=>{for(const s of ss)raw.query(s.sql).run(...(s.params??[]) as any[]);})();}}};};
test('D64 exact boundary never rounds or wraps',()=>{expect(nextD64('9999999999999999')).toBe('10000000000000000');expect(nextD64('18446744073709551614')).toBe('18446744073709551615');expect(()=>nextD64('18446744073709551615')).toThrow('counter_exhausted');expect(()=>checkD64('18446744073709551616')).toThrow('invalid_schema');});
test('CAS commits writes with version or rolls back all writes; absent key refuses',async()=>{const {raw,db}=fixture();try{raw.exec("CREATE TABLE state(scope TEXT PRIMARY KEY,version TEXT NOT NULL);INSERT INTO state VALUES('s','0');CREATE TABLE output(value TEXT)");const binding={table:'state',keyColumn:'scope',versionColumn:'version',key:'s'},ss=[{sql:"INSERT INTO output VALUES('v')"}];expect(await commitSqlCas(db,binding,'0',ss)).toBe('1');await expect(commitSqlCas(db,binding,'0',ss)).rejects.toThrow();await expect(commitSqlCas(db,{...binding,key:'missing'},'0',ss)).rejects.toThrow();expect(raw.query('SELECT * FROM output').all()).toEqual([{value:'v'}]);}finally{raw.close();}});
test('counter exhausted rejects before transaction invocation',async()=>{let called=false;await expect(commitSqlCas({query:async()=>[],transaction:async()=>{called=true;}},{table:'state',keyColumn:'scope',versionColumn:'version',key:'s'},'18446744073709551615',[])).rejects.toThrow('counter_exhausted');expect(called).toBe(false);});
test('trigger initialization retains schema cookie and notices exact semantic changes',async()=>{const {raw,db}=fixture();try{raw.exec('CREATE TABLE source(id INTEGER);CREATE TABLE events(id INTEGER)');const ddl="CREATE TRIGGER IF NOT EXISTS journal AFTER INSERT ON source BEGIN INSERT INTO events VALUES(NEW.id);END";expect((await stableSqlTriggers(db,[ddl])).ddl).toBe(1);const cookie=raw.query('PRAGMA schema_version').get();expect((await stableSqlTriggers(db,[ddl])).ddl).toBe(0);expect(raw.query('PRAGMA schema_version').get()).toEqual(cookie);expect((await stableSqlTriggers(db,[ddl.replace('NEW.id','NEW.id+1')])).ddl).toBe(2);}finally{raw.close();}});
test('bounded keyset page shrinks on host byte limit without collecting inventory',async()=>{let calls=0;const page=await readSqlKeysetPage({query:async(q,p=[])=>{calls++;if(Number(p.at(-1))>4)throw Error('query result too large');return [{id:5}];}},'SELECT id FROM t WHERE id>? ORDER BY id',[4],32);expect(page.limit).toBe(4);expect(page.rows).toEqual([{id:5}]);expect(calls).toBe(4);});
test('native transactions default to immediate and still support exclusive',async()=>{const source=await Bun.file(new URL('../../../platforms/android/runtime/src/main/java/dev/podjs/runtime/PodServices.java',import.meta.url)).text();expect(source).toContain('args.optString("mode", "immediate")');expect(source).toContain('if ("immediate".equals(mode)) current.beginTransactionNonExclusive()');expect(source).toContain('else current.beginTransaction()');});

test('trigger checks batch installed definitions and recheck omitted or oversized rows',async()=>{
 const {raw,db}=fixture();
 const create=(id:number,value:string)=>"CREATE TRIGGER IF NOT EXISTS t_"+id+" AFTER INSERT ON source BEGIN INSERT INTO events VALUES('"+value+"');END";
 try{
  raw.exec('CREATE TABLE source(id INTEGER);CREATE TABLE events(value TEXT)');
  const definitions=Array.from({length:34},(_,i)=>create(i,String(i)));
  for(const sql of [...definitions].reverse())raw.exec(sql);
  let reads=0;
  const counted={...db,query:async(sql:string,p?:readonly unknown[])=>{reads++;return db.query(sql,p);}};
  const cookie=raw.query('PRAGMA schema_version').get();
  expect(await stableSqlTriggers(counted,definitions)).toEqual({ddl:0,unchanged:34});
  expect(reads).toBe(3);
  expect(raw.query('PRAGMA schema_version').get()).toEqual(cookie);
  const smallHost={...db,query:async(sql:string,p?:readonly unknown[])=>{
   if((p?.length??0)>1)throw Error('query result too large');
   return db.query(sql,p);
  }};
  expect(await stableSqlTriggers(smallHost,definitions)).toEqual({ddl:0,unchanged:34});
  await expect(stableSqlTriggers({...db,query:async()=>{throw Error('database busy');}},definitions))
   .rejects.toThrow('database busy');
  const huge=create(1,'x'.repeat(9000));
  raw.exec('DROP TRIGGER t_1;'+huge);
  definitions[1]=huge;
  definitions[2]=create(2,'keep  both  spaces');
  raw.exec('DROP TRIGGER t_3');
  const partial={...db,query:async(sql:string,p?:readonly unknown[])=>{
   const rows=await db.query(sql,p);
   return (p?.length??0)>1?rows.filter(row=>row.name!=='t_2'):rows;
  }};
  expect(await stableSqlTriggers(partial,definitions)).toEqual({ddl:3,unchanged:32});
  expect(await stableSqlTriggers(counted,definitions)).toEqual({ddl:0,unchanged:34});
  raw.exec('INSERT INTO source VALUES(1)');
  expect(raw.query("SELECT count(*) AS n FROM events WHERE value='keep  both  spaces'").get()).toEqual({n:1});
  expect(raw.query('SELECT count(*) AS n FROM events').get()).toEqual({n:34});
 }finally{raw.close();}
});
