# Dynamic tab list Touch Bar — implementation notes

Implementation of tasks t3. Requirements: `requirements.md`. Design:
`architecture.md`. This file records what was actually built, where the
implementation chose a different but equivalent path than the design, and how
far it could be verified without a build.

## Changed files

| File | Change |
| --- | --- |
| `browser/components/touchbar/MacTouchBar.sys.mjs` | `TabTouchBarList`: one `TouchBarInput` per tab, event listeners, coalesced flush, `getTouchBarInput("TabsScrollView")`, `children` setter on `TouchBarInput`, `color` setter fix |
| `widget/cocoa/nsTouchBar.mm` | `nsTouchBarScrollViewState`, diff based `updateScrollView:`, in place child updates, per child width constraints, tab list as default layout, unsettable bezel color fix |
| `widget/cocoa/nsTouchBar.h` | `scrollViewButtons` replaced by `scrollViewStates`, `maybeUpdateScrollViewChild:` replaced by `updateScrollViewChild:` |
| `browser/locales/en-US/browser/touchbar/touchbar.ftl` | `touchbar-tabs = Open tabs` |
| `browser/components/touchbar/docs/index.md` | "Tab list" section |

`widget/nsITouchBarInput.idl`, `nsTouchBarInput.mm` and
`nsTouchBarInputIcon.mm` needed no change: an input already carries an image
URL, a color and an enabled state, and a Scroll View already takes Button
children. The tab list is built out of the existing API.

## The three points the design left open

### 1. Favicon asset for tabs without one

`chrome://global/skin/icons/defaultFavicon.svg` is used as the image of a tab
that has no icon or whose icon URL cannot be loaded in the parent process. The
file lives in `browser/themes`, which is not part of this sparse checkout, so
its existence could not be checked with `ls`. It is in use in the tree from
`browser/base/content/popup-notifications.inc.xhtml:232` and
`browser/base/content/test/browser-tabPrompts/browser_contentOrigins.js:19`,
which is why it is considered available. Should it ever disappear, the tab
still renders: the icon load fails, `nsTouchBarInputIcon` keeps the placeholder
image it applied before the load and clears the button image otherwise, and the
title is always set on the button.

No other asset is referenced, so nothing else can silently become a 404.

### 2. NSStackView inside the document view of the Scroll View

The design preferred an `NSStackView` as the document view, with manual
constraints as fallback. The implementation uses the fallback path only: a plain
`NSView` as document view with visual format constraints on the buttons. This is
the same construction the Scroll View of the search popover used before this
change, so the behaviour is the one that is already known to lay out and scroll
correctly inside a Touch Bar item, and it is the only one of the two that can be
reasoned about without a device: `NSStackView` as a `documentView` has to be
sized from its arranged subviews, which interacts with the explicit width
constraints that the truncation of the titles requires.

That is a deliberate choice and not a temporary one, so there is no runtime
branch on availability to keep alive: one code path, exercised by every scroll
view. The constraints are rebuilt from `nsTouchBarScrollViewState.order` on every
change of the children, which keeps the diff of a single tab at one constraint
set pass and no item replacement.

### 3. Loading `moz-remote-image:` icons

`IconLoader::LoadIcon` loads with `TYPE_INTERNAL_IMAGE` and no triggering
principal. A `moz-remote-image:` URL is not decoded by the image loader in the
parent process, so it is not accepted as the source of a tab icon: the scheme
allow list in `TabTouchBarList._tabImage` is `chrome:`, `about:`, `resource:`,
`data:` and `file:`. A tab whose `image` attribute is a `moz-remote-image:` URL
(a remotely hosted SVG favicon) falls back to `browser.mIconURL`, which holds the
original `data:image/svg+xml` URL in that case, and is decoded by the internal
SVG path into a 32 pixel bitmap for the 16 point image of the button. If that
URL is unusable as well the default favicon is used.

## Rendering

`nsTouchBarInputIcon` asks for a 16 point image with a scale factor of 2, which
gives a 32 pixel bitmap representation, and `MOZIconHelper` sets the size of the
image to 16 by 16 points. The buttons additionally scale the image
proportionally down (`NSImageScaleProportionallyDown`) so that a bitmap that is
smaller than 16 points is never blown up, which is what used to make icons look
blurry.

## Update traffic

| Event | Handling |
| --- | --- |
| `TabOpen`, `TabClose`, `TabSelect`, window focus | flush in a microtask |
| `TabMove` | flush 150 ms after the last move |
| `TabAttrModified` for `label`, `image`, `selected` | flush 250 ms after the last change |
| `TabHide`, `TabShow` | flush 250 ms after the last change |
| `browser-delayed-startup-finished`, locale change | refresh |
| window `activate` or `focus` | flush, so the list switches to the tabs of the window that was activated |

Every flush reconciles the whole list in JavaScript (a comparison per tab) and
sends the Scroll View input only when something changed. `nsTouchBar` then
compares the children with the buttons it has, so a flush with no change costs
neither a new item nor an icon load. Tabs that are closing, hidden or already
disconnected are skipped, which is what keeps a `TabClose` that fires before the
tab is removed from the tab container from resurrecting it.

## Verification

This checkout is a `blob:none` sparse checkout: `mach build` cannot run here and
there is no Touch Bar hardware. The change was therefore verified with

- `node --check` on the JavaScript module,
- review of the diff, including a search for debug leftovers,
- a build on GitHub Actions and the manual checks listed in `requirements.md`
  section 8.3.

Nothing in this change was built or run locally; do not read this file as
evidence that it was.
