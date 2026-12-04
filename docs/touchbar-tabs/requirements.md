# Firefox macOS Touch Bar 实时标签页列表 — 需求规格

| 项 | 值 |
|---|---|
| 文档版本 | v1.0 |
| 日期 | 2026-12-05 |
| 作者 | requirements-analyst（Team firefox-touchbar-tabs，task t1） |
| 源码基线 | Melieahs/firefox `main` @ `4158417d`（blob:none 稀疏检出） |
| 代码根 | `/Users/cyu/Documents/firefox-src/firefox` |
| 状态 | 开发前调查完成；7 条验收标准由 Captain 提供原文；实现方案待架构设计 |

## 1. 目标与范围

将 Firefox macOS 原生 Touch Bar 的默认布局改造为「实时标签页列表」：

- 默认显示（无需用户配置）一个可横向滚动的标签页列表；
- 每个标签页显示 favicon + 简短标题 + 活动选中态；
- 点击标签页按钮切换标签页；
- 跟随标签页新增 / 关闭 / 重命名（标题变化）/ 排序实时同步；
- 保留 Firefox 原生 Touch Bar 外观与新建标签页按钮；
- 不引入第三方管理器，不替换系统 Touch Bar，只使用 Firefox 自身既有 AppKit Touch Bar 实现（`browser/components/touchbar/MacTouchBar.sys.mjs` + `widget/cocoa/nsTouchBar.mm`）。

### 1.1 用户 7 条验收标准（原文，逐字采用）

| 编号 | 原文 |
|---|---|
| AC1 | Touch Bar 默认显示标签页列表。 |
| AC2 | 可以直接点击切换标签页。 |
| AC3 | 标签页新增、关闭、重命名、排序后自动同步。 |
| AC4 | 当前活动标签页始终正确高亮。 |
| AC5 | 新建按钮正常工作。 |
| AC6 | 保留 Firefox 原生 Touch Bar 外观。 |
| AC7 | 不影响浏览器普通键盘、鼠标和触控板操作。 |

### 1.2 用户补充约束（硬性）

1. 不开发第三方 Touch Bar 管理器，不使用 MTMR / BetterTouchTool，不替换系统 Touch Bar，必须使用 Firefox 自身既有 AppKit Touch Bar 实现。
2. 主布局 = 一个实时标签页滚动列表 + 一个新建标签页按钮 + 必要时左右滚动操作。
3. 尽量利用系统原生 ScrollView，不自绘模拟 Touch Bar。
4. 每标签页显示 favicon + 简短标题 + 活动选中态；空间不足时优先保 favicon 和短标题。
5. 交互覆盖：点击切换 / 新建按钮 / 关闭移除 / 新建后更新 / 标题变化更新 / favicon 加载后更新图标 / 切换后更新选中态 / 拖动排序同步。
6. 更新须监听现有标签页事件，禁止定时轮询全列表。
7. 避免每次无条件重建整个 NSTouchBar。
8. 视觉：原生控件风格、图标 Retina 清晰不模糊、活动态明显但克制、按钮不过大、大量标签页不卡顿、注意容器生命周期防止失效回调。

## 2. 现状调查（代码基线）

### 2.1 架构总览

Firefox Touch Bar 实现分两层：

- JS 层 `browser/components/touchbar/MacTouchBar.sys.mjs`（683 行）：定义 `gBuiltInInputs`（输入清单、标题、图标、回调）与 `TouchBarHelper` / `TouchBarInput`，通过 XPCOM 接口暴露给原生层，并通过 `nsITouchBarUpdater` 请求更新。
- AppKit/Cocoa 层 `widget/cocoa/`：`nsTouchBar`（NSTouchBar 子类兼 delegate）、`TouchBarInput`（属性容器）、`nsTouchBarUpdater`（window → touchBar 更新入口）、`nsTouchBarInputIcon`（16pt / 2x 图标加载）；由 `nsCocoaWindow.mm` 的 `makeTouchBar` 在系统请求时实例化。

数据流：

1. `initWithInputs:nil` → `mTouchBarHelper->GetAllItems()` 取 `gBuiltInInputs` 全部输入 → 生成 `mappedLayoutItems`、`customizationAllowedItemIdentifiers`、硬编码 `defaultItemIdentifiers`。
2. 系统按 `defaultItemIdentifiers` 调 `touchBar:makeItemForIdentifier:` 创建 `NSCustomTouchBarItem` / `NSPopoverTouchBarItem` / `NSTextField`；`kScrollView` 在 `makeItemForIdentifier` 内调用 `updateScrollView` 创建 `NSScrollView`。
3. 触摸按钮 → `touchBarAction:` 从 `mappedLayoutItems` 取 `TouchBarInput` → `callback->OnCommand()` 回到 JS。
4. JS 侧属性变化 → `nsITouchBarUpdater.updateTouchBarInputs(aWindow, inputs)` → `nsTouchBar.updateItem:` 按 identifier 更新对应 item。

### 2.2 JS 层现状（`browser/components/touchbar/MacTouchBar.sys.mjs`）

- `kInputTypes`（64-71 行）：`button`、`label`、`mainButton`、`popover`、`scrollView`、`scrubber`。
- `gBuiltInInputs`（76-218 行）为静态对象，共 13 项：`Back`(77)、`Forward`(86)、`Reload`(95)、`Home`(104)、`Fullscreen`(113)、`Find`(119)、`NewTab`(125)、`Sidebar`(131)、`AddBookmark`(140)、`ReaderView`(146)、`OpenLocation`(153)、`Share`(163)、`SearchPopover`(169)。
  - `SearchPopover.children` 含 `SearchScrollViewLabel`（LABEL）与 `SearchScrollView`（`key: search-scrollview`，SCROLLVIEW），后者 children 为 `Bookmarks` / `History` / `OpenTabs` / `Tags` 四个 BUTTON，回调调 `touchBarHelper.insertRestrictionInUrlbar`。
- `TouchBarHelper`（240-537 行）：
  - `static get window()`（313-315）返回 `BrowserWindowTracker.getTopWindow()`，即**始终是顶层浏览器窗口**，不区分事件来源窗口。
  - `get allItems`（281-311）：只遍历 `Object.keys(gBuiltInInputs)`；顶层窗口不存在或 `windowtype != navigator:browser` 时返回空 `nsIMutableArray`；重置 `_inputsNotUpdated`。
  - `getTouchBarInput(name)`（354-392）：非 `gBuiltInInputs` 键返回 `null`；`SearchPopover` 有缓存；构造 `TouchBarInput` 后异步 `l10n.formatValue(title)` 再 `updateTouchBarInputs(baseWindow,[item])`。
  - `_updateTouchBarInputs(...names)`（400-420）：合并 `_inputsNotUpdated` 后逐个 `getTouchBarInput` 并 `updateTouchBarInputs`。**没有动态注册 / 删除输入的公开入口**。
  - `baseWindow`（346-352）= `TouchBarHelper.window.docShell.treeOwner` 转 `nsIBaseWindow`，同样绑定顶层窗口。
- `TouchBarInput`（568-679 行）：
  - `this._key = input.key || input.title`（570）：key 缺省用 title，是 identifier 的 `[KEY]` 来源。
  - children（577-597）：`new TouchBarInput(childData)` 后执行 `initializedChild.type = input.type + "-" + initializedChild.type`（589），例如 `scrollView-button`、`popover-label`；因此子项类型是「父类型前缀 + 自身类型」，原生侧 `TouchBarInputBaseType` 用 `hasSuffix` 判断基础类型（nsTouchBarInput.mm:42-54）。
  - `children` getter（639-650）：每次**新建 `nsIMutableArray` 副本**返回，内部 `_children` 无法通过接口增删；**无 `addChild` / `removeChild`**。
  - `_localizeChildren`（658-678）：异步本地化后 `updateTouchBarInputs(baseWindow, children)`；子标题用 `child.key` 作 Fluent id。

### 2.3 AppKit 层 `widget/cocoa/nsTouchBar.mm` 现状

- 常量（24-31）：`kInputSpacing=8`、`kScrollViewButtonWidth=144`、`kInputIconSize=16`、`MAIN_BUTTON_WIDTH=256`。
- `initWithInputs:(nil)`（39-139）：
  - `customizationIdentifier = "com.mozilla.firefox.touchbar.defaultbar"`（57-58）；注释明确变更会重置所有用户自定义布局。
  - 遍历 `GetAllItems` 生成 `orderedIdentifiers` 与 `mappedLayoutItems`，末尾追加 `NSTouchBarItemIdentifierFlexibleSpace` 作 `customizationAllowedItemIdentifiers`（69-104）。
  - `defaultItemIdentifiers` 硬编码 7 项（106-116）：`button.back`、`button.forward`、`button.reload`、`mainButton.open-location`、`button.new-tab`、`scrubber.share`、`popover.search-popover`。
  - 预加载 Share scrubber 图标（118-126，`loadIconForInput:forItem:nil`，应对 customization palette 同步取图，bug 1619333）。
  - 非 nil 分支（127-135）：仅用传入 inputs 建**不可自定义**的 bar（popover 的 popoverTouchBar 走此路径）。
- `makeItemForIdentifier:`（149-211）：
  - 查 `mappedLayoutItems`，无则返回 nil；
  - `kScrubber` 仅支持 `scrubber.share`（160-168）；
  - `kPopover` 创建 `NSPopoverTouchBarItem`，`popoverTouchBar` **只在创建时**以 `[[nsTouchBar alloc] initWithInputs:[input children]]` 设置一次（170-181，注释说明每次更新重建代价高）；
  - `kScrollView` 创建 `NSCustomTouchBarItem` 后调用 `updateScrollView`（188-190）；
  - `kLabel` 创建 `NSTextField`；`button` / `mainButton` 共用 `NSButton(target:self, action:touchBarAction:)`。
- `updateItem:`（213-264）：
  - identifier 不在 `mappedLayoutItems` 时先 `maybeUpdateScrollViewChild`、再 `maybeUpdatePopoverChild`，否则返回 false（**新 identifier 不会自动出现在 bar 上**）。
  - 命中后 `replaceMappedLayoutItem`，按 baseType 调 `updateButton` / `updateMainButton` / `updateScrollView` / `updatePopover`（并对 popover children 递归 `updateItem`）/ `updateLabel`。
- `maybeUpdateScrollViewChild:`（284-315）：
  - 仅当 `scrollViewButtons[identifier]` 已存在才更新该按钮（`updateMainButton` + 宽度约束 >= max(title 宽 + 16 + 8, 144)）；
  - 在各 ScrollView 的 children 数组中按 identifier 替换 `TouchBarInput` 对象；
  - **不会新增 / 删除子按钮**。
- `updateScrollView:`（413-484）——当前 SCROLLVIEW 的核心实现：
  - 每次调用都新建 `documentView`（425-426）与新的 `NSScrollView`（477-478），遍历 `[input children]`；
  - **跳过 `baseType != kButton` 的子项**（434-437）；
  - 每个 child 新建 `NSCustomTouchBarItem` + `NSButton`，`updateMainButton`（446-447），宽度约束 `>= max(attributedTitle 宽 + 16 + 8, 144)`（448-452）；
  - 存入 `self.scrollViewButtons[identifier]`（454；**旧条目未清理**，仅同 key 覆盖）；
  - identifier 去掉非字母数字后作 visual format 的 layout key（429-432、459-467），拼 `H:|-8-[key]-8-...|`；
  - size 初始 `(8,30)`，每个按钮 += `8 + buttonSize`（428、468）；最后 `aScrollViewItem.view = scrollView`（483）。
  - **后果**：任一子按钮或父项更新都会整体重建 `NSScrollView`（滚动位置 / 视图复用丢失、O(n) 重建、每个 child 重新走 `updateMainButton` → `loadIconForInput` 异步重载图标）。
- `touchBarAction:`（533-552）：从 objc associated object 取 identifier → `mappedLayoutItems[identifier]` → `callback->OnCommand()`；无 callback 仅 `NSLog`。
- `updateButton:`（321-350）：`button.title`、`setImagePosition:NSImageOnly` + `loadIconForInput` + `accessibilityLabel`、`setEnabled`、`bezelColor`。
- `releaseJSObjects`（575-597）：窗口销毁时递归 popover（仅 children 非空才递归，避免默认 bar 的 search-popover 无限循环），清理 icon / callback / imageURI。

### 2.4 `nsTouchBarInput.mm` / `nsTouchBarUpdater.mm` / `nsTouchBarInputIcon.mm` / IDL

- **identifier 规则**（nsTouchBarInput.mm:225-233）：
  - `nativeIdentifierWithType:withKey:` = `kTouchBarBaseIdentifier` + `.` + `type` + `.` + `key`；
  - `kTouchBarBaseIdentifier = com.mozilla.firefox.touchbar`（nsTouchBar.h:13-14）；
  - `nativeIdentifier`（58-60）用 `mType` 与 `self.key`；子项 type 已由 JS 侧加父前缀（见 2.2），例如 `scrollView-button.<key>`；
  - `shareScrubberIdentifier`（254-256）= `scrubber.share`；`searchPopoverIdentifier`（258-261）= `popover.search-popover`；
  - **所有 identifier 必须全局唯一**（docs/index.md:291-294）；layout key 还会去掉非字母数字（nsTouchBar.mm:459-461）。
- **`nsTouchBarUpdater`**（20-58）：
  - `updateTouchBarInputs(aWindow, inputs)`：`sTouchBarIsInitialized` 为 false 或 window 为空时**直接返回 NS_OK**（22-24）；`GetCocoaWindow` 取 `aWindow->GetMainWidget()->GetNativeData(NS_NATIVE_WINDOW)`（99-109）；仅当 `[cocoaWin respondsToSelector:@selector(touchBar)]` 才遍历 inputs，按 identifier 跳过 Share scrubber（43-48），其余 `initWithXPCOM` 后 `[(nsTouchBar*)cocoaWin.touchBar updateItem:]`（50-53）。
  - `showPopover`（60-85）经 `mappedLayoutItems` 查 popover 再 show / dismiss；`enterCustomizeMode`（87-91）调 `[NSApp toggleTouchBarCustomizationPalette:]`。
  - `sTouchBarIsInitialized`（nsCocoaWindow.mm:117）仅在 `makeTouchBar`（8825-8852）创建 `nsTouchBar` 时置 YES（8830）。
- **`nsTouchBarInputIcon`**（24-25、91-145、153-173）：
  - `kIconHeight=16`、`kHiDPIScalingFactor=2.0`；注释：所有 Touch Bar 都是 Retina，只请求 @2x；`OnComplete` 以 16pt / 2x 生成 `NSImage`；
  - `SetupIcon`：同一 URI 且已有缓存图像时**同步** `ApplyIcon`（104-112）；否则清缓存、`IconLoader::LoadIcon(aIconURI, mDocument, true /* aIsInternalIcon */)`（131-132）；失败 `ApplyIcon(nil)` 清空（133-138）；首次加载前设 16pt 占位图（125-129）；
  - `SetItem`（37-60）按 identifier / baseType 绑定 `mButton` / `mShareScrubber` / `mPopoverItem`；`ApplyIcon`（62-66）分派 `setImage` / `setButtonImage` / `setCollapsedRepresentationImage`。
- **IDL**：
  - `nsITouchBarInput`（19-78）：只读 `key`；读写 `title`、`image`(nsIURI)、`type`、`callback`、`color`、`disabled`、`children`(nsIArray)；类型说明明确 `scrollView` 的 children 为若干 button（51-53）。
  - `nsITouchBarHelper`（14-65）：`activeUrl`、`activeTitle`、`isUrlbarFocused`、`toggleFocusUrlbar()`、`unfocusUrlbar()`、`allItems`、`document`、`getTouchBarInput(aInputName)`（测试用）、`insertRestrictionInUrlbar(aToken)`。
  - `nsITouchBarUpdater`（13-42）：`updateTouchBarInputs(aWindow, aInputs)`、`enterCustomizeMode()`、`isTouchBarInitialized()`、`setTouchBarInitialized()`（测试用）、`showPopover(aWindow, aPopover, aShowing)`。

### 2.5 `kInputTypes.SCROLLVIEW` 现有实现与限制（重点）

| 限制 | 事实与出处 | 对标签页列表的影响 |
|---|---|---|
| children 静态定义 | children 只能来自 `gBuiltInInputs` 内静态对象（MacTouchBar.sys.mjs:76-218、577-597）；`TouchBarInput.children` getter 返回副本，无 addChild / removeChild（639-650）；`getTouchBarInput` 只接受 `gBuiltInInputs` 的键（354-361） | 不能靠现有 API 在运行时向 ScrollView 添加 / 删除标签页子项；必须扩展 JS / 原生接口 |
| 更新即整体重建 | `updateScrollView` 每次新建 documentView + NSScrollView（nsTouchBar.mm:424-483） | 每次标签页变化都重建会导致滚动位置丢失、O(n) 重建、图标重载；需要增量更新或受控重建 |
| 子项类型限制 | `updateScrollView` 跳过 `baseType != kButton` 的子项（434-437）；docs 明确 ScrollView children 只能 BUTTON（docs/index.md:88-93） | 标签页项必须是 button（可带 image + title），不能放 label 或嵌套 scrollView |
| 不支持动态增删子项 | `maybeUpdateScrollViewChild` 仅在 `scrollViewButtons[identifier]` 已存在时更新，不新增 / 删除（284-315）；`updateItem` 对未知 identifier 返回 false（225-233） | 新增标签页不会自动出现；关闭标签页不会自动消失；必须新增子项增删路径或重建 |
| 子项 identifier 规则 | `com.mozilla.firefox.touchbar.<type>.<key>`，子项 type 为父 type 前缀（`scrollView-button.<key>`）（nsTouchBarInput.mm:225-233；MacTouchBar.sys.mjs:589） | 每个标签页需稳定且唯一的 key；layout key 剥离非字母数字（nsTouchBar.mm:459-461）；key 冲突会覆盖 |
| 子项布局 | 每个按钮宽度 >= max(title 宽 + 16 + 8, 144)，用 visual format 横向排列（448-476） | 标签页多时总宽线性增长；需横向滚动；标题过长会撑宽 |
| 子项视图缓存不清理 | `scrollViewButtons` 只覆盖同 key，旧条目残留（454） | 大量开关标签页会累积旧 NSCustomTouchBarItem，需显式清理或复用 |
| 父项整体替换 | `updateItem` 命中 kScrollView 时调 `updateScrollView` 替换 `aScrollViewItem.view`（246-249） | 更新父项等于重建整个滚动列表 |
| size / 滚动配置 | size 初始 `(8,30)`，宽度随按钮累加（428、468）；未设置 `hasHorizontalScroller` 等 | 滚动依赖 NSScrollView 默认行为 / 手势，需真机验证 |

### 2.6 标签页事件与属性 API 清单

**集合语义**（`browser/components/tabbrowser/Tabbrowser.sys.mjs`）：

- `gBrowser.tabs`（599-601）= `tabContainer.allTabs`，含 hidden、折叠组内、closing、Firefox View tab；
- `openTabs`（679-681）排除 closing 与 Firefox View；`nonHiddenTabs`（686-688）再排除 hidden；`visibleTabs`（693-695）再排除折叠组内 tab；
- `selectedTab`（741-743）；`pinnedTabCount`（702-709）。

**事件**（均在 tab 元素上 dispatch，bubbles；可在 `gBrowser.tabContainer` 监听，`tabs.mjs:58-96` 即如此）：

| 事件 | 派发源（Tabbrowser.sys.mjs 行号） | detail | 触发时机 | 可读取状态 |
|---|---|---|---|---|
| TabOpen | `#fireTabOpen` 5944-5951 | 空对象或 eventDetail | 新 tab 插入、`initializing=false` 后；首个标签页不派发 | `tab.label`、`tab.image`（初始可能为空）、`tab.selected`、`tab.index` |
| TabClose | 7180-7189 | `{adoptedBy, skipSessionStore, inMultiselection, metricsContext}` | `tab.closing=true`（7139）后、teardown 前；注释保证监听器可检查 tab（7176-7179） | `tab.closing===true`；label / image 仍可读；`tab.pinned`、`tab.selected` |
| TabSelect | 2286-2295 | `{previousTab, previousTabInAdoptedSplitView}` | 选中变化（previewMode 不派发，2282）；随后 `_tabAttrModified(..., ["selected"])`（2300-2301） | `tab.selected` / `visuallyselected`（tab.mjs:248-268）、`gBrowser.selectedTab` |
| TabAttrModified | `_tabAttrModified` 2597-2610 | `{changed:[attr...]}` | 属性变化；**`tab.closing` 时直接 return（2598-2600）** | 被改属性（常见 `label`、`image`、`selected`、`visuallyselected`、`muted`、`soundplaying`） |
| TabMove | 8855-8868 | `{previousTabState, currentTabState, metricsContext, adoptingSplitView}`；state 含 `tabIndex` / `elementIndex` / `tabGroupId` / `splitViewId`（8810-8828） | `tabIndex`、`tabGroupId` 或 `splitViewId` 变化时 | `tab.index`、`tab.elementIndex`（仅 visible 可用，tab.mjs:209-216）、`tab.group` |
| TabHide | 8154-8156 | 无（普通 Event，bubbles） | `setAttribute("hidden", "true")` 后（8141） | `tab.hidden`、`tab.visible`（tab.mjs:278-289） |
| TabShow | 8112-8114 | 无（普通 Event，bubbles） | `removeAttribute("hidden")` 后（8104） | 同上 |
| TabPinned / TabUnpinned | 1465 附近 | 无 | pinned 变化 | `tab.pinned`（tab.mjs:270-272） |

**tab 属性**（`browser/components/tabbrowser/content/tab.mjs`）：

- `label`：由 Tabbrowser `#setTabLabel`（2830-2884）维护，`setAttribute("label")`（2868），`TAB_LABEL_MAX_LENGTH=256` 截断（111、2853-2856）；beforeTabOpen 时不派发 TabAttrModified（2875-2879）。
- `image`：`_setIcon`（1815-1860）维护，`setAttribute("image")`（1848）后 `_tabAttrModified(aTab, ["image"])`（1852）；只允许本地协议 `chrome:` / `about:` / `resource:` / `data:`（1821-1831），远程 URL 直接报错返回（1823-1831）；远程 favicon 经 `browser.mIconURL` 与 `moz-remote-image:` 处理（1834、1842-1847）。
- `selected` / `visuallyselected`（248-268）；`index`（204-206）；`elementIndex`（209-216，仅 visible）；`pinned`（270-272）；`isOpen`（274-276）；`visible`（278-284）；`hidden`（286-289）；`multiselected`（295-297）。
- `inheritedAttributes`（130-155）：`.tab-icon-image` 绑定 `src=image`（143-144）、`.tab-label` 绑定 `text=label`（151-152）。

**favicon 约束**：Touch Bar 图标加载器以 `aIsInternalIcon=true` 加载（nsTouchBarInputIcon.mm:131-132），因此标签页 favicon 必须能通过内部图标加载路径渲染；远程 favicon 的 `moz-remote-image:` URL 是否被接受需在实现 / 测试阶段确认（Q8）。

### 2.7 现有测试、构建与运行环境

- **测试**：`browser/components/touchbar/tests/browser/browser_touchbar_tests.js`（180 行）用 `XPCOMUtils.defineLazyServiceGetter` 取 `@mozilla.org/widget/touchbarhelper;1` 与 `@mozilla.org/widget/touchbarinput;1`，断言 `getTouchBarInput(...).image.spec`、`.disabled`、`activeUrl`、`activeTitle`、`toggleFocusUrlbar`、全屏图标切换；`browser.toml` 设 `run-if = ["os == 'mac'"]`；注释说明无 Touch Bar 的 Mac 也会强制加载 helper（38-40）。现有测试只覆盖 JS 侧数据，不渲染 / 断言 Touch Bar 外观。
- **构建**：本机为 `Melieahs/firefox` 的 `blob:none` 稀疏检出（仅 browser/、widget/ 等子集，缺 toolkit/js/dom），**无法**本地 `mach build`；无 objdir；`.github/workflows` 仅有官方 `pr-handler.yml`、`prune-try-branches.yml`，尚无 macOS 构建 workflow。完整构建需完整 checkout（GitHub Actions macOS runner），产物由后续任务新增 workflow 生成。
- **硬件**：本机为 MacBookPro16,1（2019 16 英寸 MacBook Pro），**带真实 Touch Bar**，`TouchBarServer` 运行中；`makeTouchBar`（8825-8852）只在系统请求 Touch Bar 时创建 `nsTouchBar`。无 Touch Bar 的机器不进入该路径，`updateTouchBarInputs` 直接返回（nsTouchBarUpdater.mm:22-24），JS 侧可运行但原生渲染不可验证。
- **多窗口**：每个窗口都可能有自己的 `nsTouchBar`（nsTouchBar.h:16-22 注释：当前只为 main window 定义输入）；但 JS 侧 `TouchBarHelper.window` / `baseWindow` 固定取顶层窗口（MacTouchBar.sys.mjs:313-315、346-352），`updateTouchBarInputs` 只作用于 `baseWindow` 的 touchBar。多窗口下更新目标与用户当前操作的窗口可能不一致，这是现状限制，需在实现中定义或修复。

### 2.8 调查结论（对需求的直接影响）

1. **必须扩展数据模型**：`gBuiltInInputs` 是静态字面量，`TouchBarInput` 无子项增删 API；标签页列表需要可变 children 列表（新增 / 删除 / 排序）并能被 `updateTouchBarInputs` 消费。
2. **必须新增增量更新路径**：现状 `updateScrollView` 整体重建，`maybeUpdateScrollViewChild` 只能更新已存在的子按钮；高频标签页变化下需避免无条件重建（至少批量合并、按需重建、复用 item）。
3. **默认布局必须改**：`defaultItemIdentifiers` 是硬编码 7 项（nsTouchBar.mm:106-116），要在默认 bar 上显示标签页列表必须改这里（并保持 `customizationIdentifier` 不变）。
4. **identifier 唯一性与稳定性**：每个标签页子项需唯一 key（很可能用 tab id），且必须能映射回标签页对象；关闭 / 移动后要能更新或移除。
5. **选中态**：原生 Touch Bar 的 `NSButton` 无内建选中样式；需用 `bezelColor` / 状态图标等原生手段表达，且随 `TabSelect` 更新（避免重绘整条 bar）。
6. **生命周期**：`TabClose` 在 `closing=true` 后派发；`_tabAttrModified` 在 closing 时不派发；`touchBarAction` 通过 identifier 查 `mappedLayoutItems`，若列表已重建而按钮未更新会触发失效回调。必须在回调中校验标签页仍存在 / 可见，并在窗口销毁（`releaseJSObjects`）后避免悬垂。

## 3. 功能需求（FR）

| 编号 | 需求 | 优先级 | 关联 |
|---|---|---|---|
| FR-1 | 默认布局（用户未自定义时）显示一个实时标签页滚动列表 + 一个新建标签页按钮；不要求用户手动添加 | P0 | AC1、补充 2 |
| FR-2 | 列表按当前窗口的标签页顺序展示（默认建议 `visibleTabs`，最终范围见 Q1），每项显示 favicon + 简短标题 + 活动选中态 | P0 | AC1、AC4、补充 4 |
| FR-3 | 点击标签页按钮切换 `gBrowser.selectedTab`；点击后立即反映选中态，不等待异步 | P0 | AC2 |
| FR-4 | 标签页新增（TabOpen）后列表出现新项，顺序与标签栏一致 | P0 | AC3 |
| FR-5 | 标签页关闭（TabClose）后列表移除该项；关闭后不得残留可点击的失效按钮 | P0 | AC3、补充 5、8 |
| FR-6 | 标题变化（TabAttrModified `changed` 含 `label`，或首标题到达）后该项标题更新；不重建其他项 | P0 | AC3、补充 5 |
| FR-7 | favicon 变化 / 加载完成（`changed` 含 `image`）后该项图标更新；加载失败 / 无 favicon 时显示占位或回退图标 | P0 | AC3、补充 5 |
| FR-8 | 拖动排序（TabMove）后列表项顺序与 `gBrowser.tabs` 顺序一致 | P0 | AC3、补充 5 |
| FR-9 | `TabSelect` 后旧项取消高亮、新项高亮；高亮始终唯一且与 `selectedTab` 一致 | P0 | AC4 |
| FR-10 | 新建按钮保留并可用（点击 = 现有 NewTab 行为），新标签页出现后列表同步 | P0 | AC5、补充 5 |
| FR-11 | 保留原生外观：使用 `NSScrollView` / `NSButton` / `NSTextField` 等系统控件与既有 `nsTouchBar` 代码路径，不引入自绘模拟层 | P0 | AC6、补充 3 |
| FR-12 | 支持横向滚动查看超出宽度的标签页；滚动由原生 ScrollView / 手势完成 | P0 | 补充 2、3 |
| FR-13 | 所有更新由标签页事件驱动（TabOpen / TabClose / TabSelect / TabAttrModified / TabMove / TabHide / TabShow 等），禁止定时轮询全列表 | P0 | 补充 5、6 |
| FR-14 | 避免每次更新无条件重建整个 NSTouchBar；单标签页变化只更新 / 增删对应项 | P0 | 补充 7 |
| FR-15 | 大量标签页（目标 >= 100）下仍可操作、无明显卡顿 | P1 | AC1、补充 8 |
| FR-16 | 处理 pinned、hidden、折叠组、Firefox View tab、多选标签等特殊集合（至少不崩溃、不产生错误项） | P1 | 边界 |
| FR-17 | 新窗口 / 窗口切换时列表跟随该窗口的标签页（现状只取顶层窗口，需定义 / 修复） | P1 | 边界 |
| FR-18 | 标签页标题为空时显示兜底（域名 / 新建标签页文案），不显示空按钮 | P1 | 补充 4 |
| FR-19 | 关闭 / 切换 / 新建后不产生失效回调（回调前校验 tab 存在且 window 未销毁） | P0 | 补充 8 |
| FR-20 | 新增列表文案通过 `browser/locales/en-US/browser/touchbar/touchbar.ftl` 提供，遵循现有 Fluent 机制 | P1 | 兼容 |

## 4. 非功能需求（NFR）

| 编号 | 需求 | 验收方式 |
|---|---|---|
| NFR-1 | 性能：单次标签页事件（新增 / 关闭 / 标题 / 图标 / 选中）只做必要工作；100 标签页场景事件处理不阻塞主线程（目标 < 50ms/次，最终预算由架构确认） | 自动计时测试 / 性能剖析 + 人工大量操作 |
| NFR-2 | 稳定性：不得因列表更新导致崩溃、死锁、无限递归（尤其 popover / scrollView children 递归） | mochitest + 运行 + 长时间操作 |
| NFR-3 | 内存 / 生命周期：关闭标签页后不残留 `TouchBarInput` / `NSCustomTouchBarItem`；窗口销毁后不回调 JS | 代码审查 + 自动测试 + Instruments（可选） |
| NFR-4 | 兼容：无 Touch Bar 的 Mac、禁用 Touch Bar、非 macOS 平台不报错、不改变现有行为 | 无 Touch Bar Mac 上跑 browser-chrome 测试 + 代码审查 |
| NFR-5 | 可维护性：沿用现有 JS↔Cocoa 分层与命名；不新增第三方依赖；不修改 `customizationIdentifier`；不删除现有输入类型支持 | 代码审查 |
| NFR-6 | 可测试性：JS 逻辑可在无 Touch Bar 的 Mac 上通过 browser-chrome 测试；原生层可编译并通过现有测试 | CI 完整构建 + 测试 |
| NFR-7 | 可访问性：图片按钮继续设置 `accessibilityLabel`（nsTouchBar.mm:337-340）；标签页标题作为可访问名称 | 代码审查 + VoiceOver（可选） |
| NFR-8 | 安全 / 隐私：不新增网络请求；favicon 仅走既有图标加载路径；不记录标签页 URL / 标题到日志 | 代码审查 |
| NFR-9 | 外观：图标 Retina 清晰（16pt / 2x，nsTouchBarInputIcon.mm:24-25、158-162）；按钮不过大（保持 144 最小宽 / 原生间距）；活动态明显但克制 | 人工真机验收（AI 无法自动截图 Touch Bar） |
| NFR-10 | 构建：代码提交到 `Melieahs/firefox`，通过 GitHub Actions macOS 构建可安装产物 | CI 产物 + 本机安装 |

## 5. 边界条件与异常处理

| 场景 | 期望行为 |
|---|---|
| 无 Touch Bar 硬件 | `sTouchBarIsInitialized=false`，`updateTouchBarInputs` 直接返回；JS 初始化 / 更新不得抛错；测试可运行；不产生可见副作用 |
| 用户禁用 Touch Bar / 自定义移除列表 | 不崩溃；默认布局修改后仍尊重用户自定义（`customizationIdentifier` 不变） |
| 多窗口 | 顶层窗口语义（现状）：更新作用于 `TouchBarHelper.window` 的 bar；用户操作其他窗口时列表可能与当前窗口不一致。至少不崩溃、不串数据；是否逐窗口见 Q6 |
| 标签页关闭竞态 | `TabClose` 在 `closing=true` 后派发；监听器读取 label / image 后必须移除对应项；`TabAttrModified` 在 closing 时不派发；回调必须校验 `tab.isConnected` / `isOpen`，不得切换已关闭标签页 |
| 关闭当前选中标签页 | 先 TabClose（旧选中项移除），随后 TabSelect（新选中项）→ 高亮最终唯一且正确 |
| 大量标签页（>= 100） | 列表可滚动、可点击；不因重建明显卡顿；不因总宽超限导致布局异常 |
| favicon 缺失 | 显示占位 / 默认图标（可复用 `MOZIconHelper` 占位图或 `about:blank` 默认 favicon），不得空白 |
| favicon 加载失败 | `SetupIcon` 失败时 `ApplyIcon(nil)` 清空（nsTouchBarInputIcon.mm:133-138）→ 列表项仍需可辨认（至少标题 / 占位） |
| 标题为空（新标签页 / 加载中） | 显示兜底文案（如 New Tab / 域名），不显示空标题按钮；标题到达后更新 |
| 超长标题 | 按 `TAB_LABEL_MAX_LENGTH=256` 截断；Touch Bar 上按钮宽度可能被撑大，需限制显示长度 / 宽度（空间不足优先保 favicon 和短标题） |
| 固定标签页（pinned） | 必须出现在列表或按明确规则排除；不能出现但不可点击；顺序与标签栏一致 |
| 隐藏标签页（TabHide / TabShow） | 隐藏后从列表移除（若基于 visibleTabs），显示后恢复；不得崩溃 |
| 标签组折叠 / 展开 | 折叠组内标签页是否显示需明确（默认建议不显示，跟随 `visibleTabs`）；展开后恢复 |
| Firefox View tab / 特殊 tab | 不作为普通可切换标签页出现（或明确处理）；不得导致 identifier 冲突 |
| 多选标签（multiselected） | 点击列表项按普通点击切换为单选；不要求支持多选操作 |
| 私有窗口 | 与普通窗口一致工作；不泄漏到普通窗口列表 |
| 窗口关闭 / 应用退出 | `releaseJSObjects` 清理；JS 不得在窗口销毁后继续 `updateTouchBarInputs`（现有 `TouchBarHelper.window` 判空需保持） |
| 全屏 | 现有 OpenLocation 全屏切换逻辑不受影响；列表在全屏下仍可用 |
| 语言切换（intl:app-locales-changed） | 现有逻辑清缓存并重建全部输入（MacTouchBar.sys.mjs:520-531）；列表需在语言切换后保持正确（可接受重建） |
| Touch Bar 自定义面板 | 新增列表项应出现在可自定义项中（或明确不可自定义）；不得破坏现有自定义布局保存 |
| 拖动排序进行中 | 仅在 TabMove 派发后同步；拖动过程中不必实时预览（避免高频重建） |
| 快速连续开关标签页 | 事件合并 / 去抖需保证最终状态正确（不得丢事件导致列表与标签栏不一致） |

## 6. 非目标

1. 不开发或集成第三方 Touch Bar 管理器（MTMR、BetterTouchTool、Pock 等）。
2. 不替换、不接管系统 Touch Bar，不修改其他应用的 Touch Bar。
3. 不使用自绘视图模拟 Touch Bar；不引入第三方 UI 框架。
4. 不改动普通键盘、鼠标、触控板交互（AC7）；不新增 / 修改快捷键。
5. 不改动无 Touch Bar 用户、禁用 Touch Bar 用户、非 macOS 用户的浏览器功能与性能路径。
6. 不改动其他 Touch Bar 输入（Back / Forward / Reload / Home / Fullscreen / Find / Sidebar / AddBookmark / ReaderView / OpenLocation / Share / SearchPopover）的行为与默认位置（新建按钮保留）。
7. 不实现标签页缩略图预览、标签页搜索、跨窗口标签聚合、标签页分组管理 UI。
8. 不改变 `customizationIdentifier`（`com.mozilla.firefox.touchbar.defaultbar`），不重置用户已有自定义布局。
9. 不新增网络请求，不上传遥测 / 标签页数据。
10. 不重构无关的 tabs / tabbrowser 代码；不修改 toolkit / js / dom 等基础模块。

## 7. 不受影响范围

- 标签栏（tab strip）的显示、拖动、分组、固定、关闭按钮、上下文菜单。
- 键盘快捷键（Cmd+T / W / 1-9、Ctrl+Tab、Cmd+Shift+T 等）与鼠标 / 触控板手势。
- 会话恢复、标签页休眠 / 丢弃、容器标签、隐私浏览隔离。
- 现有 Touch Bar 按钮（除布局位置外）的图标、标题、回调与本地化。
- 现有 `browser_touchbar_tests.js` 等测试的既有断言。
- Touch Bar 自定义面板的既有项与保存机制。
- 非 macOS 平台与无 Touch Bar 硬件的运行路径。
- 现有 ipc / sessionstore / tabgroups 等模块接口（除非为获取标签页事件所必需的最小读取）。

## 8. 验收标准与验证方法

### 8.1 用户 7 条验收标准（逐字）

| 编号 | 原文 | 判定标准 | 自动验证 | 人工验收（真机 Touch Bar） |
|---|---|---|---|---|
| AC1 | Touch Bar 默认显示标签页列表。 | 首次启动（无自定义布局）时 Touch Bar 上直接出现标签页列表（可滚动），无需用户配置 | JS 测试：默认布局配置包含标签页 scrollView；构建产物检查 | 在物理 Touch Bar 上确认默认即显示列表 |
| AC2 | 可以直接点击切换标签页。 | 点击任一项后 `gBrowser.selectedTab` 变为该标签页，高亮随之更新 | browser-chrome 测试：触发列表项 callback / action，断言 `selectedTab`；原生层无法在 CI 点击 | 在 Touch Bar 上逐项点击，确认切换 |
| AC3 | 标签页新增、关闭、重命名、排序后自动同步。 | 四类操作后列表项数量 / 顺序 / 标题与标签栏一致 | browser-chrome 测试：`BrowserTestUtils.openNewForegroundTab`、`tab.close()`、修改 title、`gBrowser.moveTabTo` 后断言列表数据 | 在 Touch Bar 上执行新增 / 关闭 / 改标题 / 拖动排序，确认同步 |
| AC4 | 当前活动标签页始终正确高亮。 | 任意时刻仅选中项高亮，且与 `gBrowser.selectedTab` 一致；切换 / 关闭 / 新建后仍正确 | browser-chrome 测试：断言选中态数据（selected 字段 / identifier）唯一且匹配；原生高亮外观无法自动断言 | 观察 Touch Bar 高亮；切换多个标签页 / 关闭选中项验证 |
| AC5 | 新建按钮正常工作。 | 点击新建按钮打开新标签页，列表出现新项 | browser-chrome 测试：触发 NewTab 回调，断言新 tab 与列表项 | 点击 Touch Bar 新建按钮确认 |
| AC6 | 保留 Firefox 原生 Touch Bar 外观。 | 使用系统 NSScrollView / NSButton 等原生控件；无自绘 / 第三方外观；与现有按钮风格一致 | 代码审查（无自绘层、无第三方依赖）+ 构建产物 | 目视对比原生 Touch Bar 风格 |
| AC7 | 不影响浏览器普通键盘、鼠标和触控板操作。 | 键盘快捷键、鼠标点击、触控板手势行为不变；无拦截 / 覆盖 | 现有 browser-chrome 测试回归 + 代码审查（不改事件处理 / 快捷键） | 手动验证常用快捷键与触控板手势 |

### 8.2 补充约束验收

| 约束 | 验证 |
|---|---|
| 不使用 MTMR / BetterTouchTool、不替换系统 Touch Bar、使用既有 AppKit 实现 | 代码审查：改动仅在 `browser/components/touchbar/`、`widget/cocoa/`（及必要本地化 / 测试 / 构建）；无外部依赖 |
| 主布局 = 滚动列表 + 新建按钮 + 左右滚动 | 代码审查 + JS 测试默认布局；人工真机确认 |
| 使用系统原生 ScrollView，不自绘 | 代码审查：`NSScrollView` 构建路径；无 CALayer 自绘列表 |
| 每项 favicon + 简短标题 + 活动态 | JS 测试断言 title / image；人工真机目视 |
| 空间不足优先保 favicon 和短标题 | 代码审查 + 人工长标题场景 |
| 交互 8 项（点击 / 新建 / 关闭 / 新建后更新 / 标题 / favicon / 选中态 / 排序） | 8.1 自动 + 人工组合 |
| 监听既有事件、禁止轮询 | 代码审查：无 `setInterval` / 全量轮询；事件监听清单 |
| 避免每次无条件重建整个 NSTouchBar | 代码审查 + 性能测试：单标签页变化不重建整条 bar |
| 视觉：原生风格、Retina 清晰、活动态克制、按钮不过大、大量标签页不卡顿 | 人工真机（AI 无法自动截图 Touch Bar）+ 性能测试 |
| 容器生命周期防失效回调 | 代码审查 + 测试：关闭后回调不切换已关闭 tab |

### 8.3 无法自动验证、需真实 Touch Bar 硬件人工验收的条目

以下项**不能**由 CI / 本机脚本自动判定，必须由用户在物理 Touch Bar 上人工验收（AI 无法自动截图 / 操作 Touch Bar）：

1. 默认布局是否真的出现在 Touch Bar 上（AC1 的视觉呈现）。
2. 实际触摸点击是否切换标签页（AC2）。
3. 高亮外观是否明显且克制、是否与选中项一致（AC4 的视觉部分）。
4. 新建按钮在 Touch Bar 上的实际点击（AC5）。
5. 原生外观、按钮大小、间距、图标 Retina 清晰度（AC6、NFR-9）。
6. 横向滚动手势与滚动体验、大量标签页时的流畅度（FR-12、FR-15）。
7. Touch Bar 自定义面板中的显示 / 可使用性。
8. 键盘 / 鼠标 / 触控板在实际使用中的回归（AC7 的人工确认）。

> 说明：本机是 MacBookPro16,1（带真实 Touch Bar），构建产物可在本机安装运行并由用户直接验收；仅「AI 无法自动截图 / 操作 Touch Bar」这一点需要人工介入。

### 8.4 人工验收步骤（本机）

1. 从 GitHub Actions 下载 macOS 产物（Firefox.app / zip / dmg），在本机安装运行。
2. 启动后不修改 Touch Bar 自定义布局，确认默认显示标签页列表 + 新建按钮。
3. 依次执行：打开多个标签页、点击列表项切换、关闭标签页、修改页面标题、加载 / 切换 favicon、拖动标签页排序、点击新建按钮。
4. 每步观察：列表项数量 / 顺序 / 标题 / 图标 / 高亮是否与标签栏一致；是否出现空白项、错位、残留按钮。
5. 大量标签页（>= 50 / 100）时滚动列表，观察是否卡顿、是否可点击。
6. 验证 Cmd+T / Cmd+W / Cmd+1..9 / Ctrl+Tab、鼠标点击、触控板滚动 / 切换不受影响。
7. 记录失败项与复现步骤，提交给 QA。

### 8.5 构建验收

- 代码推送至 `Melieahs/firefox` 后，GitHub Actions macOS workflow 成功产出可安装产物（Firefox.app 或等价包）。
- 产物在本机启动无崩溃，Touch Bar 功能可用。
- 构建日志无新增编译错误（至少不引入新的 error）。

## 9. 依赖、约束与风险

| 项 | 说明 |
|---|---|
| 源码基线 | `Melieahs/firefox` `main` @ `4158417d`；本机为稀疏检出，只读调查，无法本地完整构建 |
| 构建 | 需完整源码 + macOS runner；GitHub Actions workflow 尚不存在，需后续新增；Firefox 全量构建耗时长 |
| 签名 / 分发 | 未签名产物在 macOS 上需用户手动允许；不得绕过系统安全策略 |
| 硬件 | 真机 Touch Bar（本机有）；CI runner 无 Touch Bar，原生渲染无法自动测试 |
| 现有实现限制 | `updateScrollView` 整体重建、children 静态、无增删 API；需新增机制（见 2.5） |
| 多窗口语义 | `TouchBarHelper.window` 固定顶层窗口；需明确接受现状或改为逐窗口 |
| identifier 兼容 | 修改 identifier / key 会影响用户自定义布局；必须保持 `customizationIdentifier` 不变，并尽量保持现有输入 identifier 不变 |
| 本地化 | 新文案需加 `touchbar.ftl`；标题为空时不能依赖 Fluent 空串 |
| 回归风险 | 改动 `nsTouchBar.mm` 可能影响现有按钮 / popover / share；必须保持现有测试通过 |
| 用户自定义布局 | 若用户已自定义为旧默认布局，新默认列表可能不显示；需在发布说明中告知或提供迁移策略（不强制重置） |

## 10. 开放问题（需 Captain / 架构确认）

| 编号 | 问题 | 建议默认 |
|---|---|---|
| Q1 | 列表数据范围：`visibleTabs`、`nonHiddenTabs`、`openTabs` 还是自定义（含 pinned / 组内）？ | 默认 `visibleTabs`（当前窗口、非隐藏、非折叠组内），pinned 按标签栏顺序保留 |
| Q2 | 列表项 key 用什么？tab id、index 还是其他稳定 id？关闭 / 移动后如何映射？ | 用稳定 tab id（不可用时用唯一序号），维护 id→tab 映射 |
| Q3 | 默认布局完全替换现有 7 项，还是保留部分（如 back / forward / reload）？ | 主布局 = 标签页列表 + 新建按钮；其余项进入自定义面板（不丢失） |
| Q4 | 标签页数量上限 / 超出策略？是否分页或截断？ | 不设硬上限，原生横向滚动；性能目标 >= 100 |
| Q5 | 选中态的具体视觉实现（bezelColor、图标、字体粗细）？ | 架构决定，要求明显但克制、原生 |
| Q6 | 多窗口是否支持逐窗口列表？ | 先按现状顶层窗口语义实现并记录限制；如需逐窗口，需扩展 updater 目标 |
| Q7 | 关闭标签页后 `TabAttrModified` 不派发，列表移除时机？ | 在 TabClose 同步移除，不依赖后续属性事件 |
| Q8 | 远程 favicon（`moz-remote-image:`）能否被 `IconLoader` 以 internal icon 加载？ | 实现阶段验证；失败则回退占位 / 默认图标 |
| Q9 | 是否在 Touch Bar 自定义面板中提供列表项？ | 保留可自定义（现有 `customizationAllowedItemIdentifiers` 行为），不破坏用户布局 |

## 附录 A：关键代码位置

- `browser/components/touchbar/MacTouchBar.sys.mjs`：`kInputTypes` 64-71；`gBuiltInInputs` 76-218；`TouchBarHelper` 240-537；`TouchBarInput` 568-679。
- `widget/cocoa/nsTouchBar.mm`：常量 24-31；`initWithInputs` 39-139；默认 identifiers 106-116；`makeItemForIdentifier` 149-211；`updateItem` 213-264；`maybeUpdateScrollViewChild` 284-315；`updateButton` 321-350；`updateMainButton` 352-377；`updateScrollView` 413-484；`touchBarAction` 533-552；`loadIconForInput` 554-573；`releaseJSObjects` 575-597。
- `widget/cocoa/nsTouchBarInput.mm`：baseType 42-54；`nativeIdentifier` 58-60；`setChildren` 74-82；`initWithXPCOM` 132-197；`nativeIdentifierWithType` 225-233；share / search identifier 254-261。
- `widget/cocoa/nsTouchBarUpdater.mm`：`updateTouchBarInputs` 20-58；`showPopover` 60-85；`GetCocoaWindow` 99-109。
- `widget/cocoa/nsTouchBarInputIcon.mm`：16pt / 2x 24-25；`SetupIcon` 91-145；`OnComplete` 153-173。
- `widget/cocoa/nsCocoaWindow.mm`：`sTouchBarIsInitialized` 117；`makeTouchBar` 8825-8852。
- `widget/nsITouchBarInput.idl` 19-78；`widget/nsITouchBarHelper.idl` 14-65；`widget/nsITouchBarUpdater.idl` 13-42。
- `browser/components/tabbrowser/Tabbrowser.sys.mjs`：集合 599-601 / 679-695 / 741-743；label 2830-2884；image 1815-1860；TabSelect 2286-2295；TabAttrModified 2597-2610；TabOpen 5944-5951；TabClose 7139 / 7176-7189；TabHide 8154-8156；TabShow 8112-8114；TabMove 8855-8868。
- `browser/components/tabbrowser/content/tab.mjs`：继承 25；inheritedAttributes 130-155；index / elementIndex 204-216；selected 248-268；pinned / visible / hidden 270-297。
- `browser/components/tabbrowser/content/tabs.mjs`：事件监听 58-96。
- `browser/components/touchbar/docs/index.md`：ScrollView children 限制 88-93；identifier 规则 273-294；customizationIdentifier 警告 296-301。
- `browser/components/touchbar/tests/browser/browser_touchbar_tests.js`：现有 JS 测试 1-180。

## 附录 B：现有默认 identifier 与 gBuiltInInputs

- 默认 `defaultItemIdentifiers`（nsTouchBar.mm:106-116）：
  1. `com.mozilla.firefox.touchbar.button.back`
  2. `com.mozilla.firefox.touchbar.button.forward`
  3. `com.mozilla.firefox.touchbar.button.reload`
  4. `com.mozilla.firefox.touchbar.mainButton.open-location`
  5. `com.mozilla.firefox.touchbar.button.new-tab`
  6. `com.mozilla.firefox.touchbar.scrubber.share`
  7. `com.mozilla.firefox.touchbar.popover.search-popover`
- `gBuiltInInputs` 键（13 项）：Back、Forward、Reload、Home、Fullscreen、Find、NewTab、Sidebar、AddBookmark、ReaderView、OpenLocation、Share、SearchPopover。
- `SearchScrollView` 子项：Bookmarks、History、OpenTabs、Tags（均 BUTTON）。

## 附录 C：建议的最小测试清单（供 QA）

1. 默认布局：`gTouchBarHelper.allItems` 包含标签页列表输入；默认 identifiers 含列表 + new-tab。
2. TabOpen：openNewForegroundTab → 列表项 +1，新项 label 为空 / 兜底。
3. TabClose：关闭中间标签页 → 列表项 -1，剩余顺序正确。
4. TabSelect：切换 → 选中态唯一且匹配 `selectedTab`。
5. TabAttrModified(label)：改 title → 对应项标题更新，其他项不变。
6. TabAttrModified(image)：设置 favicon → 对应项 image 更新；加载失败保持占位。
7. TabMove：moveTabTo → 列表顺序与 `gBrowser.tabs` 一致。
8. 新建按钮：触发 NewTab callback → 新 tab 打开、列表更新。
9. 关闭选中项：TabClose + TabSelect → 高亮落到新选中项。
10. 大量标签页（100）：批量打开 / 关闭不崩溃、耗时受控。
11. 无 Touch Bar 环境（CI / 无硬件 Mac）：JS 初始化不抛错，`updateTouchBarInputs` 安全返回。
12. 回归：现有 `browser_touchbar_tests.js` 全绿。
