import {traceServiceWork} from './service-trace.ts';
export type LogLevel='V'|'D'|'I'|'W'|'E';
/** Native header/Bearer/cookie rules, extended to JSON credentials and all URL queries. */
export function createLogRedactor(options:{sensitivePattern:string;headerPattern?:string}):(raw:string)=>string {
 const sensitive=options.sensitivePattern;
 const headers=new RegExp(`\\b(${options.headerPattern??'(?:set-)?cookie|authorization|proxy-authorization'})["']?\\s*([:=])\\s*[^\\r\\n]*`,'gi');
 return (raw:string):string => {
 return raw
  .replace(headers,'$1$2<redacted>')
  .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/\-=]+/gi,'$1<redacted>')
  .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?:<redacted>|[^\s<>"'])+/gi,url=>url.replace(/\/\/[^/@]+@/,'//<redacted>@').replace(/[?#].*$/,'?<redacted>'))
  .replace(/(\/(?:<redacted>|[^\s<>"'?])+)[?](?:<redacted>|[^\s<>"'])*/g,'$1?<redacted>')
  .replace(new RegExp(`\\b(${sensitive})["']?\\s*[:=]\\s*(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^;\\s,\\]\\)}]+)`,'gi'),'$1=<redacted>');
};
}
export interface FileLoggerOptions {
 redact:(raw:string)=>string;
 maxBytes:number;
 trim:(lines:string[])=>string;
 writeFailureMessage:string;
}
export interface LogFile {
 /** Opt in only for a byte-addressed file with an exclusive append owner. */
 readonly batchBytes?:number;
 read():Promise<string|null>;
 size():Promise<number>;
 replace(text:string):Promise<void>;
 append(text:string,offset:number):Promise<void>;
}
function timestamp(d:Date):string {
 const p=(n:number,width=2)=>String(n).padStart(width,'0');
 return `${p(d.getFullYear(),4)}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(),3)}`;
}
type LogBatch={lines:string[];units:number};
/** A single FIFO owns every read/write/trim. Logging never rejects into application code. */
export class FileLogger {
 private queue:Promise<unknown>=Promise.resolve();
 private pending?:LogBatch;
 constructor(private readonly file:LogFile,private readonly options:FileLoggerOptions,private readonly now=()=>new Date(),private readonly output:(level:LogLevel,line:string)=>void=()=>{}){}
 private serial<T>(work:()=>Promise<T>):Promise<T>{
  this.pending=undefined; // reads, init, clear and flush seal the preceding batch
  const next=this.queue.then(work);this.queue=next.catch(()=>{});return next;
 }
 /** `scanExisting=false` skips the one-time full-file redaction of logs written by older builds
  * (every new line is already redacted in write()). */
 init(legacyTimeline?:string,scanExisting=true):Promise<void>{
  const ready=this.serial(async()=>{const raw=scanExisting?await this.file.read():(legacyTimeline&&await this.file.size()>0?'present':null);if(raw){if(scanExisting){const safe=this.options.redact(raw);if(safe!==raw)await this.file.replace(safe);}}else if(legacyTimeline){await this.file.replace(this.options.redact(legacyTimeline));}});
  return ready;
 }
 log(tag:string,message:string){this.d(tag,message);}
 v(tag:string,message:string){this.write('V',tag,message);}
 d(tag:string,message:string){this.write('D',tag,message);}
 i(tag:string,message:string){this.write('I',tag,message);}
 w(tag:string,message:string,error?:unknown){this.write('W',tag,message,error);}
 e(tag:string,message:string,error?:unknown){this.write('E',tag,message,error);}
 private write(level:LogLevel,tag:string,message:string,error?:unknown){
  try {
   const stack=error==null?'':error instanceof Error?error.stack||String(error):String(error);
   const line=this.options.redact(`[${timestamp(this.now())}] [${level}] [${tag}] ${message}${stack?'\n'+stack:''}`);
   try{this.output(level,line);}catch{}
   const text=line+'\n',limit=this.file.batchBytes??0;
   // Three bytes per UTF-16 unit bounds UTF-8 including replacement of lone
   // surrogates. Never join across host chunks or delay a write with a timer.
   if(this.pending&&(this.pending.units+text.length)*3<=limit){
    this.pending.lines.push(text);this.pending.units+=text.length;return;
   }
   const batch:LogBatch={lines:[text],units:text.length};
   void this.serial(()=>this.appendBatch(batch));
   if(text.length*3<=limit)this.pending=batch;
  }catch{} // Formatting or console failures must not change application behavior.
 }
 private async appendBatch(batch:LogBatch){
  const lines=batch.lines;
  for(let i=0;i<lines.length;i++){
   let mergedAt:number|undefined;
   try{
    let size=await this.file.size();
    // A rotation may still be in progress when another burst arrives.
    if(size>this.options.maxBytes){
     const raw=await this.file.read()??'';
     const {splitTextLinesAsync}=await import('./text-layout.ts');
     const parts=await splitTextLinesAsync(raw,{traceLabel:'logging.rotate.lines'});if(parts.at(-1)==='')parts.pop();
     const text=traceServiceWork('logging.rotate.trim',()=>this.options.trim(parts),raw.length);
     await this.file.replace(text);size=await this.file.size();
    }
    if(this.pending===batch)this.pending=undefined;
    // Near the threshold re-check per line, preserving trim-before-append.
    if(i===0&&lines.length>1&&size+batch.units*3<=this.options.maxBytes){
     mergedAt=size;
     await this.file.append(lines.join(''),size);
     return;
    }
    await this.file.append(lines[i]!,size);
   }catch{
    if(this.pending===batch)this.pending=undefined;
    try{this.output('E',this.options.writeFailureMessage);}catch{}
    if(mergedAt===undefined)continue;
    // A failed acknowledgement may follow a successful or partial write.
    // Never replay a touched line. Resume untouched lines independently.
    const written=(await this.file.size().catch(()=>NaN))-mergedAt;
    if(!Number.isSafeInteger(written)||written<0)return;
    if(written>0){
     const {encodeUtf8}=await import('./byte-codecs.ts');
     let consumed=encodeUtf8(lines[0]!,'replacement').byteLength;
     while(consumed<written&&i+1<lines.length)consumed+=encodeUtf8(lines[++i]!,'replacement').byteLength;
    }
   }
  }
 }
 readLogs():Promise<string|null>{return this.serial(async()=>{const raw=await this.file.read();return raw?this.options.redact(raw):null;});}
 clearLogs():Promise<void>{return this.serial(async()=>{await this.file.replace('');});}
 flush():Promise<void>{return this.serial(async()=>{});}
}

export {BoundedLineBuffer,type LineBufferOptions} from "./log-buffer.ts";
