#include "ConditionEngine/Conditions/RuleReferenceCondition.h"
#include "ConditionEngine/EvaluationContext.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/Registry.h"
#include "ConditionEngine/Stats.h"

namespace ConditionEngine {

    namespace {
        // Rules whose dependencies are being collected: @A -> @B -> @A must end
        thread_local std::unordered_set<std::string> t_collecting;
    }

    RuleReferenceCondition::RuleReferenceCondition(const std::string& name, bool inv, const std::string& uuid)
        : ruleName(name), ruleUUID(uuid), inverted(inv) {}

    std::shared_ptr<const Condition> RuleReferenceCondition::Resolve() const {
        const auto revision = Availability::Get().Revision();
        {
            std::lock_guard lock(bindMutex_);
            if (bound_ && boundRevision_ == revision) return bound_;
        }
        auto& registry = Registry::Get();
        const std::string* matched = &GetKey();
        auto named = registry.FindNamed(*matched);
        if (!named && !ruleUUID.empty() && !ruleName.empty()) {
            // UUID unknown to every resolver - fall back to the display name
            matched = &ruleName;
            named = registry.FindNamed(ruleName);
        }
        if (named && registry.IsEngineNamed(*matched)) {
            std::lock_guard lock(bindMutex_);
            bound_ = named;
            boundRevision_ = revision;
            Stats::CountRebind();
        }
        return named;
    }

    int RuleReferenceCondition::Cost() const {
        // Named conditions can nest; a depth cap keeps cycles finite
        thread_local int depth = 0;
        if (depth > 16) return 3;
        ++depth;
        auto named = Resolve();
        const int cost = named ? named->Cost() : 3;  // host rules: an ordinary read
        --depth;
        return cost;
    }

    bool RuleReferenceCondition::Evaluate(const EvaluationContext& context) const {
        return EvaluateTri(context).state == TriState::True;
    }

    TriResult RuleReferenceCondition::EvaluateTri(const EvaluationContext& context) const {
        const std::string& key = GetKey();
        const auto answer = [this](const TriResult& r) {
            return r.Decided() && inverted ? TriResult::Of(r.state == TriState::False) : r;
        };

        // Memoized result from earlier in this evaluation
        if (auto memoIt = context.ruleMemo.find(key); memoIt != context.ruleMemo.end()) return answer(memoIt->second);

        if (context.rulesInProgress.count(key)) {
            SKSE::log::warn("Circular rule reference detected: '{}' (key: {}) - it cannot be read", ruleName, key);
            return TriResult::Unavailable("circular rule reference: " + key);
        }

        auto named = Resolve();
        if (!named) {
            SKSE::log::error("Rule not found for evaluation: '{}' (key: {})", ruleName, key);
            return TriResult::Unavailable("no rule or named condition '" + key + "'");
        }

        context.rulesInProgress.insert(key);
        const auto result = named->EvaluateTriCounted(context);
        context.rulesInProgress.erase(key);
        context.ruleMemo[key] = result;

        CE_TRACE(info, "Rule reference '{}' evaluated to {}", ruleName.empty() ? key : ruleName,
                 result.Decided() ? (result.state == TriState::True ? "true" : "false") : "undecided");
        return answer(result);
    }

    std::string RuleReferenceCondition::GetDescription() const {
        std::string desc = inverted ? "NOT " : "";
        desc += "Rule: " + ruleName;
        return desc;
    }

    nlohmann::json RuleReferenceCondition::ToJson() const {
        nlohmann::json json;
        json["type"] = "Rule";
        json["ruleName"] = ruleName;
        if (!ruleUUID.empty()) {
            json["ruleUUID"] = ruleUUID;
        }
        json["inverted"] = inverted;
        return json;
    }

    std::unique_ptr<Condition> RuleReferenceCondition::Clone() const {
        return std::make_unique<RuleReferenceCondition>(ruleName, inverted, ruleUUID);
    }

    std::vector<std::string> RuleReferenceCondition::Validate() const {
        std::vector<std::string> errors;
        if (ruleUUID.empty() && ruleName.empty()) {
            errors.push_back("Rule Reference condition: no rule specified");
        }
        return errors;
    }

    EventDependency RuleReferenceCondition::GetEventDependencies() const {
        if (auto named = Resolve()) {
            const auto [entry, entered] = t_collecting.insert(GetKey());
            if (!entered) return EventDependency::None;  // a loop: the outer reference has the rest
            const auto key = *entry;
            const auto deps = named->GetEffectiveEventDependencies();
            t_collecting.erase(key);
            return deps;
        }
        // If rule not found, assume all dependencies to be safe
        return EventDependency::Time | EventDependency::Location | EventDependency::Weather |
               EventDependency::Combat | EventDependency::ActorValue;
    }

} // namespace ConditionEngine
