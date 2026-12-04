/** Exact String.split(/\r\n|\n|\r/) semantics without a RegExp execution at
 * every code unit in QuickJS. One step scans at most chunkUnits UTF-16 units.
 * A very long individual line still needs one final join/allocation. */
export function* splitTextLineSteps(source:string,chunkUnits=16384):Generator<void,string[]> {
 if(!Number.isSafeInteger(chunkUnits)||chunkUnits<1||chunkUnits>65536)throw new RangeError('invalid line split chunk size');
 const lines:string[]=[],pending:string[]=[];let skipLF=false;
 for(let at=0;at<source.length;at+=chunkUnits){
  let part=source.slice(at,at+chunkUnits);const endedCR=part.endsWith('\r');
  if(skipLF&&part.startsWith('\n'))part=part.slice(1);
  skipLF=endedCR;
  if(part.includes('\r'))part=part.split('\r\n').join('\n').split('\r').join('\n');
  const pieces=part.split('\n');
  if(pieces.length===1){if(pieces[0])pending.push(pieces[0]);}
  else {
   pending.push(pieces[0]);lines.push(pending.join(''));pending.length=0;
   for(let i=1;i<pieces.length-1;i++)lines.push(pieces[i]!);
   if(pieces.at(-1))pending.push(pieces.at(-1)!);
  }
  yield;
 }
 lines.push(pending.join(''));return lines;
}

export interface TextSourceWindow {
 start:number;
 end:number;
 character:number;
 characterEnd:number;
}

const continuation=/^[\p{M}\u200d\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]$/u;
const regional=(code:number)=>code>=0x1f1e6&&code<=0x1f1ff;
const sentenceEnd=/[\s。！？.!?]/u;

/** Index raw UTF-16 windows and their newline-normalized positions without
 * constructing substrings of the entire source. Each yield bounds the scan
 * even if a cluster continues across a nominal window boundary. */
export function* textSourceWindows(source:string,units:number):Generator<TextSourceWindow|undefined>{
 if(!Number.isSafeInteger(units)||units<128)throw RangeError('Invalid text window size');
 let start=0,character=0;
 while(start<source.length){
  let end=Math.min(start+units,source.length);
  if(end<source.length){
   for(let i=end;i>Math.max(start,end-48);i--){
    if(sentenceEnd.test(source[i-1]!)){end=i;break;}
   }
   for(let checks=0;end<source.length;checks++){
    if(checks&&checks%64===0)yield undefined;
    const previous=source.charCodeAt(end-1),next=source.codePointAt(end)!;
    if(previous===13&&next===10||next>=0xdc00&&next<=0xdfff){end++;continue;}
    const before=previous>=0xdc00&&previous<=0xdfff?source.codePointAt(end-2)!:previous;
    if(before!==0x200d&&!continuation.test(String.fromCodePoint(next))&&!(regional(before)&&regional(next)))break;
    end+=next>0xffff?2:1;
   }
  }
  let normalized=end-start;
  for(let at=start;at<end;at+=units){
   const stop=Math.min(at+units,end);
   // Include one look-ahead code unit so CRLF also counts across scan slices.
   const text=source.slice(at,Math.min(stop+1,end));
   for(let cr=text.indexOf('\r\n');cr>=0;cr=text.indexOf('\r\n',cr+2))normalized--;
   if(stop<end)yield undefined;
  }
  yield {start,end,character,characterEnd:character+normalized};
  start=end;character+=normalized;
 }
}
