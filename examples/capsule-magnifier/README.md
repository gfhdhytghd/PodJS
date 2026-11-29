# Live Capsule comparison with magnifiers

The same application-level `Capsule` component draws the circular and continuous cases: 132 x 44, radius `min(width,height)/2 = 22`. Both are focusable controls with `onPress` and the existing press-scale behavior.

The continuous implementation is in the actual PocketJS painter, precise hit geometry, CPU clip reference, Android clip decoder/helper and Vulkan fragment shader. It uses three cubic Bezier segments calibrated against materialized SwiftUI paths, with transition extents that account for adjacent corners meeting. Circular retains the existing semicircular ends.

Each lens draws another instance of the same live Capsule at 32x scale, clipped by a circular viewport. The circular source focus is local (111.03125, 0.375), shifted 2 logical pixels left from the original focus. The continuous source focus remains (113.03125, 0.375). Both are quantized to 1/zoom so the existing clip bounds stay integral. The circles and leader lines follow their respective source locations. Source sampling and lens placement are independent: the circular lens remains at (146, 93), and the continuous lens at (156, 218). The original and enlarged controls use the same fill, clipping and curve code. A full-size child fill in each magnified instance exercises the GPU continuous overflow clip in addition to the CPU-painted parent contour. Small flat fills use bounded, runtime-generated density-scaled antialiasing masks.

The visible Capsule difference is small at normal size. The 32x lenses show the transition without substituting the previous quartic shape. Native path samples are test references; the app bundle contains fonts and executable UI code.

Package: `dev.podjs.preview.capsulemagnifier`, versionCode 10. The screenshot target is the rectangular WatchRSS_API30 emulator, Android 30, 480 x 800 physical pixels at 320 dpi (240 x 400 logical pixels). Physical watches and other OS/runtime versions remain separate checks.

From the framework root:

```sh
bun packages/cli/src/cli.ts build --target=android-watch --project="$PWD/examples/capsule-magnifier"
```

Package with the project's Debug assembly and the same project ID/dist path. Use the installed SDK/NDK build overrides documented in the run evidence on this machine. Source calibration fixtures live in `vendor/pocketjs/engine/core/tests/fixtures`.
