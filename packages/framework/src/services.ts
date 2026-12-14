import {materializeSqlPrograms} from './sql-program';
import type {VideoBenchmarkAction} from './benchmark.ts';
import { base64ToBytes, bytesToBase64 as portableBytesToBase64 } from "../../../vendor/pocketjs/framework/src/bytes.ts";
import { __onHostEvent, hasCapability } from "./watch.ts";
import type { PodCapabilityId } from "./targets.ts";
import { platformMethods } from "./platform-contract.ts";
import {serviceDiagnosticSite,serviceDiagnosticComplete,traceServiceCallback} from './service-trace.ts';

/** Native byte conversion avoids per-character guest work for file/stream payloads.
 * Older hosts retain the portable codec, including an empty result. */
export function bytesToBase64(bytes:Uint8Array):string {
  const native=(globalThis as {pod?:{encodeBase64?:(value:Uint8Array)=>string|null|undefined}}).pod?.encodeBase64;
  const encoded=native?.(bytes);
  return typeof encoded==='string'?encoded:portableBytesToBase64(bytes);
}

type NativeTextureHost = {
  uploadTextureFile?:(path:string,width:number,height:number,psm:number)=>number;
  textureAllocationBytes?:(handle:number)=>number|undefined;
};
function nativeTextureHost():NativeTextureHost|undefined {
  return (globalThis as {pod?:NativeTextureHost}).pod;
}
/** Whether this host can consume a bounded decoder/raster RGBA file without
 * sending its pixels through JSON/Base64 and the JS heap. */
export function hasTextureFileUpload():boolean {
  return typeof nativeTextureHost()?.uploadTextureFile === "function";
}
/** Consume one host-generated RGBA file and return its native texture handle.
 * `null` means the optional fast path is unavailable; negative means rejected.
 * A supporting host owns cleanup as soon as this function is called. */
export function uploadTextureFile(path:string,width:number,height:number,psm:number):number|null {
  const upload=nativeTextureHost()?.uploadTextureFile;
  if(typeof upload!=="function")return null;
  const handle=upload(path,width,height,psm);
  return typeof handle==="number"&&Number.isInteger(handle)?handle:-1;
}

/** Live host pixel backing, excluding decoder bitmaps and temporary uploads. */
export function textureAllocationBytes(handle:number):number|undefined {
  const bytes=nativeTextureHost()?.textureAllocationBytes?.(handle);
  return typeof bytes==="number"&&Number.isSafeInteger(bytes)&&bytes>0?bytes:undefined;
}

export type SqlValue = string | number | null;
export interface SqlStatement { sql: string; params?: readonly SqlValue[] }
export class HostServiceError extends Error {
  readonly nativeTransportFailure?:true;
  constructor(readonly code: string, message: string, readonly mirrorIndex?:0|1, nativeTransportFailure?:true) {
    super(message);
    this.name = "HostServiceError";
    if(nativeTransportFailure===true)this.nativeTransportFailure=true;
  }
}
export interface HostOperation<T> { result: Promise<T>; cancel(reason?: string): void }
const pending = new Map<number, { method:string;diagnosticSite:number;resolve(value: unknown): void; reject(error: Error): void; status?:(value:unknown)=>void }>();
let nextId = 1;
/** Live promise/callback table, including the stats request if called by a guest. */
export const serviceResourceCounts=()=>({pending:pending.size});
const methods: Record<string, PodCapabilityId> = {
  ...platformMethods,
  "acoustic.gzip":"debug.acoustic", "acoustic.gunzip":"debug.acoustic",
  "acoustic.requestPermission":"debug.acoustic", "acoustic.pcm.open":"debug.acoustic", "acoustic.pcm.read":"debug.acoustic", "acoustic.pcm.write":"debug.acoustic", "acoustic.pcm.drain":"debug.acoustic", "acoustic.pcm.stop":"debug.acoustic",
  "acoustic.wifi.connect":"debug.acoustic", "acoustic.wifi.request":"debug.acoustic", "acoustic.wifi.close":"debug.acoustic",
  "app.finishTask": "host.lifecycle",
  "settings.openWifi": "host.lifecycle",
  "takeover.status": "host.takeover",
  "takeover.openSupport": "host.lifecycle",
  "debug.external.subscribe":"host.lifecycle", "debug.external.unsubscribe":"host.lifecycle", "debug.external.reply":"host.lifecycle",
  "app.buildInfo": "host.lifecycle",
  "shell.diagnostics": "host.lifecycle",
  "splash.hold": "host.lifecycle", "splash.release": "host.lifecycle",
  "cloud.enqueue":"host.lifecycle", "cloud.localTransfer":"host.lifecycle", "cloud.workState":"host.lifecycle",
  // cloud.acquire accepts localTransferOwner:true only for this host's sole active
  // cloud.localTransfer pause; the process-independent writer lock still applies.
  "cloud.schedule":"host.lifecycle", "cloud.cancel":"host.lifecycle", "cloud.acquire":"host.lifecycle", "cloud.release":"host.lifecycle",
  "sql.notify":"data.sqlite", "file.publishBytes":"data.fs", "file.publishUtf8":"data.fs", "file.syncDirectory":"data.fs", "file.copyRanges":"data.fs",
  "file.resumable.stage":"data.files.resumable", "file.resumable.status":"data.files.resumable", "file.resumable.missing":"data.files.resumable", "file.resumable.finalize":"data.files.resumable", "file.resumable.release":"data.files.resumable",
  "secure.keys":"data.secure",
  "secure.acquire":"data.secure", "secure.release":"data.secure",
  "debug.memoryStats": "host.lifecycle",
  "debug.performance.start": "host.lifecycle", "debug.performance.read": "host.lifecycle", "debug.performance.stop": "host.lifecycle",
  "app.activityState.read": "host.lifecycle", "app.activityState.write": "host.lifecycle",
  "rfcomm.requestPermission": "net.rfcomm", "rfcomm.status": "net.rfcomm", "rfcomm.listen": "net.rfcomm", "rfcomm.accept": "net.rfcomm", "rfcomm.close": "net.rfcomm",
  "tcp.listen":"net.tcp", "tcp.accept":"net.tcp", "tcp.close":"net.tcp", "tcp.addresses":"net.tcp",
  "discovery.networkSnapshot": "net.discovery", "discovery.networkSubscribe": "net.discovery", "discovery.networkUnsubscribe": "net.discovery",
  "provision.start": "net.ble.provision", "provision.receive": "net.ble.provision", "provision.check": "net.ble.provision", "provision.sessionRequest": "net.ble.provision", "provision.respond": "net.ble.provision", "provision.close": "net.ble.provision", "provision.requestPermission": "net.ble.provision",
  "discovery.mdns": "net.discovery", "discovery.status": "net.discovery", "discovery.requestPermission": "net.discovery", "discovery.bleReadCharacteristic": "net.discovery",
  "websocket.connect": "net.websocket", "websocket.readText": "net.websocket", "websocket.writeText": "net.websocket", "websocket.close": "net.websocket",
  "stream.framedRuntime":"net.stream","stream.framedOpen":"net.stream","stream.framedNext":"net.stream","stream.framedRegister":"net.stream",
  "stream.framedEnable":"net.stream","stream.framedBind":"net.stream","stream.framedApplied":"net.stream",
  "stream.framedControl":"net.stream","stream.framedAck":"net.stream","stream.framedData":"net.stream",
  "stream.framedSend":"net.stream","stream.framedSendRejected":"net.stream",
  "stream.framedRevoke":"net.stream",
  "stream.framedState":"net.stream","stream.framedRetire":"net.stream",
  "stream.claim": "net.stream", "stream.spool": "net.stream", "stream.read": "net.stream", "stream.write": "net.stream", "stream.close": "net.stream", "stream.prepareFile":"net.stream", "stream.dropFile":"net.stream", "stream.readFile":"net.stream", "stream.writeFile":"net.stream",
  "runtime.delay": "runtime.timer", "runtime.afterPaint":"runtime.timer",
  "display.state": "display.power", "display.keepAwake": "display.power",
  "audio.silenceState": "media.audio", "audio.silenceEnabled": "media.audio", "audio.silenceLease": "media.audio",
  "ui.toast": "system.toast",
  "http.download": "net.download",
  "browser.challengeCookies": "system.browser.challenge", "browser.acquireChallengeCookies": "system.browser.challenge",
  "browser.open": "system.browser",
  "browser.openInApp": "system.browser.inApp",
  "browser.updateTheme": "system.browser.inApp.theme",
  "browser.clearSiteData": "system.browser.siteData",
  "browser.availability": "system.browser.availability",
  "audio.start": "media.audio", "audio.pause": "media.audio", "audio.resume": "media.audio", "audio.setSpeed": "media.audio", "audio.stop": "media.audio", "audio.state": "media.audio",
  "audio.volumeState": "media.audio", "audio.setVolumeIndex": "media.audio",
  "tts.spectrum": "media.tts.spectrum",
  "tts.init": "media.tts", "tts.speak": "media.tts", "tts.stop": "media.tts", "tts.state": "media.tts",
  "video.cache.local.present":"media.video","video.cache.local.hide":"media.video","video.cache.local.configure":"media.video","video.cache.local.prepare":"media.video","video.cache.local.list":"media.video","video.cache.local.lookup":"media.video","video.cache.local.watched":"media.video","video.cache.local.cancel":"media.video","video.cache.local.clear":"media.video","video.cache.stopTraffic":"media.video",
  "video.cache.prepare":"media.video", "video.cache.inspect":"media.video", "video.cache.remove":"media.video", "video.cache.register":"media.video", "video.cache.stage":"media.video", "video.cache.commit":"media.video", "video.cache.discard":"media.video", "video.cache.window":"media.video", "video.cache.stats":"media.video", "video.cache.clear":"media.video",
  "video.prepare": "media.video", "video.play": "media.video", "video.retire": "media.video", "video.pause": "media.video", "video.seek": "media.video", "video.stop": "media.video", "video.setBounds": "media.video", "video.state": "media.video",
  "video.frame.clear":"media.video", "video.frame.capture":"media.video", "video.frame.restore":"media.video", "video.captureBackdrop": "media.video", "video.setTransform": "media.video", "video.setVolume": "media.video", "video.setLoop": "media.video", "video.setSpeed": "media.video",
  "video.session.captureFrame":"media.video.sessions", "video.session.capabilities": "media.video.sessions", "video.session.prepare": "media.video.sessions", "video.session.play": "media.video.sessions", "video.session.retire": "media.video.sessions", "video.session.pause": "media.video.sessions", "video.session.seek": "media.video.sessions", "video.session.stop": "media.video.sessions", "video.session.release": "media.video.sessions", "video.session.setBounds": "media.video.sessions", "video.session.setTransform": "media.video.sessions", "video.session.setVolume": "media.video.sessions", "video.session.setLoop": "media.video.sessions", "video.session.setSpeed": "media.video.sessions", "video.session.state": "media.video.sessions", "video.session.promote": "media.video.sessions", "video.session.transition": "media.video.sessions",
  "image.surface.open":"data.images", "image.surface.update":"data.images", "image.surface.state":"data.images", "image.surface.close":"data.images",
  "video.surface.open":"media.video", "video.surface.update":"media.video", "video.surface.state":"media.video", "video.surface.close":"media.video",
  "share.environment": "system.share", "share.text": "system.share",
  "image.decode": "data.images", "image.decodeRegion": "data.images", "image.release": "data.images", "browser.authorize": "system.browser.auth", "browser.authorizeWithStatus": "system.browser.auth.status",
  "sql.query": "data.sqlite", "sql.gzipJson": "data.sqlite", "sql.execute": "data.sqlite", "sql.transaction": "data.sqlite", "sql.transactionGuarded":"data.sqlite","sql.transactionFull":"data.sqlite",
  "input.text": "input.text", "input.text.pending": "input.text.state", "input.text.dismiss": "input.text.state", "secure.get": "data.secure", "secure.set": "data.secure", "secure.delete": "data.secure", "secure.update": "data.secure", "secure.compareAndSet": "data.secure",
  "input.inline.open": "input.text", "input.inline.close": "input.text", "input.inline.set": "input.text",
  "text.layout": "text.layout", "text.layoutBatch": "text.layout", "text.measure": "text.layout", "text.raster": "text.raster", "text.environment": "text.environment",
  "input.time": "input.time",
  "location.current": "device.location",
  "battery.percent": "device.battery",
  "device.info": "device.info",
  "crypto.v2.signingKey": "crypto.basic", "crypto.v2.sign": "crypto.basic", "crypto.v2.verify": "crypto.basic",
  "crypto.v2.encrypt": "crypto.basic", "crypto.v2.decrypt": "crypto.basic", "crypto.v2.gunzip": "crypto.basic",
  "crypto.verifyP256": "crypto.basic", "crypto.ecdhPublicKey": "crypto.basic", "crypto.ecdhUnwrap": "crypto.basic", "crypto.ecdhPossessionProof": "crypto.basic", "crypto.hkdfSha256": "crypto.basic",
  "crypto.gunzipSealedParts": "crypto.basic", "crypto.closeSealedGzip": "crypto.basic", "crypto.openSealedParts": "crypto.basic", "crypto.largeAesGcmEncrypt": "crypto.basic", "crypto.largeAesGcmDecrypt": "crypto.basic", "crypto.gzip": "crypto.basic", "crypto.gunzip": "crypto.basic",
  "crypto.rsaOaepSha256": "crypto.basic", "crypto.random": "crypto.basic", "crypto.hash": "crypto.basic", "crypto.hmacSha256": "crypto.basic", "crypto.aesGcmEncrypt": "crypto.basic", "crypto.aesGcmDecrypt": "crypto.basic", "crypto.encrypt": "crypto.basic", "crypto.decrypt": "crypto.basic",
  "uri.parse": "data.uri", "file.htmlText": "data.files.chunks", "file.gzip": "data.files.chunks", "file.gzipBytes": "data.files.chunks", "file.gunzip": "data.files.chunks", "file.projectJson": "data.files.chunks", "file.openText": "data.files.chunks", "file.readTextChunk": "data.files.chunks", "file.closeText": "data.files.chunks", "file.createTemp": "data.files.chunks", "file.scratch": "data.files.chunks", "file.hash": "data.files.chunks", "file.commit": "data.files.chunks", "file.compose": "data.files.chunks", "file.read": "data.files.chunks", "log.append": "data.files.chunks", "file.write": "data.files.chunks", "file.list": "data.files.chunks", "file.touch": "data.files.chunks", "file.stat": "data.files.chunks", "file.delete": "data.files.chunks",
};
/** User-initiated Android settings navigation. Requires host.lifecycle. */
export const systemSettings = Object.freeze({
  openWifi: ():Promise<void> => hostOperation<void>("settings.openWifi",{}).result,
});
export interface ActivityState { saved:Record<string,unknown>; retained:Record<string,unknown> }
/** Android Activity lifecycle operations. Saved state follows the system Bundle;
 * retained state survives configuration recreation only. Neither is app KV. */
export const application = Object.freeze({
  buildInfo: ():Promise<{debugBuild:boolean;buildIdentity?:string}> => hostOperation<{debugBuild:boolean;buildIdentity?:string}>("app.buildInfo",{}).result,
  finishTask: (): Promise<void> => hostOperation<void>("app.finishTask", {}).result,
  activityState: Object.freeze({
    read: ():Promise<ActivityState> => hostOperation<ActivityState>("app.activityState.read",{}).result,
    write: (state:ActivityState):Promise<void> => hostOperation<void>("app.activityState.write",{saved:state.saved,retained:state.retained}).result,
  }),
});
function emit(value: unknown): void {
  const host = (globalThis as unknown as { pod?: { emit(line: string): void } }).pod;
  if (!host) throw new HostServiceError("unavailable", "PodJS host is unavailable");
  host.emit(JSON.stringify(value));
}
type ByteHost={byteBridgeVersion?:()=>number;putBytes?:(v:Uint8Array)=>number;takeBytes?:(id:number)=>Uint8Array|null;dropBytes?:(id:number)=>void};
const byteHost=()=> (globalThis as {pod?:ByteHost}).pod;
export function hasByteBridge():boolean {const p=byteHost();return typeof p?.byteBridgeVersion==='function'&&p.byteBridgeVersion()===1&&typeof p.putBytes==='function'&&typeof p.takeBytes==='function'&&typeof p.dropBytes==='function';}
function requireByteChunk(bytes:Uint8Array):void {if(!(bytes instanceof Uint8Array)||bytes.byteLength>65536)throw new HostServiceError('invalid_argument','Invalid byte attachment');}
function requireByteRead(maxBytes:number):void {if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>65536)throw new HostServiceError('invalid_argument','Invalid byte read size');}
/** Owned snapshot at call time. No guest pointer survives the synchronous put.
 * Only unsupported hosts use legacy wrappers; failed mutations are never replayed. */
export function byteHostOperation<T>(method:string,args:Record<string,unknown>,bytes?:Uint8Array):HostOperation<T> {
 const p=byteHost();
 if(!hasByteBridge())return {result:Promise.reject(new HostServiceError('unsupported','Byte bridge unavailable')),cancel(){}};
 let handle=0;
 if(bytes!==undefined){
  requireByteChunk(bytes);
  handle=p!.putBytes!(bytes);if(!handle)throw new HostServiceError('busy','Byte bridge full');
 }
 try {
  const op=hostOperation<T>(method+'.bytes',{...args,...(handle?{byteHandle:handle}:{})});
  return {result:op.result.finally(()=>{if(handle)p!.dropBytes!(handle);}),cancel:reason=>op.cancel(reason)};
 } catch(error) {
  if(handle)p!.dropBytes!(handle);
  throw error;
 }
}
for(const method of ['stream.read','stream.write','stream.framedData','file.read','file.write','file.resumable.stage','file.publishBytes'])methods[method+'.bytes']=methods[method]!;
__onHostEvent(event => {
  // Consume even late/cancelled completions so they cannot retain native slots.
  if(typeof event.byteHandle==='number'){
   let bytes:Uint8Array|null|undefined;
   try{bytes=byteHost()?.takeBytes?.(event.byteHandle);}catch{/* The native take releases ownership even if array creation fails. */}
   if(bytes instanceof Uint8Array && event.value && typeof event.value==='object')(event.value as Record<string,unknown>).bytes=bytes;
   else {event.ok=false;event.code='invalid_bytes';event.message='Missing byte attachment';}
  }
  if (typeof event.id !== "number") return;
  if (event.t === "browser.auth.status" || event.t === "service.progress") {
    const request = pending.get(event.id);
    try { if(request?.status)traceServiceCallback(request.method,'status',()=>request.status!(event.value)); } catch { /* Observers cannot break service settlement. */ }
    return;
  }
  if (event.t !== "service.result") return;
  const request = pending.get(event.id);
  if (!request) return;
  if(event.ok===true&&(request.method==='stream.read.bytes'||request.method==='file.read.bytes')&&!(event.value&&typeof event.value==='object'&&(event.value as Record<string,unknown>).bytes instanceof Uint8Array)){
    event.ok=false;event.code='invalid_bytes';event.message='Missing byte attachment';
  }
  if (event.ok === true) traceServiceCallback(request.method,'resolve',()=>request.resolve(event.value));
  else traceServiceCallback(request.method,'reject',()=>request.reject(new HostServiceError(String(event.code ?? "host_error"), String(event.message ?? "Host operation failed"),
    event.code==='resolution_limit'&&(event.mirrorIndex===0||event.mirrorIndex===1)?event.mirrorIndex:undefined,
    event.nativeTransportFailure===true?true:undefined)));
  pending.delete(event.id);
  serviceDiagnosticComplete(request.method,request.diagnosticSite,event.ok===true);
});
/** Cancellation stops delivery; a mutation already committed by the host is not undone. */
export function hostOperation<T>(method: string, args: Record<string, unknown>, progress?:(value:unknown)=>void): HostOperation<T> {
  return serviceOperation(method, args, progress);
}
function serviceOperation<T>(method: string, args: Record<string, unknown>, status?:(value:unknown)=>void): HostOperation<T> {
  const id = nextId++;
  const diagnosticSite=serviceDiagnosticSite(method,args);
  if(method.startsWith("sql.")&&diagnosticSite>0)args={...args,diagnosticSite};
  const result = new Promise<T>((resolve, reject) => {
    const capability = methods[method];
    if (!capability || !hasCapability(capability)) { reject(new HostServiceError("unsupported", `Unsupported host service: ${method}`)); return; }
    // Reserve one cleanup slot beyond every ordinary operation's admission limit.
    if (pending.size >= (method==='provision.close'?73:/^video\.(?!(?:cache|frame|surface)\.)/.test(method) ? 72 : 64)) { reject(new HostServiceError("busy", "Too many pending host operations")); return; }
    pending.set(id, { diagnosticSite,method:Object.prototype.hasOwnProperty.call(methods,method)?method:'other',resolve: value => resolve(value as T), reject, status });
    try { emit({ t: "service.request", version: 1, id, method, args }); }
    catch (error) { pending.delete(id); reject(error); }
  });
  return { result, cancel(reason?:string) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    try { request.status?.({type:"cancelled"}); } catch { /* Cancellation must still settle. */ }
    request.reject(new HostServiceError("cancelled", "Operation cancelled"));
    emit({ t: "service.cancel", version: 1, id, reason:typeof reason==='string'&&/^(user_declined|user_back|background|timeout|error)$/.test(reason)?reason:'error' });
  } };
}
export interface DisplayPowerState {interactive:boolean;resumed:boolean;applied:boolean;windowKeepScreenOn:boolean;owners:string[]}
export const displayPower={
  state:()=>hostOperation<DisplayPowerState>("display.state",{}).result,
  keepAwake:(owner:string,active:boolean)=>hostOperation<DisplayPowerState>("display.keepAwake",{owner,active}).result,
  onChange:(listener:(state:DisplayPowerState)=>void)=>__onHostEvent(event=>{if(hasCapability("display.power")&&event.t==='display.state'&&event.value&&typeof event.value==='object')listener(event.value as DisplayPowerState);}),
};
export interface SilenceState {enabled:boolean;playing:boolean;owners:string[]}
export const silencePlayback={
  state:()=>hostOperation<SilenceState>("audio.silenceState",{}).result,
  setEnabled:(enabled:boolean)=>hostOperation<SilenceState>("audio.silenceEnabled",{enabled}).result,
  lease:(owner:string,active:boolean)=>hostOperation<SilenceState>("audio.silenceLease",{owner,active}).result,
};

const sqlBusyBackoff = [50, 150, 300] as const;

async function retrySqlBusy<T>(operation: () => Promise<T>, isBusy: (error: HostServiceError) => boolean): Promise<T> {
  for (const backoff of sqlBusyBackoff) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof HostServiceError) || !isBusy(error)) throw error;
      if (hasCapability("runtime.timer")) await delay(backoff).result;
      else await new Promise<void>(resolve => setTimeout(resolve, backoff));
    }
  }
  return operation();
}

function sqlTransaction<T>(method: "sql.transaction" | "sql.transactionGuarded" | "sql.transactionFull",
                           args: Record<string, unknown>): Promise<T> {
  // Only the host can confirm that a write transaction never began.
  return retrySqlBusy(() => hostOperation<T>(method, { ...args, mode: "immediate" }).result,
    error => error.code === "sql_begin_busy");
}

/** traceLabel is a code-authored diagnostic call-site name, never user input.
 * Hosts may ignore it; default operation/result semantics are unchanged. */
export const sqlite = {
  /** Code-authored SELECT/fields. Re-encodes on the SQL worker; returns no text. */
  gzipJson(args:{sql:string;params?:readonly SqlValue[];keyColumn:string;expectedHashColumn?:string;fields:readonly {name:string;column:string;omitNull?:boolean;filePrefix?:string;filePattern?:string;directory?:string}[];maxRows?:number;maxInputBytes?:number;chunkSize?:number}) {
    if(args.fields.some(f=>f.filePrefix)&&!hasCapability('data.files.chunks'))throw new Error('Missing capability: data.files.chunks');
    return hostOperation<{key:string;oversized?:boolean;sha256:string;size:number;chunkSize:number;chunkHashes:string[]}[]>('sql.gzipJson',{...args,format:'android-json-gzip-v1'}).result;
  },
  query(sql: string, params: readonly SqlValue[] = [], traceLabel?:string): Promise<Record<string, unknown>[]> {
    const read = () => hostOperation<Record<string, unknown>[]>("sql.query", { sql, params, ...(traceLabel?{traceLabel}:{}) }).result;
    // query() can also carry mutating SQL (e.g. INSERT … RETURNING).
    if (!/^\s*SELECT\b/i.test(sql)) return read();
    return retrySqlBusy(read, error => error.code === "SQLITE_BUSY" ||
      (error.code === "host_error" && /\b(?:database is locked|SQLITE_BUSY(?:_[A-Z]+)?)\b/i.test(error.message)));
  },
  async execute(sql: string, params: readonly SqlValue[] = [], traceLabel?:string): Promise<void> {
    await hostOperation("sql.execute", { sql, params, ...(traceLabel?{traceLabel}:{}) }).result;
  },
  /** Committed changes() receipt for one transactional statement. */
  async executeChanges(sql:string,params:readonly SqlValue[]=[],traceLabel?:string):Promise<number> {
    const counts=await sqlTransaction<number[]>("sql.transaction",{statements:[{sql,params}],reportChanges:true,...(traceLabel?{traceLabel}:{})});
    if(counts.length!==1||!Number.isSafeInteger(counts[0])||counts[0]!<0)throw Error('Invalid SQL change receipt');
    return counts[0]!;
  },
  async transaction(statements: readonly SqlStatement[]): Promise<void> {
    await sqlTransaction("sql.transaction", { statements:statements.some(s=>(s as any).program)?await materializeSqlPrograms(statements):statements });
  },
  /** SQLite changes() after each statement, returned only after commit. */
  async transactionChangesGuarded(channel:string,epoch:number,statements:readonly SqlStatement[]):Promise<number[]> {
    return sqlTransaction<number[]>("sql.transactionGuarded",{channel,epoch,reportChanges:true,
      statements:statements.some(s=>(s as any).program)?await materializeSqlPrograms(statements):statements});
  },
  async transactionChangesFull(statements:readonly SqlStatement[]):Promise<number[]> {
    return sqlTransaction<number[]>("sql.transactionFull",{reportChanges:true,
      statements:statements.some(s=>(s as any).program)?await materializeSqlPrograms(statements):statements});
  },
  transactionChanges(statements: readonly SqlStatement[]): Promise<number[]> {
    if(!statements.some(s=>(s as any).program))return sqlTransaction<number[]>("sql.transaction", {statements,reportChanges:true});
    return materializeSqlPrograms(statements).then(values=>sqlTransaction<number[]>("sql.transaction", { statements:values, reportChanges: true }));
  },
};
export const textInput = {
  /** Stable owner key opts a non-secret draft into configuration-only recovery. */
  pending(restorationKey:string):HostOperation<boolean> {
    if(typeof restorationKey!=="string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(restorationKey)) throw new HostServiceError("invalid_argument","Invalid input restoration key");
    return hostOperation("input.text.pending",{restorationKey});
  },
  dismiss(restorationKey:string):HostOperation<void> {
    if(typeof restorationKey!=="string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(restorationKey)) throw new HostServiceError("invalid_argument","Invalid input restoration key");
    return hostOperation("input.text.dismiss",{restorationKey});
  },
  prompt(title: string, value = "", options?:{restorationKey:string}): HostOperation<string | null> {
    if(options && (typeof options.restorationKey!=="string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(options.restorationKey) || Object.keys(options).some(k=>k!=="restorationKey"))) throw new HostServiceError("invalid_argument","Invalid input restoration key");
    if(options && !hasCapability("input.text.state")) return {result:Promise.reject(new HostServiceError("unsupported","input.text.state is unavailable")),cancel:()=>{}};
    return hostOperation("input.text", { title, value,...options });
  },
  async openInline(value:string,bounds:{x:number;y:number;width:number;height:number},onChange:(value:string)=>void,onSubmit?:()=>void,options:{hint?:string;fontSizeSp?:number;fontAsset?:string;fontWeight?:number;includeFontPadding?:boolean;inputType?:"text"|"uri";multiline?:boolean;keepExisting?:boolean;selectionStart?:number;textAlign?:"start"|"center"|"end";horizontalPaddingDp?:number;verticalPaddingDp?:number;autoFocus?:boolean;document?:{id:string;role:"title"|"body";viewportHeight:number;viewportOverhangDp?:number;roundSafe?:boolean;swipeBack?:boolean;metadata?:string;unfocusedCaretColor?:string;entryToast?:string;focusFromTitleToast?:string;focusOnOpenWithoutKeyboard?:boolean}}={}):Promise<{close():Promise<void>;setValue(value:string):Promise<void>}> {
    let session:number|undefined,closed=false,lastValue=value;
    const early:Record<string,unknown>[]=[];
    const deliver=(event:Record<string,unknown>)=>{
      if(closed||event.session!==session)return;
      if(event.t==="input.inline.change"&&typeof event.value==="string"){lastValue=event.value;onChange(event.value);}
      if(event.t==="input.inline.submit"){
        // The submit event owns the field's final value, including an early
        // IME/physical-key submit before a separate change was delivered.
        if(typeof event.value==="string"&&event.value!==lastValue){lastValue=event.value;onChange(event.value);}
        onSubmit?.();
      }
    };
    const unsubscribe=__onHostEvent(event=>{
      if(session===undefined){if(early.length<32&&event.t?.toString().startsWith("input.inline."))early.push(event);return;}
      deliver(event);
    });
    try{session=await hostOperation<number>("input.inline.open",{...bounds,value,hint:options.hint??"搜索",fontSizeSp:options.fontSizeSp??17,...(options.fontAsset===undefined?{}:{fontAsset:options.fontAsset}),...(options.fontWeight===undefined?{}:{fontWeight:Math.max(100,Math.min(900,Math.trunc(options.fontWeight)))}),...(options.includeFontPadding===undefined?{}:{includeFontPadding:options.includeFontPadding}),inputType:options.inputType??"text",multiline:options.multiline??false,keepExisting:options.keepExisting??false,...(options.selectionStart===undefined?{}:{selectionStart:Math.max(0,Math.min(value.length,Math.trunc(options.selectionStart)))}),...(options.textAlign===undefined?{}:{textAlign:options.textAlign}),...(options.horizontalPaddingDp===undefined?{}:{horizontalPaddingDp:Math.max(0,Math.min(64,options.horizontalPaddingDp))}),...(options.verticalPaddingDp===undefined?{}:{verticalPaddingDp:Math.max(0,Math.min(64,options.verticalPaddingDp))}),...(options.autoFocus===undefined?{}:{autoFocus:options.autoFocus}),...(options.document===undefined?{}:{document:options.document})}).result;}
    catch(error){closed=true;unsubscribe();throw error;}
    for(const event of early)deliver(event);
    return {async setValue(value:string){
      if(closed)return;
      await hostOperation<void>("input.inline.set",{session,value}).result;lastValue=value;
    },async close(){
      if(closed)return;
      closed=true;unsubscribe();
      await hostOperation<void>("input.inline.close",{session}).result;
    }};
  },
};
/** A local wall-clock time in minutes after midnight; dismissing returns null. */
export const timeInput = {
  prompt(minutes: number): HostOperation<number | null> {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1439) throw new HostServiceError("invalid_argument", "Time must be integer minutes from 0 to 1439");
    return hostOperation("input.time", { minutes });
  },
};
export interface LocationFix { latitude: number; longitude: number; timestamp: number }
export const location = {
  /** Requests foreground permission when needed. No background tracking is started. */
  current(): HostOperation<LocationFix | null> { return hostOperation("location.current", {}); },
};

// Optional code-owned provenance only. Native diagnostics clamp this to 0..31.
function secureSite(site?:number):{secureSite?:number} { return site===undefined?{}:{secureSite:Number.isInteger(site)&&site>=0&&site<=31?site:0}; }
export const secureStorage = {
  /** Android app-private cross-guest/process try-lease; release only after acquired=true.
   * The host also releases all owned leases when this guest closes. */
  async acquire(key:string):Promise<boolean> { return (await hostOperation<{acquired:boolean}>("secure.acquire",{key}).result).acquired; },
  async release(key:string):Promise<void> { await hostOperation("secure.release",{key}).result; },
  /** Publish a bounded set of updates/deletions in one encrypted store transaction. */
  async update(values:Record<string,string|null>):Promise<void> { await hostOperation("secure.update",{values}).result; },
  async compareAndSet(key:string,expected:string|undefined,value:string|undefined):Promise<boolean> {
    const result=await hostOperation<{updated:boolean}>("secure.compareAndSet",{key,expected:expected??null,value:value??null}).result;
    if(typeof result.updated!=='boolean')throw Error('secure_compare_unavailable');return result.updated;
  },
  async get(key: string, site?:number): Promise<string | undefined> { const value = await hostOperation<{exists:boolean;value?:string}>("secure.get",{key,...secureSite(site)}).result; return value.exists ? value.value : undefined; },
  async set(key: string,value: string,site?:number): Promise<void> { await hostOperation("secure.set",{key,value,...secureSite(site)}).result; },
  async delete(key: string, benchmark?:{seq:number;attempt?:number},site?:number): Promise<void> { await hostOperation("secure.delete",{key,...(benchmark?{benchmark}:{}),...secureSite(site)}).result; },
};
/** Android STREAM_MUSIC indices, shared by audio, video and speech playback. */
export interface MediaVolumeState { ok:boolean; min:number; max:number; current:number; fixed:boolean }
export const mediaVolume = {
  state(): Promise<MediaVolumeState> { return hostOperation<MediaVolumeState>("audio.volumeState", {}).result; },
  setIndex(index:number): Promise<MediaVolumeState> {
    if (!Number.isInteger(index) || index < 0) throw new HostServiceError("invalid_argument", "Volume index must be a nonnegative integer");
    return hostOperation<MediaVolumeState>("audio.setVolumeIndex", {index}).result;
  },
};
export const audio = {
  play(url: string): HostOperation<unknown> { return hostOperation("audio.start",{url}); },
  pause(): Promise<unknown> { return hostOperation("audio.pause",{}).result; },
  resume(): Promise<unknown> { return hostOperation("audio.resume",{}).result; },
  setSpeed(speed:number): Promise<unknown> { if(!Number.isFinite(speed)||speed<.5||speed>2)throw new HostServiceError("invalid_argument","Audio speed must be between 0.5 and 2");return hostOperation("audio.setSpeed",{speed}).result; },
  stop(): Promise<unknown> { return hostOperation("audio.stop",{}).result; },
  state(): Promise<{state:string;positionMs:number;durationMs:number}> { return hostOperation<{state:string;positionMs:number;durationMs:number}>("audio.state",{}).result; },
};
export interface SpeechState { ok:boolean; initialized:boolean; state:string; language?:string; voice?:string; engine?:string; utteranceId?:string }
export interface SpeechProgressEvent { type: "start" | "range" | "done" | "error" | "stop"; utteranceId:string; start?:number; end?:number; elapsedMs:number }
/** Synthesis-time PCM levels, independent of speaker volume; not playback-clock synchronized.
 * Engines without PCM callbacks produce no frames. Reset has empty levels; frame has five [0,1] bands. */
export interface SpeechSpectrumEvent {
  type: "frame" | "reset"; source: "synthesis-pcm"; utteranceId: string;
  sampleRateHz: number; levels: readonly number[];
}
export const speech = {
  /** Opt in explicitly; disabled by default. Stop (also used for pause) clears the spectrum. */
  setSpectrumEnabled(enabled:boolean): Promise<{enabled:boolean}> {
    if(typeof enabled!=="boolean")throw new HostServiceError("invalid_argument","Spectrum enabled must be boolean");
    return hostOperation<{enabled:boolean}>("tts.spectrum",{enabled}).result;
  },
  /** Subscribe before enabling. Unsubscribing removes this listener; disable explicitly when no longer needed. */
  onSpectrum(listener:(event:SpeechSpectrumEvent)=>void):()=>void {
    if(!hasCapability("media.tts.spectrum"))throw new HostServiceError("unsupported","Unsupported capability: media.tts.spectrum");
    return __onHostEvent(event=>{
      if(!hasCapability("media.tts.spectrum")||event.t!=="speech.spectrum"||event.source!=="synthesis-pcm"||typeof event.utteranceId!=="string")return;
      if(event.type!=="frame"&&event.type!=="reset")return;
      if(typeof event.sampleRateHz!=="number"||!Number.isInteger(event.sampleRateHz)||event.sampleRateHz<0||(event.type==="frame"&&event.sampleRateHz===0))return;
      if(!Array.isArray(event.levels)||event.levels.length!==(event.type==="frame"?5:0)||event.levels.some(value=>typeof value!=="number"||!Number.isFinite(value)||value<0||value>1))return;
      listener({type:event.type,source:"synthesis-pcm",utteranceId:event.utteranceId,sampleRateHz:event.sampleRateHz,levels:[...event.levels]});
    });
  },
  onProgress(listener:(event:SpeechProgressEvent)=>void):()=>void {
    return __onHostEvent(event=>{
      if(event.t!=="speech.progress"||typeof event.utteranceId!=="string"||typeof event.type!=="string"||!["start","range","done","error","stop"].includes(event.type))return;
      if(event.type==="range"&&(!Number.isInteger(event.start)||!Number.isInteger(event.end)))return;
      listener({type:event.type as SpeechProgressEvent["type"],utteranceId:event.utteranceId,start:event.start as number|undefined,end:event.end as number|undefined,elapsedMs:typeof event.elapsedMs==="number"&&Number.isFinite(event.elapsedMs)?Math.max(0,event.elapsedMs):0});
    });
  },
  initialize(language="zh-CN"): Promise<SpeechState> { return hostOperation<SpeechState>("tts.init",{language}).result; },
  /** Prefer installed offline voices in order, then a supported language. An empty speak language preserves the selected voice. */
  initializeLocal(preferredLanguages:readonly string[]=["zh-CN","zh","en"]): Promise<SpeechState> {
    if(!preferredLanguages.length||preferredLanguages.some(language=>typeof language!=="string"||!language.trim()))throw new HostServiceError("invalid_argument","At least one nonempty language is required");
    return hostOperation<SpeechState>("tts.init",{preferredOfflineLanguages:preferredLanguages}).result;
  },
  state(): Promise<SpeechState> { return hostOperation<SpeechState>("tts.state",{}).result; },
  speak(text: string,language="zh-CN",rate=1,utteranceId?:string): HostOperation<SpeechState> { return hostOperation("tts.speak",{text,language,rate,...(utteranceId?{utteranceId}:{})}); },
  stop(): Promise<unknown> { return hostOperation("tts.stop",{}).result; },
};
/** Source-generation-scoped native frame observation; never infer a decoded frame from READY. */
export function onVideoFirstFrame(listener:(state:VideoState & {sessionId?:string})=>void):()=>void {
  return __onHostEvent(event=>{if(event.t==='video.firstFrame'&&event.value&&typeof event.value==='object')listener(event.value as VideoState & {sessionId?:string});});
}
/** Native state transitions and visible playback progress; no guest polling. */
export function onVideoStateChanged(listener:(state:VideoState & {sessionId?:string})=>void):()=>void {
 return __onHostEvent(event=>{if(event.t==='video.stateChanged'&&event.value&&typeof event.value==='object')listener(event.value as VideoState & {sessionId?:string});});
}
export interface VideoBounds { benchmark?:VideoBenchmarkAction; x:number; y:number; width:number; height:number; translateX?:number; translateY?:number; visible?:boolean; /** Pager portion of translateX/Y. When supplied, the aperture and floor follow only the remaining route translation. */ pagerOffset?:{x:number;y:number}; roundClip?:{cx:number;cy:number;radius:number} }
export interface VideoTransform {rotationDeg?:number;/** Destination angle used for scale; defaults to rotationDeg. */ scaleRotationDeg?:number;scaleMode?:"standard"|"expanded"|"shrunk";panX?:number;panY?:number}
/** Hosts that support compact progress send these periodic values after the first frame.
 * State changes and first-frame events still carry the complete snapshot. */
export interface VideoProgress {
  sessionId?:string; sourceGeneration:number; positionMs:number; durationMs:number;
  bufferedMs:number; networkStalled:boolean; metrics?:VideoPlaybackMetrics;
}
export function onVideoProgress(listener:(progress:VideoProgress)=>void):()=>void {
  return __onHostEvent(event=>{
    if(event.t==='video.progress'&&event.value&&typeof event.value==='object')listener(event.value as VideoProgress);
  });
}
export interface VideoPrepare {
  /** Optional foreground VOD checkpoint. Verify positionMs on completion and
   * seek if an older host or an already-warm session did not apply it. */
  initialPositionMs?: number;
  compactProgress?:boolean;maxVideoShortEdge?:number;/** Force upstream reads after releasing an obsolete media session. */ bypassCache?:boolean;/** During native prepare, allow local media bytes only. */ cacheOnlyPrepare?:boolean;/** Block upstream during an internal decoder admission retry. */ cacheOnlyAdmissionRetry?:boolean;/** Apply system ringer/zen silence to player gain. Override is process-local. */ respectSilentMode?:boolean;transform?:VideoTransform;sourceOrdinal?:number;slotOrdinal?:number; /** Guest attempt correlation only; the host owns sourceGeneration. */ clientGeneration?:number; startupSeq?:number; benchmark?:VideoBenchmarkAction; url?:string; videoUrl?:string; audioUrl?:string; type?:string; videoMime?:string; videoWidth?:number; videoHeight?:number; headers?:Record<string,string>; bounds:VideoBounds; autoplay?:boolean; muted?:boolean; loop?:boolean; backgroundPlayback?:boolean }
export interface VideoFrameSource {maxVideoShortEdge?:number;url?:string;videoUrl?:string;audioUrl?:string;headers?:Record<string,string>}
export interface VideoFrame {available:true;kind:"actual_frame";path:string;width:number;height:number;positionMs:number;capturedAt:number;capturedGeneration:number}
export interface VideoFrameCapture {key:string;source:VideoFrameSource;sourceGeneration:number}
export interface VideoPlaybackMetrics { bytesLoaded:number; droppedFrames:number; rebufferCount:number; rebufferMs:number; firstByteMs?:number; firstFrameMs?:number; throughputBps?:number; [key:string]:number|undefined }
export interface VideoState {
  /** The hidden foreground session can accept a generation-checked initial presentation. */
  canPresentInitial?:boolean;
  /** Process-local readback order, shared by audio events and service results. */
  audioSequence?:number;
  /** Transient video admission; no terminal error or device-capacity downgrade. */decoderAdmissionDeferred?:boolean;playWhenReady?:boolean;nativePlaybackState?:number;playbackSuppressionReason?:number;loading?:boolean;frameHandoffPending?:boolean;/** Native buffering also covers preparation with autoplay disabled. */ isBuffering?:boolean; /** Playback speed; hosts without video.setSpeed omit it. */speed?:number; ringerMode?:"normal"|"vibrate"|"silent"|"unknown";silenced?:boolean; volumeIndex?:number; muted?:boolean; appliedVolume?:number; audioTrackSelected?:boolean; bufferedMs?:number; networkStalled?:boolean; presented?:boolean; metrics?:VideoPlaybackMetrics; sourceGeneration?:number; /** Completed native repeats since prepare; seeks do not increment it. */ completedLoops?:number; loop?:boolean; hasCachedFirstFrame?:boolean; hasRenderedFirstFrame?:boolean; errorCode?:string; mirrorIndex?:0|1; ok:boolean; state:string; positionMs:number; durationMs:number; width:number; height:number; volume:number; volumeMax:number }
export const VIDEO_SPEED_RANGE={min:.5,max:2} as const;
function checkVideoSpeed(speed:number):void{if(!Number.isFinite(speed)||speed<VIDEO_SPEED_RANGE.min||speed>VIDEO_SPEED_RANGE.max)throw new HostServiceError("invalid_argument","Video speed must be between 0.5 and 2");}
export const video = {
  /** Capture only a rendered frame from the exact still-current source generation. */
  clearFrames():Promise<{removedFiles:number}> {return hostOperation<{removedFiles:number}>("video.frame.clear",{}).result;},
  captureFrame(options:VideoFrameCapture):Promise<VideoFrame> {return hostOperation<VideoFrame>("video.frame.capture",options as unknown as Record<string,unknown>).result;},
  /** Image-only recovery: exact source/credential binding; never authorizes playback. */
  restoreFrame(key:string,source:VideoFrameSource):Promise<VideoFrame|{available:false}> {return hostOperation<VideoFrame|{available:false}>("video.frame.restore",{key,source}).result;},
  prepare(options: VideoPrepare): HostOperation<VideoState> { return hostOperation<VideoState>("video.prepare", options as unknown as Record<string,unknown>); },
  play(): Promise<VideoState> { return hostOperation<VideoState>("video.play", {}).result; },
  retire(handoff=false): Promise<VideoState> { return hostOperation<VideoState>("video.retire", {handoff}).result; },
  pause(handoff=false): Promise<VideoState> { return hostOperation<VideoState>("video.pause", {handoff}).result; },
  seek(positionMs:number): Promise<VideoState> { return hostOperation<VideoState>("video.seek", {positionMs}).result; },
  stop(): Promise<VideoState> { return hostOperation<VideoState>("video.stop", {}).result; },
  setBounds(bounds:VideoBounds): Promise<VideoState> { return hostOperation<VideoState>("video.setBounds", bounds as unknown as Record<string,unknown>).result; },
  state(): Promise<VideoState> { return hostOperation<VideoState>("video.state", {}).result; },
  captureBackdrop(options: {opaque?:boolean} = {}): Promise<{ok:boolean}> { return hostOperation<{ok:boolean}>("video.captureBackdrop", options).result; },
  setTransform(transform:{rotationDeg?:number;/** Destination angle used for scale; defaults to rotationDeg. */ scaleRotationDeg?:number;scaleMode?:"standard"|"expanded"|"shrunk";panX?:number;panY?:number}): Promise<VideoState> { return hostOperation<VideoState>("video.setTransform", transform as Record<string,unknown>).result; },
  /** Change repeat mode on the current player without preparing or seeking. */
  setLoop(loop:boolean): Promise<VideoState> { return hostOperation<VideoState>("video.setLoop", {loop}).result; },
  /** 0.5..2; supported when VideoState reports `speed`. */
  setSpeed(speed:number): Promise<VideoState> { checkVideoSpeed(speed); return hostOperation<VideoState>("video.setSpeed", {speed}).result; },
  setMuted(muted:boolean):Promise<VideoState> { return hostOperation<VideoState>("video.setVolume",{muted}).result; },
  setVolume(volume:number,crownDirection?:-1|1): Promise<VideoState> { return hostOperation<VideoState>("video.setVolume", {volume,...(crownDirection?{crownDirection}:{})}).result; },
};

export interface VideoSessionCapabilities {
  capability:"media.video.sessions"; maxSessions:number; decoderLimit:number; decoderInUse:number;
  /** Process-wide reservations include transient codecs and opaque container decoders. */
  physicalDecoderInUse?:number; physicalDecoderPeak?:number; maxPrewarm?:number;
  targetBufferBytesPerSession:number; targetBufferBytesTotal:number; prewarmTimeoutMs:number;prewarmIdleTimeoutMs?:number;
  prewarmMode:"hidden_first_frame"; surfacePromotion:boolean; verticalTransition:boolean;
  surfaceComposition:"android_texture_view"; backgroundPlayback:boolean;
  decoderMime?:string|null; decoderWidth?:number; decoderHeight?:number; decoderName?:string|null;
  keyframeCache?:boolean; independentKeyframes?:boolean; keyframeEntries?:number; keyframeBytes?:number; keyframeMaxBytes?:number; decoderPeak?:number;
  decoderAdvertisedInstances?:number; decoderSizeSupported?:boolean; decoderRuntimeDowngraded?:boolean;
}
export interface VideoSessionPrepare extends VideoPrepare {
  sessionId:string;
  /** Decode silently to a retained hidden first frame. Prewarm never requests audio focus. */
  prepareSeq?:number;prewarm?:boolean;
  /** Decode frame zero into the bounded native cache and release this codec. */
  keyframeOnly?:boolean;
  /** Bind cached pixels to a hidden paging session without reserving a player. */
  retainKeyframe?:boolean;
}
export interface VideoSessionState { canPresentInitial?:boolean;isBuffering?:boolean;playWhenReady?:boolean;nativePlaybackState?:number;playbackSuppressionReason?:number;loading?:boolean;frameHandoffPending?:boolean;
  /** Transient process admission; not a device limit or a terminal playback error. */
  decoderAdmissionDeferred?:boolean;
  speed?:number;
  audioSequence?:number; ringerMode?:VideoState["ringerMode"];silenced?:boolean;
  volumeIndex?:number; volumeMax?:number;
  appliedVolume?:number; audioTrackSelected?:boolean;
  bufferedMs?:number; networkStalled?:boolean;
  metrics?:VideoPlaybackMetrics;
  sourceGeneration?:number;
  completedLoops?:number; loop?:boolean;
  errorCode?:string;
  mirrorIndex?:0|1;
  ok:boolean; sessionId:string; state:string; positionMs:number; durationMs:number;
  width:number; height:number; muted:boolean; volume:number; prewarming:boolean;
  hasCachedFirstFrame?:boolean; keyframeAvailable?:boolean;
  presented:boolean; hasRenderedFirstFrame:boolean; targetBufferBytes:number;
  /** Atomic promotion receipt; absent on older hosts. */
  /** The host consumed the supplied transform during this prepare or promotion. */
  transformApplied?:boolean;
  replacedHasRenderedFirstFrame?:boolean; replacedHasCachedFirstFrame?:boolean;
}
export interface VideoSessionTransition {
  fromSessionId:string; toSessionId:string; progress:number; direction:"up"|"down"; bounds?:VideoBounds; benchmark?:VideoBenchmarkAction; trackPointer?:boolean;
  /** Clockwise picture angle for both pages and the pager axis. Must be a multiple of 90. */
  rotationDeg?:number;
}
export type VideoSessionTransitionState = {
  fromSessionId:string; toSessionId:string; progress:number; direction:"up"|"down";
} & ({
  fromOffsetXPx?:number; toOffsetXPx?:number; fromOffsetYPx:number; toOffsetYPx:number; composited:true;
  /** Current touch is driven by native coordinates until the caller ends its drag. */
  nativeTracking?:boolean;
} | {
  /** The outgoing surface was reclaimed. The incoming slot remains available
   * for normal promotion; no composition offsets or frame proof are supplied. */
  composited:false; nativeTracking?:false; fromOffsetYPx?:never; toOffsetYPx?:never;
});
/** Two retained Android TextureView sessions for immersive pager playback.
 * The capability is intentionally separate from legacy media.video so an old
 * one-player host rejects every request before transport.
 */
export const videoSessions = {
  captureFrame(sessionId:string,options:VideoFrameCapture):Promise<VideoFrame> {return hostOperation<VideoFrame>("video.session.captureFrame",{sessionId,...options}).result;},
  capabilities(profile:Pick<VideoPrepare,"videoMime"|"videoWidth"|"videoHeight">={}):Promise<VideoSessionCapabilities> { return hostOperation<VideoSessionCapabilities>("video.session.capabilities",profile as Record<string,unknown>).result; },
  prepare(options:VideoSessionPrepare):HostOperation<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.prepare",options as unknown as Record<string,unknown>); },
  play(sessionId:string,options:{backgroundPlayback?:boolean}={}):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.play",{sessionId,...options}).result; },
  retire(sessionId:string,handoff=false):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.retire",{sessionId,handoff}).result; },
  pause(sessionId:string,benchmark?:import("./benchmark.ts").VideoBenchmarkAction,handoff=false):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.pause",{sessionId,handoff,...(benchmark?{benchmark}:{})}).result; },
  seek(sessionId:string,positionMs:number):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.seek",{sessionId,positionMs}).result; },
  stop(sessionId:string):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.stop",{sessionId}).result; },
  /** Pools discarding an in-flight standby may forgo a positive release receipt. */
  release(sessionId:string,options?:{discardCancelledPrewarm?:boolean}):Promise<{sessionId:string;released:boolean}> {
    const args=options?.discardCancelledPrewarm===true?{sessionId,discardCancelledPrewarm:true}:{sessionId};
    return hostOperation<{sessionId:string;released:boolean}>("video.session.release",args).result;
  },
  setBounds(sessionId:string,bounds:VideoBounds):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.setBounds",{sessionId,bounds}).result; },
  state(sessionId:string):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.state",{sessionId}).result; },
  setTransform(sessionId:string,transform:{rotationDeg?:number;/** Destination angle used for scale; defaults to rotationDeg. */ scaleRotationDeg?:number;scaleMode?:"standard"|"expanded"|"shrunk";panX?:number;panY?:number}):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.setTransform",{sessionId,...transform}).result; },
  setLoop(sessionId:string,loop:boolean):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.setLoop",{sessionId,loop}).result; },
  setSpeed(sessionId:string,speed:number):Promise<VideoSessionState> { checkVideoSpeed(speed); return hostOperation<VideoSessionState>("video.session.setSpeed",{sessionId,speed}).result; },
  setMuted(sessionId:string,muted:boolean):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.setVolume",{sessionId,muted}).result; },
  setVolume(sessionId:string,volume:number,crownDirection?:-1|1):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.setVolume",{sessionId,volume,...(crownDirection?{crownDirection}:{})}).result; },
  /** Reveals the retained target first frame before hiding the replaced session. */
  promote(sessionId:string,options:{replaceSessionId?:string;bounds?:VideoBounds;autoplay?:boolean;loop?:boolean;adoptPreparing?:boolean;transform?:VideoTransform;backgroundPlayback?:boolean;benchmark?:VideoBenchmarkAction}={}):Promise<VideoSessionState> { return hostOperation<VideoSessionState>("video.session.promote",{sessionId,...options}).result; },
  /** Atomically translates both native surfaces. Call promote after progress reaches one. */
  transition(options:VideoSessionTransition):Promise<VideoSessionTransitionState> { return hostOperation<VideoSessionTransitionState>("video.session.transition",options as unknown as Record<string,unknown>).result; },
};

export interface DownloadResult {
  status:number; headers:Record<string,string>; url:string; path:string; size:number;
  /** Optional http.download reply for callers requesting inlineMaxBytes.
   * If present (including an empty string), no file was published at path.
   * Older hosts ignore the hint and return the normal file result. */
  inlineBase64?:string;
}
export const http = {
  download(url:string,path:string,maxBytes=16*1024*1024): HostOperation<DownloadResult> { return hostOperation("http.download",{url,path,maxBytes}); },
};
function browserUrl(url: string): string {
  if (typeof url !== "string" || url.length === 0 || url.length > 8192) throw new HostServiceError("invalid_argument", "Browser URL must be a non-empty HTTP or HTTPS URL");
  const match = /^(https?):\/\/([^/\\?#:]+)(?::\d{1,5})?(?:[/?#].*)?$/i.exec(url);
  if (!match || /[\u0000-\u0020]/.test(url)) throw new HostServiceError("invalid_argument", "Browser URL must be a valid HTTP or HTTPS URL");
  return url;
}
/** Opt-in embedded browser. The promise resolves after opening, not after closing.
 * Omit options to retain the external-browser contract. Use updateTheme for an open session;
 * omitted font settings preserve site fonts, as in native WatchRSS.
 */
export interface BrowserOpenOptions {
  mode: "inApp";
  scaleMode?: "standard" | "expanded" | "shrunk";
  /** Save owned current GET URL, viewport mode, zoom and scroll; excludes DOM/history/forms. */
  restoreActivity?: boolean;
  theme?: { dark: boolean; backgroundColor?: string; textZoom?: number; fontFamily?: "sans-serif" | "serif" | "monospace" };
}
function inAppBrowserArgs(url: string, options: BrowserOpenOptions): Record<string, unknown> {
  const invalid = () => { throw new HostServiceError("invalid_argument", "Invalid embedded browser URL or options"); };
  if (typeof url !== "string" || !url.trim() || url.length > 8192 || /[\u0000-\u001f\u007f]/.test(url)) invalid();
  url = url.trim();
  if (!url.startsWith("/") && !/^file:\/\/\//i.test(url)) browserUrl(url);
  if (!options || options.mode !== "inApp" || Object.keys(options).some(k => !["mode", "scaleMode", "theme", "restoreActivity"].includes(k))) invalid();
  if (options.scaleMode !== undefined && !["standard", "expanded", "shrunk"].includes(options.scaleMode)) invalid();
  if(options.restoreActivity !== undefined && typeof options.restoreActivity !== "boolean") invalid();
  const theme = options.theme;
  if (theme !== undefined) {
    if (!theme || typeof theme !== "object" || typeof theme.dark !== "boolean" || Object.keys(theme).some(k => !["dark", "backgroundColor", "textZoom", "fontFamily"].includes(k))) invalid();
    if (theme.backgroundColor !== undefined && !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(theme.backgroundColor)) invalid();
    if (theme.textZoom !== undefined && (!Number.isInteger(theme.textZoom) || theme.textZoom < 50 || theme.textZoom > 200)) invalid();
    if (theme.fontFamily !== undefined && !["sans-serif", "serif", "monospace"].includes(theme.fontFamily)) invalid();
  }
  return {url, ...options};
}
export interface BrowserAvailability {
  status: "available" | "no_provider" | "initialization_failed";
  provider?: string;
  message?: string;
}
export interface BrowserSiteDataResult {
  origin: string;
  cookies: { status: "root_cleared" | "remaining" | "failed"; remainingNames?: string[]; message?: string };
  webStorage: { status: "deletion_requested" | "failed"; message?: string };
}
export const browser = {
  /** Update the owned live browser without navigation, reload or changing its viewport. */
  updateTheme(theme: NonNullable<BrowserOpenOptions["theme"]>): HostOperation<{updated:boolean}> {
    inAppBrowserArgs("https://validation.invalid", {mode:"inApp",theme});
    return hostOperation("browser.updateTheme", {theme});
  },
  /** Probes the embedded Android WebView, not the external browser handler. */
  availability(): HostOperation<BrowserAvailability> { return hostOperation("browser.availability", {}); },
  /** Root-path cookies only, matching Android WatchRSS. Cookie domains are shared
   * across ports and subdomains; parent-domain expiry requires listing that parent.
   * WebStorage has no completion callback: deletion_requested is not verification.
   * Requires bare HTTPS origins (no path, query, credentials or fragment).
   */
  clearSiteData(args: { origins: readonly string[] }): HostOperation<BrowserSiteDataResult[]> {
    return hostOperation("browser.clearSiteData", { origins: args.origins });
  },
  open(url: string, options?: BrowserOpenOptions): HostOperation<void> {
    if(options?.restoreActivity && !hasCapability("system.browser.inApp.state")) return {result:Promise.reject(new HostServiceError("unsupported","system.browser.inApp.state is unavailable")),cancel:()=>{}};
    return options === undefined
      ? hostOperation<void>("browser.open", {url: browserUrl(url)})
      : hostOperation<void>("browser.openInApp", inAppBrowserArgs(url, options));
  },
};
export interface SiteChallengeOptions {
  url:string;
  /** Must also be used for the ordinary HTTP request; tokens may bind to it. */
  userAgent:string;
  /** Only these cookies leave CookieManager, never unrelated account cookies. */
  cookieNames:readonly string[];
  /** Queue plus WebView deadline, default 60s, maximum 120s. */
  timeoutMs?:number;
}
export const browserChallenge = {
  cookies:(args:SiteChallengeOptions):HostOperation<{cookie:string;origin:string}> => hostOperation("browser.challengeCookies",{...args}),
  acquire:(args:SiteChallengeOptions):HostOperation<{cookie:string;origin:string}> => hostOperation("browser.acquireChallengeCookies",{...args}),
};
export type BrowserAuthStatus =
  | {type:"qr";kind:"login"|"secondVerify";imageBase64:string;mime:"image/png"|"image/jpeg"}
  | {type:"qrCleared"}
  | {type:"pageState";loading:boolean;loginPanelVisible?:boolean}
  | {type:"verifying";active:boolean}
  | {type:"cancelled"};
import {BrowserQrWait,type BrowserQrWaitOptions,type BrowserQrWaitStatus} from './browser-qr-wait.ts';
export interface BrowserAuthOptions {
  url:string; cookieOrigin:string; requiredCookieNames:readonly string[]; userAgent?:string;
  /** Legacy: data-image string/null. With onStatus: also accepts an atomic status snapshot. */
  qrExtractionScript?:string;
  onStatus?:(status:BrowserAuthStatus)=>void;
  /** Optional waiting state for QR extraction. Hosts/UI may render it; never tied to page loading. */
  qrWait?:BrowserQrWaitOptions;
  onQrWait?:(status:BrowserQrWaitStatus)=>void;
  /** Opt in to completion after an observed login panel disappears, verification ends,
   * and required cookies exist. Older hosts retain their manual Done action. */
  completeOnLoginPanelHidden?:boolean;
  /** Host CookieManager completion, independent of the page script/renderer. */
  benchmark?:{seq:number;attempt:number};
  completeOnRequiredCookies?:boolean;
  /** Compact auth viewport; block automatic media and image loading until verification. */
  lowMemory?:boolean;
}
function isBrowserAuthStatus(value:unknown):value is BrowserAuthStatus {
  if (!value || typeof value!=="object") return false;
  const v=value as Record<string,unknown>;
  switch(v.type) {
    case "qr": return (v.kind==="login"&&v.mime==="image/png"||v.kind==="secondVerify"&&v.mime==="image/jpeg")
      && typeof v.imageBase64==="string" && v.imageBase64.length>0 && v.imageBase64.length<=256*1024
      && v.imageBase64.length%4===0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v.imageBase64);
    case "qrCleared": case "cancelled": return true;
    case "pageState": return typeof v.loading==="boolean" && (v.loginPanelVisible===undefined||typeof v.loginPanelVisible==="boolean");
    case "verifying": return typeof v.active==="boolean";
    default: return false;
  }
}
export const browserAuth = {
  authorize(args:BrowserAuthOptions): HostOperation<{cookie:string;origin:string}> {
    const {onStatus,onQrWait,...wire}=args;
    if(onStatus===undefined&&onQrWait===undefined&&args.qrWait===undefined)return hostOperation("browser.authorize",wire);
    if(onStatus!==undefined&&typeof onStatus!=="function")throw new HostServiceError("invalid_argument","onStatus must be a function");
    if(onQrWait!==undefined&&typeof onQrWait!=="function")throw new HostServiceError("invalid_argument","onQrWait must be a function");
    const wait=new BrowserQrWait(args.qrWait);
    let cancelled=false;
    const publish=(status:BrowserQrWaitStatus)=>{try{onQrWait?.(status);}catch{ /* Observers must not change authorization settlement. */ }};
    publish(wait.status);
    const operation=serviceOperation<{cookie:string;origin:string}>("browser.authorizeWithStatus",wire,value=>{
      if(cancelled||!hasCapability("system.browser.auth.status")||!isBrowserAuthStatus(value))return;
      if(value.type==="cancelled")cancelled=true;
      publish(wait.update(value));
      onStatus?.(value);
    });
    const finish=()=>{cancelled=true;publish(wait.finish());};
    return {result:operation.result.then(value=>{finish();return value;},error=>{finish();throw error;}),cancel:(reason?:string)=>{operation.cancel(reason);finish();}};
  },
};
/** Read-only DOM snapshot. Cookie completion belongs to the native CookieManager. */
export const DOUYIN_AUTH_STATUS_SCRIPT = `(function(){
 try {
  var verify=document.getElementById('uc-second-verify');
  var verifying=!!verify&&verify.tagName.toLowerCase()==='div';
  var panel=!!document.querySelector('article#douyin_login_comp_flat_panel,#douyin-login-new-id,div.douyin_login_new_class,#login-panel-new');
  if(!panel)panel=Array.from(document.querySelectorAll('div')).some(function(d){return (d.textContent||'').trim().startsWith('登录后免费');});
  var qr=null;
  if(!verifying){
    var images=Array.from(document.querySelectorAll('img[aria-label="二维码"]'));
    ['image/jpeg','image/png'].some(function(mime){
      var prefix='data:'+mime+';base64,';
      var img=images.find(function(i){return (i.getAttribute('src')||'').startsWith(prefix);});
      if(!img)return false;
      qr={kind:mime==='image/jpeg'?'secondVerify':'login',mime:mime,imageBase64:img.getAttribute('src').slice(prefix.length)};
      return true;
    });
  }
  return {qr:qr,verifying:verifying,loading:document.readyState!=='complete',loginPanelVisible:panel};
 } catch (_) { return {scriptError:true}; }
})()`;
export interface ImageDecodeResult {path:string;width:number;height:number;sourceWidth?:number;sourceHeight?:number;contentWidth?:number;contentHeight?:number;trace?:{decoderOpenMs:number;decodeAndCropMs:number;padMs:number;writeRgbaMs:number}}
export interface ImageDecodeOptions {maxDimension?:number;applyExif?:boolean;rgb565?:boolean}
export interface ImageRegionOptions {x:number;y:number;width:number;height:number;sampleSize?:number;applyExif?:boolean;rgb565?:boolean;trace?:boolean}
export const images = {
  /** Promise compatibility entry; cancellation-aware consumers use decodeOperation. */
  decode(path:string,maxDimension=512):Promise<ImageDecodeResult> {return images.decodeOperation(path,{maxDimension}).result;},
  decodeOperation(path:string,options:ImageDecodeOptions={}):HostOperation<ImageDecodeResult> {
    return hostOperation<ImageDecodeResult>('image.decode',{path,...options,maxDimension:options.maxDimension??512});
  },
  decodeRegionOperation(path:string,options:ImageRegionOptions):HostOperation<ImageDecodeResult> {
    return hostOperation<ImageDecodeResult>('image.decodeRegion',{path,...options});
  },
};
export const uri = {
  /** java.net.URI components on Android; this parses without URL normalization. */
  parse(value:string,syntax?:"java"|"android"):Promise<{valid:boolean;scheme:string|null;host:string|null;rawPath:string|null;rawQuery:string|null}> {
    return hostOperation<{valid:boolean;scheme:string|null;host:string|null;rawPath:string|null;rawQuery:string|null}>("uri.parse",{value,...(syntax?{syntax}:{})}).result;
  },
};
export const sharing = {
  environment():Promise<{sdkInt:number;wearOs:boolean}> {return hostOperation<{sdkInt:number;wearOs:boolean}>("share.environment",{}).result;},
  /** Opens the chooser only. Selecting a recipient belongs to the user. */
  text(text:string,chooserTitle?:string):HostOperation<void>{return hostOperation<void>("share.text",{text,...(chooserTitle===undefined?{}:{chooserTitle})});},
};

/** The native file reader returns bounded projected JSON or a fixed outcome. */
export type FileJsonProjection =
  | {kind:'object';json:string;path?:string}
  | {kind:'token';index:number}
  | {kind:'empty'|'html'|'invalid'|'invalid_selection'|'limit'|'io'};

export const fileChunks = {
  projectJson(path:string,size:number,selection:Readonly<Record<string,import('./json.ts').JsonSelection>>,tokens:readonly string[]=[],rowField?:string):HostOperation<FileJsonProjection> {
    return hostOperation<FileJsonProjection>('file.projectJson',{path,size,selection,tokens,rowField});
  },
  readBytes:async(path:string,offset=0,maxBytes=65536):Promise<{bytes:Uint8Array;offset:number;size:number;eof:boolean}>=>{
   requireByteRead(maxBytes);
   if(hasByteBridge())return byteHostOperation<{bytes:Uint8Array;offset:number;size:number;eof:boolean}>('file.read',{path,offset,maxBytes}).result;
   const value=await fileChunks.read(path,offset,maxBytes);return {...value,bytes:base64ToBytes(value.dataBase64)};
  },
  writeBytes:(path:string,bytes:Uint8Array):Promise<{size:number}>=>{requireByteChunk(bytes);return hasByteBridge()?byteHostOperation<{size:number}>('file.write',{path,atomicReplace:true},bytes).result:fileChunks.write(path,bytesToBase64(bytes));},
  appendBytes:(path:string,bytes:Uint8Array,expectedOffset:number):Promise<{size:number}>=>{requireByteChunk(bytes);return hasByteBridge()?byteHostOperation<{size:number}>('file.write',{path,append:true,expectedOffset},bytes).result:fileChunks.append(path,bytesToBase64(bytes),expectedOffset);},
  /** Extract visible HTML text into a temporary UTF-8 file; caller removes it. */
  htmlText(path:string,maxOutputBytes=32*1024*1024):Promise<{path:string;size:number;sha256:string}> {
    return hostOperation<{path:string;size:number;sha256:string}>("file.htmlText",{path,maxOutputBytes}).result;
  },
  gzip(path:string,maxOutputBytes=32*1024*1024):Promise<{path:string;size:number;sha256:string}> {
    return hostOperation<{path:string;size:number;sha256:string}>("file.gzip",{path,maxOutputBytes}).result;
  },
  /** Bounded in-memory path for sync bodies up to 64 KiB. */
  gzipBytes(dataBase64:string):Promise<{dataBase64:string}> {
    return hostOperation<{dataBase64:string}>("file.gzipBytes",{dataBase64}).result;
  },
  gunzip(path:string,maxOutputBytes=32*1024*1024,allowPlain=false):Promise<{path:string;size:number;sha256:string}> {
    return hostOperation<{path:string;size:number;sha256:string}>("file.gunzip",{path,maxOutputBytes,allowPlain}).result;
  },
  openText(path:string,options:{strictUtf8?:boolean}={}):Promise<{id:string}> {return hostOperation<{id:string}>("file.openText",{path,...options}).result;},
  readTextChunk(id:string,maxChars=16384):Promise<{text:string;eof:boolean;invalidUtf8:boolean}> {return hostOperation<{text:string;eof:boolean;invalidUtf8:boolean}>("file.readTextChunk",{id,maxChars}).result;},
  closeText(id:string):Promise<{closed:boolean}> {return hostOperation<{closed:boolean}>("file.closeText",{id}).result;},
  createTemp(directory:string):Promise<{path:string}> {
    return hostOperation<{path:string}>("file.createTemp",{directory}).result;
  },
  write(path:string,dataBase64:string):Promise<{size:number}> {
    return hostOperation<{size:number}>("file.write",{path,dataBase64,atomicReplace:true}).result;
  },
  append(path:string,dataBase64:string,expectedOffset:number):Promise<{size:number}> {
    return hostOperation<{size:number}>("file.write",{path,dataBase64,append:true,expectedOffset}).result;
  },
  hash(path:string):Promise<{size:number;sha256:string}> {
    return hostOperation<{size:number;sha256:string}>("file.hash",{path}).result;
  },
  /** Optional target CAS: null requires absence; a digest requires that exact
   * current target. The native comparison and rename share one writer lock. */
  commit(path:string,target:string,expectedSize:number,expectedSha256:string,expectedTargetSha256?:string|null):Promise<{path:string;size:number;sha256:string;reused:boolean}> {
    return hostOperation<{path:string;size:number;sha256:string;reused:boolean}>("file.commit",{path,target,expectedSize,expectedSha256,...(expectedTargetSha256===undefined?{}:{expectedTargetSha256})}).result;
  },
  /** Enumerate one directory inside the app file root. Links and oversized directories fail closed. */
  list(path:string):Promise<{entries:{path:string;file:boolean;directory:boolean;size:number;modified:number;changeToken?:string}[]}> {
    return hostOperation<{entries:{path:string;file:boolean;directory:boolean;size:number;modified:number;changeToken?:string}[]}>("file.list",{path}).result;
  },
  touch(path:string):Promise<{modified:number}> {return hostOperation<{modified:number}>("file.touch",{path}).result;},
  stat(path:string): Promise<{exists:boolean;file:boolean;directory:boolean;size:number;modified:number;changeToken?:string}> {
    return hostOperation<{exists:boolean;file:boolean;directory:boolean;size:number;modified:number;changeToken?:string;usableBytes?:number}>("file.stat",{path}).result;
  },
  /** Decode a byte range using Android's replacement behavior for malformed UTF-8. */
  readText(path:string,offset=0,maxBytes=65536): Promise<{text:string;bytesRead:number;offset:number;size:number;eof:boolean}> {
    return hostOperation<{text:string;bytesRead:number;offset:number;size:number;eof:boolean}>("file.read",{path,offset,maxBytes,encoding:"utf8"}).result;
  },
  read(path:string,offset=0,maxBytes=65536): Promise<{dataBase64:string;offset:number;size:number;eof:boolean}> {
    return hostOperation<{dataBase64:string;offset:number;size:number;eof:boolean}>("file.read",{path,offset,maxBytes}).result;
  },
  async remove(path:string): Promise<void> { await hostOperation("file.delete",{path}).result; },
};
export { base64ToBytes, utf8ToString, stringToUtf8 } from "../../../vendor/pocketjs/framework/src/bytes.ts";

/** Wall-clock delay driven by the host, independent of UI frame cadence. */
/** Host timers accept 1..120000ms (Android rejects 0). A 0/sub-millisecond request is a
 * "yield to the next turn" and is clamped to 1ms so callers cannot stall on a rejected timer. */
export function hostDelayMilliseconds(milliseconds:number):number {
  return Number.isFinite(milliseconds)?Math.min(120000,Math.max(1,Math.ceil(milliseconds))):1;
}
export function delay(milliseconds:number):HostOperation<void> {
  return hostOperation<void>("runtime.delay",{milliseconds:hostDelayMilliseconds(milliseconds)});
}

/** Public-key RSA OAEP with SHA-256, MGF1 SHA-256 and an empty label. */
export function rsaOaepSha256(publicKeyPem:string,inputBase64:string):HostOperation<{ciphertextBase64:string}>{return hostOperation("crypto.rsaOaepSha256",{publicKeyPem,inputBase64});}

export interface TextLayoutLine { start:number; end:number; visibleEnd:number; topPx:number; bottomPx:number; baselinePx:number }
export interface TextFontOptions {
  /** Relative to application files; missing or unreadable font files use system fallback. */
  fontPath?:string;
  /** Logical resources.assets name; Android can map identical raw pak font data. Mutually exclusive with fontPath. */
  fontAsset?:string; fontFaceIndex?:number; variationSettings?:string;
}
export interface TextLayoutOptions extends TextFontOptions {
  text:string; widthPx:number; fontSizePx:number; lineHeightPx?:number;
  fontWeight?:number; italic?:boolean; letterSpacingEm?:number;
  lineBreak?:"simple"|"paragraph"|"balanced";
  lineHeightMode?:"span"|"spacing"; fallbackLineSpacing?:boolean;
  hyphenation?:"none"|"full"; justify?:boolean; align?:"left"|"center"|"right";
  textMotion?:"subpixel"|"static"|"animated"; colorArgb?:number; underline?:boolean; strikethrough?:boolean;
}
export interface TextParagraphLine extends TextLayoutOptions {lineIndex:number}
export interface TextEnvironment {
  /** Physical pixels per dp in the current host Activity context. */
  density:number;
  /** System setting, not a universal SP multiplier: Android may scale SP nonlinearly. */
  fontScale:number;
  /** Platform SP conversions in request order, including duplicates; empty when omitted. */
  spValuesPx:number[];
}
/** System or local-file font, with optional paragraph shaping. Dimensions are physical pixels; offsets are UTF-16. */
export const textLayout = {
  /** Fresh Activity Resources snapshot. At most 128 finite SP values in 0..8192.
   * Uses platform TypedValue SP conversion; not a promise of Compose version parity. */
  environment(options:{spValues?:readonly number[]}={}):Promise<TextEnvironment> {
    return hostOperation<TextEnvironment>("text.environment",{...options}).result;
  },
  measure(options:TextFontOptions & {text:string;samples?:readonly string[];fontSizePx:number;fontWeight?:number;italic?:boolean;letterSpacingEm?:number;textMotion?:"subpixel"|"static"|"animated"}):HostOperation<{widthPx:number;sampleWidthsPx?:readonly number[]}>{return hostOperation("text.measure",{...options});},
  layout(options:TextLayoutOptions):HostOperation<{lines:TextLayoutLine[]}> {
    return hostOperation("text.layout", {...options});
  },
  /** At most 32 paragraphs and 262,144 UTF-16 units per request. */
  layoutBatch(paragraphs:readonly TextLayoutOptions[]):HostOperation<{results:({lines:TextLayoutLine[]}|{error:string})[]}> {
    return hostOperation("text.layoutBatch", {paragraphs});
  },
};

/** System text shaping and color-font fallback for one physical-pixel text line. */
export const textRaster = {
  layer(widthPx:number,heightPx:number,layerLines:readonly (import("./text").SystemTextLineOptions & {x:number;y:number})[],pagerBackground?:number,pagerKey?:number):HostOperation<{path:string;width:number;height:number;psm?:number;bufferId?:number}> {
    return hostOperation("text.raster",{widthPx,heightPx,layerLines,pagerBackground,pagerKey});
  },
  line(options:TextFontOptions & {text:string;widthPx:number;heightPx:number;baselinePx:number;fontSizePx:number;fontWeight?:number;italic?:boolean;underline?:boolean;strikethrough?:boolean;letterSpacingEm?:number;colorArgb?:number;align?:"left"|"center"|"right";textMotion?:"subpixel"|"static"|"animated";paragraph?:TextParagraphLine},allowIndexed=false):HostOperation<{path:string;width:number;height:number;contentWidth:number;contentHeight:number;carets:number[];psm?:3|5}> {
    return hostOperation("text.raster",allowIndexed?{...options,allowIndexed:true}:{...options});
  },
};

/** Classic Bluetooth byte streams. Availability is gated by the host capability;
 * opening a listener does not discover, pair with, or trust a remote peer. */
export const rfcomm = {
  requestPermission: () => hostOperation<"granted"|"required">("rfcomm.requestPermission",{}),
  status: () => hostOperation<{available:boolean;permission:"granted"|"required";enabled:boolean}>("rfcomm.status",{}).result,
  listen: (name:string,uuid:string) => hostOperation<{id:string}>("rfcomm.listen",{name,uuid}),
  accept: (id:string,timeoutMs=120000) => hostOperation<{id:string;remoteAddress:string;remoteName:string|null}>("rfcomm.accept",{id,timeoutMs}),
  close: (id:string) => hostOperation<{closed:boolean}>("rfcomm.close",{id}).result,
};
/** Guest-owned TCP listeners. Closing/cancelling accept releases the listening socket.
 * Accepted connections use byteStreams; addresses reports the active Wi-Fi IPv4 route. */
export const tcp = {
 listen:(port=0,address:"0.0.0.0"|"127.0.0.1"="0.0.0.0")=>hostOperation<{id:string;port:number}>("tcp.listen",{port,address}),
 accept:(id:string,timeoutMs=120000)=>hostOperation<{id:string;remoteAddress:string}>("tcp.accept",{id,timeoutMs}),
 close:(id:string)=>hostOperation<{closed:boolean}>("tcp.close",{id}).result,
 addresses:()=>hostOperation<{addresses:string[]}>("tcp.addresses",{}).result,
};
export interface FramedTransferDescriptor {
  object: {id:string;size:number;sha256:string;chunkHashes:readonly string[]};
  digests:readonly string[];
  dependsOn:readonly number[];
  applied:boolean;
  compatibility:boolean;
}
export interface FramedTransferBinding {requestId:string;requestDigest:string}
export interface FramedSourceRange {slot:number;index:number;path:string;offset:number;size:number;sha256:string;operation:string;digest:string}
export interface FramedSendPlan {stream:number;epoch:number;window:number;tx:number;ack:number;chunks:readonly FramedSourceRange[]}
export interface FramedSendRejection {stream:number;epoch:number;operation:string;digest:string;code:string;retryAfterMillis:number}
export const framedStreams = {
  runtime:()=>hostOperation<{version:number;codec:string;chunkBytes:number;windows:number[];methods:string[]}>("stream.framedRuntime",{}).result,
  open:(id:string)=>hostOperation<void>("stream.framedOpen",{id}).result,
  next:(id:string)=>hostOperation<{kind:number;control?:string;bytes?:number[];error?:string}>("stream.framedNext",{id,timeoutMs:900000}).result,
  register:(id:string,page:readonly FramedTransferDescriptor[])=>hostOperation<void>("stream.framedRegister",{id,page}).result,
  enable:(id:string,lease:Record<string,unknown>,stream:number,window:number)=>hostOperation<void>("stream.framedEnable",{id,lease,stream,window}).result,
  bind:(id:string,bindings:readonly FramedTransferBinding[])=>hostOperation<void>("stream.framedBind",{id,bindings}).result,
  markApplied:(id:string,slot:number)=>hostOperation<void>("stream.framedApplied",{id,slot}).result,
  control:(id:string,control:string,activate:boolean,rejected?:number)=>hostOperation<void>("stream.framedControl",{id,control,activate,rejected,timeoutMs:60000}).result,
  ack:(id:string,bytes:Uint8Array)=>hostOperation<void>("stream.framedAck",{id,bytes:Array.from(bytes),timeoutMs:60000}).result,
  data:(id:string,header:Uint8Array,bytes:Uint8Array)=>byteHostOperation<void>("stream.framedData",{id,header:Array.from(header),timeoutMs:60000},bytes).result,
  state:(id:string)=>hostOperation<{progress:number;durable:number[];overflow:boolean}>("stream.framedState",{id}).result,
  retire:(id:string)=>hostOperation<void>("stream.framedRetire",{id}).result,
  revoke:(id:string)=>hostOperation<void>("stream.framedRevoke",{id}).result,
  send:(id:string,plan:FramedSendPlan)=>hostOperation<{tx:number;ack:number;staged:string[];error?:string}>("stream.framedSend",{id,...plan}).result,
  sendRejected:(id:string,value:FramedSendRejection)=>hostOperation<void>("stream.framedSendRejected",{id,...value}).result,
};

export const byteStreams = {
  claim:(id:string)=>hostOperation<{id:string}>("stream.claim",{id}),
  spool:(id:string,size:number,timeoutMs:number,idleTimeoutMs?:number)=>hostOperation<{path:string;size:number}>("stream.spool",{id,size,timeoutMs,...(idleTimeoutMs===undefined?{}:{idleTimeoutMs})}),
  prepareFile:(id:string,range:{path:string;offset:number;size:number;sha256:string})=>hostOperation<{reference:string}>("stream.prepareFile",{id,...range}),
  readFile:(id:string,size:number,timeoutMs:number,retain:boolean,sha256?:string)=>hostOperation<{reference?:string;error?:string}>("stream.readFile",{id,size,timeoutMs,retain,...(sha256===undefined?{}:{sha256})}),
  writeFile:(id:string,reference:string,header:Uint8Array,timeoutMs:number)=>hostOperation<{written:number}>("stream.writeFile",{id,reference,header:Array.from(header),timeoutMs}),
  dropFile:(id:string,reference:string)=>hostOperation<void>("stream.dropFile",{id,reference}),
  readBytes:(id:string,maxBytes:number,timeoutMs:number):HostOperation<{eof:boolean;bytes:Uint8Array}>=>{
   requireByteRead(maxBytes);
   if(hasByteBridge())return byteHostOperation('stream.read',{id,maxBytes,timeoutMs});
   const op=byteStreams.read(id,maxBytes,timeoutMs);return {result:op.result.then(v=>({eof:v.eof,bytes:base64ToBytes(v.dataBase64)})),cancel:r=>op.cancel(r)};
  },
  writeBytes:(id:string,bytes:Uint8Array,timeoutMs=120000):HostOperation<{written:number}>=>{requireByteChunk(bytes);return hasByteBridge()?byteHostOperation('stream.write',{id,timeoutMs},bytes):byteStreams.write(id,bytes,timeoutMs);},
  read: (id:string,maxBytes:number,timeoutMs:number) => hostOperation<{eof:boolean;dataBase64:string}>("stream.read",{id,maxBytes,timeoutMs}),
  write: (id:string,bytes:Uint8Array,timeoutMs=120000) => hostOperation<{written:number}>("stream.write",{id,dataBase64:bytesToBase64(bytes),timeoutMs}),
  close: (id:string) => hostOperation<{closed:boolean}>("stream.close",{id}).result,
};

/** Text messages for negotiation; binary messages use byteStreams with the same id.
 * initialTextHandshake drops binary messages before the first text message and
 * ignores later text messages. The guest must validate that first message. */
export const webSockets = {
 connect:(url:string,options:{headers?:Record<string,string>;timeoutMs?:number;bindLocalWifi?:boolean;initialTextHandshake?:boolean}={})=>hostOperation<{id:string}>("websocket.connect",{url,...options,timeoutMs:options.timeoutMs??4000}),
 readText:(id:string,timeoutMs=4000)=>hostOperation<{text:string}>("websocket.readText",{id,timeoutMs}),
 writeText:(id:string,text:string)=>hostOperation<{sent:boolean}>("websocket.writeText",{id,text}),
 close:(id:string)=>hostOperation<{closed:boolean}>("websocket.close",{id}).result,
};

/** Bounded IPv4 mDNS lookup; callers authenticate any discovered endpoint. */
/** internetStatusOverride is emitted only by debuggable Android hosts. Raw route fields stay real. */
export interface NetworkSnapshot {defaultNetworkId?:string;snapshotSequence?:number;internetStatusOverride?:"checking"|"unavailable"|"bluetooth"|"available";localWifi?:boolean;metered?:boolean;active:boolean;internet:boolean;validated:boolean;wifi:boolean;cellular:boolean;bluetooth:boolean}
export const discovery = {
 networkSnapshot:()=>hostOperation<NetworkSnapshot>("discovery.networkSnapshot",{}).result,
 requestPermission:()=>hostOperation<"granted"|"required">("discovery.requestPermission",{}).result,
 status:()=>hostOperation<{available:boolean;enabled:boolean;permission:"granted"|"required"}>("discovery.status",{}).result,
 bleReadCharacteristic:(options:{advertisedServiceUuid:string;manufacturerId:number;manufacturerDataBase64:string;serviceUuid:string;characteristicUuid:string;bondedOnly?:boolean;scanTimeoutMs?:number;readTimeoutMs?:number})=>hostOperation<{address:string;bonded:boolean;dataBase64:string}>("discovery.bleReadCharacteristic",{...options,bondedOnly:options.bondedOnly??true,scanTimeoutMs:options.scanTimeoutMs??8000,readTimeoutMs:options.readTimeoutMs??12000}),
 mdns:(options:{serviceType:string;namePrefix?:string;expectedPort:number;windowMs?:number})=>hostOperation<{endpoints:Array<{address:string;port:number;name:string}>}>("discovery.mdns",{...options,windowMs:options.windowMs??1500}),
};

export interface NetworkChange {source:"default"|"wifi";reason:"available"|"lost"|"capabilities"}
let nextNetworkSubscription=1;
/** Returns a disposer immediately, including while native registration is pending. */
export function onNetworkChange(listener:(event:NetworkChange)=>void,onError?:(error:unknown)=>void):()=>void {
 return subscribeNetwork(listener,onError);
}

/** Lets internet status displays refresh after native route or debug override changes. */
export function onInternetAvailabilityChange(listener:()=>void,onError?:(error:unknown)=>void):()=>void {
 return subscribeNetwork(listener,onError,listener);
}

function subscribeNetwork(listener:(event:NetworkChange)=>void,onError?:(error:unknown)=>void,onDebugOverride?:()=>void):()=>void {
 const subscriptionId="network-"+nextNetworkSubscription++;let stopped=false;
 const off=__onHostEvent(event=>{
  if(stopped||!hasCapability("net.discovery")||event.subscriptionId!==subscriptionId)return;
  if(event.t==="network.debugOverrideChanged"){onDebugOverride?.();return;}
  if(event.t!=="network.changed")return;
  const value=event.value as Partial<NetworkChange>|undefined;
  if(value&&(value.source==="default"||value.source==="wifi")&&(value.reason==="available"||value.reason==="lost"||value.reason==="capabilities"))listener(value as NetworkChange);
 });
 const pending=hostOperation<{subscriptionId:string}>("discovery.networkSubscribe",onDebugOverride?{subscriptionId,observeDebugOverride:true}:{subscriptionId});
 void pending.result.catch(error=>{if(!stopped){stopped=true;off();onError?.(error);}});
 return ()=>{if(stopped)return;stopped=true;off();try{pending.cancel();}finally{void hostOperation("discovery.networkUnsubscribe",{subscriptionId}).result.catch(()=>{});}};
}

/** Native-owned scene texture; controls do not take audio focus or change system volume. */
export interface MediaSurfacePresentationFrame {leftPx:number;topPx:number;widthPx:number;heightPx:number;scale:number;opacity:number}
export interface MediaSurfaceStyle {fit?:"crop"|"fit"|"fill";zoom?:number;focusX?:number;focusY?:number;rotationDegrees?:number;blurPx?:number;blurEdgeMode?:"decal"|"clamp";brightness?:number;/** Additive RGB offset in [-1, 1], after brightness/saturation; alpha is unchanged. Default: 0. */brightnessBias?:number;saturation?:number;colorArgb?:number;overlayColorArgb?:number;overlayOpacity?:number;speed?:number;loop?:boolean;active?:boolean;/** Native placement inside the fixed output viewport; omitted resets to the full viewport. */presentationFrame?:MediaSurfacePresentationFrame}
export type MediaSurfaceTextureSampling="nearest"|"linear";
export interface MediaSurfaceOpen extends MediaSurfaceStyle {id:string;path?:string;posterPath?:string;widthPx:number;heightPx:number;/** Creation-only scene texture sampling. Omitted preserves nearest. */textureSampling?:MediaSurfaceTextureSampling}
export interface MediaSurfaceState {id:string;texture:number;width:number;height:number;contentWidth:number;contentHeight:number;state:string;error:string|null;frames:number;playerGeneration:number;positionMs:number;speed:number;loop:boolean;muted:boolean;/** Older hosts omit this field; an explicit linear request requires confirmation. */textureSampling?:MediaSurfaceTextureSampling;/** Effective native frame, or null/omitted for the full viewport default. */presentationFrame?:MediaSurfacePresentationFrame|null}
export type MediaSurfaceKind="image"|"video";
export const mediaSurfaces={
 open(kind:MediaSurfaceKind,options:MediaSurfaceOpen):Promise<MediaSurfaceState>{return hostOperation<MediaSurfaceState>(kind+".surface.open",options as unknown as Record<string,unknown>).result;},
 update(kind:MediaSurfaceKind,id:string,style:MediaSurfaceStyle):Promise<MediaSurfaceState>{return hostOperation<MediaSurfaceState>(kind+".surface.update",{id,...style}).result;},
 state(kind:MediaSurfaceKind,id:string):Promise<MediaSurfaceState>{return hostOperation<MediaSurfaceState>(kind+".surface.state",{id}).result;},
 close(kind:MediaSurfaceKind,id:string):Promise<{closed:boolean}>{return hostOperation<{closed:boolean}>(kind+".surface.close",{id}).result;},
};

/** Debug/PERF_TRACE host gate. Unsupported/release hosts reject; no GC or
 * allocator trim is performed by a sample. See docs/memory-attribution.md. */
export interface DebugMemorySnapshot {
 native:Record<string,unknown>;renderer:Record<string,number>|null;
 text:Record<string,unknown>;java:Record<string,unknown>;
 pid:number;nativeAtMs:number;textAtMs:number;sampleAtMs:number;
}
export const debugMemoryStats=()=>hostOperation<DebugMemorySnapshot>("debug.memoryStats",{}).result;

/** Android debug-build-only native frame metrics; unsupported hosts reject. */
export interface DebugPerformanceSnapshot {
 sessionId:number;source:string;scenario:string;frames:number;jank:number;jankPct:number;avgMs:number;maxMs:number;drop:number;
 lastFrame:Record<string,number>;
}
export const debugPerformance={
 start:(scenario:string)=>hostOperation<DebugPerformanceSnapshot>('debug.performance.start',{scenario}).result,
 read:(sessionId:number)=>hostOperation<DebugPerformanceSnapshot>('debug.performance.read',{sessionId}).result,
 stop:(sessionId:number)=>hostOperation<DebugPerformanceSnapshot>('debug.performance.stop',{sessionId}).result,
};

export interface TakeoverStatus {
  protocol: number;
  phase: "NONE" | "DETECTED" | "SNAPSHOTTED" | "COPYING" | "VERIFYING" | "READY" | "ACTIVATING" | "ACTIVE" | "PAUSED" | "BLOCKED";
  reason?: string;
  resumePhase?: string;
  requiredBytes?: string;
  availableBytes?: string;
}
/** Migration status and private receipt UI. Neither operation grants storage admission. */
export const takeover = Object.freeze({
  status: (): Promise<TakeoverStatus> => hostOperation<TakeoverStatus>("takeover.status", {}).result,
  /** Native receipt management only; never grants storage admission or uploads automatically. */
  openSupport: (): Promise<void> => hostOperation<void>("takeover.openSupport", {}).result,
});

/** Android 12+ non-exportable P-256 key. keyId is scoped to this host application. */
export const deviceAgreement = {
  /** Existing opaque identity only; one-time unwrapped secret stays native. */
  possessionProof(args:{keyIdSha256:string;recipientSpkiSha256:string;publicKeySpki:string;saltBase64:string;infoBase64:string;nonceBase64:string;ciphertextBase64:string;aadBase64:string;dataBase64:string}):Promise<{proofBase64:string}>{return hostOperation<{proofBase64:string}>("crypto.ecdhPossessionProof",args).result;},
  publicKey(keyId:string):Promise<{publicKeySpki:string}> {return hostOperation<{publicKeySpki:string}>("crypto.ecdhPublicKey",{keyId}).result;},
  /** Authenticated 32-byte key unwrap; neither the private key nor ECDH secret is returned. */
  unwrap(args:{keyId:string;publicKeySpki:string;saltBase64:string;infoBase64:string;nonceBase64:string;ciphertextBase64:string;aadBase64:string}):Promise<{dataBase64:string}> {return hostOperation<{dataBase64:string}>("crypto.ecdhUnwrap",args).result;},
};

/** Large crypto/compression results use private temporary files, avoiding the 1 MiB
 * host event limit. Caller must remove the returned file after consuming it. */
export interface CryptoFileResult {path:string;size:number;sha256:string}
export const cryptoFiles = {
  openSealedParts(args:{keyBase64:string;parts:{path:string;aadBase64:string;bytes:number}[];length:number;deadlineMs?:number}):Promise<CryptoFileResult> {return hostOperation<CryptoFileResult>("crypto.openSealedParts",args).result;},
  encrypt(args:{inputPath:string;keyBase64:string;aadBase64:string}):Promise<CryptoFileResult & {nonceBase64:string}> {return hostOperation<CryptoFileResult & {nonceBase64:string}>("crypto.largeAesGcmEncrypt",args).result;},
  decrypt(args:{inputPath:string;keyBase64:string;aadBase64:string;nonceBase64:string}):Promise<CryptoFileResult> {return hostOperation<CryptoFileResult>("crypto.largeAesGcmDecrypt",args).result;},
  gzip(inputPath:string):Promise<CryptoFileResult> {return hostOperation<CryptoFileResult>("crypto.gzip",{inputPath}).result;},
  gunzip(inputPath:string,maxBytes:number):Promise<CryptoFileResult> {return hostOperation<CryptoFileResult>("crypto.gunzip",{inputPath,maxBytes}).result;},
};

/** Debug-only, bounded PCM16 little-endian stream. One session and one pending
 * IO per session; read/write are pull/ack operations (4096 samples maximum).
 * Host stops PCM on background, focus loss, cancellation or its watchdog. */
export interface AcousticPcmSession {session:number;sampleRate:22050;chunkSamples:4096}
export const debugAcoustic = Object.freeze({
 requestPermission:(guided=false)=>hostOperation<'granted'|'required'>('acoustic.requestPermission',{guided}),
 open:(mode:'record'|'play')=>hostOperation<AcousticPcmSession>('acoustic.pcm.open',{mode}),
 read:(session:number)=>hostOperation<{pcm16Base64:string}>('acoustic.pcm.read',{session}),
 write:(session:number,pcm16Base64:string)=>hostOperation<{samples:number}>('acoustic.pcm.write',{session,pcm16Base64}),
 drain:(session:number)=>hostOperation<void>('acoustic.pcm.drain',{session}),
 stop:(session:number)=>hostOperation<void>('acoustic.pcm.stop',{session}),
 connect:(ssid:string,passphrase:string)=>hostOperation<{session:number}>('acoustic.wifi.connect',{ssid,passphrase}),
 request:(session:number,endpoint:{host:string;port:number;token:string;path:'pullRemoteInput'|'pushFavorites'|'pushWatchLater';body?:string})=>hostOperation<Record<string,unknown>>('acoustic.wifi.request',{session,...endpoint}),
 close:(session:number)=>hostOperation<void>('acoustic.wifi.close',{session}),
});

// Realm-local foreground scheduler; pure codecs also work in headless bundles.
// Match the runtime.timer minimum on Android, including portable codec jobs.
(globalThis as {__podYieldCodecTurn?:()=>Promise<void>}).__podYieldCodecTurn=()=>hasCapability("runtime.timer")?delay(1).result:new Promise<void>(resolve=>setTimeout(resolve,0));

export interface DebugExternalEvent {deadline?:number;id:number;kind:'intent'|'dump';action:string;extras:Record<string,string|number|boolean>;args:string[]}
export interface DebugExternalReply {code?:number;data?:string;result?:{code:number;extras?:Record<string,string|number|boolean>}}
export const debugExternal={
 async listen(handler:(event:DebugExternalEvent)=>Promise<DebugExternalReply>):Promise<()=>void>{
  if(!(await application.buildInfo()).debugBuild)throw new HostServiceError('unavailable','Debug external interface unavailable');
  let closed=false;
  const off=__onHostEvent(event=>{
   if(closed||event.t!=='debug.external'||typeof event.id!=='number')return;
   if(typeof event.deadline!=='number'||event.deadline<=Date.now())return;
   void Promise.resolve().then(()=>{if(closed||Number(event.deadline)<=Date.now())throw new Error("Debug request expired");return handler(event as unknown as DebugExternalEvent);}).catch(()=>({code:2,data:'debug_action_failed'})).then(result=>hostOperation('debug.external.reply',{id:event.id,...result}).result).catch(()=>{});
  });
  try{await hostOperation('debug.external.subscribe',{}).result;}catch(error){off();throw error;}
  return ()=>{closed=true;off();void hostOperation('debug.external.unsubscribe',{}).result.catch(()=>{});};
 }
};

/** Actual system capacity, or null when the device cannot report it. */
export const battery = Object.freeze({percent:():Promise<number|null>=>hostOperation<number|null>("battery.percent",{}).result});

/** System STREAM_MUSIC readback pushed by volume/mute broadcasts and settings changes. */
export function onVideoAudioChanged(listener:(state:VideoState & {sessionId?:string})=>void):()=>void {
 return __onHostEvent(event=>{if(event.t==='video.audioChanged'&&event.value&&typeof event.value==='object')listener(event.value as VideoState & {sessionId?:string});});
}

/** Explicit post-commit invalidation across foreground/background VMs. No timer
 * or payload polling; reopen views from persistent storage when notified. */
export function onSqlChanged(topic:string,listener:()=>void){return __onHostEvent(event=>{if(event.t==='sql.changed'&&event.topic===topic)listener();});}

/** Public product metadata only; contains no hardware identifiers. */
export interface DeviceInfo {brand:string;manufacturer:string;model:string;device:string;product:string}
export const device=Object.freeze({info:():Promise<DeviceInfo>=>hostOperation<DeviceInfo>("device.info",{}).result});
