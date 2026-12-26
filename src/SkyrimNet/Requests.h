#pragma once

// Requests.h - What SkyrimNet's templates and action files ask ConditionEngine for, as data. No game code and no
// SkyrimNet code, so the tests cover it.
//
//   get_dial(actorUUID, "wetness" [, fallback])        one dial
//   ce_condition(actorUUID, "Soaked" [, fallback])     one condition: a name, or an expression
//   ce_value(actorUUID, "hunger" [, fallback])         one value: a name, or an expression
//
// Each answer is an object, {"value": ..., "found": bool, ...}. A bare "12" or "false" would reach the template as
// text, and there "0" > 5 and {% if "false" %} are both true.

#include "../Dials/Definition.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <optional>
#include <string>

namespace ConditionEngine::SkyrimNet {

    inline constexpr std::size_t kMaxRequestText = 512;

    struct Request {
        std::uint64_t actor = 0;  // a SkyrimNet UUID, or a form ID (32 bits or less)
        std::string what;         // a name without its sign ("wetness", "Soaked"), or an expression
        nlohmann::json fallback;  // null when not given
        std::string error;        // not empty: the call is wrong, and this says why

        bool Ok() const { return error.empty(); }
        bool IsFormId() const { return actor <= 0xFFFFFFFFull; }
    };

    // `argumentsJson`: the decorator's arguments as SkyrimNet sends them, [actorUUID, "name", fallback?]. `sign` is
    // the sign that a name may carry ('$' for dials and values, '@' for conditions): "$hunger" is "hunger".
    Request ParseRequest(const char* argumentsJson, char sign);

    // An actor's UUID as a number, a hex string ("33D4177D98308F58", "0x14") or nothing
    std::optional<std::uint64_t> ParseActor(const nlohmann::json& j);

    bool IsName(std::string_view text);  // letters, digits, _ . : - (no expression)

    // The text of an event, from its "data" (an object, or JSON text): what was said, or the event's own text
    std::string EventText(const nlohmann::json& data);

    // {"found", "value", "label", "unit", "min", "max", "percent", "error"}
    nlohmann::json DialAnswer(const Dials::DialDef& def, double value);
    // The answer when there is no value: the fallback, or `otherwise` when none was given
    nlohmann::json NoAnswer(const Request& request, const nlohmann::json& otherwise, const std::string& error);

    // ── ConditionEngine.ChangeDial: an actions v2 file changes a dial ────────
    // One of the same words as a dial rule: set, add, toggle, cycle, reset.
    struct DialChange {
        std::string dial;
        Dials::ActionKind action = Dials::ActionKind::Set;
        nlohmann::json amount;       // set, add, cycle
        std::uint64_t actor = 0;     // 0 = the NPC who does the action
        std::string error;

        bool Ok() const { return error.empty(); }
    };
    DialChange ParseDialChange(const char* paramsJson);
    // A value written for this dial: a number, "12", true / false, or an option label
    std::optional<double> ToDialValue(const Dials::DialDef& def, const nlohmann::json& j);

} // namespace ConditionEngine::SkyrimNet
