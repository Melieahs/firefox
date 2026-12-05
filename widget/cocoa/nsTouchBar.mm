/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "nsTouchBar.h"

#include <objc/runtime.h>

#include "mozilla/MacStringHelpers.h"
#include "mozilla/dom/Document.h"
#include "nsArrayUtils.h"
#include "nsCocoaUtils.h"
#include "nsDirectoryServiceDefs.h"
#include "nsIArray.h"
#include "nsTouchBarInputIcon.h"
#include "nsWidgetsCID.h"

/**
 * The state of one Scroll View displayed by an nsTouchBar.
 *
 * nsTouchBarInput wraps each child of a Scroll View. Keeping the same wrapper
 * for a child across updates is what keeps its icon, and any icon load still in
 * flight, alive.
 */
@interface nsTouchBarScrollViewState : NSObject

/** The scroll view displayed by the Touch Bar item, and its document view. */
@property(strong) NSScrollView* scrollView;
@property(strong) NSView* documentView;
/** Whether this Scroll View displays the open tabs. */
@property BOOL isTabList;
/** Identifiers of the children, in display order. */
@property(strong) NSMutableArray<NSString*>* order;
/** Child inputs, keyed by identifier. */
@property(strong) NSMutableDictionary<NSString*, TouchBarInput*>* inputs;
/** Child items, keyed by identifier. */
@property(strong) NSMutableDictionary<NSString*, NSCustomTouchBarItem*>* items;
/** The layout constraints that are currently active on the document view. */
@property(strong) NSMutableArray<NSLayoutConstraint*>* constraints;

@end

@implementation nsTouchBarScrollViewState

- (instancetype)init {
  if ((self = [super init])) {
    _order = [[NSMutableArray alloc] init];
    _inputs = [[NSMutableDictionary alloc] init];
    _items = [[NSMutableDictionary alloc] init];
    _constraints = [[NSMutableArray alloc] init];
  }
  return self;
}

- (void)dealloc {
  [NSLayoutConstraint deactivateConstraints:_constraints];
  // Destroy the icon of every child, so that no icon load can complete after
  // the buttons it would be applied to are gone.
  for (TouchBarInput* input in [_inputs allValues]) {
    [input releaseJSObjects];
  }
  [_constraints release];
  [_inputs release];
  [_items release];
  [_order release];
  [_scrollView release];
  [_documentView release];
  [super dealloc];
}

@end

/**
 * Compares two icon URIs, either of which may be null.
 */
static bool IconURIsEqual(nsIURI* aFirst, nsIURI* aSecond) {
  if (aFirst == aSecond) {
    return true;
  }
  if (!aFirst || !aSecond) {
    return false;
  }
  bool equals = false;
  return NS_SUCCEEDED(aFirst->Equals(aSecond, &equals)) && equals;
}

@interface nsTouchBar ()

- (void)removeScrollViewChild:(NSString*)aIdentifier
                    fromState:(nsTouchBarScrollViewState*)aState;
- (BOOL)applyInput:(TouchBarInput*)aIncoming
    toScrollViewChild:(TouchBarInput*)aCached;
- (void)updateScrollViewButton:(NSCustomTouchBarItem*)aItem
                     withInput:(TouchBarInput*)aInput
                    reloadIcon:(BOOL)aReloadIcon;
- (CGFloat)widthForScrollViewButton:(NSButton*)aButton
                          isTabList:(BOOL)aIsTabList;
- (void)layoutScrollView:(nsTouchBarScrollViewState*)aState;

@end
@implementation nsTouchBar

// Used to tie action strings to buttons.
static char sIdentifierAssociationKey;

// The default space between inputs, used where layout is not automatic.
static const uint32_t kInputSpacing = 8;
// The width of buttons in Apple's Share ScrollView. We use this in our
// ScrollViews to give them a native appearance.
static const uint32_t kScrollViewButtonWidth = 144;
static const uint32_t kInputIconSize = 16;

// The system default width for Touch Bar inputs is 128px. This is double.
#define MAIN_BUTTON_WIDTH 256

// The height of a Scroll View, matching the height of the Touch Bar.
static const CGFloat kScrollViewHeight = 30;
// The padding on both ends of a Scroll View.
static const int kScrollViewPadding = 8;
// How wide a Scroll View may be before its content has to be scrolled. Without
// a bound, a Scroll View with many children would not leave any room for the
// items next to it.
static const CGFloat kScrollViewMaxWidth = 400;
// Tab buttons are sized after their title so that as many tabs as possible fit
// in the bar, within bounds that always leave room for a favicon and for a few
// characters of the title.
static const CGFloat kTabButtonMinWidth = 88;
static const CGFloat kTabButtonMaxWidth = 200;
// The key of the Scroll View that displays the open tabs. Its children are laid
// out differently from the children of the other Scroll Views.
static NSString* const kTabsScrollViewKey = @"tabs-scrollview";


#pragma mark - NSTouchBarDelegate

- (instancetype)init {
  return [self initWithInputs:nil];
}

- (instancetype)initWithInputs:(NSMutableArray<TouchBarInput*>*)aInputs {
  if ((self = [super init])) {
    mTouchBarHelper = do_GetService(NS_TOUCHBARHELPER_CID);
    if (!mTouchBarHelper) {
      NS_ERROR("Unable to create Touch Bar Helper.");
      [self release];
      return nil;
    }

    self.delegate = self;
    self.mappedLayoutItems = [NSMutableDictionary dictionary];
    self.customizationAllowedItemIdentifiers = @[];
    self.scrollViewStates = [NSMutableDictionary dictionary];

    if (!aInputs) {
      // This customization identifier is how users' custom layouts are saved by
      // macOS. If this changes, all users' layouts would be reset to the
      // default layout.
      self.customizationIdentifier = [kTouchBarBaseIdentifier
          stringByAppendingPathExtension:@"defaultbar"];
      nsCOMPtr<nsIArray> allItems;

      nsresult rv = mTouchBarHelper->GetAllItems(getter_AddRefs(allItems));
      if (NS_FAILED(rv) || !allItems) {
        [self release];
        return nil;
      }

      uint32_t itemCount = 0;
      allItems->GetLength(&itemCount);
      // This is copied to self.customizationAllowedItemIdentifiers.
      // Required since [self.mappedItems allKeys] does not preserve order.
      // One slot is added for the spacer item.
      NSMutableArray* orderedIdentifiers =
          [NSMutableArray arrayWithCapacity:itemCount + 1];
      for (uint32_t i = 0; i < itemCount; ++i) {
        nsCOMPtr<nsITouchBarInput> input = do_QueryElementAt(allItems, i);
        if (!input) {
          continue;
        }

        TouchBarInput* convertedInput;
        NSTouchBarItemIdentifier newInputIdentifier =
            [TouchBarInput nativeIdentifierWithXPCOM:input];
        if (!newInputIdentifier) {
          continue;
        }

        // If there is already an input in mappedLayoutItems with this
        // identifier, that means updateItem fired before this initialization.
        // The input cached by updateItem is more current, so we should use that
        // one.
        if (self.mappedLayoutItems[newInputIdentifier]) {
          convertedInput = self.mappedLayoutItems[newInputIdentifier];
        } else {
          convertedInput = [[TouchBarInput alloc] initWithXPCOM:input];
          // Add new input to dictionary for lookup of properties in delegate.
          self.mappedLayoutItems[[convertedInput nativeIdentifier]] =
              convertedInput;
          [convertedInput release];
        }

        [orderedIdentifiers addObject:[convertedInput nativeIdentifier]];
      }
      [orderedIdentifiers addObject:@"NSTouchBarItemIdentifierFlexibleSpace"];
      self.customizationAllowedItemIdentifiers = orderedIdentifiers;

      // The default layout is the list of open tabs plus a button that opens
      // a new one. Every other input stays available in the customization
      // palette.
      NSString* tabsIdentifier =
          [TouchBarInput nativeIdentifierWithType:@"scrollView"
                                          withKey:kTabsScrollViewKey];
      NSString* newTabIdentifier =
          [TouchBarInput nativeIdentifierWithType:@"button" withKey:@"new-tab"];
      self.defaultItemIdentifiers = @[ tabsIdentifier, newTabIdentifier ];

      // Pre-warm the Share scrubber icon. The customization palette captures a
      // native item's image when the item is created and does not reflect a
      // later asynchronous icon load, so if the Share button is only in the
      // palette (e.g. it was removed from the bar) it would otherwise have no
      // icon. Loading it now lets makeShareScrubberForIdentifier apply it
      // synchronously (bug 1619333).
      TouchBarInput* shareInput =
          self.mappedLayoutItems[[TouchBarInput shareScrubberIdentifier]];
      [self loadIconForInput:shareInput forItem:nil];
    } else {
      NSMutableArray* defaultItemIdentifiers =
          [NSMutableArray arrayWithCapacity:[aInputs count]];
      for (TouchBarInput* input in aInputs) {
        self.mappedLayoutItems[[input nativeIdentifier]] = input;
        [defaultItemIdentifiers addObject:[input nativeIdentifier]];
      }
      self.defaultItemIdentifiers = defaultItemIdentifiers;
    }
  }

  return self;
}

- (void)dealloc {
  // Releasing the state of a Scroll View destroys the icons of its children.
  [self.scrollViewStates removeAllObjects];
  [self.scrollViewStates release];
  [self.mappedLayoutItems removeAllObjects];
  [self.mappedLayoutItems release];
  [super dealloc];
}

- (NSTouchBarItem*)touchBar:(NSTouchBar*)aTouchBar
      makeItemForIdentifier:(NSTouchBarItemIdentifier)aIdentifier {
  if (!mTouchBarHelper) {
    return nil;
  }

  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  if (!input) {
    return nil;
  }

  if ([input baseType] == TouchBarInputBaseType::kScrubber) {
    // We check the identifier rather than the baseType here as a special case.
    if (![aIdentifier
            isEqualToString:[TouchBarInput shareScrubberIdentifier]]) {
      // We're only supporting the Share scrubber for now.
      return nil;
    }
    return [self makeShareScrubberForIdentifier:aIdentifier];
  }

  if ([input baseType] == TouchBarInputBaseType::kPopover) {
    NSPopoverTouchBarItem* newPopoverItem = [[[NSPopoverTouchBarItem alloc]
        initWithIdentifier:aIdentifier] autorelease];
    [newPopoverItem setCustomizationLabel:[input title]];
    // We initialize popoverTouchBar here because we only allow setting this
    // property on popover creation. Updating popoverTouchBar for every update
    // of the popover item would be very expensive.
    newPopoverItem.popoverTouchBar =
        [[[nsTouchBar alloc] initWithInputs:[input children]] autorelease];
    [self updatePopover:newPopoverItem withIdentifier:[input nativeIdentifier]];
    return newPopoverItem;
  }

  // Our new item, which will be initialized depending on aIdentifier.
  NSCustomTouchBarItem* newItem = [[[NSCustomTouchBarItem alloc]
      initWithIdentifier:aIdentifier] autorelease];
  [newItem setCustomizationLabel:[input title]];

  if ([input baseType] == TouchBarInputBaseType::kScrollView) {
    [self updateScrollView:newItem withIdentifier:[input nativeIdentifier]];
    return newItem;
  } else if ([input baseType] == TouchBarInputBaseType::kLabel) {
    NSTextField* label = [NSTextField labelWithString:@""];
    [self updateLabel:label withIdentifier:[input nativeIdentifier]];
    newItem.view = label;
    return newItem;
  }

  // The cases of a button or main button require the same setup.
  NSButton* button = [NSButton buttonWithTitle:@""
                                        target:self
                                        action:@selector(touchBarAction:)];
  newItem.view = button;

  if ([input baseType] == TouchBarInputBaseType::kButton &&
      ![[input type] hasPrefix:@"scrollView"]) {
    [self updateButton:newItem withIdentifier:[input nativeIdentifier]];
  } else if ([input baseType] == TouchBarInputBaseType::kMainButton) {
    [self updateMainButton:newItem withIdentifier:[input nativeIdentifier]];
  }
  return newItem;
}

- (bool)updateItem:(TouchBarInput*)aInput {
  if (!mTouchBarHelper) {
    return false;
  }

  // A child of a Scroll View is not an item of the Touch Bar: it is updated
  // through the Scroll View that displays it.
  if ([self updateScrollViewChild:aInput]) {
    return true;
  }

  NSTouchBarItem* item = [self itemForIdentifier:[aInput nativeIdentifier]];

  // If we can't immediately find item, there are two possibilities:
  //   * It is contained within a popover, or
  //   * It simply does not exist.
  // We check for each possibility here.
  if (!self.mappedLayoutItems[[aInput nativeIdentifier]]) {
    if ([self maybeUpdatePopoverChild:aInput]) {
      return true;
    }
    return false;
  }

  // Update our canonical copy of the input.
  [self replaceMappedLayoutItem:aInput];

  if ([aInput baseType] == TouchBarInputBaseType::kButton) {
    [(NSCustomTouchBarItem*)item setCustomizationLabel:[aInput title]];
    [self updateButton:(NSCustomTouchBarItem*)item
        withIdentifier:[aInput nativeIdentifier]];
  } else if ([aInput baseType] == TouchBarInputBaseType::kMainButton) {
    [(NSCustomTouchBarItem*)item setCustomizationLabel:[aInput title]];
    [self updateMainButton:(NSCustomTouchBarItem*)item
            withIdentifier:[aInput nativeIdentifier]];
  } else if ([aInput baseType] == TouchBarInputBaseType::kScrollView) {
    [(NSCustomTouchBarItem*)item setCustomizationLabel:[aInput title]];
    [self updateScrollView:(NSCustomTouchBarItem*)item
            withIdentifier:[aInput nativeIdentifier]];
  } else if ([aInput baseType] == TouchBarInputBaseType::kPopover) {
    [(NSPopoverTouchBarItem*)item setCustomizationLabel:[aInput title]];
    [self updatePopover:(NSPopoverTouchBarItem*)item
         withIdentifier:[aInput nativeIdentifier]];
    for (TouchBarInput* child in [aInput children]) {
      [(nsTouchBar*)[(NSPopoverTouchBarItem*)item popoverTouchBar]
          updateItem:child];
    }
  } else if ([aInput baseType] == TouchBarInputBaseType::kLabel) {
    [self updateLabel:(NSTextField*)item.view
        withIdentifier:[aInput nativeIdentifier]];
  }

  return true;
}

- (bool)maybeUpdatePopoverChild:(TouchBarInput*)aInput {
  for (NSTouchBarItemIdentifier identifier in self.mappedLayoutItems) {
    TouchBarInput* potentialPopover = self.mappedLayoutItems[identifier];
    if ([potentialPopover baseType] != TouchBarInputBaseType::kPopover) {
      continue;
    }
    NSTouchBarItem* popover =
        [self itemForIdentifier:[potentialPopover nativeIdentifier]];
    if (popover) {
      if ([(nsTouchBar*)[(NSPopoverTouchBarItem*)popover popoverTouchBar]
              updateItem:aInput]) {
        return true;
      }
    }
  }
  return false;
}

- (bool)updateScrollViewChild:(TouchBarInput*)aInput {
  // The children of a Scroll View are not items of the Touch Bar. They are
  // displayed by the Scroll View that contains them, so they are updated
  // through the state that owns them.
  NSString* identifier = [aInput nativeIdentifier];
  for (NSTouchBarItemIdentifier stateIdentifier in self.scrollViewStates) {
    nsTouchBarScrollViewState* state = self.scrollViewStates[stateIdentifier];
    TouchBarInput* cachedInput = state.inputs[identifier];
    if (!cachedInput) {
      continue;
    }
    NSCustomTouchBarItem* item = state.items[identifier];
    if (!item) {
      return false;
    }
    // The cached input is the one that owns the icon of the button, so it is
    // updated in place instead of being replaced: the icon is only loaded again
    // when the URL of its image changed.
    BOOL reloadIcon = [self applyInput:aInput toScrollViewChild:cachedInput];
    [self updateScrollViewButton:item
                       withInput:cachedInput
                      reloadIcon:reloadIcon];
    return true;
  }
  return false;
}

- (void)replaceMappedLayoutItem:(TouchBarInput*)aItem {
  self.mappedLayoutItems[[aItem nativeIdentifier]] = aItem;
}

- (void)updateButton:(NSCustomTouchBarItem*)aButton
      withIdentifier:(NSTouchBarItemIdentifier)aIdentifier {
  if (!aButton || !aIdentifier) {
    return;
  }

  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  if (!input) {
    return;
  }

  NSButton* button = (NSButton*)[aButton view];
  button.title = [input title];
  if ([input imageURI]) {
    [button setImagePosition:NSImageOnly];
    [self loadIconForInput:input forItem:aButton];
    // Because we are hiding the title, NSAccessibility also does not get it.
    // Therefore, set an accessibility label as alternative text for image-only
    // buttons.
    [button setAccessibilityLabel:[input title]];
  }

  [button setEnabled:![input isDisabled]];
  // Clear the bezel color when the input no longer has one, so that a button
  // that was highlighted (e.g. the selected tab) returns to its default bezel.
  button.bezelColor = [input color];

  objc_setAssociatedObject(button, &sIdentifierAssociationKey, aIdentifier,
                           OBJC_ASSOCIATION_RETAIN);
}

- (void)updateMainButton:(NSCustomTouchBarItem*)aMainButton
          withIdentifier:(NSTouchBarItemIdentifier)aIdentifier {
  if (!aMainButton || !aIdentifier) {
    return;
  }

  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  if (!input) {
    return;
  }

  [self updateButton:aMainButton withIdentifier:aIdentifier];
  NSButton* button = (NSButton*)[aMainButton view];

  // If empty, string is still being localized. Display a blank input instead.
  if ([[input title] isEqualToString:@""]) {
    [button setImagePosition:NSNoImage];
  } else {
    [button setImagePosition:NSImageLeft];
  }
  button.imageHugsTitle = YES;
  [button.widthAnchor constraintGreaterThanOrEqualToConstant:MAIN_BUTTON_WIDTH]
      .active = YES;
  [button setContentHuggingPriority:1.0
                     forOrientation:NSLayoutConstraintOrientationHorizontal];
}

- (void)updatePopover:(NSPopoverTouchBarItem*)aPopoverItem
       withIdentifier:(NSTouchBarItemIdentifier)aIdentifier {
  if (!aPopoverItem || !aIdentifier) {
    return;
  }

  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  if (!input) {
    return;
  }

  aPopoverItem.showsCloseButton = YES;
  if ([input imageURI]) {
    [self loadIconForInput:input forItem:aPopoverItem];
  } else if ([input title]) {
    aPopoverItem.collapsedRepresentationLabel = [input title];
  }

  // Special handling to show/hide the search popover if the Urlbar is focused.
  if ([[input nativeIdentifier]
          isEqualToString:[TouchBarInput searchPopoverIdentifier]]) {
    // We can reach this code during window shutdown. We only want to toggle
    // showPopover if we are in a normal running state.
    if (!mTouchBarHelper) {
      return;
    }
    bool urlbarIsFocused = false;
    mTouchBarHelper->GetIsUrlbarFocused(&urlbarIsFocused);
    if (urlbarIsFocused) {
      [aPopoverItem showPopover:self];
    }
  }
}

- (void)updateScrollView:(NSCustomTouchBarItem*)aScrollViewItem
          withIdentifier:(NSTouchBarItemIdentifier)aIdentifier {
  if (!aScrollViewItem || !aIdentifier) {
    return;
  }

  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  if (!input || ![input children]) {
    return;
  }

  nsTouchBarScrollViewState* state = self.scrollViewStates[aIdentifier];
  if (state && aScrollViewItem.view != state.scrollView) {
    // The Touch Bar created a new item for this Scroll View, for example while
    // it is being customized. The buttons of the previous item are about to go
    // away, so the inputs backing them have to forget their icons first.
    for (NSString* identifier in [state.inputs allKeys]) {
      [state.inputs[identifier] releaseJSObjects];
      [self.mappedLayoutItems removeObjectForKey:identifier];
    }
    state = nil;
  }
  if (!state) {
    state = [[[nsTouchBarScrollViewState alloc] init] autorelease];
    NSString* tabsScrollViewIdentifier =
        [TouchBarInput nativeIdentifierWithType:@"scrollView"
                                        withKey:kTabsScrollViewKey];
    state.isTabList = [aIdentifier isEqualToString:tabsScrollViewIdentifier];
    NSScrollView* scrollView = [[[NSScrollView alloc]
        initWithFrame:NSMakeRect(0, 0, kScrollViewMaxWidth,
                                 kScrollViewHeight)] autorelease];
    NSView* documentView = [[[NSView alloc]
        initWithFrame:NSMakeRect(0, 0, kScrollViewMaxWidth,
                                 kScrollViewHeight)] autorelease];
    scrollView.documentView = documentView;
    aScrollViewItem.view = scrollView;
    state.scrollView = scrollView;
    state.documentView = documentView;
    self.scrollViewStates[aIdentifier] = state;
  }

  NSMutableArray<NSString*>* desiredOrder = [NSMutableArray array];
  for (TouchBarInput* childInput in [input children]) {
    if ([childInput baseType] != TouchBarInputBaseType::kButton) {
      continue;
    }
    [desiredOrder addObject:[childInput nativeIdentifier]];
  }

  // Remove the buttons of the children that are no longer displayed.
  for (NSString* identifier in [[state.order copy] autorelease]) {
    if (![desiredOrder containsObject:identifier]) {
      [self removeScrollViewChild:identifier fromState:state];
    }
  }

  // Update the children that are already displayed, and create a button for
  // every new one. Reusing the input of an existing child keeps its icon, and
  // any icon load still in flight, alive.
  for (TouchBarInput* childInput in [input children]) {
    if ([childInput baseType] != TouchBarInputBaseType::kButton) {
      continue;
    }
    NSString* identifier = [childInput nativeIdentifier];
    TouchBarInput* cachedInput = state.inputs[identifier];
    NSCustomTouchBarItem* item = state.items[identifier];
    BOOL reloadIcon = YES;
    if (cachedInput && item) {
      reloadIcon = [self applyInput:childInput toScrollViewChild:cachedInput];
    } else {
      NSCustomTouchBarItem* newItem = [[[NSCustomTouchBarItem alloc]
          initWithIdentifier:identifier] autorelease];
      newItem.view = [NSButton buttonWithTitle:@""
                                       target:self
                                       action:@selector(touchBarAction:)];
      ((NSButton*)newItem.view).translatesAutoresizingMaskIntoConstraints = NO;
      state.items[identifier] = newItem;
      state.inputs[identifier] = childInput;
      cachedInput = childInput;
      item = newItem;
    }
    self.mappedLayoutItems[identifier] = cachedInput;
    [self updateScrollViewButton:item
                       withInput:cachedInput
                      reloadIcon:reloadIcon];
  }

  [state.order setArray:desiredOrder];
  // Adding the views in display order also moves the ones that were already
  // there, which keeps the buttons in sync with the order of the tabs.
  for (NSString* identifier in state.order) {
    NSButton* button = (NSButton*)state.items[identifier].view;
    if (button) {
      [state.documentView addSubview:button];
    }
  }
  [self layoutScrollView:state];
}

- (void)removeScrollViewChild:(NSString*)aIdentifier
                    fromState:(nsTouchBarScrollViewState*)aState {
  NSCustomTouchBarItem* item = aState.items[aIdentifier];
  if (item) {
    [item.view removeFromSuperview];
    [aState.items removeObjectForKey:aIdentifier];
  }
  // Destroying the icon before the button goes away makes sure that no icon
  // load can complete against a button that no longer exists.
  TouchBarInput* input = aState.inputs[aIdentifier];
  if (input) {
    [input releaseJSObjects];
    [aState.inputs removeObjectForKey:aIdentifier];
  }
  [aState.order removeObject:aIdentifier];
  [self.mappedLayoutItems removeObjectForKey:aIdentifier];
}

- (BOOL)applyInput:(TouchBarInput*)aIncoming
    toScrollViewChild:(TouchBarInput*)aCached {
  BOOL imageChanged = !IconURIsEqual([aIncoming imageURI], [aCached imageURI]);
  if (imageChanged) {
    [aCached setImageURI:[aIncoming imageURI]];
  }
  [aCached setTitle:[aIncoming title]];
  [aCached setColor:[aIncoming color]];
  [aCached setDisabled:[aIncoming isDisabled]];
  [aCached setCallback:[aIncoming callback]];
  return imageChanged;
}

- (void)updateScrollViewButton:(NSCustomTouchBarItem*)aItem
                     withInput:(TouchBarInput*)aInput
                    reloadIcon:(BOOL)aReloadIcon {
  NSButton* button = (NSButton*)[aItem view];
  if (!button || !aInput) {
    return;
  }

  button.title = [aInput title] ?: @"";
  if ([aInput imageURI]) {
    // Unlike a plain button, a Scroll View child shows its icon next to its
    // title, and the title is truncated when there is not enough room for it.
    [button setImagePosition:NSImageLeft];
    [button setImageHugsTitle:YES];
    [button setImageScaling:NSImageScaleProportionallyDown];
    [button setLineBreakMode:NSLineBreakByTruncatingTail];
  } else {
    [button setImagePosition:NSNoImage];
  }
  [button setEnabled:![aInput isDisabled]];
  // A nil color restores the default bezel of the button, which is how the
  // selected tab is shown as unselected again.
  button.bezelColor = [aInput color];
  [button setAccessibilityLabel:[aInput title]];

  objc_setAssociatedObject(button, &sIdentifierAssociationKey,
                           [aInput nativeIdentifier],
                           OBJC_ASSOCIATION_RETAIN);

  // Loading an icon for an input that did not change would cancel the load that
  // is already in flight, so only reload an icon that actually changed.
  if ([aInput imageURI] && (aReloadIcon || !button.image)) {
    [self loadIconForInput:aInput forItem:aItem];
  }
}

- (CGFloat)widthForScrollViewButton:(NSButton*)aButton
                          isTabList:(BOOL)aIsTabList {
  if (!aButton) {
    return kTabButtonMinWidth;
  }
  CGFloat titleWidth = aButton.attributedTitle.size.width;
  if (!aIsTabList) {
    return MAX(titleWidth + kInputIconSize + kInputSpacing,
               kScrollViewButtonWidth);
  }
  // A tab button is as wide as its favicon and title, but never so narrow that
  // the icon and a couple of characters do not fit, and never so wide that a
  // single tab takes up the whole bar.
  CGFloat buttonWidth =
      kScrollViewPadding + kInputIconSize + kInputSpacing + titleWidth;
  return MIN(MAX(buttonWidth, kTabButtonMinWidth), kTabButtonMaxWidth);
}

- (void)layoutScrollView:(nsTouchBarScrollViewState*)aState {
  [NSLayoutConstraint deactivateConstraints:aState.constraints];
  [aState.constraints removeAllObjects];

  NSMutableDictionary* views = [NSMutableDictionary dictionary];
  NSMutableDictionary* metrics = [NSMutableDictionary dictionary];
  NSMutableString* layoutFormat =
      [NSMutableString stringWithFormat:@"H:|-%d-", kScrollViewPadding];
  CGFloat totalWidth = kScrollViewPadding * 2;
  NSUInteger index = 0;

  for (NSString* identifier in aState.order) {
    NSButton* button = (NSButton*)aState.items[identifier].view;
    if (!button) {
      continue;
    }
    NSString* viewKey =
        [NSString stringWithFormat:@"v%lu", (unsigned long)index];
    NSString* metricKey = [viewKey stringByAppendingString:@"Width"];
    CGFloat buttonWidth = [self widthForScrollViewButton:button
                                               isTabList:aState.isTabList];
    views[viewKey] = button;
    metrics[metricKey] = @(buttonWidth);
    [layoutFormat appendFormat:@"[%@(%@)]-%d-", viewKey, metricKey,
                              (int)kInputSpacing];
    totalWidth += buttonWidth + kInputSpacing;
    ++index;
  }

  if (index) {
    [layoutFormat appendString:@"|"];
    NSMutableArray<NSLayoutConstraint*>* constraints = [NSMutableArray array];
    NSLayoutFormatOptions options = NSLayoutFormatAlignAllCenterY;
    [constraints
        addObjectsFromArray:
            [NSLayoutConstraint constraintsWithVisualFormat:layoutFormat
                                                    options:options
                                                    metrics:metrics
                                                      views:views]];
    // The horizontal constraints leave the vertical position of the buttons
    // open, so pin the first one to the top of the document view. Every other
    // button is aligned with it.
    [constraints
        addObjectsFromArray:
            [NSLayoutConstraint
                constraintsWithVisualFormat:@"V:|-0-[v0]"
                                    options:0
                                    metrics:nil
                                      views:@{@"v0" : views[@"v0"]}]];
    [NSLayoutConstraint activateConstraints:constraints];
    [aState.constraints setArray:constraints];
  }

  // The document view is as wide as its content so that the buttons can be
  // scrolled through, while the scroll view itself is bounded so that the Touch
  // Bar can lay out the items next to it.
  [aState.documentView
      setFrame:NSMakeRect(0, 0, totalWidth, kScrollViewHeight)];
  [aState.scrollView
      setFrame:NSMakeRect(0, 0, MIN(totalWidth, kScrollViewMaxWidth),
                          kScrollViewHeight)];
}

- (void)updateLabel:(NSTextField*)aLabel
     withIdentifier:(NSTouchBarItemIdentifier)aIdentifier {
  if (!aLabel || !aIdentifier) {
    return;
  }

  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  if (!input || ![input title]) {
    return;
  }
  [aLabel setStringValue:[input title]];
}

- (NSTouchBarItem*)makeShareScrubberForIdentifier:
    (NSTouchBarItemIdentifier)aIdentifier {
  TouchBarInput* input = self.mappedLayoutItems[aIdentifier];
  // System-default share menu
  NSSharingServicePickerTouchBarItem* servicesItem =
      [[[NSSharingServicePickerTouchBarItem alloc]
          initWithIdentifier:aIdentifier] autorelease];

  // buttonImage needs to be set to nil while we wait for our icon to load.
  // Otherwise, the default Apple share icon is automatically loaded.
  servicesItem.buttonImage = nil;

  [self loadIconForInput:input forItem:servicesItem];

  servicesItem.delegate = self;
  return servicesItem;
}

- (void)showPopover:(TouchBarInput*)aPopover showing:(bool)aShowing {
  if (!aPopover) {
    return;
  }
  NSPopoverTouchBarItem* popoverItem = (NSPopoverTouchBarItem*)[self
      itemForIdentifier:[aPopover nativeIdentifier]];
  if (!popoverItem) {
    return;
  }
  if (aShowing) {
    [popoverItem showPopover:self];
  } else {
    [popoverItem dismissPopover:self];
  }
}

- (void)touchBarAction:(id)aSender {
  NSTouchBarItemIdentifier identifier =
      objc_getAssociatedObject(aSender, &sIdentifierAssociationKey);
  if (!identifier || [identifier isEqualToString:@""]) {
    return;
  }

  TouchBarInput* input = self.mappedLayoutItems[identifier];
  if (!input) {
    return;
  }

  nsCOMPtr<nsITouchBarInputCallback> callback = [input callback];
  if (!callback) {
    NSLog(@"Touch Bar action attempted with no valid callback! Identifier: %@",
          [input nativeIdentifier]);
    return;
  }
  callback->OnCommand();
}

- (void)loadIconForInput:(TouchBarInput*)aInput forItem:(NSTouchBarItem*)aItem {
  // A nil aItem is allowed: it loads the icon only to cache it for later use.
  if (!aInput || ![aInput imageURI] || !mTouchBarHelper) {
    return;
  }

  RefPtr<nsTouchBarInputIcon> icon = [aInput icon];

  if (!icon) {
    RefPtr<Document> document;
    nsresult rv = mTouchBarHelper->GetDocument(getter_AddRefs(document));
    if (NS_FAILED(rv) || !document) {
      return;
    }
    icon = new nsTouchBarInputIcon(document);
    [aInput setIcon:icon];
  }
  icon->SetItem(aInput, aItem);
  icon->SetupIcon([aInput imageURI]);
}

- (void)releaseJSObjects {
  mTouchBarHelper = nil;

  // Scroll View children are not items of the Touch Bar, so they are not part
  // of mappedLayoutItems. Their icons are destroyed here as well.
  for (NSTouchBarItemIdentifier stateIdentifier in self.scrollViewStates) {
    nsTouchBarScrollViewState* state = self.scrollViewStates[stateIdentifier];
    for (TouchBarInput* childInput in [state.inputs allValues]) {
      [childInput releaseJSObjects];
    }
  }

  for (NSTouchBarItemIdentifier identifier in self.mappedLayoutItems) {
    TouchBarInput* input = self.mappedLayoutItems[identifier];
    if (!input) {
      continue;
    }

    // Childless popovers contain the default Touch Bar as its popoverTouchBar.
    // We check for [input children] since the default Touch Bar contains a
    // popover (search-popover), so this would infinitely loop if there was no
    // check.
    if ([input baseType] == TouchBarInputBaseType::kPopover &&
        [input children]) {
      NSTouchBarItem* item = [self itemForIdentifier:identifier];
      [(nsTouchBar*)[(NSPopoverTouchBarItem*)item popoverTouchBar]
          releaseJSObjects];
    }

    [input releaseJSObjects];
  }
}

#pragma mark - NSSharingServicePickerTouchBarItemDelegate

- (NSArray*)itemsForSharingServicePickerTouchBarItem:
    (NSSharingServicePickerTouchBarItem*)aPickerTouchBarItem {
  NSURL* urlToShare = nil;
  NSString* titleToShare = @"";
  nsAutoString url;
  nsAutoString title;
  if (mTouchBarHelper) {
    nsresult rv = mTouchBarHelper->GetActiveUrl(url);
    if (!NS_FAILED(rv)) {
      urlToShare = nsCocoaUtils::ToNSURL(url);
      // ToNSURL returns nil if the URL is invalid. At this point, it is too
      // late to simply shut down the share menu, so we default to about:blank
      // if the share button is clicked when the URL is invalid.
      if (urlToShare == nil) {
        urlToShare = [NSURL URLWithString:@"about:blank"];
      }
    }

    rv = mTouchBarHelper->GetActiveTitle(title);
    if (!NS_FAILED(rv)) {
      titleToShare = nsCocoaUtils::ToNSString(title);
    }
  }

  return @[ urlToShare, titleToShare ];
}

- (NSArray<NSSharingService*>*)
       sharingServicePicker:(NSSharingServicePicker*)aSharingServicePicker
    sharingServicesForItems:(NSArray*)aItems
    proposedSharingServices:(NSArray<NSSharingService*>*)aProposedServices {
  // redundant services
  NSArray* excludedServices = @[
    @"com.apple.share.System.add-to-safari-reading-list",
  ];

  NSArray* sharingServices = [aProposedServices
      filteredArrayUsingPredicate:[NSPredicate
                                      predicateWithFormat:@"NOT (name IN %@)",
                                                          excludedServices]];

  return sharingServices;
}

@end
