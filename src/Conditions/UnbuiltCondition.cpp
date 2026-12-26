#include "ConditionEngine/Conditions/UnbuiltCondition.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/Registry.h"

namespace ConditionEngine {

    namespace {
        std::string TypeOf(const nlohmann::json& json) {
            if (!json.is_object() || !json.contains("type") || !json["type"].is_string()) return {};
            return json["type"].get<std::string>();
        }
    }

    UnbuiltCondition::UnbuiltCondition(nlohmann::json json, std::string reason)
        : json_(std::move(json)), reason_(std::move(reason)), attemptRevision_(Availability::Get().Revision()) {
        waitsForParameter_ = json_.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace).find("${") != std::string::npos;
        const auto type = TypeOf(json_);
        unknownType_ = !type.empty() && !Registry::Get().FindType(type);
        if (reason_.empty()) reason_ = type.empty() ? "a condition without a type" : "'" + type + "' could not be built";
    }

    std::shared_ptr<const Condition> UnbuiltCondition::Resolve() const {
        if (!unknownType_) return nullptr;
        std::lock_guard lock(mutex_);
        const auto revision = Availability::Get().Revision();
        if (!built_ && attemptRevision_ != revision) {
            attemptRevision_ = revision;
            if (Registry::Get().FindType(TypeOf(json_))) built_ = Condition::FromJson(json_);
        }
        return built_;
    }

    bool UnbuiltCondition::Evaluate(const EvaluationContext& context) const {
        return EvaluateTri(context).state == TriState::True;
    }

    TriResult UnbuiltCondition::EvaluateTri(const EvaluationContext& context) const {
        if (auto built = Resolve()) return built->EvaluateTriCounted(context);
        return TriResult::Unavailable(reason_);
    }

    ValueResult UnbuiltCondition::ReadValue(const EvaluationContext& context) const {
        if (auto built = Resolve()) return built->ReadValue(context);
        return ValueResult::Fail(ValueStatus::Unavailable, reason_);
    }

    std::string UnbuiltCondition::GetDescription() const {
        if (auto built = Resolve()) return built->GetDescription();
        return "Not readable: " + reason_;
    }

    std::unique_ptr<Condition> UnbuiltCondition::Clone() const { return std::make_unique<UnbuiltCondition>(json_, reason_); }

    EventDependency UnbuiltCondition::GetEventDependencies() const {
        // Availability changes when a type is registered; every watch listens for that
        auto built = Resolve();
        return built ? built->GetEffectiveEventDependencies() : EventDependency::None;
    }

    std::vector<std::string> UnbuiltCondition::Validate() const {
        if (auto built = Resolve()) return built->Validate();
        return waitsForParameter_ ? std::vector<std::string>{} : std::vector<std::string>{reason_};
    }

} // namespace ConditionEngine
