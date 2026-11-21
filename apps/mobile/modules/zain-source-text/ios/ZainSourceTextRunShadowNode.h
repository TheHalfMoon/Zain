#pragma once

#include <react/renderer/components/ZainSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/ZainSourceTextSpec/Props.h>
#include <react/renderer/components/ZainSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char ZainSourceTextRunComponentName[];

using ZainSourceTextRunShadowNode =
    ConcreteViewShadowNode<ZainSourceTextRunComponentName, ZainSourceTextRunProps,
                           ZainSourceTextRunEventEmitter, ZainSourceTextRunState>;
} // namespace facebook::react
