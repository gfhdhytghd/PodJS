import {expect, mock, spyOn, test} from "bun:test";
import {createRoot, createSignal} from "solid-js";
import * as pixels from "../src/stroke-arc-pixels.ts";

const raster = spyOn(pixels, "strokeArcPixels");
const freed: number[] = [];
let uploads = 0, current = -1;
const ops = {
  uploadTextureSampled: () => ++uploads,
  setImage(_node: number, handle: number) { current = handle; },
  freeTexture(handle: number) {
    expect(handle).not.toBe(current);
    freed.push(handle);
  },
};
mock.module("@pocketjs/framework/host", () => ({getOps: () => ops}));
mock.module("@pocketjs/framework/platform", () => ({platform: {pixelRatio: 2}}));
mock.module("@pocketjs/framework/components", () => ({
  View: (props: {children?: unknown}) => props.children,
  Image: (props: {ref(node: {id: number}): void}) => props.ref({id: 1}),
}));
const {StrokeArc} = await import("../src/StrokeArc.tsx");

test("retained volume steps skip raster and upload, evict by recency, and release on unmount", () => {
  const [step, setStep] = createSignal(1);
  const [scale, setScale] = createSignal(1);
  const dispose = createRoot(dispose => {
    StrokeArc({cx: 0, cy: 0, radius: 110, strokeWidth: 1.5, color: 0xff6026ff,
      get start() { return 66 - step(); }, get sweep() { return step(); }, get scale() { return scale(); }});
    return dispose;
  });
  try {
    setStep(2);
    setStep(1);
    expect(raster).toHaveBeenCalledTimes(2);
    expect(uploads).toBe(2);
    expect(current).toBe(1);
    expect(freed).toEqual([]);
    for (let i = 3; i <= 24; i++) setStep(i);
    setStep(1);
    setStep(25);
    expect(freed).toEqual([2]);
    setStep(2);
    expect(uploads).toBe(26);
    setScale(.8);
    expect(uploads).toBe(27);
    setStep(0);
    expect(current).toBe(-1);
    setStep(2);
    expect(current).toBe(27);
    // A complete ring at this radius consumes the entire 512 × 512 RGBA budget.
    setScale(1);
    setStep(360);
    expect(freed.length).toBe(uploads - 1);
    expect(current).toBe(uploads);
  } finally {
    dispose();
  }
  expect(current).toBe(-1);
  expect(freed.sort((a,b) => a-b)).toEqual(Array.from({length: uploads}, (_, i) => i+1));
});
