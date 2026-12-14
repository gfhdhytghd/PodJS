import {expect,test} from "bun:test";
import {createWindowRows} from "../src/windowed-list.ts";
const fixture=()=>Array.from({length:80},(_,index)=>({top:index*20,height:20,retain:index%7!==0}));
const visible=(rows:ReturnType<typeof fixture>,lower:number,upper:number)=>rows.filter(row=>row.top+row.height>=lower&&row.top<=upper);
test("unchanged visible boundaries reuse the same array including exact overscan edges",()=>{
 const rows=fixture(),window=createWindowRows<typeof rows[number]>();
 const first=window(rows,21,99);
 expect(first).toEqual(visible(rows,21,99));
 expect(window(rows,22,98)).toBe(first);
 expect(window(rows,20,100)).toEqual(visible(rows,20,100));
 expect(window(rows,2000,2100)).toEqual([]);
});
test("retention keeps only opted-in visited rows and reuses mounted rows on reversal",()=>{
 const rows=fixture(),window=createWindowRows<typeof rows[number]>(4);
 window(rows,21,79);
 const visited=window(rows,61,119);
 const returned=window(rows,21,79);
 expect(returned).toBe(visited);
 expect(returned).toContain(rows[1]);
 expect(returned).toContain(rows[5]);
 window(rows,121,179);const next=window(rows,161,219);
 expect(next).not.toContain(rows[0]);
 expect(next).not.toContain(rows[7]);
 expect(next.filter(row=>!visible(rows,161,219).includes(row)).length).toBeLessThanOrEqual(4);
});
test("all actual visible rows survive jumps and history is bounded and ordered",()=>{
 const rows=fixture(),window=createWindowRows<typeof rows[number]>(8);
 for(const offset of [0,35,90,330,520,180,900,40,1300,10]){
  const required=visible(rows,offset,offset+95),result=window(rows,offset,offset+95);
  for(const row of required)expect(result).toContain(row);
  const outside=result.filter(row=>!required.includes(row));
  expect(outside.length).toBeLessThanOrEqual(8);
  expect(outside.every(row=>row.retain)).toBe(true);
  expect(result.map(row=>row.top)).toEqual(result.map(row=>row.top).sort((a,b)=>a-b));
 }
});
test("source replacement clears font/layout/document history even with identical row references",()=>{
 const rows=fixture(),window=createWindowRows<typeof rows[number]>(8);
 window(rows,0,100);window(rows,200,300);
 const replacement=[...rows];
 expect(window(replacement,200,300)).toEqual(visible(replacement,200,300));
 const changed=rows.map(row=>({...row,height:18}));
 expect(window(changed,25,90)).toEqual(visible(changed,25,90));
});
test("zero, negative and nonfinite retention preserve the original slice",()=>{
 const rows=fixture();
 for(const limit of [0,-3,NaN,Infinity]){
  const window=createWindowRows<typeof rows[number]>(limit);window(rows,0,100);
  expect(window(rows,200,300)).toEqual(visible(rows,200,300));
 }
});

test("sub-row movement reuses the indexed bounds without reading the document again", () => {
 let reads = 0;
 const rows = { length: 8192, at(index: number) { reads++; return {top: index * 40, height: 40}; } };
 const select = createWindowRows<{top:number;height:number}>(0, 3);
 const initial = select(rows, 4001, 4201);
 reads = 0;
 for (let offset = 2; offset < 40; offset++) expect(select(rows, 4000 + offset, 4200 + offset)).toBe(initial);
 expect(reads).toBe(0);
 expect(select(rows, 4040, 4240).at(-1)?.top).toBe(4240);
 expect(select(rows, 4000, 4200)[0]?.top).toBe(3960);
});

test("one-row scrolls probe only neighboring boundaries and reuse overlapping immutable entries", () => {
  let reads = 0;
  const source = {length:32768, at(index:number) {
    reads++;
    if (index < 0 || index >= this.length) throw Error("out of bounds");
    return {key:index, top:index*20, height:20, retain:true};
  }};
  const select = createWindowRows<ReturnType<typeof source.at>>(4);
  const first = select(source, 20001, 20399);
  reads = 0;
  const second = select(source, 20021, 20419);
  expect(second.map(row=>row.key)).toEqual(Array.from({length:21},(_,i)=>1000+i));
  expect(reads).toBeLessThanOrEqual(5);
  expect(second[12]).toBe(first[12]);
  reads = 0;
  expect(select(source, 20001, 20399)).toBe(second);
  expect(reads).toBeLessThanOrEqual(5);
  reads = 0;
  expect(select(source, 600001, 600399).some(row=>row.key===30000)).toBe(true);
  expect(reads).toBeLessThan(60);
});

test("variable rows match a full scan across exact edges, minimums, jumps and replacements", () => {
  let seed = 971;
  const random = () => (seed = (Math.imul(seed,1664525)+1013904223)>>>0);
  const build = () => {
    let top = -10;
    return Array.from({length:317}, (_,key)=>{
      const row={key,top:top+=random()%4,height:(random()%24)/2};
      top+=row.height;
      return row;
    });
  };
  for (const minimum of [0,3,40,500]) {
    let rows = build();
    const select = createWindowRows<typeof rows[number]>(0,minimum);
    for(let i=0;i<450;i++){
      if(i%97===0) rows=build();
      const pivot=rows[i%rows.length]!;
      const lower=i%5===0?(random()%3200)-100:pivot.top+(i%3===0?pivot.height:0);
      const upper=lower+(i%4===0?0:77);
      let start=rows.findIndex(row=>row.top+row.height>=lower);
      if(start<0) start=rows.length;
      const after=rows.findIndex(row=>row.top>upper);
      const end=Math.min(rows.length,Math.max(start+minimum,after===-1?rows.length:after));
      start=Math.max(0,Math.min(start,end-minimum));
      expect(select(rows,lower,upper)).toEqual(rows.slice(start,end));
    }
  }
});

test("bounded recycling keeps a previously mounted edge until the opposite edge arrives",()=>{
 const rows=fixture(),select=createWindowRows<typeof rows[number]>(0,0,1);
 const start=select(rows,19,79);
 expect(start).toEqual(rows.slice(0,4));
 expect(select(rows,21,79)).toBe(start);
 const next=select(rows,22,81);
 expect(next).toEqual(rows.slice(1,5));
 expect(select(rows,21,79)).toBe(next);
 expect(select(rows,19,79)).toEqual(start);
 // Shrinking, replacement, large jumps and empty ranges must not pin a peak.
 expect(select(rows,43,45)).toHaveLength(2);
 expect(select(rows,401,408)).toEqual([rows[20]!]);
 expect(select(rows,20,102)).toHaveLength(6);
 expect(select(rows.slice(),21,37)).toEqual([rows[1]!]);
 expect(select(rows,2000,2100)).toEqual([]);
});
test("buffered windows cover every normal row and only reuse contiguous old rows in the same layout",()=>{
 const rows=Array.from({length:278},(_,key)=>({key,top:Math.floor(key/3)*50+[0,18,31][key%3]!,height:[18,13,19][key%3]!}));
 for(const minimum of [0,3,19])for(const slack of [1,2,5]){
  const normal=createWindowRows<typeof rows[number]>(0,minimum);
  const select=createWindowRows<typeof rows[number]>(0,minimum,slack);
  let previous:typeof rows=[];
  for(let i=0;i<700;i++){
   const y=(i%230<115?i%230:230-i%230)*6+(i%151===41?3800:0);
   const a=normal(rows,y,y+249),b=select(rows,y,y+249);
   if(b.length<a.length||b.length>a.length+slack||a.some(row=>!b.includes(row))||
      b.some((row,j)=>!a.includes(row)&&!previous.includes(row)||row.key!==b[0]!.key+j))
     throw new Error('incorrect recycled window at '+i);
   previous=b;
  }
  expect(previous.length).toBeGreaterThan(0);
 }
});

test("an opt-in minimum can stay in place until the overscan actually needs another row",()=>{
 const rows=fixture();
 const select=createWindowRows<typeof rows[number]>(0,15,2,true);
 const first=select(rows,-20,160);
 for(const y of [0,12,23,77,100,139,132,63,31,1,139])expect(select(rows,y-20,y+160)).toBe(first);
 const moved=select(rows,120,300);
 expect(moved[0]).toBe(rows[1]);
 expect(moved.at(-1)).toBe(rows[15]);
 expect(select(rows,110,290)).toBe(moved);
 // Returning the padded top forces the hidden first row back into the range.
 expect(select(rows,20,200)[0]).toBe(rows[0]);
 // An unrelated layout starts from its own ordinary minimum.
 const next=rows.map(row=>({...row}));
 expect(select(next,200,242)[0]).toBe(next[9]);
});
test("floating minimum covers actual overscan at both ties, jumps, and direction changes",()=>{
 const rows=Array.from({length:171},(_,key)=>({key,top:Math.floor(key/3)*50+[0,18,31][key%3]!,height:[18,13,19][key%3]!}));
 for(const minimum of [0,3,10,18,35,300])for(const slack of [0,2]){
  const select=createWindowRows<typeof rows[number]>(0,minimum,slack,true);
  for(let i=0;i<900;i++){
   const top=(i%322<161?i%322:322-i%322)*18-95+(i%121===55?1598:0),bottom=top+75+(i*13)%201;
   const window=select(rows,top,bottom),required=rows.filter(r=>r.top+r.height>=top&&r.top<=bottom);
   if(window.length<Math.min(minimum,rows.length)||window.length>Math.max(required.length,minimum)+slack||
     required.some(row=>!window.includes(row))||window.some((row,n)=>row.key!==window[0]!.key+n))
     throw Error('missing row or unbounded window at '+i);
  }
 }
});

test('a row-dependent minimum can reserve body rows independently of shorter header rows',()=>{
 const rows=fixture(),calls:number[]=[];
 const choose=createWindowRows<typeof rows[number]>(0,(first:number)=>{
  calls.push(first);
  return 12+Math.max(0,5-first);
 },2,true);
 const top=choose(rows,-80,190);
 expect(top).toEqual(rows.slice(0,17));
 expect(choose(rows,0,211)).toBe(top);
 expect(choose(rows,20,215)).toBe(top);
 expect(calls).toEqual([0,0,0]);
 for(const y of [21,40,41,62,81,101,121,105,81,21,0]){
  const next=choose(rows,y,y+198);
  const visibleRows=visible(rows,y,y+198);
  expect(visibleRows.every(r=>next.includes(r))).toBe(true);
  expect(next.length).toBeLessThanOrEqual(19);
  expect(next.filter(r=>r.top>=100).length).toBeGreaterThanOrEqual(12);
 }
 const changed=rows.slice(0,4);
 expect(choose(changed,20,35)).toEqual(changed);
 expect(choose([],0,10)).toEqual([]);
});
