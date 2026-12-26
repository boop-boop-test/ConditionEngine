#pragma once

// Actor value condition

#include "ConditionEngine/Condition.h"
#include "ConditionEngine/Common.h"

namespace ConditionEngine {

    // Actor value condition (health, magicka, stamina, skills, etc.)
    class ActorValueCondition : public Condition {
    public:
        ActorValueCondition(RE::ActorValue av, float value, ComparisonOperator op, bool usePercent = false);
        ActorValueCondition(const std::string& avName, float value, ComparisonOperator op, bool usePercent = false);
        
        bool Evaluate(const EvaluationContext& context) const override;
        TriResult EvaluateTri(const EvaluationContext& context) const override;
        ValueResult ReadValue(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::ActorValue; }

    private:
        RE::ActorValue actorValue;
        mutable RE::ActorValue resolved_ = RE::ActorValue::kNone;  // actorValueName, looked up once
        mutable std::uint64_t resolveRevision_ = ~0ull;           // retried when the revision moves
        std::string actorValueName;
        float targetValue;
        ComparisonOperator operation;
        bool usePercentage;
    };

} // namespace ConditionEngine
