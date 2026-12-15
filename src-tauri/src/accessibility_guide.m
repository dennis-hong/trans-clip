// AppKit owns the drag session and the guide while the main webview is hidden.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <QuartzCore/QuartzCore.h>

typedef NS_ENUM(int, TCPane) {
    TCAccessibility,
    TCDeviceControl,
    TCAppPicker,
};

TCPane tc_accessibility_pane(void) {
    NSProcessInfo *os = NSProcessInfo.processInfo;
    if ([os isOperatingSystemAtLeastVersion:(NSOperatingSystemVersion){27, 3, 0}])
        return TCAppPicker;
    if ([os isOperatingSystemAtLeastVersion:(NSOperatingSystemVersion){27, 0, 0}])
        return TCDeviceControl;
    return TCAccessibility;
}

static NSTextField *label(NSString *text, NSRect frame, NSFont *font) {
    NSTextField *field = [NSTextField labelWithString:text];
    field.font = font;
    field.frame = frame;
    return field;
}

@interface TCAppRow : NSView <NSDraggingSource>
@property(strong) NSURL *appURL;
@property(strong) NSImage *icon;
@property BOOL dragging;
@end

@implementation TCAppRow
- (void)drawRect:(NSRect)dirtyRect {
    NSBezierPath *shape = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, .5, .5)
                                                        xRadius:10 yRadius:10];
    [NSColor.controlBackgroundColor setFill];
    [shape fill];
    [NSColor.separatorColor setStroke];
    [shape stroke];
    [self.icon drawInRect:NSMakeRect(9, 6, 30, 30)];
}

- (NSView *)hitTest:(NSPoint)point {
    // Treat the name and the icon as one drag target.
    return [super hitTest:point] ? self : nil;
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)resetCursorRects {
    if (self.appURL) [self addCursorRect:self.bounds cursor:NSCursor.openHandCursor];
}
- (void)mouseDown:(NSEvent *)event {}
- (void)mouseDragged:(NSEvent *)event {
    if (!self.appURL || self.dragging) return;
    self.dragging = YES;
    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:self.appURL];
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    [item setDraggingFrame:NSMakeRect(p.x - 20, p.y - 20, 40, 40) contents:self.icon];
    [self beginDraggingSessionWithItems:@[item] event:event source:self];
}
- (NSDragOperation)draggingSession:(NSDraggingSession *)session
         sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return NSDragOperationCopy | NSDragOperationLink | NSDragOperationGeneric;
}
- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)point
             operation:(NSDragOperation)operation {
    self.dragging = NO;
}
@end

// Reading Settings via AX would require the permission we're asking for.
// Only inspect process IDs, window layers and geometry.
static NSRect settingsFrame(void) {
    NSRunningApplication *settings = [NSRunningApplication
        runningApplicationsWithBundleIdentifier:@"com.apple.systempreferences"].firstObject;
    if (!settings) return NSZeroRect;
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *entry in windows) {
        if ([entry[(__bridge NSString *)kCGWindowOwnerPID] intValue] != settings.processIdentifier ||
            [entry[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
        CGRect r;
        if (!CGRectMakeWithDictionaryRepresentation(
                (__bridge CFDictionaryRef)entry[(__bridge NSString *)kCGWindowBounds], &r) ||
            r.size.width < 480 || r.size.height < 320) continue;
        // Quartz measures down from the primary display's top, AppKit measures up.
        r.origin.y = NSMaxY(NSScreen.screens.firstObject.frame) - CGRectGetMaxY(r);
        return r;
    }
    return NSZeroRect;
}

@interface TCGuide : NSPanel
@property(weak) NSWindow *main;
@property(strong) TCAppRow *row;
@property(strong) NSTextField *heading;
@property(strong) NSImageView *symbol;
@property(copy) NSString *direction;
@property(strong) NSTimer *timer;
@property BOOL sawSettings;
@end

static TCGuide *guide;

@implementation TCGuide
- (instancetype)initWithMain:(NSWindow *)main {
    self = [super initWithContentRect:NSMakeRect(0, 0, 476, 116)
                            styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                              backing:NSBackingStoreBuffered defer:NO];
    if (!self) return nil;
    self.main = main;
    self.releasedWhenClosed = NO;
    self.level = NSFloatingWindowLevel;
    self.hidesOnDeactivate = NO;
    self.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                              NSWindowCollectionBehaviorFullScreenAuxiliary;
    self.opaque = NO;
    self.backgroundColor = NSColor.clearColor;
    self.hasShadow = YES;
    self.title = @"TransClip 권한 설정";

    NSVisualEffectView *surface = [[NSVisualEffectView alloc] initWithFrame:self.contentView.bounds];
    surface.material = NSVisualEffectMaterialPopover;
    surface.state = NSVisualEffectStateActive;
    surface.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    surface.wantsLayer = YES;
    surface.layer.cornerRadius = 18;
    surface.layer.masksToBounds = YES;
    self.contentView = surface;

    NSURL *url = NSBundle.mainBundle.bundleURL;
    BOOL bundled = [url.pathExtension.lowercaseString isEqualToString:@"app"];
    BOOL drag = bundled && tc_accessibility_pane() != TCAppPicker;
    NSString *title = drag ? @"TransClip을 권한 목록으로 드래그하세요"
                           : @"목록 아래의 ＋를 눌러 TransClip을 선택하세요";
    NSString *detail = drag ? @"이미 목록에 있다면 스위치를 켜세요. ＋로도 추가할 수 있어요."
                            : @"최근 요청 목록에 없다면 ‘앱 선택’에서 TransClip을 찾으세요.";
    if (!bundled) {
        title = @"실행 중인 개발 앱의 권한을 확인하세요";
        detail = @"앱 번들로 실행하면 설치된 앱을 바로 추가할 수 있어요.";
    }

    self.direction = drag ? @"arrow.up.circle.fill" : @"plus.circle.fill";
    self.symbol = [NSImageView imageViewWithImage:[NSImage
        imageWithSystemSymbolName:self.direction accessibilityDescription:nil]];
    self.symbol.frame = NSMakeRect(54, 78, 26, 26);
    self.symbol.symbolConfiguration = [NSImageSymbolConfiguration
        configurationWithPointSize:21 weight:NSFontWeightSemibold];
    self.symbol.contentTintColor = NSColor.systemBlueColor;
    [surface addSubview:self.symbol];
    self.heading = label(title, NSMakeRect(87, 81, 382, 20),
                         [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold]);
    [surface addSubview:self.heading];

    NSButton *back = [NSButton buttonWithImage:[NSImage
        imageWithSystemSymbolName:@"chevron.backward" accessibilityDescription:@"돌아가기"]
                                         target:self action:@selector(finish)];
    back.frame = NSMakeRect(11, 43, 32, 32);
    back.bezelStyle = NSBezelStyleCircular;
    back.toolTip = @"TransClip으로 돌아가기";
    [surface addSubview:back];

    self.row = [[TCAppRow alloc] initWithFrame:NSMakeRect(54, 30, 405, 42)];
    self.row.appURL = drag ? url : nil;
    self.row.icon = NSApp.applicationIconImage;
    [self.row addSubview:label(bundled ? url.lastPathComponent.stringByDeletingPathExtension
                                        : NSProcessInfo.processInfo.processName,
                              NSMakeRect(47, 11, 347, 20), [NSFont systemFontOfSize:14])];
    [surface addSubview:self.row];
    NSTextField *hint = label(detail, NSMakeRect(58, 8, 408, 16), [NSFont systemFontOfSize:11]);
    hint.textColor = NSColor.secondaryLabelColor;
    [surface addSubview:hint];
    return self;
}

- (void)positionNear:(NSRect)settings {
    NSScreen *screen = self.main.screen ?: NSScreen.mainScreen;
    for (NSScreen *candidate in NSScreen.screens) {
        if (!NSIsEmptyRect(settings) && NSPointInRect(
                NSMakePoint(NSMidX(settings), NSMidY(settings)), candidate.frame)) {
            screen = candidate;
            break;
        }
    }
    NSRect area = NSInsetRect(screen.visibleFrame, 10, 10);
    CGFloat w = NSWidth(self.frame), h = NSHeight(self.frame);
    CGFloat x = NSMidX(area) - w / 2, y = NSMinY(area);
    NSString *direction = @"arrow.up.circle.fill";
    if (!NSIsEmptyRect(settings)) {
        // Align with the detail column to the right of the sidebar.
        x = NSMaxX(settings) - w - 12;
        y = NSMinY(settings) - h - 6;
        // Leave the bottom of the list and its + button visible on short displays.
        if (y < NSMinY(area)) {
            if (NSMaxX(settings) + w + 8 <= NSMaxX(area)) {
                x = NSMaxX(settings) + 8;
                y = NSMinY(settings);
                direction = @"arrow.left.circle.fill";
            } else if (NSMinX(settings) - w - 8 >= NSMinX(area)) {
                x = NSMinX(settings) - w - 8;
                y = NSMinY(settings);
                direction = @"arrow.right.circle.fill";
            } else {
                y = NSMaxY(settings) + 6;
                direction = @"arrow.down.circle.fill";
            }
        }
    }
    if (self.row.appURL && ![direction isEqualToString:self.direction]) {
        self.direction = direction;
        self.symbol.image = [NSImage imageWithSystemSymbolName:direction accessibilityDescription:nil];
    }
    NSPoint origin = NSMakePoint(MAX(NSMinX(area), MIN(x, NSMaxX(area) - w)),
                                 MAX(NSMinY(area), MIN(y, NSMaxY(area) - h)));
    if (!NSEqualPoints(self.frame.origin, origin)) [self setFrameOrigin:origin];
}

- (void)tick:(NSTimer *)timer {
    if (self.row.dragging) return;
    if (self.main.visible) {
        [self finish];
        return;
    }
    if (AXIsProcessTrusted()) {
        [self.timer invalidate];
        self.heading.stringValue = @"TransClip 권한 허용 완료";
        self.symbol.image = [NSImage imageWithSystemSymbolName:@"checkmark.circle.fill"
                                      accessibilityDescription:nil];
        self.symbol.contentTintColor = NSColor.systemGreenColor;
        self.timer = [NSTimer scheduledTimerWithTimeInterval:0.65 repeats:NO
            block:^(__unused NSTimer *timer) { [self finish]; }];
        return;
    }
    NSRect frame = settingsFrame();
    if (!NSIsEmptyRect(frame)) {
        self.sawSettings = YES;
        [self positionNear:frame];
    } else if (self.sawSettings) {
        [self finish];
    }
}

- (void)finish {
    [self.timer invalidate];
    [self orderOut:nil];
    if (self.main && !self.main.visible) {
        [self.main makeKeyAndOrderFront:nil];
        [NSRunningApplication.currentApplication activateWithOptions:0];
    }
    guide = nil;
}
@end

// Called on the main thread. The webview supplies no path or destination URL.
bool tc_open_accessibility_guide(void *window) {
    NSWindow *main = (__bridge NSWindow *)window;
    if (guide) [guide finish];
    if (tc_accessibility_pane() == TCAppPicker ||
        ![NSBundle.mainBundle.bundleURL.pathExtension.lowercaseString isEqualToString:@"app"]) {
        // Request an entry in the picker on 27.3+. An unbundled 'tauri dev'
        // process also needs the system request as it has no app URL to drag.
        AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{
            (__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES
        });
    }
    NSURL *url = [NSURL URLWithString:
        @"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"];
    if (![NSWorkspace.sharedWorkspace openURL:url]) return false;
    guide = [[TCGuide alloc] initWithMain:main];
    if (!guide) return false;
    [guide positionNear:settingsFrame()];
    [main orderOut:nil];
    [guide orderFrontRegardless];
    guide.timer = [NSTimer scheduledTimerWithTimeInterval:0.6 target:guide
                              selector:@selector(tick:) userInfo:nil repeats:YES];
    return true;
}
