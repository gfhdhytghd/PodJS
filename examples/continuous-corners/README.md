# Continuous corner preview

This isolated local sample uses `dev.podjs.preview.continuouscorners`. It has no account, network, migration, or production data flow. It does not change WatchRSS's dependency lock or package.

```tsx
<View style={{ width: 132, height: 44, radius: 22, cornerCurve: "continuous", bgColor: "#ab98ff" }} />
```

`cornerCurve` accepts `"circular"` (default) and `"continuous"`. Continuous corners use three cubic Bezier segments calibrated against native SwiftUI path samples. Their straight-edge transitions have zero endpoint curvature; the transition extents also account for adjacent corners meeting. Radius keeps its half-short-edge convention. `radius` clamps to half the smaller local dimension before transforms. The property is local, not inherited, and switches discretely.

Android/Wear Vulkan and the CPU reference decoder support this opt-in. Other hosts retain circular decoration and must not emit opcode 15. Rotated/3D rounded decoration and bevels retain their existing limitations. Precise `hitTest` follows continuous decoration and explicit continuous overflow clips; `hitTestBounds` keeps rectangular control targets. A clipped-out descendant cannot receive a hit.

The pages cover circular/continuous capsules, squares and vertical shapes; gradients, translucent borders, transparent rings and shadows; image and nested overflow clips with nonuniform scale; and press scaling, rectangular touch targets and precise corner probes.

From the framework root, using the installed SDK/NDK and JDK:

```sh
bun packages/cli/src/cli.ts package --target=android-watch --project="$PWD/examples/continuous-corners"
```

For shaders, the original glslang compiler remains the default. The installed NDK compiler can be selected with `GLSLC=/path/to/glslc SPIRV_VAL=/path/to/spirv-val python3 scripts/build-android-shaders.py`. Both paths validate Vulkan 1.1 SPIR-V before writing the embedded header.

The preview is designed for a 240 x 400 logical rectangular emulator at density 2. It does not establish physical-watch or round-screen behavior.
