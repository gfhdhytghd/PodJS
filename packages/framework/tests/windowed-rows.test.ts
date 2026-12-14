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
