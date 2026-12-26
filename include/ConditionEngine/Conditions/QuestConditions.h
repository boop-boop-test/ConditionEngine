#pragma once

// Quest stage condition

#include "ConditionEngine/Condition.h"
#include "ConditionEngine/Common.h"

namespace ConditionEngine {

    // Quest stage condition - checks quest progress
    class QuestStageCondition : public Condition {
    public:
        QuestStageCondition(std::uint32_t questFormId, int stage, ComparisonOperator op);
        QuestStageCondition(const std::string& questName, int stage, ComparisonOperator op);
        
        bool Evaluate(const EvaluationContext& context) const override;
        TriResult EvaluateTri(const EvaluationContext& context) const override;
        ValueResult ReadValue(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override;
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override { return EventDependency::Quest; }
        std::vector<std::string> Validate() const override;

    private:
        RE::TESQuest* ResolveQuest() const;

        mutable RE::TESQuest* cachedQuest_ = nullptr;
        mutable bool attempted_ = false;
        mutable std::uint64_t attemptRevision_ = 0;

        std::uint32_t questFormId;
        std::string questName;
        int targetStage;
        ComparisonOperator operation;
    };

} // namespace ConditionEngine
