import {atlasLineBreaks} from '../src/progressive-pages.ts';
import {layoutText} from '../src/text-wrap.ts';
import {expect,test} from 'bun:test';
import {watchUiLines, measuredLines, tryAtlasLines, tryAtlasRun} from '../src/text-lines.ts';
import {breakUnits,breakUnitEnds,layoutUiText} from '../src/line-break.ts';

test('inline atlas rows validate UTF-16 boundaries, occupied lines and the optional host',()=>{
 const globals=globalThis as {pod?:unknown},previous=globals.pod;
 const args=['甲😀',18,22,14] as const;
 try{
  globals.pod={};
  expect(tryAtlasRun(...args)).toBeUndefined();
  globals.pod={measureAtlasRun:(...params:unknown[])=>{
   expect(params).toEqual(['甲😀',22,18,14]);return [0,0,1,10,3,12];
  }};
  expect(tryAtlasRun(...args)).toEqual([0,0,1,10,3,12]);
  for(const value of [[],{},null,[2,1,3,2],[3],[3,NaN],[3,-1],[0,2,3,2],[0,0,0,0,3,1],[3,1,3,1],[1,2],[1.5,2,3,1],[4,1]]){
   globals.pod={measureAtlasRun:()=>value};
   expect(tryAtlasRun(...args)).toBeUndefined();
  }
  globals.pod={measureAtlasRun:()=>{throw Error('optional provider');}};
  expect(tryAtlasRun(...args)).toBeUndefined();
 }finally{globals.pod=previous;}
});

test('line units preserve CJK punctuation, surrogate pairs and joined clusters',()=>{
 for(const [source,units] of [
  ['中文，测试。',['中','文，','测','试。']],
  ['（中）文',['（中）','文']],
  ['🙂中',['🙂','中']],
  ['e\u0301 中\ufe0f',['e\u0301',' ','中\ufe0f']],
  ['👩‍👩‍👧‍👦中',['👩‍👩‍👧‍👦','中']],
 ] as [string,string[]][])expect(breakUnits(source)).toEqual(units);
 expect(layoutUiText('👩‍👩‍👧‍👦abcdefgh',{width:2,measure:text=>Array.from(text).length})).toEqual(['👩‍👩‍👧‍👦','ab','cd','ef','gh']);
});

test('whole-paragraph boundaries agree with the cluster path across words, spaces and punctuation',()=>{
 const alphabet=Array.from('汉字かなABCz_09/. #%?!\t\u3000，。？！；、（）“”【】《》…—·｝《¡Æ·々ぁ\n');
 let seed=47;
 for(let n=0;n<480;n++){
  let text='';
  for(let i=0;i<16+n%73;i++){
   seed=(Math.imul(seed,1664525)+1013904223)>>>0;
   text+=alphabet[(seed>>>8)%alphabet.length]!;
  }
  // The space delimits two extra units. The supplementary character forces
  // the same paragraph through the full cluster iterator.
  expect(breakUnits(text)).toEqual(breakUnits(text+' 🙂').slice(0,-2));
 }
});

test("bounded UI text stops measuring after the requested lines", () => {
  const body = "甲乙丙丁".repeat(900);
  let measurements = 0;
  const measure = (text: string) => { measurements++; return Array.from(text).length; };
  expect(layoutUiText(body, { width: 4, measure, maxLines: 2 })).toEqual(["甲乙丙丁", "甲乙丙丁"]);
  expect(measurements).toBeLessThan(16);
});

test("an oversized word only measures its visible prefix before the first line", () => {
  const word = Array.from({ length: 1100 }, (_, index) => String.fromCodePoint(0xa000 + index)).join("");
  let longest = 0;
  const measure = (text: string) => { longest = Math.max(longest, text.length); return text.length; };
  expect(layoutUiText(`abc ${word}`, { width: 12, measure, maxLines: 2 })).toEqual(["abc", word.slice(0, 12)]);
  expect(longest).toBeLessThan(64);
  expect(layoutUiText(word, { width: 12, measure }).join("")).toBe(word);
});

test("bounded Han runs preserve all portable unit ends and restart offsets",()=>{
 for(const source of ["。，甲，，。乙。", "天地。".repeat(340), "天".repeat(1024), "天".repeat(1025), "野😀，草"]){
  for(const offset of [0,1,source.length-1]){
   let end=offset;
   const expected=breakUnits(source.slice(offset)).map(unit=>end+=unit.length);
   expect([...breakUnitEnds(source,offset,()=>true)].filter(at=>at!==undefined)).toEqual(expected);
  }
 }
});


test("bounded watch previews never measure hidden paragraphs or change CRLF and blank lines",()=>{
 const probes:string[]=[];
 const text='第一\r\n\r第三段\n'+'不会显示'.repeat(2000);
 const lines=watchUiLines(text,{width:4,maxLines:2,measure:value=>{probes.push(value);return value.length;}});
 expect(lines).toEqual(['第一','']);
 expect(probes).toHaveLength(1);expect(probes[0]).toBe('第一');
 expect(watchUiLines('one\r\ntwo\rthree\n',{width:20,measure:s=>s.length})).toEqual(['one','two','three','']);
});

test("watch wrapping keeps complete code points, punctuation, words and negative slice limits",()=>{
 const measure=(s:string)=>Array.from(s).length;
 expect(watchUiLines('😀😂，中\nAb cd\r\n',{width:2,measure})).toEqual(['😀','😂，','中','Ab','cd','']);
 expect(watchUiLines('前\r\n后\r', {width:2,measure,maxLines:-1})).toEqual(['前','后']);
 expect(watchUiLines('前\n后',{width:2,measure,maxLines:0})).toEqual(['前','后']);
 expect(measuredLines('甲乙\r\n丙丁\r\n戊',4,measure,2,1)).toEqual(['甲乙','丙丁…']);
});

test('portable wrapping stops after a bounded preview and preserves whitespace and joined clusters',()=>{
 let probes=0;
 const measure=(text:string)=>{probes++;return Array.from(text).length;};
 const source=' abc def\r\n第二行\n'+'未显示'.repeat(4000);
 expect(layoutText(source,{width:5,measure,maxLines:2})).toEqual([' abc',' def']);
 expect(probes).toBeLessThan(12);
 expect(layoutText('  a   b\r\n\r',{width:3,measure})).toEqual(['  a',' ','  b','','']);
 expect(layoutText('👨‍👧e\u0301中\uFE0F',{width:1,measure})).toEqual(['👨‍👧','e\u0301','中\uFE0F']);
 expect(layoutText('a\rb\nc',{width:5,measure,maxLines:-1})).toEqual(['a','b']);
 expect(layoutText('a\rb\nc',{width:5,measure,maxLines:0})).toEqual(['a','b','c']);
});
test('short labels use the selected font slot only when the host can lay them out',()=>{
 const globals=globalThis as {pod?:unknown},previous=globals.pod;
 const args=['甲乙丙',24,19,2,5] as const;
 try{
  globals.pod={};
  expect(tryAtlasLines(...args)).toBeUndefined();
  let calls=0;
  globals.pod={measureAtlasLines:(...params:unknown[])=>{
   calls++;expect(params).toEqual(['甲乙丙',19,24,2,5]);return ['甲','乙丙'];
  }};
  expect(tryAtlasLines(...args)).toEqual(['甲','乙丙']);
  expect(tryAtlasLines('a'.repeat(257),24,19,2)).toBeUndefined();
  expect(tryAtlasLines('甲',24,-1,2)).toBeUndefined();
  expect(tryAtlasLines('甲',24,1,Infinity)).toBeUndefined();
  expect(calls).toBe(1);
  for(const value of [null,[],['a','b','c'],[1],['abcde'],Array(2)]){
   globals.pod={measureAtlasLines:()=>value};
   expect(tryAtlasLines(...args)).toBeUndefined();
  }
  globals.pod={measureAtlasLines:()=>{throw Error('unsupported');}};
  expect(tryAtlasLines(...args)).toBeUndefined();
 }finally{if(previous===undefined)delete globals.pod;else globals.pod=previous;}
});

test('variable page widths require a complete strictly increasing atlas result',()=>{
 const globals=globalThis as {pod?:unknown},previous=globals.pod;
 const args=['甲乙丙\n丁',19,1.5,-0.25,[8,24,17],1] as const;
 try{
  globals.pod={};
  expect(atlasLineBreaks()).toBeUndefined();
  let calls=0;
  globals.pod={measureAtlasBreaks:(...params:unknown[])=>{
   calls++;expect(params).toEqual([...args]);return [1,4,5];
  }};
  const breaks=atlasLineBreaks()!;
  expect(breaks(...args)).toEqual([1,4,5]);
  expect(breaks('甲',0,1,0,[24],1)).toBeUndefined();
  expect(breaks('甲'.repeat(1025),0,1,0,[24],0)).toBeUndefined();
  expect(breaks('甲',0,Infinity,0,[24],0)).toBeUndefined();
  expect(calls).toBe(1);
  for(const value of [null,[],[5,5],[3,2,5],[0,5],[0.5,5],[3],['1',5],Array(2)]){
   globals.pod={measureAtlasBreaks:()=>value};
   expect(atlasLineBreaks()!(...args)).toBeUndefined();
  }
  globals.pod={measureAtlasBreaks:()=>[1,2]};
  expect(atlasLineBreaks()!('😀',1,1,0,[19],0)).toBeUndefined();
  globals.pod={measureAtlasBreaks:()=>{throw Error('unsupported');}};
  expect(atlasLineBreaks()!(...args)).toBeUndefined();
 }finally{if(previous===undefined)delete globals.pod;else globals.pod=previous;}
});
