#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

typedef void (*SaveCompletion)(void *context, int32_t result);
enum { SaveFailed = -1, SaveCancelled = 0, SaveDone = 1, InvalidImage = -2, PanelFailed = -3 };

// The destination is supplied only by NSSavePanel. Never change its filename
// after the user has confirmed it (including macOS's replacement prompt).
static int32_t writeClipPNG(NSData *png, NSURL *destination) {
    if (!destination.isFileURL || ![destination.pathExtension.lowercaseString isEqual:@"png"]) {
        return SaveFailed;
    }
    CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)png, NULL);
    if (!source) return InvalidImage;
    CFStringRef type = CGImageSourceGetType(source);
    bool valid = type && CFEqual(type, CFSTR("public.png")) &&
        CGImageSourceGetCount(source) == 1 && CGImageSourceGetStatus(source) == kCGImageStatusComplete;
    CFRelease(source);
    if (!valid) return InvalidImage;
    return [png writeToURL:destination options:NSDataWritingAtomic error:nil] ? SaveDone : SaveFailed;
}

// Called on AppKit's main thread. Copy borrowed inputs before returning and
// complete exactly once, also on cancellation or inability to present a sheet.
void tc_save_clip_image(void *window, const uint8_t *bytes, size_t length, const char *name,
                        void *context, SaveCompletion complete) {
    @try {
        NSWindow *parent = (__bridge NSWindow *)window;
        NSSavePanel *panel = NSSavePanel.savePanel;
        if (!parent.visible || parent.attachedSheet || !panel) {
            complete(context, PanelFailed);
            return;
        }
        NSData *png = [NSData dataWithBytes:bytes length:length];
        panel.title = @"이미지 파일로 저장";
        panel.allowedContentTypes = @[UTTypePNG];
        panel.allowsOtherFileTypes = NO;
        panel.canCreateDirectories = YES;
        panel.extensionHidden = NO;
        panel.nameFieldStringValue = [NSString stringWithUTF8String:name];
        [panel beginSheetModalForWindow:parent completionHandler:^(NSModalResponse result) {
            if (result != NSModalResponseOK) {
                complete(context, SaveCancelled);
                return;
            }
            NSURL *destination = panel.URL;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                @autoreleasepool {
                    @try { complete(context, writeClipPNG(png, destination)); }
                    @catch (NSException *exception) { complete(context, SaveFailed); }
                }
            });
        }];
    } @catch (NSException *exception) {
        complete(context, PanelFailed);
    }
}
