#include <CoreFoundation/CoreFoundation.h>
#include <stdint.h>
#include <string.h>

int t3_volume_available_for_important_usage(const char *path, int64_t *out) {
  CFURLRef url = CFURLCreateFromFileSystemRepresentation(
      kCFAllocatorDefault, (const UInt8 *)path, (CFIndex)strlen(path), true);
  if (url == NULL) return -1;
  CFNumberRef value = NULL;
  Boolean found = CFURLCopyResourcePropertyForKey(
      url, kCFURLVolumeAvailableCapacityForImportantUsageKey, &value, NULL);
  CFRelease(url);
  int status = -1;
  if (found && value != NULL && CFGetTypeID(value) == CFNumberGetTypeID() &&
      CFNumberGetValue(value, kCFNumberSInt64Type, out)) {
    status = 0;
  }
  if (value != NULL) CFRelease(value);
  return status;
}
