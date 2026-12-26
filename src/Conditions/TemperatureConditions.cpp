#include "ConditionEngine/Conditions/TemperatureConditions.h"
#include "ConditionEngine/Condition.h"
#include "ConditionEngine/EvaluationContext.h"

namespace ConditionEngine {

    namespace {
        struct Range {
            const char* name;
            float temperature;
            ComparisonOperator operation;
        };
        constexpr Range kRanges[] = {
            {"Freezing", 0.0f, ComparisonOperator::LessThan},       {"Cold", 40.0f, ComparisonOperator::LessThan},
            {"Comfortable", 55.0f, ComparisonOperator::GreaterEqual}, {"Warm", 70.0f, ComparisonOperator::GreaterEqual},
            {"Hot", 90.0f, ComparisonOperator::GreaterEqual},
        };

        // The name that older versions wrote next to every exact temperature
        const char* OldNameOf(float temperature) {
            return temperature < 0.1f ? "Freezing" : temperature < 40.1f ? "Cold" : temperature < 70.0f ? "Comfortable"
                 : temperature < 90.0f ? "Warm" : "Hot";
        }
    }

    std::unique_ptr<TemperatureCondition> TemperatureCondition::Read(const nlohmann::json& json) {
        const bool hasOperator = json.contains("operator") || json.contains("operation");
        const auto op = ParseComparisonOperator(json);
        const auto range = json.find("temperatureRange");
        // Temperature(30): 30 or warmer
        if (range != json.end() && range->is_number()) {
            return std::make_unique<TemperatureCondition>(range->get<float>(), hasOperator ? op : ComparisonOperator::GreaterEqual);
        }
        const char* exactKey = json.contains("temperature") ? "temperature" : "targetTemperature";
        const bool hasExact = json.contains(exactKey) && !json[exactKey].is_null();
        const float exact = hasExact ? json[exactKey].get<float>() : 0.0f;
        if (range != json.end() && range->is_string() && !range->get<std::string>().empty()) {
            const auto name = range->get<std::string>();
            const auto known = std::ranges::find_if(kRanges, [&](const Range& r) { return _stricmp(r.name, name.c_str()) == 0; });
            if (known == std::end(kRanges)) throw std::invalid_argument("unknown temperature range '" + name + "'");
            // Saved by an older version: the exact temperature is the rule, the name only its label
            const bool label = hasExact && hasOperator && exact != known->temperature && _stricmp(OldNameOf(exact), known->name) == 0;
            if (!label) return std::make_unique<TemperatureCondition>(known->temperature, known->operation);
        }
        return std::make_unique<TemperatureCondition>(exact, op);
    }

    TemperatureCondition::TemperatureCondition(float temp, ComparisonOperator op)
        : targetTemperature(temp), operation(op) {}

    ValueResult TemperatureCondition::ReadValue(const EvaluationContext& context) const {
        return ValueResult::Of(context.GetTemperature());
    }

    bool TemperatureCondition::Evaluate(const EvaluationContext& context) const {
        float currentTemp = context.GetTemperature();
        return CompareFloat(currentTemp, targetTemperature, operation);
    }

    std::string TemperatureCondition::GetDescription() const {
        return "Temperature " + ComparisonOpToString(operation) + " " + std::to_string(targetTemperature);
    }

    nlohmann::json TemperatureCondition::ToJson() const {
        nlohmann::json json;
        json["type"] = "Temperature";
        json["targetTemperature"] = targetTemperature;
        json["operator"] = ComparisonOpToName(operation);
        // A preset range wins over the exact temperature when it is read again, so only its own pair gets the name
        for (const auto& range : kRanges) {
            if (range.temperature == targetTemperature && range.operation == operation) json["temperatureRange"] = range.name;
        }
        return json;
    }

    std::unique_ptr<Condition> TemperatureCondition::Clone() const {
        return std::make_unique<TemperatureCondition>(targetTemperature, operation);
    }

} // namespace ConditionEngine
