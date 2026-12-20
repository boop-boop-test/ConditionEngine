#pragma once

// Poll-based actor state conditions:
// Swimming, Sleeping, Mounting, InWater, LoveScene, Combat

#include "ConditionEngine/Condition.h"
#include "ConditionEngine/Common.h"

namespace ConditionEngine {

    // Swimming condition
    class SwimmingCondition : public Condition {
    public:
        explicit SwimmingCondition(bool shouldBeSwimming = true);
        
        bool Evaluate(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::Swimming; }

    private:
        bool expectedState;
    };

    // Sleeping condition
    class SleepingCondition : public Condition {
    public:
        explicit SleepingCondition(bool shouldBeSleeping = true);
        
        bool Evaluate(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::Sleeping; }

    private:
        bool expectedState;
    };

    // Mounting condition
    class MountingCondition : public Condition {
    public:
        explicit MountingCondition(bool shouldBeMounted = true);
        
        bool Evaluate(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::Mounting; }

    private:
        bool expectedState;
    };

    // InWater condition
    class InWaterCondition : public Condition {
    public:
        explicit InWaterCondition(bool shouldBeInWater = true);
        
        bool Evaluate(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::InWater; }

    private:
        bool expectedState;
    };

    // ConditionEngine's own scene check, without a provider: the actor is at rank 0 or more in
    // SexLabAnimatingFaction (SexLab.esm 0xE50F) or OStimExcitementFaction (OStim.esp 0xD93).
    // OStim leaves actors at rank -1 after a scene, so membership alone is not enough. A plugin
    // that is not loaded adds nothing. Main thread.
    bool IsInBuiltinLoveScene(RE::Actor* actor);

    // LoveScene condition: a host's provider (ConditionEngine_SetLoveSceneProvider) OR the
    // built-in OStim / SexLab check
    class LoveSceneCondition : public Condition {
    public:
        explicit LoveSceneCondition(bool shouldBeInLoveScene = true);
        
        bool Evaluate(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::LoveScene; }

    private:
        bool expectedState;
    };

    // Combat condition
    class CombatCondition : public Condition {
    public:
        explicit CombatCondition(bool shouldBeInCombat = true);
        
        bool Evaluate(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::Combat; }

    private:
        bool expectedState;
    };

} // namespace ConditionEngine
