/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  UrlbarShared: "chrome://browser/content/urlbar/UrlbarShared.mjs",
});

XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "touchBarUpdater",
  "@mozilla.org/widget/touchbarupdater;1",
  Ci.nsITouchBarUpdater
);

// For accessing TouchBarHelper methods from static contexts in this file.
XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "touchBarHelper",
  "@mozilla.org/widget/touchbarhelper;1",
  Ci.nsITouchBarHelper
);

/**
 * Executes a XUL command on the top window. Called by the callbacks in each
 * TouchBarInput.
 *
 * @param {string} commandName
 *        A XUL command.
 */
function execCommand(commandName) {
  if (!TouchBarHelper.window) {
    return;
  }
  let command = TouchBarHelper.window.document.getElementById(commandName);
  if (command) {
    command.doCommand();
  }
}

/**
 * Static helper function to convert a hexadecimal string to its integer
 * value. Used to convert colours to a format accepted by Apple's NSColor code.
 *
 * @param {string} hexString
 *        A hexadecimal string, optionally beginning with '#'.
 */
function hexToInt(hexString) {
  if (!hexString) {
    return null;
  }
  if (hexString.charAt(0) == "#") {
    hexString = hexString.slice(1);
  }
  let val = parseInt(hexString, 16);
  return isNaN(val) ? null : val;
}

const kInputTypes = {
  BUTTON: "button",
  LABEL: "label",
  MAIN_BUTTON: "mainButton",
  POPOVER: "popover",
  SCROLLVIEW: "scrollView",
  SCRUBBER: "scrubber",
};

// The key of the Scroll View input that lists the tabs of the top window.
const kTabsScrollViewKey = "tabs-scrollview";
// Fluent key for the label of that input in the Touch Bar customization
// palette.
const kTabsScrollViewTitle = "touchbar-tabs";
// Prefix of the identifier of the input representing one tab. Identifiers
// must not contain a period: nsTouchBar builds native identifiers from the
// type and the key with -stringByAppendingPathExtension:.
const kTabInputPrefix = "tab-";
// Bezel colour of the selected tab. Selection is conveyed by the bezel colour
// alone; unselected tabs keep the default bezel.
const kSelectedTabColor = "0A84FF";
// Longest title sent to the Touch Bar. The native side also caps the width of
// a tab button, so a long title must not be able to widen it.
const kMaxTabTitleLength = 40;
// Drawn for tabs that do not have a usable icon yet.
const kDefaultFavicon = "chrome://global/skin/icons/defaultFavicon.svg";
// Icons in these schemes are decoded in the parent process, which is what
// nsTouchBarInputIcon uses (IconLoader with aIsInternalIcon). moz-remote-image:
// URLs need a content process to be decoded, so they are skipped in favour of
// browser.mIconURL, which keeps the underlying data: URI of an SVG icon.
const kLoadableIconSchemes = [
  "chrome:",
  "about:",
  "resource:",
  "data:",
  "file:",
];
// Events that change which tabs exist, their order, or what they show.
const kTabEvents = [
  "TabOpen",
  "TabClose",
  "TabSelect",
  "TabMove",
  "TabAttrModified",
  "TabHide",
  "TabShow",
];
// TabMove and TabAttrModified fire in bursts (dragging a tab, pages changing
// their title); their updates are coalesced over these windows. Every other
// event is flushed in a microtask, i.e. within the current frame.
const kTabMoveFlushDelay = 150;
const kTabAttrModifiedFlushDelay = 250;

/**
 * An object containing all implemented TouchBarInput objects.
 */
var gBuiltInInputs = {
  // The live list of tabs. Its children (one button per tab) are generated at
  // runtime by TabTouchBarList, since they depend on the tabs of the top
  // window, so this only declares the container.
  TabsScrollView: {
    key: kTabsScrollViewKey,
    title: kTabsScrollViewTitle,
    type: kInputTypes.SCROLLVIEW,
    children: [],
  },
  Back: {
    title: "back",
    image: "chrome://browser/skin/back.svg",
    type: kInputTypes.BUTTON,
    callback: () => {
      lazy.touchBarHelper.unfocusUrlbar();
      execCommand("Browser:Back");
    },
  },
  Forward: {
    title: "forward",
    image: "chrome://browser/skin/forward.svg",
    type: kInputTypes.BUTTON,
    callback: () => {
      lazy.touchBarHelper.unfocusUrlbar();
      execCommand("Browser:Forward");
    },
  },
  Reload: {
    title: "reload",
    image: "chrome://global/skin/icons/reload.svg",
    type: kInputTypes.BUTTON,
    callback: () => {
      lazy.touchBarHelper.unfocusUrlbar();
      execCommand("Browser:Reload");
    },
  },
  Home: {
    title: "home",
    image: "chrome://browser/skin/home.svg",
    type: kInputTypes.BUTTON,
    callback: () => {
      let win = lazy.BrowserWindowTracker.getTopWindow();
      win.BrowserCommands.home();
    },
  },
  Fullscreen: {
    title: "fullscreen",
    image: "chrome://browser/skin/fullscreen.svg",
    type: kInputTypes.BUTTON,
    callback: () => execCommand("View:FullScreen"),
  },
  Find: {
    title: "find",
    image: "chrome://global/skin/icons/search-glass.svg",
    type: kInputTypes.BUTTON,
    callback: () => execCommand("cmd_find"),
  },
  NewTab: {
    title: "new-tab",
    image: "chrome://global/skin/icons/plus.svg",
    type: kInputTypes.BUTTON,
    callback: () => execCommand("cmd_newNavigatorTabNoEvent"),
  },
  Sidebar: {
    title: "open-sidebar",
    image: "chrome://browser/skin/sidebar-collapsed.svg",
    type: kInputTypes.BUTTON,
    callback: () => {
      let win = lazy.BrowserWindowTracker.getTopWindow();
      win.SidebarController.toggle();
    },
  },
  AddBookmark: {
    title: "add-bookmark",
    image: "chrome://browser/skin/bookmark-hollow.svg",
    type: kInputTypes.BUTTON,
    callback: () => execCommand("Browser:AddBookmarkAs"),
  },
  ReaderView: {
    title: "reader-view",
    image: "chrome://browser/skin/reader-mode.svg",
    type: kInputTypes.BUTTON,
    callback: () => execCommand("View:ReaderView"),
    disabled: true, // Updated when the page is found to be Reader View-able.
  },
  OpenLocation: {
    key: "open-location",
    title: "open-location",
    image: "chrome://global/skin/icons/search-glass.svg",
    type: kInputTypes.MAIN_BUTTON,
    callback: () => lazy.touchBarHelper.toggleFocusUrlbar(),
  },
  // This is a special-case `type: kInputTypes.SCRUBBER` element.
  // Scrubbers are not yet generally implemented.
  // See follow-up bug 1502539.
  Share: {
    title: "share",
    image: "chrome://browser/skin/share.svg",
    type: kInputTypes.SCRUBBER,
    callback: () => execCommand("cmd_share"),
  },
  SearchPopover: {
    title: "search-popover",
    image: "chrome://global/skin/icons/search-glass.svg",
    type: kInputTypes.POPOVER,
    children: {
      SearchScrollViewLabel: {
        title: "search-search-in",
        type: kInputTypes.LABEL,
      },
      SearchScrollView: {
        key: "search-scrollview",
        type: kInputTypes.SCROLLVIEW,
        children: {
          Bookmarks: {
            title: "search-bookmarks",
            type: kInputTypes.BUTTON,
            callback: () =>
              lazy.touchBarHelper.insertRestrictionInUrlbar(
                lazy.UrlbarShared.RESTRICT_TOKENS.BOOKMARK
              ),
          },
          OpenTabs: {
            title: "search-opentabs",
            type: kInputTypes.BUTTON,
            callback: () =>
              lazy.touchBarHelper.insertRestrictionInUrlbar(
                lazy.UrlbarShared.RESTRICT_TOKENS.OPENPAGE
              ),
          },
          History: {
            title: "search-history",
            type: kInputTypes.BUTTON,
            callback: () =>
              lazy.touchBarHelper.insertRestrictionInUrlbar(
                lazy.UrlbarShared.RESTRICT_TOKENS.HISTORY
              ),
          },
          Tags: {
            title: "search-tags",
            type: kInputTypes.BUTTON,
            callback: () =>
              lazy.touchBarHelper.insertRestrictionInUrlbar(
                lazy.UrlbarShared.RESTRICT_TOKENS.TAG
              ),
          },
        },
      },
    },
  },
};

// We create a new flat object to cache strings. Since gBuiltInInputs is a
// tree, caching/retrieval of localized strings would otherwise require tree
// traversal.
var localizedStrings = {};

const kHelperObservers = new Set([
  "bookmark-icon-updated",
  "fullscreen-painted",
  "reader-mode-available",
  "touchbar-location-change",
  "quit-application",
  "intl:app-locales-changed",
  "urlbar-focus",
  "urlbar-blur",
  "browser-delayed-startup-finished",
]);

/**
 * @param {Array} aFirst
 * @param {Array} aSecond
 * @returns {boolean} Whether the two arrays hold the same strings in the same
 *          order.
 */
function sameOrder(aFirst, aSecond) {
  if (aFirst.length != aSecond.length) {
    return false;
  }
  return aFirst.every((value, index) => value === aSecond[index]);
}

/**
 * Maintains the tab list Scroll View, the row of buttons in the Touch Bar that
 * represents the tabs of the top browser window.
 *
 * Every tab gets one button whose identifier (`tab-<n>`) is stable for as long
 * as the tab exists. The list is reconciled against gBrowser.tabs rather than
 * patched from individual tab events: the events only decide when a reconcile
 * runs. A reconcile compares the state of every visible tab with what was last
 * sent and only sends the children when something changed; nsTouchBar then
 * diffs those children against the buttons it already has. An unchanged tab
 * therefore costs one comparison in JS and no native work.
 */
class TabTouchBarList {
  constructor() {
    // The window whose tabs are displayed, and its tab container.
    this._window = null;
    this._tabContainer = null;
    // Browser windows whose activation is watched, so that the list follows the
    // Touch Bar that is in use.
    this._trackedWindows = new Set();

    this._timerWindow = null;
    this._flushTimer = null;
    this._refreshQueued = false;
    this._destroyed = false;
    // Set when the native side may no longer have our children, e.g. after the
    // Touch Bar was rebuilt for another window.
    this._forceUpdate = true;

    // Tab <-> identifier bookkeeping. Touch Bar callbacks receive the
    // identifier; these maps are how a callback finds its tab again.
    this._tabToId = new Map();
    this._idToTab = new Map();
    this._idToInput = new Map();
    this._imageById = new Map();
    this._order = [];
    this._nextSeq = 0;

    this._parentInput = new TouchBarInput({
      key: kTabsScrollViewKey,
      title: kTabsScrollViewTitle,
      type: kInputTypes.SCROLLVIEW,
      children: [],
    });

    this._onTabEvent = this._onTabEvent.bind(this);
    this._onWindowFocus = this._onWindowFocus.bind(this);
    this._onWindowUnload = this._onWindowUnload.bind(this);

    this._localizeTitle();
  }

  /**
   * The Scroll View input that is handed to nsTouchBar. Its children are the
   * tab buttons, in tab order.
   */
  get parentInput() {
    return this._parentInput;
  }

  /**
   * Schedules a reconcile for the end of the current task, so that a burst of
   * events (e.g. restoring a session) results in a single update. Used for the
   * changes the user is expected to see right away.
   */
  scheduleRefresh() {
    if (this._destroyed) {
      return;
    }
    // A queued refresh reads the current state itself, so a pending timer
    // would only repeat that work.
    this._clearFlushTimer();
    if (this._refreshQueued) {
      return;
    }
    this._refreshQueued = true;
    Promise.resolve().then(() => {
      this._refreshQueued = false;
      if (!this._destroyed) {
        this._flush();
      }
    });
  }

  /**
   * Reconciles the tab list with the current window right away, without calling
   * into the native side. Used when the Touch Bar is being built: the children
   * have to be in place before nsTouchBar reads them.
   */
  refreshNow() {
    if (this._destroyed) {
      return;
    }
    let win = TouchBarHelper.window;
    if (!win || !win.gBrowser || !this._attachWindow(win)) {
      return;
    }
    this._reconcile(win.gBrowser);
  }

  /**
   * Called when a browser window finished starting up.
   *
   * @param {Window} aWindow
   *        The window that fired browser-delayed-startup-finished.
   */
  onWindowReady(aWindow) {
    if (!aWindow || !aWindow.gBrowser) {
      return;
    }
    this._trackWindow(aWindow);
    this.scheduleRefresh();
  }

  /**
   * Called when the application locales changed. The Scroll View title is a
   * localized string, which has to be fetched again.
   */
  onLocaleChanged() {
    this._parentInput.title = "";
    this._localizeTitle();
    this._forceUpdate = true;
    this.scheduleRefresh();
  }

  destroy() {
    this._destroyed = true;
    this._detachWindow();
    for (let window of this._trackedWindows) {
      window.removeEventListener("unload", this._onWindowUnload);
      window.removeEventListener("focus", this._onWindowFocus);
      window.removeEventListener("activate", this._onWindowFocus);
    }
    this._trackedWindows.clear();
  }

  /**
   * Fetches the localized label used for this input in the Touch Bar
   * customization palette.
   */
  _localizeTitle() {
    helperProto._l10n.formatValue(kTabsScrollViewTitle).then(
      title => {
        if (!title || this._destroyed) {
          return;
        }
        localizedStrings[kTabsScrollViewTitle] = title;
        if (this._parentInput.title != title) {
          this._parentInput.title = title;
          this._forceUpdate = true;
          this.scheduleRefresh();
        }
      },
      () => {
        // Localization failures are not fatal; the label just stays empty.
      }
    );
  }

  /**
   * Coalesces an update into at most one flush per aDelay milliseconds. Used
   * for events that fire in bursts and are not immediately visible.
   *
   * @param {number} aDelay
   *        The coalescing window, in milliseconds.
   */
  _scheduleFlush(aDelay) {
    if (this._destroyed || this._refreshQueued || this._flushTimer) {
      return;
    }
    let win = this._window;
    if (!win) {
      return;
    }
    this._timerWindow = win;
    this._flushTimer = win.setTimeout(() => {
      this._flushTimer = null;
      this._timerWindow = null;
      if (!this._destroyed) {
        this._flush();
      }
    }, aDelay);
  }

  _clearFlushTimer() {
    if (this._flushTimer === null) {
      return;
    }
    this._timerWindow?.clearTimeout(this._flushTimer);
    this._flushTimer = null;
    this._timerWindow = null;
  }

  _onTabEvent(event) {
    switch (event.type) {
      case "TabMove":
        // Fires for every step while a tab is dragged.
        this._scheduleFlush(kTabMoveFlushDelay);
        break;
      case "TabHide":
      case "TabShow":
        this._scheduleFlush(kTabAttrModifiedFlushDelay);
        break;
      case "TabAttrModified": {
        // Only the attributes that are displayed matter.
        let changed = event.detail?.changed;
        if (
          Array.isArray(changed) &&
          !changed.some(attr => ["label", "image", "selected"].includes(attr))
        ) {
          return;
        }
        this._scheduleFlush(kTabAttrModifiedFlushDelay);
        break;
      }
      default:
        // TabOpen, TabClose and TabSelect: the user is looking at the result.
        this.scheduleRefresh();
    }
  }

  _onWindowFocus() {
    // The top window may have changed, and the Touch Bar follows it, so the
    // window that was activated has to be read again.
    this.scheduleRefresh();
  }

  _onWindowUnload(event) {
    let window = event.currentTarget;
    this._trackedWindows.delete(window);
    if (window == this._window) {
      this._detachWindow();
    }
  }

  /**
   * Watches a browser window for activation and for closing, unless that is
   * already the case. Every window is watched, because the Touch Bar of the
   * window that is activated next has to show the tabs of that window.
   *
   * @param {Window} aWindow
   */
  _trackWindow(aWindow) {
    if (!aWindow?.gBrowser || this._trackedWindows.has(aWindow)) {
      return;
    }
    this._trackedWindows.add(aWindow);
    aWindow.addEventListener("unload", this._onWindowUnload);
    aWindow.addEventListener("focus", this._onWindowFocus);
    aWindow.addEventListener("activate", this._onWindowFocus);
  }

  /**
   * Starts listening to the tabs of aWindow, unless that is already the case.
   *
   * @param {Window} aWindow
   * @returns {boolean} Whether the window can be attached to.
   */
  _attachWindow(aWindow) {
    let tabContainer = aWindow.gBrowser?.tabContainer;
    if (!tabContainer) {
      return false;
    }
    if (aWindow == this._window && tabContainer == this._tabContainer) {
      return true;
    }

    this._detachWindow();
    this._window = aWindow;
    this._tabContainer = tabContainer;
    for (let type of kTabEvents) {
      tabContainer.addEventListener(type, this._onTabEvent);
    }
    this._trackWindow(aWindow);
    this._forceUpdate = true;
    return true;
  }

  /**
   * Stops listening to the current window and forgets its tabs. Identifiers are
   * never reused, so a native button left over from this window can never
   * resolve to a tab that is created later.
   */
  _detachWindow() {
    this._clearFlushTimer();
    if (this._tabContainer) {
      for (let type of kTabEvents) {
        this._tabContainer.removeEventListener(type, this._onTabEvent);
      }
    }
    // The window listeners stay in place: the window may be activated again
    // later, and they are removed when it closes.
    this._window = null;
    this._tabContainer = null;
    this._tabToId.clear();
    this._idToTab.clear();
    this._idToInput.clear();
    this._imageById.clear();
    this._order = [];
    this._parentInput.children = [];
  }

  /**
   * Reconciles the tab list with gBrowser.tabs and hands it to nsTouchBar.
   */
  _flush() {
    if (this._destroyed) {
      return;
    }
    let win = TouchBarHelper.window;
    if (!win || !win.gBrowser) {
      this._detachWindow();
      return;
    }
    if (!this._attachWindow(win)) {
      return;
    }

    let changed = this._reconcile(win.gBrowser);
    let baseWindow = TouchBarHelper.baseWindow;
    if (!baseWindow || (!changed && !this._forceUpdate)) {
      return;
    }
    this._forceUpdate = false;
    lazy.touchBarUpdater.updateTouchBarInputs(baseWindow, [this._parentInput]);
  }

  /**
   * Brings the children of the Scroll View in line with the current tabs.
   *
   * @param {MozTabbrowser} aTabbrowser
   * @returns {boolean} Whether anything the Touch Bar displays changed.
   */
  _reconcile(aTabbrowser) {
    let changed = false;
    let children = [];
    let order = [];
    let live = new Set();

    for (let tab of aTabbrowser.tabs) {
      // A closing tab is still in gBrowser.tabs while TabClose is dispatched.
      if (tab.closing || tab.hidden || !tab.isConnected) {
        continue;
      }
      let id = this._tabToId.get(tab);
      if (!id) {
        id = kTabInputPrefix + this._nextSeq++;
        this._tabToId.set(tab, id);
        this._idToTab.set(id, tab);
        this._idToInput.set(id, this._createTabInput(id));
        changed = true;
      }
      let input = this._idToInput.get(id);
      changed = this._updateTabInput(input, id, tab) || changed;
      order.push(id);
      children.push(input);
      live.add(id);
    }

    // Closed tabs: drop every reference so that no callback can reach them.
    for (let [id, tab] of this._idToTab) {
      if (live.has(id)) {
        continue;
      }
      this._idToTab.delete(id);
      this._tabToId.delete(tab);
      this._idToInput.delete(id);
      this._imageById.delete(id);
      changed = true;
    }

    if (!sameOrder(this._order, order)) {
      changed = true;
    }
    this._order = order;
    this._parentInput.children = children;
    return changed;
  }

  /**
   * Creates the button input for a tab that was not displayed before.
   *
   * @param {string} aId
   *        The identifier of the tab.
   * @returns {TouchBarInput}
   */
  _createTabInput(aId) {
    let input = new TouchBarInput({
      key: aId,
      image: kDefaultFavicon,
      type: `${kInputTypes.SCROLLVIEW}-${kInputTypes.BUTTON}`,
    });
    // The callback captures the identifier only. The tab is looked up when the
    // button is touched, so a tab that went away meanwhile is harmless.
    input.callback = () => this._activateTab(aId);
    return input;
  }

  /**
   * Updates one tab button from its tab.
   *
   * @param {TouchBarInput} aInput
   * @param {string} aId
   * @param {MozTabbrowserTab} aTab
   * @returns {boolean} Whether the input changed.
   */
  _updateTabInput(aInput, aId, aTab) {
    let changed = false;

    let title = this._tabTitle(aTab);
    if (aInput.title != title) {
      aInput.title = title;
      changed = true;
    }

    let image = this._tabImage(aTab);
    if (this._imageById.get(aId) != image) {
      this._imageById.set(aId, image);
      aInput.image = image;
      changed = true;
    }

    // The selected tab is highlighted with the accent colour, every other tab
    // keeps the default bezel.
    let color = aTab.selected ? kSelectedTabColor : "";
    if (aInput.color != hexToInt(color)) {
      aInput.color = color;
      changed = true;
    }

    return changed;
  }

  /**
   * @param {MozTabbrowserTab} aTab
   * @returns {string} The title to display, shortened for the Touch Bar.
   */
  _tabTitle(aTab) {
    let title = (aTab.label || "").replace(/\s+/gu, " ").trim();
    if (!title) {
      return "";
    }
    if (title.length > kMaxTabTitleLength) {
      title = title.slice(0, kMaxTabTitleLength).trimEnd() + "\u2026";
    }
    return title;
  }

  /**
   * @param {MozTabbrowserTab} aTab
   * @returns {string} A URL for the tab icon that the parent process can
   *          decode, falling back to the generic favicon.
   */
  _tabImage(aTab) {
    let browser = aTab.linkedBrowser;
    for (let url of [aTab.getAttribute("image"), browser?.mIconURL]) {
      if (url && kLoadableIconSchemes.some(scheme => url.startsWith(scheme))) {
        return url;
      }
    }
    return kDefaultFavicon;
  }

  /**
   * Selects the tab a Touch Bar button stands for, if it still exists.
   *
   * @param {string} aId
   *        The identifier of the tab.
   */
  _activateTab(aId) {
    let tab = this._idToTab.get(aId);
    if (!tab) {
      return;
    }
    let tabbrowser = tab.ownerGlobal?.gBrowser;
    // The tab may have been closed, hidden or adopted by another window since
    // the button was created.
    if (!tabbrowser || tab.closing || tab.hidden || !tab.isConnected) {
      return;
    }
    if (
      !tab.linkedBrowser ||
      tabbrowser.getTabForBrowser(tab.linkedBrowser) != tab
    ) {
      return;
    }
    tabbrowser.selectedTab = tab;
  }
}

/**
 * JS-implemented TouchBarHelper class.
 * Provides services to the Mac Touch Bar.
 */
export class TouchBarHelper {
  constructor() {
    for (let topic of kHelperObservers) {
      Services.obs.addObserver(this, topic);
    }
    // We cache our search popover since otherwise it is frequently
    // created/destroyed for the urlbar-focus/blur events.
    this._searchPopover = this.getTouchBarInput("SearchPopover");

    // The tab list is not rebuilt for every update: it keeps the inputs of the
    // tabs it already displayed so that nsTouchBar can update them in place.
    this._tabList = new TabTouchBarList();

    this._inputsNotUpdated = new Set();
  }

  destructor() {
    this._searchPopover = null;
    if (this._tabList) {
      this._tabList.destroy();
      this._tabList = null;
    }
    for (let topic of kHelperObservers) {
      Services.obs.removeObserver(this, topic);
    }
  }

  get activeUrl() {
    if (!TouchBarHelper.window) {
      return "";
    }
    let tabbrowser = TouchBarHelper.window.gBrowser;
    if (tabbrowser) {
      return tabbrowser.selectedBrowser.currentURI.spec;
    }
    return "";
  }

  get activeTitle() {
    if (!TouchBarHelper.window) {
      return "";
    }
    let tabbrowser = TouchBarHelper.window.gBrowser;
    if (tabbrowser) {
      return tabbrowser.selectedBrowser.contentTitle;
    }
    return "";
  }

  get allItems() {
    let layoutItems = Cc["@mozilla.org/array;1"].createInstance(
      Ci.nsIMutableArray
    );

    let window = TouchBarHelper.window;
    if (
      !window ||
      !window.isChromeWindow ||
      window.document.documentElement.getAttribute("windowtype") !=
        "navigator:browser"
    ) {
      return layoutItems;
    }

    // Every input must be updated at least once so that all assets (titles,
    // icons) are loaded. We keep track of which inputs haven't updated and
    // run an update on them ASAP.
    this._inputsNotUpdated.clear();

    for (let inputName of Object.keys(gBuiltInInputs)) {
      let input = this.getTouchBarInput(inputName);
      if (!input) {
        continue;
      }
      this._inputsNotUpdated.add(inputName);
      layoutItems.appendElement(input);
    }

    // New tabs may have been opened while the bar was being built.
    this._tabList?.scheduleRefresh();

    return layoutItems;
  }

  static get window() {
    return lazy.BrowserWindowTracker.getTopWindow();
  }

  get document() {
    if (!TouchBarHelper.window) {
      return null;
    }
    return TouchBarHelper.window.document;
  }

  get isUrlbarFocused() {
    if (!TouchBarHelper.window || !TouchBarHelper.window.gURLBar) {
      return false;
    }
    return TouchBarHelper.window.gURLBar.focused;
  }

  toggleFocusUrlbar() {
    if (this.isUrlbarFocused) {
      this.unfocusUrlbar();
    } else {
      execCommand("Browser:OpenLocation");
    }
  }

  unfocusUrlbar() {
    if (!this.isUrlbarFocused) {
      return;
    }
    TouchBarHelper.window.gURLBar.blur();
  }

  static get baseWindow() {
    return TouchBarHelper.window
      ? TouchBarHelper.window.docShell.treeOwner.QueryInterface(
          Ci.nsIBaseWindow
        )
      : null;
  }

  getTouchBarInput(inputName) {
    if (inputName == "SearchPopover" && this._searchPopover) {
      return this._searchPopover;
    }

    // The tab list keeps one input per tab for the lifetime of the tab, so it
    // hands out the same object on every call.
    if (inputName == "TabsScrollView" && this._tabList) {
      this._tabList.refreshNow();
      return this._tabList.parentInput;
    }

    if (!inputName || !gBuiltInInputs.hasOwnProperty(inputName)) {
      return null;
    }

    let inputData = gBuiltInInputs[inputName];

    let item = new TouchBarInput(inputData);

    // Skip localization if there is already a cached localized title or if
    // no title is needed.
    if (
      !inputData.hasOwnProperty("title") ||
      localizedStrings[inputData.title]
    ) {
      return item;
    }

    // Async l10n fills in the localized input labels after the initial load.
    this._l10n.formatValue(inputData.title).then(result => {
      item.title = result;
      localizedStrings[inputData.title] = result; // Cache result.
      // Checking TouchBarHelper.window since this callback can fire after all windows are closed.
      if (TouchBarHelper.window) {
        if (this._inputsNotUpdated) {
          this._inputsNotUpdated.delete(inputName);
        }
        lazy.touchBarUpdater.updateTouchBarInputs(TouchBarHelper.baseWindow, [
          item,
        ]);
      }
    });

    return item;
  }

  /**
   * Fetches a specific Touch Bar Input by name and updates it on the Touch Bar.
   *
   * @param {...*} inputNames
   *        A key/keys to a value/values in the gBuiltInInputs object in this file.
   */
  _updateTouchBarInputs(...inputNames) {
    if (!TouchBarHelper.window || !inputNames.length) {
      return;
    }

    let inputs = [];
    for (let inputName of new Set([...inputNames, ...this._inputsNotUpdated])) {
      let input = this.getTouchBarInput(inputName);
      if (!input) {
        continue;
      }

      this._inputsNotUpdated.delete(inputName);
      inputs.push(input);
    }

    lazy.touchBarUpdater.updateTouchBarInputs(
      TouchBarHelper.baseWindow,
      inputs
    );
  }

  /**
   * Inserts a restriction token into the Urlbar ahead of the current typed
   * search term.
   *
   * @param {string} restrictionToken
   *        The restriction token to be inserted into the Urlbar. Preferably
   *        sourced from RESTRICT_TOKENS.
   */
  insertRestrictionInUrlbar(restrictionToken) {
    if (!TouchBarHelper.window) {
      return;
    }
    let searchString = "";
    if (
      TouchBarHelper.window.gURLBar.getAttribute("pageproxystate") != "valid"
    ) {
      searchString = TouchBarHelper.window.gURLBar.lastSearchString.trimStart();
      if (
        Object.values(lazy.UrlbarShared.RESTRICT_TOKENS).includes(
          searchString[0]
        )
      ) {
        searchString = searchString.substring(1).trimStart();
      }
    }

    TouchBarHelper.window.gURLBar.search(
      `${restrictionToken} ${searchString}`,
      { searchModeEntry: "touchbar" }
    );
  }

  observe(subject, topic, data) {
    switch (topic) {
      case "browser-delayed-startup-finished":
        this._tabList?.onWindowReady(subject);
        break;
      case "touchbar-location-change": {
        let updatedInputs = ["Back", "Forward"];
        gBuiltInInputs.Back.disabled =
          !TouchBarHelper.window.gBrowser.canGoBack;
        gBuiltInInputs.Forward.disabled =
          !TouchBarHelper.window.gBrowser.canGoForward;
        if (subject.QueryInterface(Ci.nsIWebProgress)?.isTopLevel) {
          // ReaderView button is disabled on every toplevel location change
          // since Reader View must determine if the new page can be Reader
          // Viewed.
          updatedInputs.push("ReaderView");
          gBuiltInInputs.ReaderView.disabled = !data.startsWith("about:reader");
        }
        this._updateTouchBarInputs(...updatedInputs);
        break;
      }
      case "fullscreen-painted":
        if (TouchBarHelper.window.document.fullscreenElement) {
          gBuiltInInputs.OpenLocation.title = "touchbar-fullscreen-exit";
          gBuiltInInputs.OpenLocation.image =
            "chrome://browser/skin/fullscreen-exit.svg";
          gBuiltInInputs.OpenLocation.callback = () => {
            TouchBarHelper.window.windowUtils.exitFullscreen();
          };
        } else {
          gBuiltInInputs.OpenLocation.title = "open-location";
          gBuiltInInputs.OpenLocation.image =
            "chrome://global/skin/icons/search-glass.svg";
          gBuiltInInputs.OpenLocation.callback = () =>
            execCommand("Browser:OpenLocation", "OpenLocation");
        }
        this._updateTouchBarInputs("OpenLocation");
        break;
      case "bookmark-icon-updated":
        gBuiltInInputs.AddBookmark.image =
          data == "starred"
            ? "chrome://browser/skin/bookmark.svg"
            : "chrome://browser/skin/bookmark-hollow.svg";
        this._updateTouchBarInputs("AddBookmark");
        break;
      case "reader-mode-available":
        gBuiltInInputs.ReaderView.disabled = false;
        this._updateTouchBarInputs("ReaderView");
        break;
      case "urlbar-focus":
        if (!this._searchPopover) {
          this._searchPopover = this.getTouchBarInput("SearchPopover");
        }
        lazy.touchBarUpdater.showPopover(
          TouchBarHelper.baseWindow,
          this._searchPopover,
          true
        );
        break;
      case "urlbar-blur":
        if (!this._searchPopover) {
          this._searchPopover = this.getTouchBarInput("SearchPopover");
        }
        lazy.touchBarUpdater.showPopover(
          TouchBarHelper.baseWindow,
          this._searchPopover,
          false
        );
        break;
      case "intl:app-locales-changed":
        this._searchPopover = null;
        localizedStrings = {};
        this._tabList?.onLocaleChanged();

        // This event can fire before this._l10n updates to switch languages,
        // so all the new translations are in the old language. To avoid this,
        // we need to reinitialize this._l10n.
        this._l10n = new Localization(["browser/touchbar/touchbar.ftl"]);
        helperProto._l10n = this._l10n;

        this._updateTouchBarInputs(...Object.keys(gBuiltInInputs));
        break;
      case "quit-application":
        this.destructor();
        break;
    }
  }
}

const helperProto = TouchBarHelper.prototype;
helperProto.QueryInterface = ChromeUtils.generateQI(["nsITouchBarHelper"]);
helperProto._l10n = new Localization(["browser/touchbar/touchbar.ftl"]);

/**
 * A representation of a Touch Bar input.
 *
 *     @param {object} input
 *            An object representing a Touch Bar Input.
 *            Contains listed properties.
 *     @param {string} input.title
 *            The lookup key for the button's localized text title.
 *     @param {string} input.image
 *            A URL pointing to an SVG internal to Firefox.
 *     @param {string} input.type
 *            The type of Touch Bar input represented by the object.
 *            Must be a value from kInputTypes.
 *     @param {Function} input.callback
 *            A callback invoked when a touchbar item is touched.
 *     @param {string} [input.color]
 *            A string in hex format specifying the button's background color.
 *            If omitted, the default background color is used.
 *     @param {bool} [input.disabled]
 *            If `true`, the Touch Bar input is greyed out and inoperable.
 *     @param {Array} [input.children]
 *            An array of input objects that will be displayed as children of
 *            this input. Available only for types KInputTypes.POPOVER and
 *            kInputTypes.SCROLLVIEW.
 */
export class TouchBarInput {
  constructor(input) {
    this._key = input.key || input.title;
    this._title = localizedStrings[input.title] || "";
    this._image = input.image;
    this._type = input.type;
    this._callback = input.callback;
    this._color = hexToInt(input.color);
    this._disabled = input.hasOwnProperty("disabled") ? input.disabled : false;
    if (input.children) {
      this._children = [];
      let toLocalize = [];
      for (let childData of Object.values(input.children)) {
        let initializedChild = new TouchBarInput(childData);
        if (!initializedChild) {
          continue;
        }
        // Children's types are prepended by the parent's type. This is so we
        // can uniquely identify a child input from a standalone input with
        // the same name. (e.g. a button called "back" in a popover would be a
        // "popover-button.back" vs. a "button.back").
        initializedChild.type = input.type + "-" + initializedChild.type;
        this._children.push(initializedChild);
        // Skip l10n for inputs without a title or those already localized.
        if (childData.title && !localizedStrings[childData.title]) {
          toLocalize.push(initializedChild);
        }
      }
      this._localizeChildren(toLocalize);
    }
  }

  get key() {
    return this._key;
  }
  get title() {
    return this._title;
  }
  set title(title) {
    this._title = title;
  }
  get image() {
    return this._image ? Services.io.newURI(this._image) : null;
  }
  set image(image) {
    this._image = image;
  }
  get type() {
    return this._type == "" ? "button" : this._type;
  }
  set type(type) {
    this._type = type;
  }
  get callback() {
    return this._callback;
  }
  set callback(callback) {
    this._callback = callback;
  }
  get color() {
    return this._color;
  }
  set color(color) {
    this._color = hexToInt(color);
  }
  get disabled() {
    return this._disabled || false;
  }
  set disabled(disabled) {
    this._disabled = disabled;
  }
  get children() {
    if (!this._children) {
      return null;
    }
    let children = Cc["@mozilla.org/array;1"].createInstance(
      Ci.nsIMutableArray
    );
    for (let child of this._children) {
      children.appendElement(child);
    }
    return children;
  }
  set children(children) {
    // Replaces the children with already initialized inputs. Unlike the
    // `children` constructor property, which describes new children, this is
    // used to push the current state of an input whose children change at
    // runtime (see TabTouchBarList).
    this._children = children;
  }

  /**
   * Apply Fluent l10n to child inputs.
   *
   * @param {Array} children
   *   An array of initialized TouchBarInputs.
   */
  async _localizeChildren(children) {
    if (!children || !children.length) {
      return;
    }

    let titles = await helperProto._l10n.formatValues(
      children.map(child => ({ id: child.key }))
    );
    // In the TouchBarInput constuctor, we filtered so children contains only
    // those inputs with titles to be localized. We can be confident that the
    // results in titles match up with the inputs to be localized.
    children.forEach(function (child, index) {
      child.title = titles[index];
      localizedStrings[child.key] = child.title;
    });

    lazy.touchBarUpdater.updateTouchBarInputs(
      TouchBarHelper.baseWindow,
      children
    );
  }
}

TouchBarInput.prototype.QueryInterface = ChromeUtils.generateQI([
  "nsITouchBarInput",
]);
