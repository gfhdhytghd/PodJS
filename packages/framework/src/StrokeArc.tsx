import {createEffect, createSignal, onCleanup, Show} from "solid-js";
import {Image, View, type NodeMirror} from "@pocketjs/framework/components";
import {platform} from "@pocketjs/framework/platform";
import {getOps} from "@pocketjs/framework/host";
import {strokeArcKey, strokeArcPixels, type StrokeArcShape} from "./stroke-arc-pixels.ts";

type StrokeArcProps = StrokeArcShape & {cx: number; cy: number; scale?: number};

type Bounds = {left: number; top: number; width: number; height: number; imageWidth: number; imageHeight: number};
const MAX_TEXTURES = 24;
const MAX_RGBA_BYTES = 1024 * 1024;

/** A retained arc for changing levels. Transforms use the existing image path
 * on every host. A host without sampled textures can still draw the stroke. */
export function StrokeArc(props: StrokeArcProps) {
  let node: NodeMirror | undefined;
  const [bounds, setBounds] = createSignal<Bounds>();
  // Each mounted arc owns its handles. Effect cleanup detaches the old image
  // before eviction; component cleanup releases all remaining textures.
  const cache = new Map<string, {handle: number; layout: Bounds; size: number}>();
  let retained = 0;
  const ops = getOps();
  onCleanup(() => {
    for (const entry of cache.values()) ops.freeTexture?.(entry.handle);
    cache.clear();
  });
  createEffect(() => {
    const {radius, strokeWidth, start, sweep, color} = props;
    const density = platform.pixelRatio * (props.scale ?? 1);
    if (!node || !ops.uploadTextureSampled || !ops.freeTexture) return;
    const shape = {radius, strokeWidth, start, sweep, color};
    const key = strokeArcKey(shape, density);
    let entry = cache.get(key);
    if (entry) {
      cache.delete(key);
    } else {
      const pixels = strokeArcPixels(shape, density);
      if (!pixels) return;
      const {bytes, textureWidth, textureHeight, ...crop} = pixels;
      const size = textureWidth * textureHeight * 4;
      while (cache.size >= MAX_TEXTURES || retained + size > MAX_RGBA_BYTES) {
        const oldest = cache.entries().next().value;
        if (!oldest) break;
        cache.delete(oldest[0]);
        retained -= oldest[1].size;
        ops.freeTexture(oldest[1].handle);
      }
      const handle = ops.uploadTextureSampled(bytes, textureWidth, textureHeight, 5, 1);
      if (handle < 0) return;
      entry = {handle, size, layout: {...crop, imageWidth: textureWidth / density, imageHeight: textureHeight / density}};
      retained += size;
    }
    cache.set(key, entry);
    const id = node.id;
    onCleanup(() => {
      ops.setImage(id, -1);
      setBounds(undefined);
    });
    ops.setImage(id, entry.handle);
    setBounds(entry.layout);
  });
  const outer = () => props.radius + props.strokeWidth / 2;
  return <>
    <View accessibilityHidden class="absolute overflow-hidden" style={{
      insetL: props.cx + (bounds()?.left ?? 0), insetT: props.cy + (bounds()?.top ?? 0),
      width: bounds()?.width ?? 0, height: bounds()?.height ?? 0,
    }}><Image accessibilityHidden ref={image => { node = image; }} class="absolute left-[0] top-[0]" style={{
      width: bounds()?.imageWidth ?? 0, height: bounds()?.imageHeight ?? 0,
    }}/></View>
    <Show when={!bounds() && props.sweep !== 0 && props.strokeWidth > 0 && props.radius > 0}>
      <View accessibilityHidden class="absolute" style={{insetL: props.cx - outer(), insetT: props.cy - outer(),
        width: 2 * outer(), height: 2 * outer(), arcStart: props.start, arcSweep: props.sweep,
        arcWidth: props.strokeWidth, bgColor: "#" + (props.color >>> 0).toString(16).padStart(8, "0")}}/>
    </Show>
  </>;
}
