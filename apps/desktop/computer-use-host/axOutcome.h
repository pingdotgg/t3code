#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>

static NSString *axDispatchOutcome(AXError status) {
    switch (status) {
        case kAXErrorSuccess: return @"confirmed";
        // An AX IPC timeout does not establish whether the target executed the action.
        case kAXErrorCannotComplete: return @"unconfirmed";
        default: return @"refused";
    }
}
