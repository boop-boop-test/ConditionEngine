#include "Requests.h"

#include <algorithm>
#include <charconv>
#include <cmath>

namespace ConditionEngine::SkyrimNet {

    using Dials::ActionKind;
    using Dials::DialDef;

    namespace {
        std::string Trim(std::string_view s) {
            const auto space = [](char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
            while (!s.empty() && space(s.front())) s.remove_prefix(1);
            while (!s.empty() && space(s.back())) s.remove_suffix(1);
            return std::string(s);
        }

        std::optional<double> ToNumber(const nlohmann::json& j) {
            if (j.is_number()) return std::isfinite(j.get<double>()) ? std::optional(j.get<double>()) : std::nullopt;
            if (!j.is_string()) return std::nullopt;
            const auto text = Trim(j.get<std::string>());
            double v = 0;
            const auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), v);
            if (text.empty() || ec != std::errc() || end != text.data() + text.size() || !std::isfinite(v)) return std::nullopt;
            return v;
        }
    }

    std::optional<std::uint64_t> ParseActor(const nlohmann::json& j) {
        std::uint64_t id = 0;
        if (j.is_number_unsigned()) {
            id = j.get<std::uint64_t>();
        } else if (j.is_number_integer()) {
            id = static_cast<std::uint64_t>(j.get<std::int64_t>());  // a UUID past 2^63, read as signed
        } else if (j.is_string()) {
            auto text = Trim(j.get<std::string>());
            if (text.starts_with("0x") || text.starts_with("0X")) text.erase(0, 2);
            const auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), id, 16);
            if (text.empty() || ec != std::errc() || end != text.data() + text.size()) return std::nullopt;
        }
        return id ? std::optional(id) : std::nullopt;
    }

    bool IsName(std::string_view text) {
        return !text.empty() && std::ranges::all_of(text, [](char c) {
            return std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '.' || c == ':' || c == '-';
        });
    }

    Request ParseRequest(const char* argumentsJson, char sign) {
        Request r;
        const auto args = nlohmann::json::parse(argumentsJson ? argumentsJson : "", nullptr, false);
        if (!args.is_array() || args.size() < 2) {
            r.error = "needs an actor and a name: (npc.UUID, \"name\")";
            return r;
        }
        if (args.size() > 2) r.fallback = args[2];
        if (args.size() > 3) {
            r.error = "takes at most three arguments: an actor, a name and a fallback";
            return r;
        }
        if (args[1].is_string()) r.what = Trim(args[1].get<std::string>());
        if (r.what.empty()) {
            r.error = "needs a name in quotes as its second argument";
            return r;
        }
        if (r.what.size() > kMaxRequestText) {
            r.what.clear();
            r.error = "the second argument is too long";
            return r;
        }
        if (r.what.front() == sign && IsName(std::string_view(r.what).substr(1))) r.what.erase(0, 1);
        const auto actor = ParseActor(args[0]);
        if (!actor) {
            r.error = "the first argument is not an actor: use npc.UUID, player.UUID or actorUUID";
            return r;
        }
        r.actor = *actor;
        return r;
    }

    std::string EventText(const nlohmann::json& data) {
        const auto parsed = data.is_string() ? nlohmann::json::parse(data.get<std::string>(), nullptr, false) : data;
        if (!parsed.is_object()) return {};
        for (const char* field : {"text", "line", "dialogue"}) {  // "dialogue": SkyrimNet's dialogue events
            const auto it = parsed.find(field);
            if (it != parsed.end() && it->is_string() && !it->get_ref<const std::string&>().empty()) return it->get<std::string>();
        }
        return {};
    }

    nlohmann::json DialAnswer(const DialDef& def, double value) {
        const double span = def.max - def.min;
        const double percent = span > 0 ? std::clamp((value - def.min) / span, 0.0, 1.0) * 100.0 : 0.0;
        return {{"found", true},
                {"value", def.TemplateValue(value)},
                {"label", def.label.empty() ? def.id : def.label},
                {"unit", def.unit},
                {"min", def.min},
                {"max", def.max},
                {"percent", static_cast<int>(std::lround(percent))},
                {"error", ""}};
    }

    nlohmann::json NoAnswer(const Request& request, const nlohmann::json& otherwise, const std::string& error) {
        return {{"found", false}, {"value", request.fallback.is_null() ? otherwise : request.fallback}, {"error", error}};
    }

    DialChange ParseDialChange(const char* paramsJson) {
        DialChange c;
        const auto j = nlohmann::json::parse(paramsJson ? paramsJson : "", nullptr, false);
        if (!j.is_object()) {
            c.error = "no parameters";
            return c;
        }
        if (auto it = j.find("dial"); it != j.end() && it->is_string()) c.dial = Trim(it->get<std::string>());
        if (c.dial.starts_with('$')) c.dial.erase(0, 1);
        if (c.dial.empty()) {
            c.error = "needs a parameter \"dial\" (the dial's name)";
            return c;
        }
        // A parameter that the action leaves empty arrives as null: it does not count
        int actions = 0;
        for (const auto kind : {ActionKind::Set, ActionKind::Add, ActionKind::Toggle, ActionKind::Cycle, ActionKind::Reset}) {
            auto it = j.find(std::string(Dials::ActionName(kind)));
            if (it == j.end() || it->is_null()) continue;
            const bool isSwitch = kind == ActionKind::Toggle || kind == ActionKind::Reset;
            if (isSwitch && it->is_boolean() && !it->get<bool>()) continue;
            ++actions;
            c.action = kind;
            if (!isSwitch) c.amount = *it;
        }
        if (actions != 1) {
            c.error = "dial '" + c.dial + "' needs exactly one of set, add, toggle, cycle or reset";
            return c;
        }
        if (auto it = j.find("actor"); it != j.end() && !it->is_null()) {
            const auto actor = ParseActor(*it);
            if (!actor) {
                c.error = "dial '" + c.dial + "': \"actor\" is not an actor";
                return c;
            }
            c.actor = *actor;
        }
        return c;
    }

    std::optional<double> ToDialValue(const DialDef& def, const nlohmann::json& j) {
        if (j.is_boolean()) return j.get<bool>() ? 1.0 : 0.0;
        if (const auto number = ToNumber(j)) return number;
        if (!j.is_string()) return std::nullopt;
        const auto text = Trim(j.get<std::string>());
        for (const auto& [value, label] : def.options) {
            if (Dials::IEquals(label, text)) return static_cast<double>(value);
        }
        if (Dials::IEquals(text, "true") || Dials::IEquals(text, "on")) return 1.0;
        if (Dials::IEquals(text, "false") || Dials::IEquals(text, "off")) return 0.0;
        return std::nullopt;
    }

} // namespace ConditionEngine::SkyrimNet
