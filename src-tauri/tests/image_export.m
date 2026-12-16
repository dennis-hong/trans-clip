// clang -fobjc-arc -fblocks -framework AppKit -framework ImageIO -framework UniformTypeIdentifiers src-tauri/tests/image_export.m -o /tmp/transclip-export-test
#import "../src/image_export.m"
#import <assert.h>

int main(void) {
    @autoreleasepool {
        NSFileManager *files = NSFileManager.defaultManager;
        NSURL *folder = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString];
        assert([files createDirectoryAtURL:folder withIntermediateDirectories:NO attributes:nil error:nil]);
        NSURL *destination = [folder URLByAppendingPathComponent:@"클립 테스트.PNG"];
        NSData *png = [NSData dataWithContentsOfFile:@"src-tauri/icons/128x128@2x.png"];
        assert(png.length);
        assert(writeClipPNG(png, destination) == SaveDone);
        assert([[NSData dataWithContentsOfURL:destination] isEqual:png]);
        assert(writeClipPNG([NSData data], destination) == InvalidImage);
        assert([[NSData dataWithContentsOfURL:destination] isEqual:png]);
        NSURL *other = [folder URLByAppendingPathComponent:@"clip.jpg"];
        assert(writeClipPNG(png, other) == SaveFailed);
        assert(![files fileExistsAtPath:other.path]);
        assert(writeClipPNG(png, [folder URLByAppendingPathComponent:@"missing/clip.png"]) == SaveFailed);
        assert([files removeItemAtURL:folder error:nil]);
        puts("PNG export, Unicode filename, invalid data and write failures passed.");
    }
}
