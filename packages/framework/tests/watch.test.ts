import { afterEach, describe, expect, test } from "bun:test";

const events: unknown[] = [];
const effects: string[] = [];
const values = new Map<string, string>();

(globalThis as { pod?: unknown }).pod = {
  takeEvents: () => events.length ? JSON.stringify(events.splice(0)) : undefined,
  emit: (line: string) => effects.push(line),
  displayMetrics: () => JSON.stringify({
    logicalWidth: 240, logicalHeight: 240, physicalWidth: 466, physicalHeight: 466,
    density: 1.9416667, shape: "round", safeInsets: { top: 8, right: 8, bottom: 8, left: 8 },
  }),
  capabilities: () => JSON.stringify(["input.touch", "data.kv"]),
  kvGet: (key: string) => values.get(key),
  kvSet: (key: string, value: string) => (values.set(key, value), 0),
  kvDelete: (key: string) => values.delete(key) ? 0 : 1,
  kvKeys: () => JSON.stringify([...values.keys()].sort()),
};

const api = await import("../src/watch.ts");
const frame = await import("../../../vendor/pocketjs/framework/src/frame.ts");
const services = await import("@pocketjs/framework/services");

afterEach(() => { events.length = 0; effects.length = 0; values.clear(); });

describe("watch API", () => {
  test("raw Android scroll retains source and physical delta independently of normalized axis", () => {
    const host=(globalThis as any).pod,prior=host.capabilities;
    const seen:unknown[]=[];const remove=api.onRawScrollInput(event=>seen.push(event));
    try {
      events.push({t:"input.scroll",vertical:-400,uptimeMs:100,source:8194});api.__pumpPodEvents();expect(seen).toEqual([]);
      host.capabilities=()=>JSON.stringify(["input.rotary"]);
      events.push({t:"input.scroll",vertical:-400,uptimeMs:100,source:8194},{t:"axis",axis:0,delta:125000},
        {t:"input.scroll",vertical:0,uptimeMs:100,source:8194},{t:"input.scroll",vertical:null,uptimeMs:100,source:8194},
        {t:"input.scroll",vertical:1,uptimeMs:-1,source:8194},{t:"input.scroll",vertical:1,uptimeMs:100,source:1.5});
      api.__pumpPodEvents();expect(seen).toEqual([{vertical:-400,uptimeMs:100,source:8194}]);
      remove();events.push({t:"input.scroll",vertical:1,uptimeMs:200,source:4194304});api.__pumpPodEvents();expect(seen).toHaveLength(1);
    } finally {remove();host.capabilities=prior;}
  });

  test("normalizes display metrics", () => {
    expect(api.getDisplayMetrics()).toMatchObject({ physicalWidth: 466, shape: "round" });
  });

  test("exposes only host-declared capabilities", () => {
    expect(api.capabilities()).toEqual(["input.touch", "data.kv"]);
    expect(api.hasCapability("data.kv")).toBeTrue();
    expect(api.hasCapability("net.http")).toBeFalse();
  });

  test("delivers signed rotary motion at a frame boundary", () => {
    const seen: number[] = [];
    const stop = api.onAxisDelta(api.RelativeAxis.Primary, delta => seen.push(delta));
    events.push({ t: "axis", axis: 0, delta: -1250 });
    api.__pumpPodEvents();
    stop();
    expect(seen).toEqual([-1250]);
  });

  test("preserves positive normalized motion toward the next position", () => {
    const seen: number[] = [];
    const stop = api.onAxisDelta(api.RelativeAxis.Primary, delta => seen.push(delta));
    events.push({ t: "axis", axis: 0, delta: 1250 });
    api.__pumpPodEvents();
    stop();
    expect(seen).toEqual([1250]);
  });

  test("normalizes finite axis direction without inventing a sign for zero or nonfinite input", () => {
    expect(api.normalizedRelativeAxisStep(1250)).toBe(1);
    expect(api.normalizedRelativeAxisStep(-1250)).toBe(-1);
    expect(api.normalizedRelativeAxisStep(0)).toBe(0);
    expect(api.normalizedRelativeAxisStep(Number.NaN)).toBe(0);
    expect(api.normalizedRelativeAxisStep(Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("keeps the host event pump across application frame-hook reset", () => {
    const seen: number[] = [];
    const stop = api.onAxisDelta(api.RelativeAxis.Primary, delta => seen.push(delta));
    frame.resetFrameHooks();
    events.push({ t: "axis", axis: 0, delta: 12_000 });
    services.runServicePumps();
    stop();
    expect(seen).toEqual([12_000]);
  });

  test("host service-only entry delivers lifecycle without calling a UI frame", () => {
    const seen: string[] = [];
    const stop = api.onLifecycleChange(state => seen.push(state));
    events.push({ t: "lifecycle", state: "background" });
    (globalThis as unknown as { __pocketPumpServices: () => void }).__pocketPumpServices();
    stop();
    expect(seen).toEqual(["background"]);
    expect(api.lifecycle()).toBe("background");
    events.push({ t: "lifecycle", state: "active" });
    services.runServicePumps();
  });

  test("emits typed haptics and persists JSON KV values", () => {
    api.haptics.perform("success");
    api.kv.set("counter", { n: 3 });
    expect(JSON.parse(effects[0])).toEqual({ t: "haptic", kind: "success" });
    expect(api.kv.get<{ n: number }>("counter")).toEqual({ n: 3 });
    expect(api.kv.keys()).toEqual(["counter"]);
    expect(api.kv.delete("counter")).toBeTrue();
  });

  test("publishes navigation depth for native root-back handling", () => {
    api.setNavigationState({ canGoBack: true });
    expect(JSON.parse(effects.pop()!)).toEqual({ t: "navigation", canGoBack: true });
    expect(api.navigationStateSnapshot()).toEqual({ canGoBack: true });
    api.setNavigationState({ canGoBack: false });
    expect(JSON.parse(effects.pop()!)).toEqual({ t: "navigation", canGoBack: false });
  });

  test("swipe dismissal policy is independent of back callbacks and resets when omitted", () => {
    let backCalls = 0;
    const stop = api.onSystemBack(() => { backCalls++; return true; });
    try {
      api.setNavigationState({ canGoBack: false, rootSwipeEnabled: false });
      expect(JSON.parse(effects.pop()!)).toEqual({ t: "navigation", canGoBack: false, rootSwipeEnabled: false });
      events.push({ t: "back" }); api.__pumpPodEvents();
      expect(backCalls).toBe(1);
      expect(() => api.setNavigationState({ canGoBack: false, rootSwipeEnabled: "false" as any })).toThrow("must be boolean");
      expect(api.navigationStateSnapshot()).toEqual({ canGoBack: false, rootSwipeEnabled: false });
      expect(effects).toHaveLength(0);
      api.setNavigationState({ canGoBack: false });
      expect(JSON.parse(effects.pop()!)).toEqual({ t: "navigation", canGoBack: false });
      expect(api.navigationStateSnapshot()).toEqual({ canGoBack: false });
    } finally { stop(); }
  });

  test("validates UTF-8 KV key length without browser encoding globals", () => {
    const encoder = globalThis.TextEncoder;
    try {
      Object.defineProperty(globalThis, "TextEncoder", { value: undefined, configurable: true });
      expect(() => api.kv.set("😀".repeat(32), 1)).not.toThrow();
      expect(() => api.kv.set("中".repeat(43), 1)).toThrow("1..128 UTF-8 bytes");
    } finally {
      Object.defineProperty(globalThis, "TextEncoder", { value: encoder, configurable: true });
    }
  });
});

test("font metrics preserve atlas units and tolerate older hosts",()=>{
  const host=(globalThis as unknown as {pod:unknown}).pod as {fontMetrics?:(slot:number)=>string|undefined};
  expect(api.getFontMetrics(0)).toBeUndefined();
  try {
    host.fontMetrics=slot=>slot===1?JSON.stringify({cellWidth:18,cellHeight:20,baseline:15,lineHeight:21,rasterDensity:2}):undefined;
    expect(api.getFontMetrics(1)).toEqual({cellWidth:18,cellHeight:20,baseline:15,lineHeight:21,rasterDensity:2});
    expect(api.getFontMetrics(.5)).toBeUndefined();expect(api.getFontMetrics(2)).toBeUndefined();
    host.fontMetrics=()=>"{}";expect(api.getFontMetrics(1)).toBeUndefined();
  }finally{delete host.fontMetrics;}
});

test('explicit KV batch stages JSON snapshots and commits once; callback/host failures propagate',()=>{
 const host=(globalThis as any).pod,old=host.kvApply,commits:string[]=[];
 host.kvApply=(wire:string)=>{commits.push(wire);for(const row of JSON.parse(wire)){if(row.op==='set')values.set(row.key,JSON.stringify(row.value));else values.delete(row.key);}return 0;};
 try{
  values.clear();api.kv.set('counter',0);
  const result=api.kv.batch(()=>{
   const input={n:1};api.kv.set('counter',input);input.n=99;
   expect(api.kv.get<unknown>('counter')).toEqual({n:1});expect(JSON.parse(values.get('counter')!)).toBe(0);
   api.kv.batch(()=>{api.kv.set('other','汉字😀');api.kv.set('counter',{n:2});});
   expect(api.kv.keys()).toEqual(['counter','other']);expect(api.kv.delete('other')).toBe(true);expect(api.kv.delete('absent')).toBe(false);
   return 17;
  });
  api.kv.batch(()=>{api.kv.set('😀',1);api.kv.set('\ue000',2);expect(api.kv.keys()).toEqual(['counter','\ue000','😀']);api.kv.delete('😀');api.kv.delete('\ue000');});
  expect(result).toBe(17);expect(commits).toHaveLength(2);expect(api.kv.get<unknown>('counter')).toEqual({n:2});expect(api.kv.keys()).toEqual(['counter']);
  expect(()=>api.kv.batch(()=>{api.kv.set('counter',3);throw Error('caller failure');})).toThrow('caller failure');expect(commits).toHaveLength(2);expect(api.kv.get<unknown>('counter')).toEqual({n:2});
  host.kvApply=()=>1;expect(()=>api.kv.batch(()=>api.kv.set('counter',4))).toThrow('batch write failed');expect(api.kv.get<unknown>('counter')).toEqual({n:2});
  expect(()=>api.kv.batch(()=>Promise.resolve())).toThrow('must be synchronous');
  host.kvApply=undefined;api.kv.batch(()=>api.kv.set('counter',5));expect(api.kv.get<unknown>('counter')).toBe(5);
 }finally{host.kvApply=old;values.clear();}
});

test('lifecycle checkpoints commit immediately before observers and across an enclosing KV batch',()=>{
 const host=(globalThis as any).pod,old=host.kvApply;
 host.kvApply=(wire:string)=>{for(const row of JSON.parse(wire)){if(row.op==='set')values.set(row.key,JSON.stringify(row.value));else values.delete(row.key);}return 0;};
 const reasons:string[]=[],remove=api.onLifecycleCheckpoint(reason=>{reasons.push(reason);api.kv.set('latest',{offset:419});});
 const observe=api.onLifecycleChange(state=>{if(state!=='active')expect(JSON.parse(values.get('latest')!)).toEqual({offset:419});});
 try {
  api.kv.batch(()=>{
   api.kv.set('before',1);
   events.push({t:'lifecycle',state:'inactive'});services.runServicePumps();
   // Still inside the batch and before any Promise continuation.
   expect(JSON.parse(values.get('before')!)).toBe(1);
   expect(JSON.parse(values.get('latest')!)).toEqual({offset:419});
   api.kv.set('after',2);
  });
  expect(JSON.parse(values.get('after')!)).toBe(2);
  events.push({t:'lifecycle',state:'background'},{t:'checkpoint',reason:'screen-off'},{t:'lifecycle',state:'active'});
  services.runServicePumps();expect(reasons).toEqual(['inactive','background','screen-off']);
  remove();events.push({t:'checkpoint',reason:'screen-off'});services.runServicePumps();expect(reasons).toHaveLength(3);
 }finally {remove();observe();host.kvApply=old;}
});

test('one failing lifecycle owner still commits other synchronous snapshots and reports failure',()=>{
 const stopBad=api.onLifecycleCheckpoint(()=>{throw Error('snapshot failed');});
 const stopGood=api.onLifecycleCheckpoint(()=>api.kv.set('healthy',42));
 try {events.push({t:'checkpoint',reason:'screen-off'});expect(()=>services.runServicePumps()).toThrow('snapshot failed');expect(JSON.parse(values.get('healthy')!)).toBe(42);}
 finally {stopBad();stopGood();}
});

test('native KV fingerprint avoids JS value decoding and never certifies a staged write',()=>{
 const host=(globalThis as any).pod,oldGet=host.kvGet,oldFingerprint=host.kvFingerprint,oldApply=host.kvApply;
 try{
  delete host.kvFingerprint;expect(api.kv.fingerprint('reader')).toBeUndefined();
  let calls=0;host.kvFingerprint=(key:string)=>{calls++;return key==='reader'?'a'.repeat(64):undefined;};host.kvGet=()=>{throw Error('must not decode raw KV');};
  expect(api.kv.fingerprint('reader')).toBe('a'.repeat(64));expect(calls).toBe(1);
  host.kvApply=()=>0;api.kv.batch(()=>{api.kv.set('reader',{large:'object'});expect(api.kv.fingerprint('reader')).toBeUndefined();});expect(calls).toBe(1);
  expect(()=>api.kv.fingerprint('')).toThrow();
 }finally{host.kvGet=oldGet;if(oldFingerprint)host.kvFingerprint=oldFingerprint;else delete host.kvFingerprint;if(oldApply)host.kvApply=oldApply;else delete host.kvApply;}
});

test('deferred KV preserves rollback, read-your-writes and mixed transactions',()=>{
 const host=(globalThis as any).pod,oldApply=host.kvApply,oldDeferred=host.kvSetDeferred;
 const writes:string[]=[];
 host.kvSetDeferred=(key:string,encoded:string)=>{writes.push('defer');values.set(key,encoded);return 0;};
 host.kvApply=(encoded:string)=>{writes.push('commit');for(const row of JSON.parse(encoded))values.set(row.key,JSON.stringify(row.value));return 0;};
 try{
  expect(()=>api.kv.batch(()=>{api.kv.setDeferred('counter',1);throw Error('rollback');})).toThrow('rollback');
  expect(writes).toEqual([]);
  api.kv.batch(()=>{api.kv.setDeferred('counter',2);api.kv.setDeferred('counter',3);expect(api.kv.get('counter')).toBe(3);});
  expect(writes).toEqual(['defer']);expect(api.kv.get('counter')).toBe(3);
  api.kv.batch(()=>{api.kv.setDeferred('counter',4);api.kv.set('progress',5);});
  api.kv.batch(()=>{api.kv.set('counter',6);api.kv.setDeferred('counter',7);});
  expect(writes).toEqual(['defer','commit','commit']);expect(api.kv.get('counter')).toBe(7);
  host.kvSetDeferred=()=>1;expect(()=>api.kv.setDeferred('counter',8)).toThrow();
  expect(api.kv.get('counter')).toBe(7);
  host.kvSetDeferred=()=>2;api.kv.setDeferred('counter',9);expect(api.kv.get('counter')).toBe(9);
 }finally{host.kvApply=oldApply;host.kvSetDeferred=oldDeferred;}
});

test("round video crown ownership is scoped and ignores old visibility events", () => {
  const host = (globalThis as any).pod, prior = host.capabilities;
  const seen: boolean[] = [];
  const unsupported = api.bindRoundVideoVolume(false, shown => seen.push(shown));
  unsupported();
  expect(effects).toHaveLength(0);
  host.capabilities = () => JSON.stringify(["input.rotary", "media.video"]);
  try {
    const release = api.bindRoundVideoVolume(false, shown => seen.push(shown));
    const binding = JSON.parse(effects[0]!);
    expect(binding).toMatchObject({ t: "video.crown", enabled: true, guard: false });
    const show = { t: "video.crownVisible", owner: binding.owner, visible: true };
    events.push({ ...show, owner: binding.owner - 1 }, show);
    api.__pumpPodEvents();
    release();
    events.push(show);
    api.__pumpPodEvents();
    expect(seen).toEqual([true]);
    expect(JSON.parse(effects[1]!)).toEqual({ t: "video.crown", enabled: false, owner: binding.owner });
  } finally { host.capabilities = prior; }
});

test("repeated capability checks read the live host and keep the public list isolated", () => {
  const host = (globalThis as unknown as {pod:{capabilities:()=>string}}).pod;
  const saved = host.capabilities;
  let raw = '["text.layout","runtime.timer"]', reads = 0;
  try {
    host.capabilities = () => { reads++; return raw; };
    expect(api.hasCapability("runtime.timer")).toBeTrue();
    expect(api.hasCapability("text.layout")).toBeTrue();
    const first = api.capabilities();
    expect(Object.isFrozen(first)).toBeTrue();
    raw = '["text.layout"]';
    expect(api.hasCapability("runtime.timer")).toBeFalse();
    expect(first).toContain("runtime.timer");
    raw = "{";
    expect(() => api.hasCapability("runtime.timer")).toThrow();
    raw = '["runtime.timer"]';
    expect(api.hasCapability("runtime.timer")).toBeTrue();
    expect(reads).toBe(6);
  } finally { host.capabilities = saved; }
});

test("frame crown opt-in follows raw consumers without disturbing normalized scroll", () => {
  const host = (globalThis as any).pod, prior = host.capabilities;
  api.bindFrameCrownScroll()();
  expect(effects).toHaveLength(0);
  host.capabilities = () => JSON.stringify(["input.rotary"]);
  try {
    const raw: number[] = [], axis: number[] = [];
    const release = api.bindFrameCrownScroll();
    const startup = api.bindFrameCrownScroll();
    startup(); startup();
    const removeAxis = api.onAxisDelta(api.RelativeAxis.Primary, n => axis.push(n));
    const first = api.onRawScrollInput(event => raw.push(event.vertical));
    const second = api.onRawScrollInput(() => {});
    second(); second();
    events.push({ t:"input.scroll", vertical:0.25, source:4194304, uptimeMs:1 },
                { t:"axis", axis:0, delta:-3750 });
    api.__pumpPodEvents();
    first(); first();
    events.push({ t:"axis", axis:0, delta:7500 });
    api.__pumpPodEvents();
    removeAxis(); release(); release();
    expect(raw).toEqual([0.25]);
    expect(axis).toEqual([-3750,7500]);
    expect(effects.map(line => JSON.parse(line))).toEqual(
      [true,false,true,false].map(axisOnly => ({ t:"input.frameCrown", axisOnly })));
    effects.length = 0;
    const speech = api.onRawScrollInput(() => {});
    const bind = api.bindFrameCrownScroll();
    bind(); speech();
    expect(effects).toHaveLength(0);
  } finally { host.capabilities = prior; }
});
