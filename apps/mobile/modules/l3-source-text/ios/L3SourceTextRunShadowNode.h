#pragma once

#include <react/renderer/components/L3SourceTextSpec/EventEmitters.h>
#include <react/renderer/components/L3SourceTextSpec/Props.h>
#include <react/renderer/components/L3SourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char L3SourceTextRunComponentName[];

using L3SourceTextRunShadowNode =
    ConcreteViewShadowNode<L3SourceTextRunComponentName, L3SourceTextRunProps,
                           L3SourceTextRunEventEmitter, L3SourceTextRunState>;
} // namespace facebook::react
