#pragma once

// ApiInternal.h - For the parts of this DLL that need more than the C API's 1 / 0: whether a compiled condition
// can be read at all.

#include "ConditionEngine/Condition.h"
#include "ConditionEngine/ConditionEngineAPI.h"

namespace ConditionEngine::ApiInternal {

    struct Decision {
        TriResult result;
        bool missing = false;  // a mod, an integration or a name that it needs is not there (not only for this actor)
    };

    // Main thread; actor null = the player. nullopt: no such handle / no condition with that name
    std::optional<Decision> Decide(CE_Handle handle, RE::Actor* actor);
    std::optional<Decision> DecideNamed(const std::string& name, RE::Actor* actor);

} // namespace ConditionEngine::ApiInternal
