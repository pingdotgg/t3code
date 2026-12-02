#import <Foundation/Foundation.h>
#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#define HOST_RESOURCES @"Helpers/Y3 Computer Use Host.app/Contents/Resources/"
#define HOST_NODE @"Resources/runtime/node"
#define HOST_ENTRY HOST_RESOURCES @"host.cjs"

static bool manifestEntryMatches(int contents, NSString *path, NSString *expected, bool protected) {
    if (![expected isKindOfClass:NSString.class] || expected.length != CC_SHA256_DIGEST_LENGTH * 2) return false;
    NSArray<NSString *> *components = [path componentsSeparatedByString:@"/"];
    int fd = dup(contents);
    if (fd < 0) return false;
    for (NSUInteger i = 0; i < components.count; i++) {
        NSString *component = components[i];
        const char *name = component.UTF8String;
        bool directory = i + 1 < components.count;
        int next = -1;
        if (name && component.length && ![component isEqualToString:@"."] &&
            ![component isEqualToString:@".."] && strlen(name) == [component lengthOfBytesUsingEncoding:NSUTF8StringEncoding]) {
            next = openat(fd, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | (directory ? O_DIRECTORY : 0));
        }
        close(fd);
        if (next < 0) return false;
        fd = next;
        struct stat info;
        if (fstat(fd, &info) || (directory ? !S_ISDIR(info.st_mode) : !S_ISREG(info.st_mode)) ||
            (protected && info.st_uid != 0)) {
            close(fd);
            return false;
        }
    }
    CC_SHA256_CTX hash;
    CC_SHA256_Init(&hash);
    unsigned char buffer[64 * 1024];
    for (;;) {
        ssize_t count = read(fd, buffer, sizeof(buffer));
        if (count == 0) break;
        if (count < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return false;
        }
        CC_SHA256_Update(&hash, buffer, (CC_LONG)count);
    }
    close(fd);
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256_Final(digest, &hash);
    char hex[CC_SHA256_DIGEST_LENGTH * 2 + 1];
    for (size_t i = 0; i < sizeof(digest); i++) snprintf(hex + 2 * i, 3, "%02x", digest[i]);
    return [expected isEqualToString:@(hex)];
}

static bool verifyHostManifest(NSString *contentsPath, id json, bool protected) {
    if (![json isKindOfClass:NSString.class]) return false;
    id manifest = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] options:0 error:NULL];
    if (![manifest isKindOfClass:NSDictionary.class] || [manifest count] != 2 ||
        ![manifest[@"version"] isEqual:@1] || manifest[@"version"] == (__bridge id)kCFBooleanTrue) return false;
    NSDictionary<NSString *, NSString *> *entries = manifest[@"entries"];
    if (![entries isKindOfClass:NSDictionary.class]) return false;
    for (NSString *required in @[HOST_NODE, HOST_ENTRY, HOST_RESOURCES @"native.node", HOST_RESOURCES @"worker-launcher",
        HOST_RESOURCES @"cua-driver", HOST_RESOURCES @"node_modules/@trycua/cua-driver-darwin-arm64/libcua_driver_sdk.dylib",
        HOST_RESOURCES @"node_modules/@trycua/cua-driver-darwin-arm64/cua_driver_node_runtime.node"]) {
        if (!entries[required]) return false;
    }
    int contents = open(contentsPath.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (contents < 0) return false;
    struct stat info;
    bool valid = !fstat(contents, &info) && (!protected || info.st_uid == 0);
    for (NSString *path in entries) {
        if (!valid || !([path isEqualToString:HOST_NODE] || [path hasPrefix:HOST_RESOURCES]) ||
            !manifestEntryMatches(contents, path, entries[path], protected)) {
            valid = false;
            break;
        }
    }
    close(contents);
    return valid;
}
