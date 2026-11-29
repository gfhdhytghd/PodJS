# Interactive continuous buttons

An isolated PodJS app with two labeled 132 x 44 buttons sharing radius 22 and fill color. The upper button uses circular corners; the lower uses continuous corners. Both bind `onPress`, are focusable, and use `active:scale-96`. A third continuous button toggles the favorite label and palette.

The add actions update local click feedback. Favorite state also lives in component memory. The sample has no account or network flow and does not change the WatchRSS subscription store.

App ID: `dev.podjs.preview.continuousbuttons`.

Build the bundle from the framework root:

```sh
bun packages/cli/src/cli.ts build --target=android-watch --project="$PWD/examples/continuous-buttons"
```

Use the project's Android Debug assembly with the same app ID and generated dist directory. This sample uses the existing continuous-corner framework and PocketJS implementation. The captured run uses the rectangular WatchRSS_API30 emulator, 480 x 800 physical pixels at 320 dpi (240 x 400 logical pixels).
