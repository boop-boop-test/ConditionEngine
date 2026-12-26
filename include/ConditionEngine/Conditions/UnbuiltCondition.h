#pragma once

// UnbuiltCondition.h - The place of a condition that could not be built.

#include "ConditionEngine/Common.h"
#include "ConditionEngine/Condition.h"

#include <mutex>

namespace ConditionEngine {

    // Stands in a logic group for a child that could not be built: a type that no installed plugin registers, a
    // wrong field, or a ${parameter} without a value yet. Dropping the child would make the group match more than
    // was written. It keeps the JSON (saving loses nothing), cannot be read, and is built as soon as its type is
    // registered.
    class UnbuiltCondition : public Condition {
    public:
        UnbuiltCondition(nlohmann::json json, std::string reason);

        bool Evaluate(const EvaluationContext& context) const override;
        TriResult EvaluateTri(const EvaluationContext& context) const override;
        ValueResult ReadValue(const EvaluationContext& context) const override;
        std::string GetDescription() const override;
        nlohmann::json ToJson() const override { return json_; }
        std::unique_ptr<Condition> Clone() const override;
        EventDependency GetEventDependencies() const override;
        std::vector<std::string> Validate() const override;

        const std::string& Reason() const { return reason_; }
        bool WaitsForParameter() const { return waitsForParameter_; }

    private:
        std::shared_ptr<const Condition> Resolve() const;

        nlohmann::json json_;
        std::string reason_;
        bool waitsForParameter_ = false;
        bool unknownType_ = false;  // only then can it be built later
        mutable std::mutex mutex_;
        mutable std::uint64_t attemptRevision_ = 0;
        mutable std::shared_ptr<const Condition> built_;
    };

} // namespace ConditionEngine
