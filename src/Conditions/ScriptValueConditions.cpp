#include "ConditionEngine/Conditions/ScriptValueConditions.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/Condition.h"
#include "ConditionEngine/Conditions/CompareCondition.h"
#include "ConditionEngine/EvaluationContext.h"
#include "ConditionEngine/Forms.h"

namespace ConditionEngine {

    ScriptValueCondition::ScriptValueCondition(const std::string& script, const std::string& varName,
                                               const std::string& valType, const std::string& value, ComparisonOperator op,
                                               std::string formKey)
        : scriptName(script), variableName(varName), valueType(valType), targetValue(value), operation(op),
          form(std::move(formKey)) {}

    const RE::BSScript::Variable* ScriptValueCondition::FindProperty(const EvaluationContext& context,
                                                                     RE::BSTSmartPointer<RE::BSScript::Object>& scriptObject,
                                                                     std::string& error) const {
        if (scriptName.empty() || variableName.empty()) {
            error = "no script or property name";
            return nullptr;
        }

        // The object the script is bound to: the actor, or the configured form (e.g. a quest)
        RE::TESForm* owner = nullptr;
        if (!form.empty()) {
            if (form.ends_with(".FF")) {
                owner = Forms::LookupAny(form);
            } else {
                owner = cachedOwner_.load(std::memory_order_acquire);
                if (!owner) {
                    const auto rev = Availability::Get().Revision();
                    if (ownerRevision_.load(std::memory_order_acquire) != rev) {
                        owner = Forms::LookupAny(form);
                        if (owner) cachedOwner_.store(owner, std::memory_order_release);
                        ownerRevision_.store(rev, std::memory_order_release);
                    }
                }
            }
            if (!owner) {
                error = "form not found: " + form;
                return nullptr;
            }
        } else {
            owner = context.GetActor();
            if (!owner) {
                error = "no actor";
                return nullptr;
            }
        }

        // Access the Papyrus VM to read script property values
        auto* vm = RE::BSScript::Internal::VirtualMachine::GetSingleton();
        if (!vm) {
            error = "Papyrus VM not available";
            return nullptr;
        }

        auto* handlePolicy = vm->GetObjectHandlePolicy();
        if (!handlePolicy) {
            error = "Papyrus handle policy not available";
            return nullptr;
        }

        RE::VMHandle handle = handlePolicy->GetHandleForObject(static_cast<RE::VMTypeID>(owner->GetFormType()), owner);
        if (!handle) {
            error = "no Papyrus handle for the form";
            return nullptr;
        }

        // Find the bound script object
        if (!vm->FindBoundObject(handle, scriptName.c_str(), scriptObject) || !scriptObject) {
            error = "script '" + scriptName + "' is not attached";
            SKSE::log::trace("ScriptValueCondition: Script '{}' not found on form 0x{:X}", scriptName, owner->GetFormID());
            return nullptr;
        }

        auto* variable = scriptObject->GetProperty(RE::BSFixedString(variableName));
        if (!variable) {
            error = "property '" + variableName + "' not found on script '" + scriptName + "'";
            SKSE::log::trace("ScriptValueCondition: Property '{}' not found on script '{}'", variableName, scriptName);
            return nullptr;
        }
        return variable;
    }

    ValueResult ScriptValueCondition::ReadValue(const EvaluationContext& context) const {
        RE::BSTSmartPointer<RE::BSScript::Object> scriptObject;
        std::string error;
        const auto* variable = FindProperty(context, scriptObject, error);
        if (!variable) return ValueResult::Fail(ValueStatus::Unavailable, error);
        if (variable->IsInt()) return ValueResult::Of(variable->GetSInt());
        if (variable->IsFloat()) return ValueResult::Of(variable->GetFloat());
        if (variable->IsBool()) return ValueResult::Of(variable->GetBool() ? 1.0 : 0.0);
        return ValueResult::Fail(ValueStatus::Error, scriptName + "." + variableName + " is not a number or bool");
    }

    namespace {
        // "12", "0.5", "true", "false"
        std::optional<double> ReadTarget(const std::string& text) {
            if (_stricmp(text.c_str(), "true") == 0) return 1.0;
            if (_stricmp(text.c_str(), "false") == 0) return 0.0;
            try {
                std::size_t end = 0;
                const double value = std::stod(text, &end);
                if (text.find_first_not_of(" \t", end) == std::string::npos) return value;
            } catch (...) {
            }
            return std::nullopt;
        }
    }

    TriResult ScriptValueCondition::Compare(const RE::BSScript::Variable& variable, const std::string& target,
                                            ComparisonOperator op) {
        if (variable.IsString()) {
            const std::string text(variable.GetString());
            const bool same = _stricmp(text.c_str(), target.c_str()) == 0;  // Papyrus ignores case
            if (op == ComparisonOperator::Equal) return TriResult::Of(same);
            if (op == ComparisonOperator::NotEqual) return TriResult::Of(!same);
            return TriResult::Unavailable("a text property can only be compared with == and !=");
        }
        double current = 0.0;
        if (variable.IsInt()) current = variable.GetSInt();
        else if (variable.IsFloat()) current = variable.GetFloat();
        else if (variable.IsBool()) current = variable.GetBool() ? 1.0 : 0.0;
        else return TriResult::Unavailable("the property is not a number, a bool or a text");
        const auto wanted = ReadTarget(target);
        if (!wanted) return TriResult::Unavailable("'" + target + "' is not a number, and the property is one");
        return TriResult::Of(CompareValues(current, op, *wanted));
    }

    bool ScriptValueCondition::Evaluate(const EvaluationContext& context) const {
        return EvaluateTri(context).state == TriState::True;
    }

    TriResult ScriptValueCondition::EvaluateTri(const EvaluationContext& context) const {
        RE::BSTSmartPointer<RE::BSScript::Object> scriptObject;
        std::string error;
        const auto* variable = FindProperty(context, scriptObject, error);
        if (!variable) return TriResult::Unavailable(error);
        return Compare(*variable, targetValue, operation);
    }

    std::string ScriptValueCondition::GetDescription() const {
        return "Script " + scriptName + "." + variableName + " " + ComparisonOpToString(operation) + " " + targetValue;
    }

    nlohmann::json ScriptValueCondition::ToJson() const {
        nlohmann::json json;
        json["type"] = "ScriptValue";
        json["scriptName"] = scriptName;
        json["variableName"] = variableName;
        json["valueType"] = valueType;
        json["targetValue"] = targetValue;
        json["operator"] = ComparisonOpToName(operation);
        if (!form.empty()) json["form"] = form;
        return json;
    }

    std::unique_ptr<Condition> ScriptValueCondition::Clone() const {
        return std::make_unique<ScriptValueCondition>(scriptName, variableName, valueType, targetValue, operation, form);
    }

    std::vector<std::string> ScriptValueCondition::Validate() const {
        std::vector<std::string> errors;
        if (scriptName.empty()) {
            errors.push_back("Script Value condition: no script name specified");
        }
        if (variableName.empty()) {
            errors.push_back("Script Value condition: no variable name specified");
        }
        return errors;
    }

} // namespace ConditionEngine
