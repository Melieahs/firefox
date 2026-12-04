# 动态标签页 Touch Bar 架构设计（architecture.md）

> 任务 t2 产出。输入：docs/touchbar-tabs/requirements.md（416 行）与现有实现源码阅读。
> 基线：Melieahs/firefox main@4158417d，代码根 /Users/cyu/Documents/firefox-src/firefox。
> 本文所有行号均指基线源码，实现时以源码为准。

## 0. 设计原则（对应 requirements 硬约束）

1. **不轮询**：全部数据来自事件驱动（TabOpen/TabClose/TabSelect/TabMove/TabAttrModified/TabHide/TabShow + 窗口 focus）。
2. **不无条件重建整条 NSTouchBar**：只更新涉及变更的 TouchBarInput；原生层只对变化的 child 重绘。
3. **保留 NSScrollView 原生路径**：列表仍是 NSCustomTouchBarItem.view = NSScrollView，不做 scrubber 化。
4. **customizationIdentifier 不变**：kTouchBarBaseIdentifier + ".defaultbar"（nsTouchBar.mm:57-58）保持原样，用户已保存的自定义布局不被重置。
5. **不引入第三方依赖**，不新增 XPCOM 接口（IDL 不改动）。
6. **主线程约束**：全部 JS 事件处理与 updateTouchBarInputs 调用在主线程；IconLoader 回调本就在主线程（widget/IconLoader.cpp:90-132），无新增线程。

## 1. 核心决策摘要

| 决策点 | 结论 | 理由 |
|---|---|---|
| D1 更新协议 | JS 侧每次发"父项 SCROLLVIEW input"，children 为最新全量顺序；原生 updateScrollView 改写为 diff+复用 | 不改 IDL、不加原生新方法；单一更新路径；O(n) 元数据转换可接受，真正的视图/图标工作只对变化项执行 |
| D2 child 标识 | key = `tab-<seq>`（seq 为窗口内递增整数），JS 维护 Map<tab元素,seqId> 与 Map<seqId,tab> | tab 元素无 DOM id（#createTab 未设 id）；permanentKey 是 JS 对象引用，不可作字符串 key；自建映射最稳 |
| D3 选中态 | child color=0x0A84FF（选中）/0x000000（未选中），原生 updateButton color==0 时 bezelColor=nil | 复用 nsITouchBarInput.color 现有字段与 bezelColor 路径（nsTouchBar.mm:333），无新字段 |
| D4 favicon | image = tab.getAttribute("image")（含 moz-remote-image: 32px 位图）；无则 defaultFavicon 占位；IconLoader aIsInternalIcon=true | 现有 #setTabIcon 已按 dpr=2 生成 32px 位图（Tabbrowser.sys.mjs:1885-1903），@2x 16pt 正好清晰 |
| D5 多窗口 | 顶层窗口单份数据（TouchBarHelper.window），窗口切换全量 refresh；per-window 数据列为扩展点 | Captain Q6 决定；per-window 数据需要 per-window _tabInputs 与逐窗口 updateTouchBarInputs，第一版不做 |
| D6 构建 | macos-14 runner + ./mach bootstrap --no-interactive + 最小 mozconfig（**禁用 --enable-artifact-builds**）+ 缓存 ~/.mozbuild 工具链 | 改动在 widget/cocoa/*.mm，artifact 构建只下载预编译产物、不编译这些源码，构建出的产物不包含本特性 |

## 2. 数据模型（JS 层，browser/components/touchbar/MacTouchBar.sys.mjs）

### 2.1 新增 gBuiltInInputs 条目

```js
TabsScrollView: {
  // type SCROLLVIEW；title 走 touchbar.ftl 新增条目
  title: "touchbar-tabs",
  key: "tabs-scrollview",
  // children 为空占位，运行时由 TabTouchBarList 填充
},
```

加入 gBuiltInInputs（76-218 区域）后自动获得：
- allItems()（281-311）遍历包含它 → orderedIdentifiers → customizationAllowedItemIdentifiers（nsTouchBar.mm:69-104），用户可在自定义面板放置列表；
- getTouchBarInput("tabs-scrollview")（354-392）可按现有键查到。
无需改 allItems/getTouchBarInput 逻辑。

touchbar.ftl（browser/locales/en-US/browser/touchbar/touchbar.ftl）新增：

```
# Label shown for the tabs scroll-view item in Touch Bar customization.
touchbar-tabs = Tabs
```

（若 title 对 SCROLLVIEW 无可见呈现，此条目仅用于自定义面板名称，成本一行。）

### 2.2 TabTouchBarList（新增内部类，同文件内 ~150 行）

```js
class TabTouchBarList {
  // 数据结构
  _tabById:   Map<"tab-N", tab>;        // 稳定 key -> tab DOM 元素
  _idByTab:   Map<tab 元素, "tab-N">;
  _inputs:    Map<"tab-N", TouchBarInput>; // child 输入对象，属性可直接改写
  _order:     Array<"tab-N">;           // 与 gBrowser.tabs 顺序一致
  _seq:       number;                   // 递增计数器
  _parentInput: TouchBarInput;          // TabsScrollView 单例
}
```

**identifier 规则**：
- child key：`tab-${seq}`，仅 [a-zA-Z0-9-]，无点号（nativeIdentifier 用 stringByAppendingPathExtension，nsTouchBarInput.mm:58-60，key 中含点会破坏路径扩展语义）。
- child type：`scrollView-button` → 原生 nativeIdentifier = `com.mozilla.firefox.touchbar.scrollView-button.tab-3`。
- 父项 key：`tabs-scrollview` → `com.mozilla.firefox.touchbar.scrollView.tabs-scrollview`。

**child TouchBarInput 构造**：`new TouchBarInput({ key: `tab-${seq}`, title: tab.label, image: tabImageURI, callback })`，随后 `child.type = "scrollView-button"`。不参与 l10n（tab.label 已由 tabbrowser 维护本地化与 256 字符截断，Tabbrowser.sys.mjs:2830-2884）。

**callback 闭包**：`onCommand() { this._activate(seq) }`。_activate 校验（见 §6.1）后 `gBrowser.selectedTab = tab`。

### 2.3 TouchBarInput 需要的最小变更

1. **新增 children setter**（现有只有 getter，568-679 区域）：
```js
set children(children) {
  // 数组元素为已构造 TouchBarInput；不 l10n、不 updateTouchBarInputs（由调用方统一发）
  this._children = children;
}
```
理由：动态 child 的 title 是用户数据（tab.label），非 l10n key；静态 _localizeChildren 流程（658-678）不适用。

2. image 字段沿用现有实现（构造时字符串，getter 转 nsIURI）。无其他改动。

## 3. 事件订阅、退避与合并（JS 层）

### 3.1 订阅建立与销毁

- 触发时机：TouchBarHelper 构造完成 + 首次观察到 browser window。
- 建立方式：`Services.ww.getWindowEnumerator()` 遍历现有窗口；`Services.ww.registerNotification(nsIWindowWatcher)` 监听 domwindowopened/domwindowclosed，对每个 browser window（window.document.documentElement == <window id="main-window"> 或有 gBrowser）：
  - `tabContainer.addEventListener("TabOpen|TabClose|TabSelect|TabMove|TabAttrModified|TabHide|TabShow", handler)`；
  - `window.addEventListener("focus", onWindowFocus)`。
- 销毁：domwindowclosed 时 removeEventListener 全部；quit-application destructor（454-536 已有）清空所有 Map 与订阅。
- handler 过滤：仅处理 `event.target.ownerGlobal === TouchBarHelper.window` 的事件（顶层窗口语义，D5）。非顶层窗口事件直接忽略。

### 3.2 onWindowFocus：窗口切换同步

`TouchBarHelper.window`（getTopWindow，313-315）变化 → 全量 refresh（§4.2 最后一行）+ 把列表挂到新窗口。这是 Q6 决定的"顶层窗口语义 + 窗口切换同步"。**已知限制**（写入文档）：Touch Bar 显示的是 key window 的 bar，切到窗口 B 时 B 的 bar 数据源仍是单份顶层窗口列表；B 首次 makeTouchBar 时 children 可能过期。记录为限制，扩展点见 §6.4。

### 3.3 合并/节流协议（统一出口：`_scheduleFlush()`）

- dirty 标志 + `setTimeout(250ms)` 合并窗口；窗口期内多事件只 flush 一次。禁用轮询、无 requestIdleCallback 依赖。
- **数据层即时生效，渲染层节流**：TabClose 立刻从 _tabById/_idByTab/_inputs/_order 删除（Q7 决定），250ms 内该按钮从 Touch Bar 消失；后续事件不再引用已删条目，天然避免悬垂。
- flush 动作：`updateTouchBarInputs(baseWindow, [TabsScrollView 父项])`（走现有 _updateTouchBarInputs/_inputsNotUpdated 合并路径，400-420，无需改）。

### 3.4 事件 → 最小更新协议表

| 事件 | JS 数据操作 | 发送的更新 | 原生效果 |
|---|---|---|---|
| TabOpen | 构造 child + push 到 _order 尾部（实际 index 由 TabMove 修正，TabOpen detail 无 index） | 发父项 | diff：追加 1 个按钮 |
| TabClose | 同步删 4 个 Map 条目 + _order 移除 | 发父项 | diff：移除 1 个按钮 + releaseJSObjects |
| TabSelect | 旧 child.color=0x000000；新 child.color=0x0A84FF | 发父项 | diff：更新 2 个 bezelColor |
| TabAttrModified(changed 含 label/image) | 改 child.title / child.image | 发父项 | diff：更新 1 个 title/icon |
| TabMove | 重排 _order（按 detail currentTabState.tabIndex 或直接按 gBrowser.tabs 快照） | 发父项 | diff：重排（无按钮重建） |
| TabHide/TabShow | 从 _order 移除/恢复 | 发父项 | diff：移除/追加 |
| intl:app-locales-changed | 全量重建 child（title 语义变化） | 发父项 | diff：更新全部 title |
| 初始化 / 窗口切换 | 全量 refresh | 发父项 | 首次创建 / diff 收敛 |

**增量 vs 整表边界**：单 tab 级变化（开/关/选/改标题图标）永远走"改 child 数据 + 发父项"，不发独立"child 更新消息"——因为现有 updateItem 对 child 的两条路径（mappedLayoutItems 命中→updateButton；maybeUpdateScrollViewChild 284-315）都会保留，但发父项让"顺序"这一信息始终最新，避免 child 单独更新后顺序漂移。整表重建仅发生在初始化/窗口切换/locales-changed（语义上就是重建，且原生仍是 diff）。
**自愈**：flush 前若 _order.length !== gBrowser.tabs 可见数，以 gBrowser.tabs 快照全量重排（防御事件丢失）。

### 3.5 为什么不做"原生增量协议"（新增 IDL add/removeChild）

对比过方案：给 nsITouchBarUpdater/nsITouchBarInput 增加逐 child 增删 API 可把每次事件传输降到 O(1)。否决理由：
1. 改 IDL + nsTouchBarInput + updater 三层，接口面变大；
2. JS↔C++ 元数据转换 O(n)（每 child ~8 次 Get*，100 tab ≈ 1-2ms）在 250ms 节流下可接受（性能预算见 §8）；
3. diff 复用已消除主要开销（按钮/图标/约束），元数据分配不是瓶颈；
4. 单一"发父项"协议让事件表（§3.4）只依赖一条路径，降低竞态复杂度。符合"避免过度设计"原则。

## 4. 原生层方案（widget/cocoa/nsTouchBar.mm）

### 4.1 updateScrollView 重写为 diff+复用（核心改动，413-484 → 全部重写）

现状问题（requirements 2.5）：每次新建 documentView + 全部 NSButton + 新 NSScrollView → 整体重建、滚动位置丢失、图标重载、scrollViewButtons 旧条目不清理（454）。

新实现（保持方法签名不变）：

```objc
- (void)updateScrollView:(NSCustomTouchBarItem*)aScrollViewItem withItem:(TouchBarInput*)aInput {
  NSScrollView* sv = aScrollViewItem.view;           // 复用：NSScrollView 实例不变 → 滚动位置保留
  if (!sv) { sv = 创建 NSScrollView + NSStackView(documentView，horizontal，spacing=kInputSpacing)；aScrollViewItem.view = sv; }

  // 1. 对新 children（顺序数组）与 scrollViewButtons 缓存求 diff：
  //    新 identifier  → 创建 NSCustomTouchBarItem + NSButton(target:self action:touchBarAction:) + updateMainButton + minWidth 约束(>=144)
  //                    + objc_setAssociatedObject(sIdentifierAssociationKey)（沿用 199-209 与 533-552 路径）
  //                    + scrollViewButtons[identifier] = item；insertArrangedSubview 到正确位置
  //    消失 identifier → [stack removeArrangedSubview:btn] + 移除 minWidth 约束
  //                    + 清理 scrollViewButtons[identifier] + mappedLayoutItems[childIdentifier]
  //                    + 对该 child TouchBarInput 调 releaseJSObjects（防 JS 悬垂与图标请求泄漏）
  //    保留 identifier → 比较缓存四元组 (title, imageSpec, color, disabled)：
  //                    相同 → 完全跳过（不动按钮、不重载图标、不加约束）
  //                    变化 → updateMainButton（内部 updateButton 会重设 title/bezelColor/image/约束）
  //                           仅当 imageSpec 变化才 loadIconForInput（避免每次 diff 重载全部图标）
  // 2. 重排：按新顺序对 NSStackView arrangedSubviews 重排（无约束重建、无视图重建）。
  // 3. 宽度：stackView documentView intrinsic size 自动适配 NSScrollView（替换原 visual format 459-468）。
}
```

**NSStackView 取代手工 visual format** 的理由：重排/增删变成 arrangedSubviews 操作，间距 spacing=8 即 kInputSpacing，删掉逐 key 的 visual format 字符串拼装（459-461，key 还要剥非字母数字——tab-N 天然合法）；intrinsic size 自动给 NSScrollView 提供内容宽度。回退方案（若 NSStackView 在 documentView 中验证异常）：保留手工约束，diff 后整体重激活一次约束（约束重算成本低，不涉视图/图标重建）——实现时二选一，首选 NSStackView。

**imageSpec 缓存**：diff 时用 `[[child image] absoluteString]`（或"无 URI"哨兵）与缓存对比，杜绝相同 URI 重复 loadIcon。

### 4.2 复用的入口：makeItemForIdentifier / updateItem 不变

- makeItemForIdentifier 首次创建 scrollView item 时调 updateScrollView（188-190）→ 走新 diff 逻辑（缓存为空 → 全量创建，行为与现状首次一致）。
- updateItem(213-264) 命中父项 → replaceMappedLayoutItem → updateScrollView。child identifier 也会进 mappedLayoutItems（现有行为 438 行保留），touchBarAction 经 mappedLayoutItems[childIdentifier]->callback->OnCommand()（533-552）不变。

### 4.3 maybeUpdateScrollViewChild（284-315）

保留现状（单 child 更新路径，供未来直发 child 时使用），本设计不主动调用它。注意其中"在各 scrollView children 数组 replaceObjectAtIndex"在复用型 NSStackView 下不再必要——若最终不直发 child，可在实现时将该分支简化为调用 updateMainButton。

### 4.4 选中态（Q5 决定的具体方案）

- 选中 child：color=0x0A84FF（Firefox 系统蓝）→ updateButton(321-350) `bezelColor = [input color]`，Retina 下为整宽胶囊高亮，明显且克制；未选中 color=0x000000。
- **小改动**：updateButton 中 color==0 时 `bezelColor = nil`（现状无条件设置，黑色 bezel 视觉等效但语义脏）。
- fallback：若真机验证 bezelColor 在 M1 Touch Bar 上对比度不足，降级方案 = title 前缀状态符号（如 "● "）+ color 保持；该降级只改 JS 数据，无原生改动。

### 4.5 图标失败占位（Q8 降级的一部分）

nsTouchBarInputIcon OnComplete（153-173）失败路径与 SetupIcon 失败路径（133-138 ApplyIcon(nil)）改为 ApplyIcon(占位 16×16 图)，占位图 = defaultFavicon（见 §5.3）。小改动：在失败分支加载一次默认图标而非 nil。

## 5. favicon 与清晰度（Q4/Q8）

### 5.1 来源优先级

1. `tab.getAttribute("image")`：本地协议（chrome/about/resource/data）或 `moz-remote-image:`（remoteSVGIconDecoding 生效时 = FaviconUtils.getMozRemoteImageURL(size: 16*dpr) → **dpr=2 时已是 32px 位图**，Tabbrowser.sys.mjs:1885-1903）。
2. 无 image → `browser.mIconURL`（getIcon，1906-1909；swap 时同步 7812-7813）→ 转 nsIURI。
3. 仍无 → 占位 `chrome://global/skin/icons/defaultFavicon.svg`（**实现期第一步验证**：该路径在当前 tree 是否存在；requirements 调查时 glob 未命中（稀疏检出缺 browser/themes），若路径不同，改用 tree 实际存在的占位资产）。

### 5.2 清晰度方案

- IconLoader 走 internal 路径（aIsInternalIcon=true，IconLoader.cpp:35-84 无 principal 加载，chrome 数据 URI 与内部协议均可行）；
- OnComplete：iconImageFromImageContainer size:NSMakeSize(16,16) scaleFactor:2.0（nsTouchBarInputIcon.mm:153-173）→ @2x 32px 输出；
- 位图 favicon 源 ≥32px（moz-remote-image 路径保证）直接清晰；源仅 16px 的位图被放大属源限制，不缩放不模糊化处理（不引入额外重采样）。
- 现状 kInputIconSize=16、kHiDPIScalingFactor=2.0 与本方案一致，无改动。

### 5.3 Q8 验证方案（远程 favicon 走 internal icon 路径）

1. mochitest（browser_touchbar_tests.js 扩展）：断言 child.image == tab.getAttribute("image") 对应的 URI（含 moz-remote-image: 场景），JS 层传输正确性可自动验证。
2. 真机人工验证（合并入 8.3 清单）：访问 SVG-favicon 站点与位图-favicon 站点，观察 32px @2x 清晰度与无闪烁。
3. 降级链（任一环节失败）：IconLoader 失败 → §4.5 占位图；数据层无 URL → defaultFavicon；不出现空白按钮。

## 6. 生命周期与竞态契约（Q：tab 关闭/窗口销毁/异步图标）

### 6.1 回调失效（target/action 访问已关闭 tab）

touchBarAction 链（533-552）→ JS onCommand → _activate(seq) 前置校验：
```js
let tab = this._tabById.get(seq);
if (!tab || tab.closing || !tab.isConnected || tab.ownerGlobal !== TouchBarHelper.window) {
  this._removeChild(seq);            // 防御性移除
  return;
}
tab.ownerGlobal.gBrowser.selectedTab = tab;
```
callback 闭包持有 tab 引用 → **TabClose 同步删除 Map 条目**（Q7）断开强引用；窗口销毁时 domwindowclosed 清理该窗口全部条目；quit-application destructor 清空。TabClose 后的 stale 回调最多延迟一次点击，校验兜底。

### 6.2 异步图标回调（OnComplete 晚于 child 移除）

nsTouchBarInputIcon 持 mDocument 与 mButton（SetItem 37-60 绑定具体 NSButton）。移除 child 时：
1. 原生 diff 移除分支对该 child TouchBarInput 调 releaseJSObjects（nsTouchBarInput.mm:199-209）→ mIcon->Destroy() 取消进行中的 imgLoader 请求；
2. 按钮 NSButton 已从视图树移除，晚到的 OnComplete 只对已释放的 NSButton 引用操作（MRC 下 mButton retain，赋图安全但无效）——可接受；若验证有 crash 风险，在 OnComplete 前置 `mButton.window == nil` 跳过（实现期防御点）。
3. **所有权规则**（MRC，遵循现有模式）：diff 创建的 NSCustomTouchBarItem 由 scrollViewButtons 字典持有（retain）；移除时 removeFromSuperView + 从字典移除 + release；child TouchBarInput 由 mappedLayoutItems/JS Map 持有，releaseJSObjects 后 release；每次发父项产生的新 children 数组在 updateScrollView diff 完成后释放局部引用（initWithXPCOM 数组生命周期照旧）。

### 6.3 窗口关闭 / TouchBarInput 与 ObjC 对象所有权

- 窗口关闭：domwindowclosed → JS 清 Map（不再引用已死 tab）→ 发父项（diff 清空列表）→ releaseJSObjects 递归（575-597）。
- makeTouchBar（nsCocoaWindow.mm:8825-8852）创建的 nsTouchBar dealloc（141-147）清两字典 + children releaseJSObjects 链——现有契约不变。
- helper 单例常驻，Map 不随窗口销毁自动清空 → **domwindowclosed 清理是必须项**，不是可选项。

### 6.4 多窗口限制与扩展点（Q6）

- 第一版：单份数据 = 顶层窗口 tabs；窗口切换时全量 refresh 到新顶层。
- 限制记录：非顶层窗口的 key-window bar 显示的数据可能过期（见 §3.2）。
- 扩展点（第二版，不在本任务）：_tabInputs per-window 化 + updateTouchBarInputs 对每个 browser window 逐个发送（updater 已支持 per-window，nsTouchBarUpdater.mm:20-58），事件 handler 去掉"仅顶层"过滤。

## 7. 默认布局改动点（Q3 决定落地）

1. **JS**：gBuiltInInputs 增加 TabsScrollView 条目（§2.1）——自动进入 allItems → customizationAllowedItemIdentifiers，原 7 项（back/forward/reload/mainButton.open-location/new-tab/share/search-popover）全部保留、不丢失。
2. **原生**：nsTouchBar.mm defaultItemIdentifiers（106-116）硬编码数组改为：
```objc
@[ kTabsScrollViewIdentifier, kNewTabIdentifier ]
```
   即：标签页滚动列表 + 新建标签页按钮。
3. **customizationIdentifier 不变**（57-58）；已有自定义布局的用户在恢复默认前看不到新列表（写入发布说明/验收备注）。
4. constant 建议：kTabsScrollViewIdentifier = kTouchBarBaseIdentifier + ".scrollView.tabs-scrollview"（由 nativeIdentifier 规则推出，实现时以 nsTouchBarInput 计算值为准，不要手写错位）。

## 8. 性能预算（性能决定 ≥100 tab 不卡顿）

| 开销点 | 预算 | 依据 |
|---|---|---|
| 单次事件 JS 数据操作 | <0.1ms | Map/Set O(1) |
| flush 元数据转换 O(n) | 100 tab ≈ 1-2ms | ~8 次 XPCOM Get*/child；250ms 节流下最坏 ~8ms/s |
| 原生 diff O(n) | 100 tab <10ms | 四元组字符串比较 + NSStackView 重排；无按钮重建、无图标重载、无约束重建 |
| 图标加载 | 每变化 child 一次异步 loadIcon；无变化不加载 | imageSpec 缓存（§4.1） |
| 高频事件 | 250ms 合并窗口，最多 4 次 flush/s | §3.3 |
| 整体 NSButton 重建 | 仅首建与消失重建；滚动/重排零重建 | §4.1 |

超标信号（QA 观察点）：TabMove 连续拖动 >10 次/s 时 UI 线程 >16ms/帧 → 需收紧节流到 500ms 或 TabMove 专用 100ms 窗口（协议允许 per-event 调参，不改变架构）。

## 9. 构建与 CI（t4 依据；Captain 决定：**禁用 --enable-artifact-builds**）

### 9.1 不得使用 artifact build 的原因（写入 workflow 注释）

--enable-artifact-builds 只下载预编译二进制，不编译 widget/cocoa/*.mm 与本特性的全部改动；产物不包含新功能。必须源码构建。

### 9.2 workflow 骨架（.github/workflows/macos-build.yml）

```yaml
on: [push, workflow_dispatch]        # push 到 main 或手动
runs-on: macos-14                    # M1 arm64, 3 核, ~7GB；Firefox macOS 构建要求 macOS 11+ SDK，runner 自带
steps:
  - checkout（fork main）
  - cache: ~/.mozbuild（actions/cache@v4；key = runner 镜像版本 + mach 版本/日期）——工具链（clang、rust、node、CBINDGEN 等）由 mach 自动下载至此
  - ./mach bootstrap --no-interactive   # 装 homebrew 依赖、rustup、python、vcs；--no-interactive 避免卡 TTY
  - 写 mozconfig:
      ac_add_options --enable-optimize
      ac_add_options --disable-debug
      ac_add_options --disable-tests        # 省编译时间；mochitest 需要时另跑（首版不跑）
      ac_add_options --disable-crashreporter
      # 明确注释：不得加 --enable-artifact-builds
  - ./mach build                          # 首次冷构建 2.5-4h；~/.mozbuild 命中缓存可省 ~15-30min
  - ./mach package                        # 产出 obj-*/dist/Firefox.app 与 .dmg
  - upload-artifact: dist/*.dmg（或 zip Firefox.app）
```

- **缓存策略**：首版只缓存 ~/.mozbuild（工具链 + rust）。不缓存 objdir——增量缓存跨 commit 极易产生陈旧目标文件，节省不足以抵消排错成本；单 commit 冷构建 2.5-4h 在 6h job 限制内。
- **耗时预估**：bootstrap 10-20min；冷 build 2.5-4h；package ~10min；总量 <5h。
- **风险**：
  1. runner 内存/磁盘：3 核 7GB 下全量链接可能紧张 → --disable-debug 已减负；必要时 MOZ_PARALLEL_BUILD=2。
  2. bootstrap 依赖网络抖动 → 重跑 workflow 即可。
  3. mozconfig 项随 Firefox 版本演进可能被改名/移除 → 构建失败时读 configure 输出修正（QA 记录错误原文）。
  4. dmg 大小 ~150-250MB，upload-artifact 默认可承载。

## 10. 测试与验收映射（QA 输入）

| AC（requirements 7 条） | 自动测试（browser_touchbar_tests.js 扩展） | 人工（8.3 清单） |
|---|---|---|
| 默认显示标签页列表 | 断言 gBuiltInInputs.TabsScrollView 存在；allItems 含 tabs-scrollview；defaultItemIdentifiers（原生，硬编码，JS 无法断言）→ 靠真机 | 真机：默认 bar 显示列表 |
| 点击切换 | 模拟 onCommand：断言 gBrowser.selectedTab 变化 | 真机点击 |
| 增删改排序同步 | 派发 TabOpen/TabClose/TabSelect/TabMove/TabAttrModified，断言 _order/_inputs/title/color | 真机各操作 |
| 选中高亮 | 断言选中 child.color=0x0A84FF、其他=0 | 真机 bezelColor |
| 新建按钮可用 | 现有测试保留（button.new-tab 未动） | 真机点击 |
| 原生外观 | — | 真机对照系统样式 |
| 不影响键鼠 | 现有 tabbrowser 测试回归 + 无新增键鼠监听（代码审查项） | 真机 |

生命周期测试：TabClose 后 Map 清理断言；窗口关闭后 Map 清理断言；stale 回调忽略断言。节流测试：250ms 内多事件仅一次 flush（用 fake timers 或时间戳断言）。图标测试：child.image URI 正确性（含 moz-remote-image）。

## 11. 风险清单与预案

1. **NSStackView 在 Touch Bar NSScrollView 中表现未知** → 首选验证真机；异常则回退手工约束 diff（§4.1 括注），架构不变。
2. **defaultFavicon 路径待确认** → 实现期第一步 grep tree 确认，架构留有降级（§5.1-3）。
3. **每次发父项导致旧 TouchBarInput releaseJSObjects 清图标** → diff 保留按钮 image，仅 imageSpec 变化才 loadIcon；releaseJSObjects 只取消请求不卸按钮图（Destroy 语义），验证无闪烁。
4. **TabOpen detail 无 index** → 新 tab 先 append 尾部，随后 TabMove 事件修正顺序；若 TabMove 不派发（极少），_order 以 gBrowser.tabs 快照自愈（§3.4 最后一行）。
5. **CI 冷构建慢** → 缓存工具链、禁用 tests/crashreporter；必要时后续加 sccache（第二版）。
6. **多窗口过期数据**（已知限制）→ 文档记录 + 扩展点（§6.4）。
7. **customizationIdentifier 不变导致老用户看不到列表** → 发布说明；恢复默认布局即可看到。

## 12. 实现工作分解（供 developer 排期）

1. MacTouchBar.sys.mjs：TabsScrollView 条目 + TouchBarInput.children setter + TabTouchBarList（数据/映射/事件/节流/校验/清理）。
2. nsTouchBar.mm：updateScrollView diff 重写 + updateButton color==0→nil + defaultItemIdentifiers 两项。
3. nsTouchBarInputIcon.mm：失败路径占位图。
4. touchbar.ftl：touchbar-tabs 条目。
5. 测试：browser_touchbar_tests.js 扩展。
6. CI：.github/workflows/macos-build.yml。
预估改动量：JS ~250 行、ObjC ~120 行（重写 updateScrollView + 两处小改）、IDL 0 行。
