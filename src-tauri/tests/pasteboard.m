// Run on macOS, using a unique pasteboard. Never touch the user's general pasteboard.
// clang -fobjc-arc -framework AppKit -framework ImageIO -framework ApplicationServices src-tauri/tests/pasteboard.m -o /tmp/transclip-pasteboard-test
#import "../src/pasteboard.m"
#import <assert.h>

static void checkScreenSize(size_t width, size_t height, int expected) {
    @autoreleasepool {
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef context = CGBitmapContextCreate(NULL, width, height, 8, width*4, space,
                                                     (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
        CGColorSpaceRelease(space);
        assert(context);
        CGContextSetRGBFillColor(context, 0.1, 0.2, 0.4, 1);
        CGContextFillRect(context, CGRectMake(0, 0, width, height));
        CGImageRef source = CGBitmapContextCreateImage(context);
        CGContextRelease(context);
        NSData *png = asPNG(source);
        CGImageRelease(source);
        uint32_t w=0, h=0;
        unsigned char hash[32];
        CFDataRef result = NULL;
        int status = tc_normalize(png.bytes, png.length, &w, &h, hash, &result);
        assert(status == expected);
        if (!status) {
            assert(w == width && h == height);
            CFRelease(result);
        }
    }
}

int main(void) {
    @autoreleasepool {
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        assert(board);
        NSData *png = [NSData dataWithContentsOfFile:@"src-tauri/icons/128x128@2x.png"];
        assert(png.length);
        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:png];
        assert(rep.hasAlpha);
        NSData *tiff = [rep TIFFRepresentation];
        for (NSString *type in @[NSPasteboardTypePNG, NSPasteboardTypeTIFF]) {
            NSPasteboardItem *item = [NSPasteboardItem new];
            [item setData:[type isEqual:NSPasteboardTypePNG] ? png : tiff forType:type];
            [item setString:@"https://example.com/picture" forType:NSPasteboardTypeString];
            [board clearContents];
            assert([board writeObjects:@[item]]);
            CFDataRef data = NULL;
            assert(readBoard(board, false, &data) == 0 && !data);
            assert(readBoard(board, true, &data) == 2 && data);
            NSData *input = CFBridgingRelease(data);
            uint32_t w = 0, h = 0;
            unsigned char hash[32];
            CFDataRef result = NULL;
            assert(tc_normalize(input.bytes, input.length, &w, &h, hash, &result) == 0);
            assert(w == 256 && h == 256 && result);
            NSData *normalized = CFBridgingRelease(result);
            NSBitmapImageRep *original = [NSBitmapImageRep imageRepWithData:normalized];
            assert(original.hasAlpha && original.pixelsWide == 256);
            NSData *small = CFBridgingRelease(tc_preview(normalized.bytes, normalized.length, 64));
            assert([NSBitmapImageRep imageRepWithData:small].pixelsWide == 64);
            int64_t written = writeImage(board, normalized, board.changeCount);
            assert(written != -1 && written == board.changeCount);
            assert([[board dataForType:NSPasteboardTypePNG] isEqual:normalized]);
            assert(![board stringForType:NSPasteboardTypeString]);
            assert([[NSImage alloc] initWithPasteboard:board]);
            assert(writeImage(board, normalized, written - 1) == -2 && written == board.changeCount);
        }
        for (NSString *type in @[NSPasteboardTypeFileURL, @"org.nspasteboard.ConcealedType",
                                 @"org.nspasteboard.TransientType"]) {
            NSPasteboardItem *item = [NSPasteboardItem new];
            [item setData:png forType:NSPasteboardTypePNG];
            [item setString:@"file:///tmp/clip.png" forType:type];
            [board clearContents];
            assert([board writeObjects:@[item]]);
            CFDataRef data = NULL;
            assert(readBoard(board, true, &data) == 0 && !data);
        }
        [board clearContents];
        assert([board setString:@"안녕하세요" forType:NSPasteboardTypeString]);
        CFDataRef data = NULL;
        assert(readBoard(board, false, &data) == 1);
        assert([CFBridgingRelease(data) isEqual:[@"안녕하세요" dataUsingEncoding:NSUTF8StringEncoding]]);
        NSInteger count = board.changeCount;
        assert(writeImage(board, [NSData data], count) == -1 && count == board.changeCount);
        NSString *sample = @"sk-proj-synthetic_clip_for_testing_only";
        [board clearContents];
        assert([board setString:sample forType:NSPasteboardTypeString]);
        data = NULL;
        assert(readBoard(board, false, &data) == 1);
        assert([CFBridgingRelease(data) isEqual:[sample dataUsingEncoding:NSUTF8StringEncoding]]);
        count = board.changeCount;
        assert(writeProtected(board, sample, count - 1) == -2 && board.changeCount == count);
        assert(writeProtected(board, sample, count) == board.changeCount);
        assert([[board stringForType:NSPasteboardTypeString] isEqual:sample]);
        assert([board.types containsObject:@"org.nspasteboard.ConcealedType"]);
        data = NULL;
        assert(readBoard(board, false, &data) == 0 && !data);
        [board releaseGlobally];
        checkScreenSize(3840, 2160, 0);
        checkScreenSize(5120, 2880, 0);
        checkScreenSize(8000, 4001, -2);
        puts("Isolated pasteboard and image size checks passed.");
    }
}
