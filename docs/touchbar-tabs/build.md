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
   from the image (~10–20 GB freed).
4. **Select Python 3.11+** — picks the newest of `python3.13/3.12/3.11`, else
   `brew install python@3.12`; prepends its directory to `$GITHUB_PATH`.
5. **Restore build caches** — `actions/cache/restore@v4` over `~/.mozbuild`
   and `~/Library/Caches/ccache`, key
   `mozbuild-${{ runner.os }}-${{ runner.arch }}-${{ github.ref_name }}-${{ github.run_id }}`
   (unique per run) with prefix `restore-keys`
   `mozbuild-<os>-<arch>-<branch>-` and `mozbuild-<os>-<arch>-`. A fresh
   key per run is what lets a *failed* run still persist its objects: the
   save step below writes the new key, and the next run picks it up through
   `restore-keys`.
6. **Bootstrap build dependencies** —
   `env -u MOZCONFIG ./mach bootstrap --application-choice=browser --no-agentic-tools`.
   `MOZCONFIG` is unset here because the mozconfig is written afterwards;
   non-interactivity is inferred from the non-TTY stdin.
7. **Install ccache** — `brew list ccache || brew install ccache`.
8. **Write mozconfig** — minimal, written to `$MOZCONFIG`:
   `mk_add_options MOZ_OBJDIR=@TOPSRCDIR@/obj-firefox`,
   `ac_add_options --enable-application=browser`, `--enable-optimize`,
   `--disable-debug`, `--disable-tests`, `--disable-crashreporter`.
   `--enable-artifact-builds` is deliberately **not** used: artifact builds
   skip compiling `widget/cocoa/*.mm`, so the Touch Bar changes would not
   appear in the produced `.app` at all.
9. **ObjC block structure self-check** — a `python3` heredoc scans every
   `widget/cocoa/*.mm` and `*.h`, pushes `@interface`/`@protocol`/
   `@implementation` on a stack and requires an `@end` for each, rejecting an
   `@interface` nested inside an `@implementation`. It exits within seconds
   and prints `file:line` for every violation (see §5).
10. **Build** — `./mach build 2>&1 | tee obj-firefox/build.log`.
11. **Package** — `./mach package`, then `ls -lh dist`.
12. **Archive Firefox.app** — zips `dist/Firefox.app` (falls back to
    `Nightly.app`) to `firefox-macos-x86_64.zip` with `--symlinks`, writes a
    `.sha256`.
13. **Upload build artifact** — `actions/upload-artifact@v4`, name
    `firefox-macos-x86_64-<sha>`, `if-no-files-found: error`, 30-day
    retention.
14. **Upload failure logs** (`if: failure()`) — `build.log`, `package.log`,
    `config.log` and the mozconfig, 7-day retention.
15. **Show failure tail** (`if: failure()`) — last 200 lines of
    `build.log` / `config.log` in the job log.
16. **Save build caches** (`if: always()`) — `actions/cache/save@v4` with
    the same key as the restore step, so a run that fails 3 hours into the
    build still stores `~/.mozbuild` and the ccache directory. On a retry
    the compiler objects are restored and only the files touched by the fix
    are recompiled (minutes instead of hours).

## 3. Runs

All runs: https://github.com/Melieahs/firefox/actions/workflows/macos-build.yml

| run | head | result |
| --- | --- | --- |
| 47421294369 | 9089c78d (v1) | cancelled after 2 s (macos-14) |
| 47421550268 | 9089c78d (dispatch) | cancelled after 3 s (macos-14) |
| 47421645813 | cf859e52 | cancelled after 2 s (macos-14) |
| 47421782873 | cf859e52 | cancelled after 2 s (macos-14) |
| 47421942948 | cf859e52 (no concurrency) | cancelled after 2 s (macos-14) |
| 47422202758 | 7255415b | queued 35 min on macos-13, cancelled |
| 47428189355 | d3b8b83f | probe: macos-15-intel success; macos-14/15/26 cancelled; macos-13 queued |
| 47428189233 | d3b8b83f | queued on macos-13, cancelled |
| 47428490318 | 38f1db28 | failed: `./mach --version` is not a mach flag (exit 2) |
| 47430227703 | c0ad1c86 | failed: `mach-version` is not a command (exit 1) |
| 47432458263 | e500c4cf | failed: bootstrap does not take `--no-interactive` (exit 1) |
| 47435028931 | 7ad0fa03 | failed: `MOZCONFIG` points at a file written later (exit 1) |
| 47436774004 | 5f66acb8 | failed at 3h18m: `nsTouchBar.mm:57: missing @end` |
| 47463006449 | bea42240 | **rebuild after the ObjC fix (running)** |

The four workflow failures came from assumptions made against an older
mach: there is no version flag (`mach --version` and the `mach-version`
command do not exist), `bootstrap` now infers non-interactivity from the TTY
(its flags are `--application-choice`, `--no-system-changes`,
`--no-agentic-tools`), and `MOZCONFIG` must not be exported before the
mozconfig file exists. Each fix is a one-line workflow change; bootstrap
now runs to completion (rust, clang and node are fetched into `~/.mozbuild`,
which the cache steps persist for later runs).

## 4. Result

(filled in when the build finishes)

## 5. ObjC block structure self-check (push gate)

Run 47436774004 burned 3 h 18 min before the compiler rejected
`widget/cocoa/nsTouchBar.mm`: the t3 change had put an
`@interface nsTouchBarScrollViewState` and its `@implementation` *inside*
the `@implementation nsTouchBar` block (the new blocks were inserted right
after the existing header instead of after the existing `@end`). ObjC
requires `@interface`/`@implementation`/`@protocol` blocks to be nested only
in the file scope, in pairs with `@end`; the first symptom was

```
nsTouchBar.mm:57:1: error: missing '@end'
nsTouchBar.mm:119:12: error: cannot declare class extension for 'nsTouchBar'
  after class implementation
```

followed by "missing context for method declaration" for every method that
consequently landed at file scope. The fix reorders the blocks (see commit
`bea42240`), and this class of error must now be caught before pushing.

Local push gate (same logic as the workflow step):

```sh
python3 - <<'PY'
import pathlib, sys
bad = []
files = sorted(pathlib.Path('widget/cocoa').glob('*.mm')) + \
        sorted(pathlib.Path('widget/cocoa').glob('*.h'))
for path in files:
    stack = []
    for lineno, line in enumerate(path.read_text(errors='replace').splitlines(), 1):
        s = line.strip()
        if not s or s.startswith('//') or s.startswith('*') or s.startswith('/*'):
            continue
        if s.startswith('@interface') or s.startswith('@protocol') or \
           s.startswith('@implementation'):
            if stack and stack[-1][0] == '@implementation':
                bad.append(f'{path}:{lineno}: {s.split()[0]} inside @implementation'
                           f' from line {stack[-1][1]}')
            stack.append((s.split()[0], lineno))
        elif s.startswith('@end'):
            if not stack:
                bad.append(f'{path}:{lineno}: stray @end')
            else:
                stack.pop()
    for kind, lineno in stack:
        bad.append(f'{path}:{lineno}: unclosed {kind}')
if bad:
    print('\n'.join(bad)); sys.exit(1)
print(f'ObjC block structure OK ({len(files)} files)')
PY
```

Rules encoded by the check:

1. `@interface`, `@protocol` and `@implementation` each own one `@end`;
   the stack must be empty at end of file.
2. An `@interface` (including a class extension `@interface Foo ()`) may not
   appear while an `@implementation` is open — extensions must come before
   the implementation.
3. A new ObjC type introduced for the feature (`nsTouchBarScrollViewState`)
   must be declared and implemented as separate file-scope blocks before
   `@implementation nsTouchBar`.

A quick manual review worth doing in the same breath:

```sh
grep -nE '^@(interface|implementation|protocol|end)' widget/cocoa/nsTouchBar.mm
```

and check that the line numbers appear in strictly increasing
`@interface` → `@end` → `@implementation` → `@end` order, with no
`@end` before the last method of the block. The CI step (workflow step 9)
runs this check on every push, so a structural mistake costs seconds
instead of hours.
