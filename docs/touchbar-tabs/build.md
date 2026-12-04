# macOS CI build (t4) — workflow, runs and results

Fork: https://github.com/Melieahs/firefox (branch `feature/touchbar-tabs`).
Workflow: `.github/workflows/macos-build.yml`.

## 1. Runner selection: macos-15-intel (x86_64)

macos-14 (Apple Silicon, arm64) was the first choice: it matches the
Apple-Silicon Touch Bar hardware and Firefox builds natively for
aarch64-apple-darwin. It does not work for this account. Every job with
`runs-on: macos-14` is cancelled by GitHub ~2 s after creation with
`runner_name: ""`, zero steps executed and `conclusion: cancelled`.

A dedicated probe workflow (`.github/workflows/runner-probe.yml`, deleted
afterwards) ran one trivial step on several labels in a single run:

| label | arch | result |
| --- | --- | --- |
| ubuntu-latest | — | success (runner allocated) |
| macos-15-intel | x86_64 | success (runner allocated) |
| macos-14 | arm64 | cancelled after ~2 s, runner_name empty |
| macos-15 | arm64 | cancelled after ~2 s, runner_name empty |
| macos-26 | arm64 | cancelled after ~2 s, runner_name empty |
| macos-13 | x86_64 | queued forever (20+ min, then cancelled; image retired upstream) |

Conclusions:

1. arm64 macOS runners are not provisioned for this account/repo. All three
   arm64 labels cancel identically while ubuntu and Intel labels start in
   the same run, so this is label-specific, not a workflow-configuration
   issue (removing the `concurrency:` block did not change it).
2. `macos-13` no longer receives runners; jobs queue indefinitely.
3. `macos-15-intel` is the only working macOS label and is used by the
   workflow. x86_64 is also the architecture the Touch Bar shipped on
   (Intel MacBook Pro); the built `.app` runs on Apple Silicon via Rosetta 2.

## 2. Workflow design

`.github/workflows/macos-build.yml` runs on `macos-15-intel` with
`timeout-minutes: 360` (full builds take 2.5–4 h; the 6 h default would be
risky and 360 minutes is enough headroom). Triggers: `workflow_dispatch`
and `push` to `feature/touchbar-tabs`.

Step sequence:

1. **Checkout** — `actions/checkout@v4`, `fetch-depth: 1`, no submodules
   (not needed for a Firefox Desktop build), `persist-credentials: false`.
2. **Report runner environment** — `uname`, `sw_vers`, `xcodebuild -version`,
   CPU/RAM, `df -h /` so the log records the exact image used.
3. **Free disk space** — removes CoreSimulator runtimes, Android SDK, .NET
   from the image (not needed for this build, ~10–20 GB freed).
4. **Select Python 3.11+** — picks the newest of `python3.13/3.12/3.11`, else
   `brew install python@3.12`; prepends its directory to `$GITHUB_PATH`.
5. **Cache mach toolchain** — `actions/cache@v4` over `~/.mozbuild` and
   `~/Library/Caches/ccache`, keyed on
   `mozbuild-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('mach',
   'python/mozboot/**', 'build/moz.configure/**') }}` with a prefix
   `restore-keys` fallback.
6. **Bootstrap** — `./mach --version` then
   `./mach bootstrap --no-interactive --application-choice=browser`.
7. **Install ccache** — `brew list ccache || brew install ccache`.
8. **Write mozconfig** — minimal, written to `$MOZCONFIG`:
   `mk_add_options MOZ_OBJDIR=@TOPSRCDIR@/obj-firefox`,
   `ac_add_options --enable-application=browser`, `--enable-optimize`,
   `--disable-debug`, `--disable-tests`, `--disable-crashreporter`.
   `--enable-artifact-builds` is deliberately **not** used: artifact builds
   skip compiling `widget/cocoa/*.mm`, so the Touch Bar changes would not
   appear in the produced `.app` at all.
9. **Build** — `./mach build 2>&1 | tee obj-firefox/build.log`.
10. **Package** — `./mach package`, then `ls -lh dist`.
11. **Archive Firefox.app** — zips `dist/Firefox.app` (falls back to
    `Nightly.app`) to `firefox-macos-x86_64.zip` with `--symlinks`, writes a
    `.sha256`.
12. **Upload build artifact** — `actions/upload-artifact@v4`, name
    `firefox-macos-x86_64-<sha>`, `if-no-files-found: error`, 30-day
    retention.
13. **Upload failure logs** (`if: failure()`) — `build.log`, `package.log`,
    `config.log` and the mozconfig, 7-day retention.
14. **Show failure tail** (`if: failure()`) — last 200 lines of
    `build.log` / `config.log` in the job log.

## 3. Runs

(filled in with the actual run data)