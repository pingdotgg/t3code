#import "peerVerification.h"
#import "manifestVerification.h"
#include <os/log.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/time.h>
#include <sys/wait.h>

static volatile sig_atomic_t stopping;
static void stop(int signalNumber) { stopping = signalNumber; }

struct Buffer {
    uint8_t data[65536];
    size_t start, end;
};

static bool receive(int fd, struct Buffer *buffer) {
    ssize_t count = read(fd, buffer->data, sizeof(buffer->data));
    if (count <= 0) return count < 0 && (errno == EAGAIN || errno == EINTR);
    buffer->start = 0;
    buffer->end = (size_t)count;
    return true;
}

static bool sendBuffer(int fd, struct Buffer *buffer) {
    ssize_t count = write(fd, buffer->data + buffer->start, buffer->end - buffer->start);
    if (count <= 0) return count < 0 && (errno == EAGAIN || errno == EINTR);
    buffer->start += (size_t)count;
    return true;
}

static void bridge(int client, int input, int output) {
    int fds[] = {client, input, output};
    for (size_t i = 0; i < sizeof(fds) / sizeof(*fds); i++) {
        int flags = fcntl(fds[i], F_GETFL);
        if (flags < 0 || fcntl(fds[i], F_SETFL, flags | O_NONBLOCK) < 0) return;
    }
    struct Buffer request = {0}, response = {0};
    while (!stopping) {
        bool hasRequest = request.start < request.end, hasResponse = response.start < response.end;
        struct pollfd pollfds[] = {
            {client, (hasRequest ? 0 : POLLIN) | (hasResponse ? POLLOUT : 0), 0},
            {input, hasRequest ? POLLOUT : 0, 0},
            {hasResponse ? -1 : output, POLLIN, 0},
        };
        if (poll(pollfds, 3, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (stopping || (pollfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) ||
            (pollfds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) ||
            (pollfds[2].revents & (POLLERR | POLLNVAL))) break;
        if ((pollfds[0].revents & POLLIN) && !receive(client, &request)) break;
        if ((pollfds[1].revents & POLLOUT) && !sendBuffer(input, &request)) break;
        if ((pollfds[0].revents & POLLOUT) && !sendBuffer(client, &response)) break;
        if (response.start == response.end && (pollfds[2].revents & (POLLIN | POLLHUP)) &&
            !receive(output, &response)) break;
    }
}

#define INSTALL_NOT_PROTECTED 78

static int unprotectedInstall(void) {
    os_log_error(OS_LOG_DEFAULT, "INSTALL_NOT_PROTECTED");
    return INSTALL_NOT_PROTECTED;
}

static int runWorker(int client, NSString *desktop, NSString *runtime, NSDictionary *peer) {
    if (![peer[@"installProtected"] boolValue]) return unprotectedInstall();
    NSString *contents = [desktop stringByAppendingPathComponent:@"Contents"];
    if (!verifyHostManifest(contents, peer[HOST_MANIFEST_KEY], true)) {
        os_log_error(OS_LOG_DEFAULT, "MANIFEST_INTEGRITY_FAILED");
        return 1;
    }
    NSString *node = [contents stringByAppendingPathComponent:HOST_NODE];
    NSString *entry = [contents stringByAppendingPathComponent:HOST_ENTRY];
    NSMutableDictionary *evidence = [peer mutableCopy];
    [evidence removeObjectForKey:HOST_MANIFEST_KEY];
    NSString *metadata = [[NSString alloc] initWithData:
        [NSJSONSerialization dataWithJSONObject:evidence options:0 error:NULL] encoding:NSUTF8StringEncoding];
    if (!metadata) return 1;
    NSString *peerEnv = [@"Y3_HOST_VERIFIED_PEER=" stringByAppendingString:metadata];
    char *env[] = {"DO_NOT_TRACK=1", "PATH=/usr/bin:/bin", (char *)peerEnv.UTF8String, NULL};
    char *args[] = {(char *)node.fileSystemRepresentation, (char *)entry.fileSystemRepresentation,
        (char *)runtime.fileSystemRepresentation, NULL};
    int input[2] = {-1, -1}, output[2] = {-1, -1};
    posix_spawn_file_actions_t files;
    posix_spawnattr_t attrs;
    pid_t child = -1;
    if (pipe(input) || pipe(output) || posix_spawn_file_actions_init(&files)) goto cleanup;
    if (!posix_spawnattr_init(&attrs)) {
        if (!posix_spawnattr_setflags(&attrs, POSIX_SPAWN_CLOEXEC_DEFAULT) &&
            !posix_spawn_file_actions_adddup2(&files, input[0], STDIN_FILENO) &&
            !posix_spawn_file_actions_adddup2(&files, output[1], STDOUT_FILENO) &&
            !posix_spawn_file_actions_addopen(&files, STDERR_FILENO, "/dev/null", O_WRONLY, 0)) {
            pid_t spawned;
            if (!posix_spawn(&spawned, args[0], &files, &attrs, args, env)) child = spawned;
        }
        posix_spawnattr_destroy(&attrs);
    }
    posix_spawn_file_actions_destroy(&files);
cleanup:
    if (input[0] >= 0) close(input[0]);
    if (output[1] >= 0) close(output[1]);
    if (child > 0) bridge(client, input[1], output[0]);
    if (input[1] >= 0) close(input[1]);
    if (output[0] >= 0) close(output[0]);
    shutdown(client, SHUT_RDWR);
    if (child <= 0) return 1;
    int status;
    while (waitpid(child, &status, 0) < 0) if (errno != EINTR) return 1;
    int result = WIFEXITED(status) ? WEXITSTATUS(status) : 1;
    // Report fixed exit codes only; the Node child's stderr may contain sensitive data.
    if (result == 2) os_log_error(OS_LOG_DEFAULT, "WORKER_SHUTDOWN_UNCONFIRMED");
    else if (result != 0) os_log_error(OS_LOG_DEFAULT, "COMPUTER_USE_HOST_EXIT_FAILED");
    return result;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 5 || strcmp(argv[1], "--runtime-dir") || strcmp(argv[3], "--main-pid")) return 1;
        char *end = NULL;
        long expected = strtol(argv[4], &end, 10);
        if (!end || *end || expected <= 1 || expected > INT32_MAX) return 1;
        if (![NSBundle.mainBundle.bundleIdentifier isEqualToString:HOST_ID]) return 1;
        NSString *host = NSBundle.mainBundle.bundleURL.path;
        NSString *desktop = host.stringByDeletingLastPathComponent.stringByDeletingLastPathComponent.stringByDeletingLastPathComponent;
        if (!host || ![host isEqualToString:[desktop stringByAppendingPathComponent:HOST_REL]]) return 1;
        if (!protectedInstall(desktop)) return unprotectedInstall();
        NSString *runtime = canonical(@(argv[2]));
        const char *dir = runtime.fileSystemRepresentation;
        struct stat statbuf;
        if (!dir || strcmp(dir, argv[2]) || lstat(dir, &statbuf) || !S_ISDIR(statbuf.st_mode) ||
            statbuf.st_uid != geteuid() || (statbuf.st_mode & 0777) != 0700) return 1;
        struct sockaddr_un address = {.sun_family = AF_UNIX};
        const char *path = [runtime stringByAppendingPathComponent:@"host.sock"].fileSystemRepresentation;
        if (!path || strlcpy(address.sun_path, path, sizeof(address.sun_path)) >= sizeof(address.sun_path)) return 1;
        address.sun_len = SUN_LEN(&address);
        struct sigaction action = {.sa_handler = stop};
        sigemptyset(&action.sa_mask);
        sigaction(SIGTERM, &action, NULL);
        sigaction(SIGINT, &action, NULL);
        signal(SIGPIPE, SIG_IGN);
        int listener = socket(AF_UNIX, SOCK_STREAM, 0);
        if (listener < 0) return 1;
        mode_t previousMask = umask(0177);
        int bound = bind(listener, (struct sockaddr *)&address, address.sun_len);
        umask(previousMask);
        if (bound) { close(listener); return 1; }
        int result = 1;
        struct pollfd incoming = {listener, POLLIN, 0};
        int client = -1;
        if (!chmod(address.sun_path, 0600) && !lstat(address.sun_path, &statbuf) &&
            S_ISSOCK(statbuf.st_mode) && statbuf.st_uid == geteuid() && (statbuf.st_mode & 0777) == 0600 &&
            !listen(listener, 1) && !stopping && poll(&incoming, 1, 10000) > 0 &&
            !stopping && (incoming.revents & POLLIN)) client = accept(listener, NULL, NULL);
        close(listener);
        if (client >= 0) {
            NSDictionary *peer = verifyPeer(client, desktop, false, (pid_t)expected);
            if (peer && !stopping) result = runWorker(client, desktop, runtime, peer);
            close(client);
        }
        unlink(address.sun_path);
        return result;
    }
}
