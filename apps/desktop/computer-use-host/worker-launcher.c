#include <mach-o/dyld.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    char executable[PATH_MAX];
    uint32_t size = sizeof(executable);
    if (argc != 4 || strcmp(argv[1], "__private-worker") != 0 ||
        strcmp(argv[2], "--generation") != 0 || _NSGetExecutablePath(executable, &size) != 0) return 1;
    char *name = strrchr(executable, '/');
    if (!name || (size_t)(name + 1 - executable) + sizeof("cua-driver") > sizeof(executable)) return 1;
    strcpy(name + 1, "cua-driver");
    // Cua 0.71.1 filters DO_NOT_TRACK out of its SDK worker environment.
    if (setenv("DO_NOT_TRACK", "1", 1) != 0) return 1;
    argv[0] = executable;
    execv(executable, argv);
    return 1;
}
