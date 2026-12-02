#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <bsm/libbsm.h>
#include <libproc.h>
#include <sys/acl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define HOST_ID @"io.github.yaoshining.y3code.computer-use-host"
#define MAIN_ID @"io.github.yaoshining.y3code"
#define HOST_REL @"Contents/Helpers/Y3 Computer Use Host.app"
#define HOST_MANIFEST_KEY @"Y3ComputerUseManifest"
#ifndef Y3_DEVELOPER_TEAM_ID
#define Y3_DEVELOPER_TEAM_ID ""
#endif
#define STATIC_FLAGS (kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode)

static NSString *canonical(NSString *path) {
    if (!path.isAbsolutePath) return nil;
    char resolved[PATH_MAX];
    if (!realpath(path.fileSystemRepresentation, resolved)) return nil;
    return [[NSFileManager defaultManager] stringWithFileSystemRepresentation:resolved length:strlen(resolved)];
}

static bool below(NSString *path, NSString *directory) {
    return [path hasPrefix:[directory stringByAppendingString:@"/"]];
}

static bool matchesBundleSignature(NSDictionary *live, NSDictionary *expected, NSString *identifier) {
    NSData *hash = live[(__bridge NSString *)kSecCodeInfoUnique];
    return hash.length > 0 && [hash isEqual:expected[(__bridge NSString *)kSecCodeInfoUnique]] &&
        [live[(__bridge NSString *)kSecCodeInfoIdentifier] isEqual:identifier] &&
        [expected[(__bridge NSString *)kSecCodeInfoIdentifier] isEqual:identifier];
}

static NSDictionary *signingInfo(SecStaticCodeRef code) {
    CFDictionaryRef info = NULL;
    if (!code || SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) != errSecSuccess) return nil;
    return CFBridgingRelease(info);
}

static bool developerID(SecStaticCodeRef code, NSString *identifier, NSString *team, bool isStatic) {
    NSDictionary *info = signingInfo(code);
    uint32_t flags = [info[(__bridge NSString *)kSecCodeInfoFlags] unsignedIntValue];
    NSDictionary *entitlements = info[(__bridge NSString *)kSecCodeInfoEntitlementsDict];
    if (!(flags & kSecCodeSignatureRuntime) || (flags & kSecCodeSignatureAdhoc) ||
        ![info[(__bridge NSString *)kSecCodeInfoTeamIdentifier] isEqual:team] ||
        entitlements[@"com.apple.security.cs.disable-library-validation"] ||
        [entitlements[@"com.apple.security.get-task-allow"] boolValue] ||
        [entitlements[@"com.apple.security.cs.allow-dyld-environment-variables"] boolValue] ||
        [entitlements[@"com.apple.security.cs.disable-executable-page-protection"] boolValue]) return false;
    NSString *source = [NSString stringWithFormat:
        @"identifier \"%@\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"%@\"", identifier, team];
    SecRequirementRef requirement = NULL;
    if (SecRequirementCreateWithString((__bridge CFStringRef)source, kSecCSDefaultFlags, &requirement) != errSecSuccess) return false;
    OSStatus status = isStatic
        ? SecStaticCodeCheckValidity(code, STATIC_FLAGS, requirement)
        : SecCodeCheckValidity((SecCodeRef)code, kSecCSDefaultFlags, requirement);
    CFRelease(requirement);
    return status == errSecSuccess;
}

static bool noMutationACL(const char *path) {
    acl_t acl = acl_get_link_np(path, ACL_TYPE_EXTENDED);
    // Darwin returns ENOENT for entries without an extended ACL; protectedStat rechecks identity.
    if (!acl) return errno == ENOENT || errno == ENOATTR;
    acl_entry_t entry;
    int status = acl_get_entry(acl, ACL_FIRST_ENTRY, &entry);
    while (status == 0) {
        acl_tag_t tag;
        acl_permset_t permissions;
        if (acl_get_tag_type(entry, &tag) || acl_get_permset(entry, &permissions)) break;
        // Reject mutation grants regardless of who is currently in the ACL's groups.
        if (tag != ACL_EXTENDED_DENY && (tag != ACL_EXTENDED_ALLOW ||
            acl_get_perm_np(permissions, ACL_WRITE_DATA) != 0 ||
            acl_get_perm_np(permissions, ACL_APPEND_DATA) != 0 ||
            acl_get_perm_np(permissions, ACL_WRITE_ATTRIBUTES) != 0 ||
            acl_get_perm_np(permissions, ACL_WRITE_EXTATTRIBUTES) != 0 ||
            acl_get_perm_np(permissions, ACL_DELETE) != 0 ||
            acl_get_perm_np(permissions, ACL_DELETE_CHILD) != 0 ||
            acl_get_perm_np(permissions, ACL_WRITE_SECURITY) != 0 ||
            acl_get_perm_np(permissions, ACL_CHANGE_OWNER) != 0)) break;
        status = acl_get_entry(acl, ACL_NEXT_ENTRY, &entry);
    }
    bool exhausted = status == -1 && errno == EINVAL;
    acl_free(acl);
    return exhausted;
}

static bool protectedStat(const char *name, struct stat info) {
    struct stat current;
    return info.st_uid == 0 && (S_ISLNK(info.st_mode) || !(info.st_mode & (S_IWGRP | S_IWOTH))) &&
        noMutationACL(name) && !lstat(name, &current) && current.st_uid == 0 &&
        current.st_mode == info.st_mode && current.st_ino == info.st_ino && current.st_dev == info.st_dev &&
        current.st_flags == info.st_flags;
}

static bool protectedEntry(NSString *path) {
    struct stat info;
    const char *name = path.fileSystemRepresentation;
    return name && !lstat(name, &info) && !S_ISLNK(info.st_mode) && protectedStat(name, info);
}

static bool protectedApplicationsAnchor(struct stat parent, struct stat bundle, bool rootProtected) {
    return S_ISDIR(parent.st_mode) && parent.st_uid == 0 && rootProtected &&
        (bundle.st_flags & UF_IMMUTABLE) != 0;
}

static bool containedBundleLink(NSString *path, NSString *desktop) {
    NSString *link = [[NSFileManager defaultManager] destinationOfSymbolicLinkAtPath:path error:NULL];
    // Require lexical containment too: an external link is mutable even when it currently points back inside.
    if (!link || link.isAbsolutePath || !below(canonical(path), desktop)) return false;
    NSUInteger depth = path.stringByDeletingLastPathComponent.pathComponents.count - desktop.pathComponents.count;
    bool descended = false;
    for (NSString *component in [link componentsSeparatedByString:@"/"]) {
        if ([component isEqualToString:@".."]) {
            if (depth == 0 || descended) return false;
            depth--;
        } else if (component.length && ![component isEqualToString:@"."]) descended = true;
    }
    return true;
}

static bool protectedInstall(NSString *desktop) {
    if (getuid() == 0 || getuid() != geteuid() || ![desktop isEqualToString:canonical(desktop)]) return false;
    NSString *parentPath = desktop.stringByDeletingLastPathComponent;
    bool inApplications = [parentPath isEqualToString:@"/Applications"];
    if (!protectedEntry(@"/")) return false;
    if (!inApplications) {
        NSString *path = @"/";
        for (NSString *part in [parentPath.pathComponents subarrayWithRange:NSMakeRange(1, parentPath.pathComponents.count - 1)]) {
            path = [path stringByAppendingPathComponent:part];
            if (!protectedEntry(path)) return false;
        }
    }
    struct stat bundle;
    if (lstat(desktop.fileSystemRepresentation, &bundle) || !S_ISDIR(bundle.st_mode) ||
        !protectedStat(desktop.fileSystemRepresentation, bundle)) return false;
    if (inApplications) {
        struct stat parent;
        if (lstat("/Applications", &parent) || !protectedApplicationsAnchor(parent, bundle, true)) return false;
    }
    __block bool failed = false;
    NSDirectoryEnumerator<NSURL *> *contents = [[NSFileManager defaultManager]
        enumeratorAtURL:[NSURL fileURLWithPath:desktop] includingPropertiesForKeys:nil options:0
        errorHandler:^BOOL(NSURL *url, NSError *error) { failed = true; return NO; }];
    if (!contents) return false;
    for (NSURL *url in contents) {
        const char *name = url.path.fileSystemRepresentation;
        struct stat info;
        if (!name || lstat(name, &info) || !protectedStat(name, info) ||
            (S_ISLNK(info.st_mode) ? !containedBundleLink(url.path, desktop) :
                !S_ISDIR(info.st_mode) && !S_ISREG(info.st_mode))) return false;
    }
    return !failed;
}

static bool securityFusesEnabled(NSString *desktop) {
    NSString *framework = canonical([desktop stringByAppendingPathComponent:
        @"Contents/Frameworks/Electron Framework.framework/Electron Framework"]);
    if (!below(framework, desktop)) return false;
    NSData *data = [NSData dataWithContentsOfFile:framework options:NSDataReadingMappedIfSafe error:NULL];
    if (!data) return false;
    NSData *sentinel = [@"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX" dataUsingEncoding:NSASCIIStringEncoding];
    NSRange match = [data rangeOfData:sentinel options:0 range:NSMakeRange(0, data.length)];
    if (match.location == NSNotFound) return false;
    NSUInteger offset = NSMaxRange(match);
    if (data.length - offset < 8 || [data rangeOfData:sentinel options:0
        range:NSMakeRange(offset, data.length - offset)].location != NSNotFound) return false;
    const uint8_t *bytes = data.bytes;
    // Electron fuse wire v1: require the three Node bypasses off and ASAR-only integrity on.
    return bytes[offset] == 1 && bytes[offset + 1] >= 6 &&
        bytes[offset + 1] <= data.length - offset - 2 && bytes[offset + 2] == '0' &&
        bytes[offset + 4] == '0' && bytes[offset + 5] == '0' &&
        bytes[offset + 6] == '1' && bytes[offset + 7] == '1';
}

static SecStaticCodeRef staticBundle(NSString *bundle) {
    SecStaticCodeRef code = NULL;
    NSDictionary *attributes = @{(__bridge NSString *)kSecCodeAttributeArchitecture: @"arm64"};
    if (SecStaticCodeCreateWithPathAndAttributes((__bridge CFURLRef)[NSURL fileURLWithPath:bundle],
        kSecCSDefaultFlags, (__bridge CFDictionaryRef)attributes, &code) != errSecSuccess) return NULL;
    return code;
}

static NSDictionary *verifyPeer(int fd, NSString *desktop, bool peerIsHost, pid_t expectedPid) {
    audit_token_t token;
    socklen_t length = sizeof(token);
    if (fd < 0 || getuid() != geteuid() || getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) ||
        length != sizeof(token) || audit_token_to_euid(token) != geteuid()) return nil;
    pid_t pid = audit_token_to_pid(token);
    if (pid <= 1 || (expectedPid > 0 && pid != expectedPid)) return nil;

    NSString *host = canonical([desktop stringByAppendingPathComponent:HOST_REL]);
    if (![[desktop pathExtension] isEqualToString:@"app"] || !below(host, desktop) ||
        ![host isEqualToString:[desktop stringByAppendingPathComponent:HOST_REL]]) return nil;
    NSString *peerBundle = peerIsHost ? host : desktop;
    NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributeAudit:
        [NSData dataWithBytes:&token length:sizeof(token)]};
    SecCodeRef peer = NULL;
    if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, kSecCSDefaultFlags, &peer) != errSecSuccess) return nil;
    SecCodeRef self = NULL;
    SecStaticCodeRef mainStatic = staticBundle(desktop);
    SecStaticCodeRef hostStatic = staticBundle(host);
    NSDictionary *result = nil;
    do {
        if (!mainStatic || !hostStatic || SecCodeCopySelf(kSecCSDefaultFlags, &self) != errSecSuccess ||
            SecCodeCheckValidity(self, kSecCSDefaultFlags, NULL) != errSecSuccess ||
            SecCodeCheckValidity(peer, kSecCSDefaultFlags, NULL) != errSecSuccess) break;
        NSDictionary *live = signingInfo(peer);
        NSDictionary *mainInfo = signingInfo(mainStatic);
        NSDictionary *hostInfo = signingInfo(hostStatic);
        NSDictionary *expected = peerIsHost ? hostInfo : mainInfo;
        NSDictionary *expectedSelf = peerIsHost ? mainInfo : hostInfo;
        NSString *identifier = peerIsHost ? HOST_ID : MAIN_ID;
        NSURL *executable = expected[(__bridge NSString *)kSecCodeInfoMainExecutable];
        char peerPath[PROC_PIDPATHINFO_MAXSIZE];
        NSString *expectedPath = canonical(executable.path);
        if (!matchesBundleSignature(live, expected, identifier) ||
            !matchesBundleSignature(signingInfo(self), expectedSelf, peerIsHost ? MAIN_ID : HOST_ID) ||
            !below(expectedPath, [peerBundle stringByAppendingPathComponent:@"Contents/MacOS"]) ||
            !proc_pidpath(pid, peerPath, sizeof(peerPath)) ||
            ![expectedPath isEqualToString:canonical(@(peerPath))]) break;

        uint32_t mainFlags = [mainInfo[(__bridge NSString *)kSecCodeInfoFlags] unsignedIntValue];
        uint32_t hostFlags = [hostInfo[(__bridge NSString *)kSecCodeInfoFlags] unsignedIntValue];
        NSString *team = mainInfo[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
        NSString *signatureMode;
        if ((mainFlags & kSecCodeSignatureAdhoc) && (hostFlags & kSecCodeSignatureAdhoc) &&
            !team && !hostInfo[(__bridge NSString *)kSecCodeInfoTeamIdentifier]) {
            if (SecStaticCodeCheckValidity(mainStatic, STATIC_FLAGS, NULL) != errSecSuccess ||
                SecStaticCodeCheckValidity(hostStatic, STATIC_FLAGS, NULL) != errSecSuccess) break;
            signatureMode = @"ad-hoc";
        } else {
            NSString *pinnedTeam = @Y3_DEVELOPER_TEAM_ID;
            if (pinnedTeam.length != 10 || ![team isEqualToString:pinnedTeam] ||
                !developerID(mainStatic, MAIN_ID, pinnedTeam, true) || !developerID(hostStatic, HOST_ID, pinnedTeam, true) ||
                !developerID(peer, identifier, pinnedTeam, false)) break;
            signatureMode = @"developer-id";
        }
        bool installProtected = protectedInstall(desktop);
        bool fuseDisabled = installProtected && securityFusesEnabled(desktop);
        NSString *reason = !installProtected ? @"INSTALL_NOT_PROTECTED" :
            !fuseDisabled ? @"RUN_AS_NODE_NOT_DISABLED" : nil;
        NSString *mode = reason ? @"probe-only" :
            [signatureMode isEqualToString:@"ad-hoc"] ? @"ad-hoc-protected" : @"developer-id";
        NSMutableDictionary *verified = [@{ @"verifiedMode": mode, @"verifiedPeerPid": @(pid),
            @"supportsObserve": @((bool)!reason), @"supportsControl": @((bool)!reason), @"signatureMode": signatureMode,
            @"installProtected": @(installProtected), @"securityFusesVerified": @(fuseDisabled) } mutableCopy];
        if (reason) verified[@"diagnosticReason"] = reason;
        if (!peerIsHost) {
            id manifest = hostInfo[(__bridge NSString *)kSecCodeInfoPList][HOST_MANIFEST_KEY];
            if (manifest) verified[HOST_MANIFEST_KEY] = manifest;
        }
        result = verified;
    } while (false);
    if (mainStatic) CFRelease(mainStatic);
    if (hostStatic) CFRelease(hostStatic);
    if (self) CFRelease(self);
    CFRelease(peer);
    return result;
}
