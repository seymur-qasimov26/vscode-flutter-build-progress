# Flutter Build Progress

**Percent and ETA for `flutter build` and `flutter run` — right in the status bar.**

Flutter shows `Running Gradle task 'assembleRelease'...` and a spinner for minutes, with no idea how far along it is. This extension shows how far your build is and how long is left, in **debug, profile and release**, for **Android, iOS, web, macOS, Windows and Linux**.

```
⟳ appbundle release 48% · ~1:07 left
```

## How it works

Flutter does not report a percentage, so the extension **learns from your own builds**:

1. It watches the build output and recognises the phases (`pub get`, `pod install`, Gradle, Xcode, web compile, IPA export, install, sync).
2. After each successful build it remembers how long the whole build and every phase took — per **project, target and mode** (an `appbundle --release` and a `run -d iPhone --debug` are timed separately).
3. Next time, progress inside each phase is interpolated from the median of your last five builds, and the ETA adapts to whether this build runs faster or slower than usual.

The first build of a target uses a rough default and is marked *learning*. From the second build on the estimate is yours. A build that runs longer than usual never shows 100% early. It stays below 99% and says *longer than usual*.

## What it tracks

| Source | How |
| --- | --- |
| **Terminal** | `flutter build …`, `flutter run …`, `fvm flutter …` typed in the integrated terminal (needs terminal shell integration, on by default for bash, zsh, fish and PowerShell). |
| **Run / Debug (F5)** | Launches through the official Dart & Flutter extension: the bar runs until the app has started on the device. |
| **Command** | `Flutter Build Progress: Build with progress…` picks project, target and mode and runs it in a terminal. |

When a terminal build finishes you get a message like `✓ Flutter apk release — Done in 2:31 (0:09 faster than usual)`. A failed build gets an error with a link to the terminal.

## Commands

- **Flutter Build Progress: Build with progress…**
- **Flutter Build Progress: Show learned build times**
- **Flutter Build Progress: Clear learned build times**

## Settings

| Setting | Default | |
| --- | --- | --- |
| `flutterBuildProgress.trackTerminal` | `true` | Track flutter commands in the integrated terminal. |
| `flutterBuildProgress.trackDebugSessions` | `true` | Track Run / Debug launches. |
| `flutterBuildProgress.notification` | `progress` | `progress`: notification with a bar during terminal builds. `finish`: only the end message. `off`: status bar only. |

## Same timings in the terminal and CI

The learned timings live in `~/.flutter_build_progress/history.json`, shared with the [`flutter_build_progress`](https://pub.dev/packages/flutter_build_progress) command-line tool:

```sh
dart pub global activate flutter_build_progress
fbp build appbundle --release      # progress bar + ETA in any terminal
fbp --json build ipa               # JSON events for CI or coding agents
```

Builds made in VS Code improve the CLI estimate and vice versa. Builds started through `fbp` inside the VS Code terminal are shown but recorded once, by the CLI.

## Privacy

Everything stays on your machine. The extension reads build output locally and writes only the history file above. It sends no telemetry and makes no network requests.

## License

MIT


## Author

Created with ❤️ by [Seymur Qasimov](https://github.com/seymur-qasimov26)
