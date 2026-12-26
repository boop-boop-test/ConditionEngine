#include "ConditionEngine/Conditions/QuestConditions.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/Condition.h"
#include "ConditionEngine/EvaluationContext.h"
#include "ConditionEngine/Forms.h"

namespace ConditionEngine {

    QuestStageCondition::QuestStageCondition(std::uint32_t formId, int stage, ComparisonOperator op)
        : questFormId(formId), targetStage(stage), operation(op) {}

    QuestStageCondition::QuestStageCondition(const std::string& name, int stage, ComparisonOperator op)
        : questFormId(0), questName(name), targetStage(stage), operation(op) {}

    bool QuestStageCondition::Evaluate(const EvaluationContext& context) const {
        return EvaluateTri(context).state == TriState::True;
    }

    TriResult QuestStageCondition::EvaluateTri(const EvaluationContext& context) const {
        const auto stage = ReadValue(context);
        return TriResult::From(stage, CompareInt(static_cast<int>(stage.value), targetStage, operation));
    }

    RE::TESQuest* QuestStageCondition::ResolveQuest() const {
        // Looked up once; a failed lookup is retried when the revision moves (plugins loaded, definitions changed)
        const auto revision = Availability::Get().Revision();
        if (!cachedQuest_ && (!attempted_ || attemptRevision_ != revision)) {
            attempted_ = true;
            attemptRevision_ = revision;
            if (questFormId != 0) cachedQuest_ = RE::TESForm::LookupByID<RE::TESQuest>(questFormId);
            else if (auto* form = Forms::LookupAny(questName)) cachedQuest_ = form->As<RE::TESQuest>();
        }
        return cachedQuest_;
    }

    ValueResult QuestStageCondition::ReadValue(const EvaluationContext&) const {
        auto* quest = ResolveQuest();
        if (!quest) {
            return ValueResult::Fail(ValueStatus::Unavailable,
                                     "quest not found: " + (questName.empty() ? std::to_string(questFormId) : questName));
        }
        return ValueResult::Of(quest->GetCurrentStageID());
    }

    std::string QuestStageCondition::GetDescription() const {
        std::string name = !questName.empty() ? questName : "ID " + std::to_string(questFormId);
        return "Quest " + name + " stage " + ComparisonOpToString(operation) + " " + std::to_string(targetStage);
    }

    nlohmann::json QuestStageCondition::ToJson() const {
        nlohmann::json json;
        json["type"] = "QuestStage";
        json["questId"] = questName;  // FromJson reads "questId" first, "questName" as legacy fallback
        json["stage"] = targetStage;
        json["operator"] = ComparisonOpToName(operation);
        return json;
    }

    std::unique_ptr<Condition> QuestStageCondition::Clone() const {
        if (!questName.empty()) {
            return std::make_unique<QuestStageCondition>(questName, targetStage, operation);
        }
        return std::make_unique<QuestStageCondition>(questFormId, targetStage, operation);
    }

    std::vector<std::string> QuestStageCondition::Validate() const {
        std::vector<std::string> errors;
        if (questName.empty() && questFormId == 0) {
            errors.push_back("Quest Stage condition: no quest specified");
        }
        return errors;
    }

} // namespace ConditionEngine
