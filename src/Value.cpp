#include "ConditionEngine/Value.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/EvaluationContext.h"
#include "ConditionEngine/Expression.h"
#include "ConditionEngine/Registry.h"
#include "ConditionEngine/Stats.h"
#include "ConditionEngine/Values/PushedValues.h"
#include "ConditionEngine/Values/ValueNodes.h"

#include <array>
#include <charconv>
#include <cmath>

namespace ConditionEngine {

    namespace {
        using json = nlohmann::json;

        std::string Lower(std::string s) {
            std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
            return s;
        }

        bool IEquals(std::string_view a, std::string_view b) {
            return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin(), [](char x, char y) {
                       return std::tolower(static_cast<unsigned char>(x)) == std::tolower(static_cast<unsigned char>(y));
                   });
        }

        int Severity(ValueStatus status) {
            switch (status) {
                case ValueStatus::Ok: return 0;
                case ValueStatus::Pending: return 1;
                case ValueStatus::Unavailable: return 2;
                default: return 3;
            }
        }

        // Dependencies that read the same thing for every actor
        constexpr auto kWorldDependencies = EventDependency::Time | EventDependency::Date | EventDependency::Weather |
                                            EventDependency::GlobalVariable | EventDependency::Quest |
                                            EventDependency::Value | EventDependency::Availability;

        bool DependsOnActor(EventDependency deps) {
            return (static_cast<std::uint32_t>(deps) & ~static_cast<std::uint32_t>(kWorldDependencies)) != 0;
        }

        // Last good value per (named value, actor) for graceSeconds
        struct LastGood {
            double value = 0.0;
            ValueResult::Clock::time_point at;
        };
        std::mutex g_lastGoodMutex;
        std::map<std::pair<std::string, RE::FormID>, LastGood> g_lastGood;

        // The condition reads something of the actor. Some of these change without an event (IsPlayer, HasKeyword,
        // Sex, Race), so the dependencies alone do not tell.
        bool TreeReadsActor(const json& node, std::unordered_set<std::string>& seen, int depth) {
            if (depth > 64) return true;
            if (node.is_array()) {
                return std::ranges::any_of(node, [&](const json& item) { return TreeReadsActor(item, seen, depth + 1); });
            }
            if (!node.is_object()) return false;
            auto& registry = Registry::Get();
            if (node.contains("type") && node["type"].is_string()) {
                const auto type = node["type"].get<std::string>();
                if (IEquals(type, "NamedValue")) {
                    const auto name = node.contains("name") && node["name"].is_string() ? node["name"].get<std::string>() : "";
                    return name.empty() || NamedValueRef(name).ReadsActor();
                }
                if (const auto* info = registry.FindType(type)) {
                    if (info->source == "ConditionEngine" && (info->category == "actor" || info->category == "actorState" ||
                                                              info->category == "gear" || info->category == "game")) {
                        return true;
                    }
                    if (info->name == "Rule") {
                        for (const char* field : {"ruleUUID", "ruleName"}) {
                            const auto key = node.contains(field) && node[field].is_string() ? node[field].get<std::string>() : "";
                            if (key.empty() || !seen.insert(key).second) continue;
                            if (auto named = registry.FindNamed(key)) return TreeReadsActor(named->ToJsonComplete(), seen, depth + 1);
                        }
                        return false;
                    }
                }
            }
            for (const auto& [_, child] : node.items()) {
                if (TreeReadsActor(child, seen, depth + 1)) return true;
            }
            return false;
        }

        bool ConditionReadsActor(const Condition& condition) {
            if (DependsOnActor(condition.GetEffectiveEventDependencies())) return true;
            std::unordered_set<std::string> seen;
            return TreeReadsActor(condition.ToJsonComplete(), seen, 0);
        }

        // Guards GetEventDependencies / ReadsActor against $a -> $b -> $a cycles
        thread_local std::unordered_set<std::string> t_resolving;

        struct ResolvingGuard {
            std::string key;
            bool entered;
            explicit ResolvingGuard(std::string k) : key(std::move(k)), entered(t_resolving.insert(key).second) {}
            ~ResolvingGuard() { if (entered) t_resolving.erase(key); }
        };

        std::optional<double> ParseNumber(std::string_view text) {
            while (!text.empty() && std::isspace(static_cast<unsigned char>(text.front()))) text.remove_prefix(1);
            while (!text.empty() && std::isspace(static_cast<unsigned char>(text.back()))) text.remove_suffix(1);
            if (text.empty()) return std::nullopt;
            double value = 0.0;
            auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), value);
            if (ec != std::errc() || end != text.data() + text.size()) return std::nullopt;
            return value;
        }
    }

    // ── Results ──────────────────────────────────────────────────────────────

    const char* ValueStatusName(ValueStatus status) {
        switch (status) {
            case ValueStatus::Ok: return "ok";
            case ValueStatus::Pending: return "pending";
            case ValueStatus::Unavailable: return "unavailable";
            default: return "error";
        }
    }

    void MergeValueStatus(ValueResult& into, const ValueResult& other) {
        if (Severity(other.status) > Severity(into.status)) into.status = other.status;
        if (!other.reason.empty()) {
            if (!into.reason.empty()) into.reason += "; ";
            into.reason += other.reason;
        }
        if (other.sampledAt && (!into.sampledAt || *other.sampledAt < *into.sampledAt)) into.sampledAt = other.sampledAt;
    }

    json ValueInfo::ToJson() const {
        json j{{"unit", unit}, {"integer", integer}};
        j["range"] = json::array({min ? json(*min) : json(nullptr), max ? json(*max) : json(nullptr)});
        return j;
    }

    // ── Value ────────────────────────────────────────────────────────────────

    Value::~Value() { delete availabilityMemo_.load(); }

    AvailabilityStatus Value::CheckAvailability() const {
        return detail::CachedCheck(availabilityMemo_, [this] { return Availability::Get().CheckValue(*this); });
    }

    bool Value::ReadsActor() const { return DependsOnActor(GetEventDependencies()); }

    ValueResult Value::ReadCounted(const EvaluationContext& context) const {
        if (!Stats::Enabled()) return Read(context);
        Stats::Scope scope(statsSlot, true);
        return Read(context);
    }

    std::unique_ptr<Value> Value::FromJson(const json& j, std::string* error) {
        auto fail = [&](std::string message) -> std::unique_ptr<Value> {
            if (error) *error = std::move(message);
            return nullptr;
        };

        if (j.is_number()) return std::make_unique<LiteralValue>(j.get<double>());
        if (j.is_boolean()) return std::make_unique<LiteralValue>(j.get<bool>() ? 1.0 : 0.0);
        if (j.is_string()) {
            const auto& text = j.get_ref<const std::string&>();
            if (auto number = ParseNumber(text)) return std::make_unique<LiteralValue>(*number);
            if (text.find("${") != std::string::npos) return fail("unresolved parameter " + text);
            return fail("not a value: \"" + text + "\"");
        }
        if (!j.is_object() || !j.contains("type") || !j["type"].is_string()) {
            return fail("a value must be a number or an object with a \"type\"");
        }

        const std::string type = j["type"].get<std::string>();

        if (IEquals(type, "Math")) {
            const std::string opName = j.contains("operator") && j["operator"].is_string() ? j["operator"].get<std::string>() : "";
            auto op = MathValue::ParseOp(opName);
            if (!op) return fail("unknown Math operator '" + opName + "'");
            std::vector<std::shared_ptr<const Value>> args;
            if (j.contains("args") && j["args"].is_array()) {
                for (const auto& argJson : j["args"]) {
                    auto arg = FromJson(argJson, error);
                    if (!arg) return nullptr;
                    args.push_back(std::move(arg));
                }
            }
            if (auto why = MathValue::ArityError(*op, args.size()); !why.empty()) return fail(why);
            return std::make_unique<MathValue>(*op, std::move(args));
        }

        if (IEquals(type, "NamedValue")) {
            const std::string name = j.contains("name") && j["name"].is_string() ? j["name"].get<std::string>() : "";
            if (name.empty()) return fail("NamedValue has no name");
            return std::make_unique<NamedValueRef>(name);
        }

        if (IEquals(type, "Truth")) {
            auto condition = j.contains("condition") ? Condition::FromJson(j["condition"]) : nullptr;
            if (!condition) return fail("Truth has no valid condition");
            return std::make_unique<TruthValue>(std::shared_ptr<const Condition>(std::move(condition)));
        }

        const auto* info = Registry::Get().FindType(type);
        auto condition = Condition::FromJson(j);
        if (!condition) return fail("unknown type '" + type + "'");
        std::shared_ptr<const Condition> shared(std::move(condition));
        if (info && info->value) return std::make_unique<TypeValue>(info, std::move(shared));
        return std::make_unique<TruthValue>(std::move(shared));
    }

    ValueResult ReadValueAvailable(const Value& value, const EvaluationContext& context) {
        const auto status = value.CheckAvailability();
        if (!status.Ready()) {
            return ValueResult::Fail(status.state == AvailabilityState::Pending ? ValueStatus::Pending : ValueStatus::Unavailable,
                                     status.reason);
        }
        return value.Read(context);
    }

    // ── Literal ──────────────────────────────────────────────────────────────

    json LiteralValue::ToJson() const {
        double whole = 0.0;
        if (std::modf(value_, &whole) == 0.0 && std::abs(value_) < 9e15) return static_cast<std::int64_t>(value_);
        return value_;
    }

    // ── Math ─────────────────────────────────────────────────────────────────

    namespace {
        constexpr std::pair<MathValue::Op, const char*> kMathOps[] = {
            {MathValue::Op::Add, "+"},       {MathValue::Op::Sub, "-"},     {MathValue::Op::Mul, "*"},
            {MathValue::Op::Div, "/"},       {MathValue::Op::Neg, "neg"},   {MathValue::Op::Min, "min"},
            {MathValue::Op::Max, "max"},     {MathValue::Op::Clamp, "clamp"}, {MathValue::Op::Abs, "abs"},
            {MathValue::Op::Lerp, "lerp"},   {MathValue::Op::Piecewise, "piecewise"}, {MathValue::Op::Steps, "steps"},
            {MathValue::Op::OrElse, "orElse"},
        };

        // v = x, x0, y0, x1, y1, ...
        double Piecewise(const double* v, std::size_t count) {
            const double x = v[0];
            const std::size_t points = (count - 1) / 2;
            auto px = [&](std::size_t i) { return v[1 + 2 * i]; };
            auto py = [&](std::size_t i) { return v[2 + 2 * i]; };
            const bool rising = px(0) <= px(points - 1);
            auto before = [&](double a, double b) { return rising ? a <= b : a >= b; };
            if (before(x, px(0))) return py(0);
            for (std::size_t i = 1; i < points; ++i) {
                if (!before(x, px(i))) continue;
                const double span = px(i) - px(i - 1);
                if (span == 0.0) return py(i);
                return py(i - 1) + (py(i) - py(i - 1)) * (x - px(i - 1)) / span;
            }
            return py(points - 1);
        }
    }

    MathValue::MathValue(Op op, std::vector<std::shared_ptr<const Value>> args) : op_(op), args_(std::move(args)) {
        statsSlot = Stats::kMath;
        // Constant folding: literal-only arithmetic is computed once
        std::vector<double> values;
        for (const auto& arg : args_) {
            auto c = arg ? arg->ConstantValue() : std::nullopt;
            if (!c) return;
            values.push_back(*c);
        }
        if (values.empty() || !ArityError(op_, values.size()).empty()) return;
        const double out = Apply(values.data(), values.size());
        if (std::isfinite(out)) folded_ = out;
    }

    int MathValue::Cost() const {
        if (folded_) return 0;
        int cost = 0;
        for (const auto& arg : args_) cost += arg ? arg->Cost() : 0;
        return cost;
    }

    double MathValue::Apply(const double* v, std::size_t count) const {
        switch (op_) {
            case Op::Add: return v[0] + v[1];
            case Op::Sub: return v[0] - v[1];
            case Op::Mul: return v[0] * v[1];
            case Op::Div: return v[1] == 0.0 ? 0.0 : v[0] / v[1];  // x / 0 reads 0
            case Op::Neg: return -v[0];
            case Op::Abs: return std::abs(v[0]);
            case Op::Min: return *std::min_element(v, v + count);
            case Op::Max: return *std::max_element(v, v + count);
            case Op::Clamp: return std::min(std::max(v[0], v[1]), v[2]);
            case Op::Lerp: return v[0] + (v[1] - v[0]) * v[2];
            case Op::Piecewise: return Piecewise(v, count);
            case Op::Steps: return static_cast<double>(std::count_if(v + 1, v + count, [&](double t) { return v[0] >= t; }));
            case Op::OrElse: return v[0];  // folded only when both are constants: the first reads OK
        }
        return 0.0;
    }

    std::optional<MathValue::Op> MathValue::ParseOp(std::string_view name) {
        for (const auto& [op, text] : kMathOps) {
            if (IEquals(name, text)) return op;
        }
        return std::nullopt;
    }

    const char* MathValue::OpName(Op op) {
        for (const auto& [candidate, text] : kMathOps) {
            if (candidate == op) return text;
        }
        return "?";
    }

    std::optional<std::size_t> MathValue::Arity(Op op) {
        switch (op) {
            case Op::Neg:
            case Op::Abs: return 1;
            case Op::Clamp:
            case Op::Lerp: return 3;
            case Op::Min:
            case Op::Max:
            case Op::Piecewise:
            case Op::Steps: return std::nullopt;
            default: return 2;
        }
    }

    std::string MathValue::ArityError(Op op, std::size_t count) {
        const std::string name = OpName(op);
        if (auto exact = Arity(op)) {
            return count == *exact ? std::string() : name + " takes " + std::to_string(*exact) + " argument(s)";
        }
        if (op == Op::Piecewise) {
            return count >= 5 && count % 2 == 1 ? std::string()
                                                : name + " takes a value and two or more x, y points (x, x0, y0, x1, y1, ...)";
        }
        if (op == Op::Steps) return count >= 2 ? std::string() : name + " takes a value and one or more thresholds";
        return count >= 2 ? std::string() : name + " takes two or more argument(s)";
    }

    ValueResult MathValue::Read(const EvaluationContext& context) const {
        if (folded_) return ValueResult::Of(*folded_);
        // orElse(x, fallback): x when it reads OK, else the fallback (read only then), so one missing source
        // (a mod's setting that is not there) does not make the whole value unavailable
        if (op_ == Op::OrElse) {
            if (args_.size() != 2 || !args_[0] || !args_[1]) return ValueResult::Fail(ValueStatus::Error, "orElse takes 2 arguments");
            // (a part whose mod or integration is missing is not read at all)
            if (args_[0]->CheckAvailability().Ready()) {
                auto first = args_[0]->ReadCounted(context);
                if (first.Ok()) return first;
            }
            return args_[1]->ReadCounted(context);
        }
        ValueResult result;
        // Arguments in a fixed buffer: only min / max with more than 8 arguments allocate
        std::array<double, 8> fixed{};
        std::vector<double> spill;
        double* v = fixed.data();
        if (args_.size() > fixed.size()) {
            spill.resize(args_.size());
            v = spill.data();
        }
        for (std::size_t i = 0; i < args_.size(); ++i) {
            const auto& arg = args_[i];
            auto r = arg ? arg->ReadCounted(context) : ValueResult::Fail(ValueStatus::Error, "missing argument");
            if (!r.Ok() || r.sampledAt) MergeValueStatus(result, r);
            v[i] = r.value;
        }
        if (args_.empty()) return ValueResult::Fail(ValueStatus::Error, "no arguments");
        double* end = v + args_.size();

        double out = Apply(v, args_.size());
        if (!std::isfinite(out)) {
            MergeValueStatus(result, ValueResult::Fail(ValueStatus::Error, "result is not a finite number"));
            out = 0.0;
        }
        result.value = out;
        return result;
    }

    EventDependency MathValue::GetEventDependencies() const {
        EventDependency deps = EventDependency::None;
        for (const auto& arg : args_) {
            if (arg) deps |= arg->GetEventDependencies();
        }
        return deps;
    }

    bool MathValue::ReadsActor() const {
        return std::any_of(args_.begin(), args_.end(), [](const auto& arg) { return arg && arg->ReadsActor(); });
    }

    json MathValue::ToJson() const {
        json args = json::array();
        for (const auto& arg : args_) args.push_back(arg ? arg->ToJson() : json(nullptr));
        return {{"type", "Math"}, {"operator", OpName(op_)}, {"args", std::move(args)}};
    }

    std::vector<std::string> MathValue::Validate() const {
        std::vector<std::string> errors;
        for (const auto& arg : args_) {
            if (!arg) {
                errors.push_back(std::string(OpName(op_)) + ": missing argument");
                continue;
            }
            for (auto& e : arg->Validate()) errors.push_back(std::move(e));
        }
        return errors;
    }

    // ── Named value reference ────────────────────────────────────────────────

    NamedValueRef::NamedValueRef(std::string name) : name_(std::move(name)), key_(Lower(name_)) {
        statsSlot = Stats::kNamedValue;
    }

    std::shared_ptr<const NamedValueRef::Binding> NamedValueRef::Bind() const {
        const auto revision = Availability::Get().Revision();
        std::lock_guard lock(bindMutex_);
        if (boundRevision_ != revision) {
            auto& registry = Registry::Get();
            bound_ = std::make_shared<const Binding>(Binding{registry.FindNamedValue(key_), registry.ProvidersOf(key_)});
            boundRevision_ = revision;
            Stats::CountRebind();
        }
        return bound_;
    }

    namespace {
        // `providers` null = look them up (sources read through a combined value)
        ValueResult ReadDefinition(const NamedValueDef& def, const std::vector<std::shared_ptr<const NamedValueDef>>* providers,
                                   const EvaluationContext& context);

        // A combined value's sources, highest priority first, then its own expression:
        // the first available one answers; a pending one holds the result pending
        ValueResult ReadProviders(const NamedValueDef& def, const std::vector<std::shared_ptr<const NamedValueDef>>& providers,
                                  const EvaluationContext& context) {
            std::string tried;
            auto note = [&](const std::string& name, const ValueResult& r) {
                if (!tried.empty()) tried += "; ";
                tried += name + ": " + (r.reason.empty() ? ValueStatusName(r.status) : r.reason);
            };
            for (const auto& source : providers) {
                // A source whose mod is not installed is skipped unread: its forms would only fail to resolve
                if (!source->requiresPlugins.empty() || !source->requiresDlls.empty()) {
                    const auto met = Availability::Get().CheckRequirements(source->requiresPlugins, source->requiresDlls);
                    if (met.state == AvailabilityState::Unavailable) {
                        note(source->name, ValueResult::Fail(ValueStatus::Unavailable, met.reason));
                        continue;
                    }
                }
                auto r = ReadDefinition(*source, nullptr, context);
                if (r.Ok()) {
                    r.from = &source->name;
                    return r;
                }
                if (r.status == ValueStatus::Pending) {
                    return ValueResult::Fail(ValueStatus::Pending, "waiting for " + source->name +
                                                                       (r.reason.empty() ? "" : " (" + r.reason + ")"));
                }
                note(source->name, r);
            }
            if (def.value) {
                auto r = def.value->ReadCounted(context);
                if (r.Ok()) {
                    r.from = &def.name;
                    r.fromOwnExpression = true;
                    return r;
                }
                if (r.status == ValueStatus::Pending) return r;
                note(def.name + " (own expression)", r);
            }
            return ValueResult::Fail(ValueStatus::Unavailable,
                                     tried.empty() ? "no source provides " + def.name : "no source available (" + tried + ")");
        }

        ValueResult ReadDefinition(const NamedValueDef& def, const std::vector<std::shared_ptr<const NamedValueDef>>* providers,
                                   const EvaluationContext& context) {
            auto& inProgress = context.valuesInProgress;
            if (std::find(inProgress.begin(), inProgress.end(), &def) != inProgress.end()) {
                return ValueResult::Fail(ValueStatus::Error, "circular named value: " + def.name);
            }
            inProgress.push_back(&def);
            struct Leave {
                const EvaluationContext& context;
                ~Leave() { context.valuesInProgress.pop_back(); }
            } leave{context};
            std::string lowered;
            const std::string& key = def.key.empty() ? (lowered = Lower(def.name)) : def.key;

            ValueResult result;
            const auto enabled = def.enabledWhen ? def.enabledWhen->EvaluateTriCounted(context) : TriResult::Of(true);
            const bool disabled = enabled.state == TriState::False;
            if (enabled.state == TriState::Pending) {
                // Undecided is not "disabled": report what it waits for
                result = ValueResult::Fail(ValueStatus::Pending, enabled.reason.empty() ? def.name + " is waiting" : enabled.reason);
            } else if (enabled.state == TriState::Unavailable) {
                result = ValueResult::Fail(ValueStatus::Unavailable, "enabledWhen cannot be read: " +
                                                                         (enabled.reason.empty() ? std::string("unknown") : enabled.reason));
            } else if (disabled) {
                result = ValueResult::Fail(ValueStatus::Unavailable, def.name + " is not enabled for this actor");
            } else if (auto pushed = PushedValues::Get().Read(def, context.GetActor())) {
                result = std::move(*pushed);
            } else if (auto looked = providers ? std::vector<std::shared_ptr<const NamedValueDef>>{}
                                                 : Registry::Get().ProvidersOf(key);
                       !(providers ? *providers : looked).empty()) {
                result = ReadProviders(def, providers ? *providers : looked, context);
            } else if (def.value) {
                result = def.value->ReadCounted(context);
            } else if (def.pushed) {
                result = ValueResult::Fail(ValueStatus::Unavailable, PushedValues::Get().WhyMissing(def, context.GetActor()));
            } else {
                result = ValueResult::Fail(ValueStatus::Unavailable, "no source provides " + def.name);
            }
            if (def.graceSeconds > 0.0 && !disabled) {  // grace covers failed reads, not disabled actors
                const auto slot = std::make_pair(key, def.global ? RE::FormID(0) : PushedValues::ActorKey(context.GetActor()));
                std::lock_guard lock(g_lastGoodMutex);
                if (result.Ok()) {
                    // What an assumption gives must not be kept as the last good value
                    if (!context.assumptions) g_lastGood[slot] = {result.value, result.sampledAt.value_or(ValueResult::Clock::now())};
                } else if (auto it = g_lastGood.find(slot); it != g_lastGood.end() &&
                           ValueResult::Clock::now() - it->second.at <= std::chrono::duration<double>(def.graceSeconds)) {
                    // Within grace: the last good value, its age showing how stale it is
                    auto held = ValueResult::Of(it->second.value);
                    held.sampledAt = it->second.at;
                    return held;
                }
            }
            if (!result.Ok() && def.fallback) result.value = *def.fallback;
            return result;
        }
    }

    void ClearLastGoodValues() {
        std::lock_guard lock(g_lastGoodMutex);
        g_lastGood.clear();
    }

    ValueResult NamedValueRef::Read(const EvaluationContext& context) const {
        const auto binding = Bind();
        if (!binding->def) return ValueResult::Fail(ValueStatus::Unavailable, "no value named " + name_);
        return ReadDefinition(*binding->def, &binding->providers, context);
    }

    EventDependency NamedValueRef::GetEventDependencies() const {
        EventDependency deps = EventDependency::Value;  // pushes and redefinitions
        auto def = Bind()->def;
        if (!def) return deps;
        ResolvingGuard guard(Lower(def->name));
        if (!guard.entered) return deps;
        if (def->value) deps |= def->value->GetEventDependencies();
        if (def->enabledWhen) deps |= def->enabledWhen->GetEffectiveEventDependencies();
        for (const auto& source : Registry::Get().ProvidersOf(def->name)) {
            deps |= NamedValueRef(source->name).GetEventDependencies();
        }
        return deps;
    }

    int NamedValueRef::Cost() const {
        // A bound definition's own cost plus one for the lookup; cycles end at a depth cap
        thread_local int depth = 0;
        if (depth > 16) return 3;
        auto def = Bind()->def;
        if (!def) return 1;
        ++depth;
        int cost = 1;
        if (def->value) cost += def->value->Cost();
        if (def->enabledWhen) cost += def->enabledWhen->Cost();
        auto providers = Registry::Get().ProvidersOf(def->name);
        if (!providers.empty()) cost += NamedValueRef(providers.front()->name).Cost();  // usually the first answers
        --depth;
        return cost;
    }

    bool NamedValueRef::ReadsActor() const {
        auto def = Bind()->def;
        if (!def) return true;
        if (!def->global) return true;
        // A combined value is per actor when any source is
        auto providers = Registry::Get().ProvidersOf(def->name);
        ResolvingGuard guard(def->key);
        if (!guard.entered) return false;
        return std::any_of(providers.begin(), providers.end(),
                           [](const auto& p) { return NamedValueRef(p->name).ReadsActor(); });
    }

    std::vector<std::string> NamedValueRef::Validate() const {
        if (!NamedValueDef::IsValidName(name_)) return {"invalid value name '" + name_ + "'"};
        return {};
    }

    // ── Truth ────────────────────────────────────────────────────────────────

    ValueResult TruthValue::Read(const EvaluationContext& context) const {
        if (!condition_) return ValueResult::Fail(ValueStatus::Error, "missing condition");
        const auto r = condition_->EvaluateTriCounted(context);
        if (r.state == TriState::Pending) return ValueResult::Fail(ValueStatus::Pending, r.reason);
        if (r.state == TriState::Unavailable) return ValueResult::Fail(ValueStatus::Unavailable, r.reason);
        return ValueResult::Of(r.state == TriState::True ? 1.0 : 0.0);
    }

    EventDependency TruthValue::GetEventDependencies() const {
        return condition_ ? condition_->GetEffectiveEventDependencies() : EventDependency::None;
    }

    bool TruthValue::ReadsActor() const { return condition_ && ConditionReadsActor(*condition_); }

    json TruthValue::ToJson() const {
        return {{"type", "Truth"}, {"condition", condition_ ? condition_->ToJsonComplete() : json(nullptr)}};
    }

    std::vector<std::string> TruthValue::Validate() const {
        return condition_ ? condition_->Validate() : std::vector<std::string>{"Truth: missing condition"};
    }

    // ── Numeric type ─────────────────────────────────────────────────────────

    TypeValue::TypeValue(const TypeInfo* type, std::shared_ptr<const Condition> condition)
        : type_(type), condition_(std::move(condition)) {
        statsSlot = type_ ? type_->statsSlot : Stats::kUnregistered;
    }

    ValueResult TypeValue::Read(const EvaluationContext& context) const {
        if (!condition_) return ValueResult::Fail(ValueStatus::Error, "missing condition");
        return condition_->ReadValue(context);
    }

    EventDependency TypeValue::GetEventDependencies() const {
        if (!condition_) return EventDependency::None;
        auto deps = condition_->GetEventDependencies();
        if (condition_->forcePolled) deps |= EventDependency::Polled;
        return deps;
    }

    bool TypeValue::ReadsActor() const { return condition_ && ConditionReadsActor(*condition_); }

    json TypeValue::ToJson() const {
        if (!condition_) return nullptr;
        json j = condition_->ToJsonComplete();
        if (type_ && !type_->compareField.empty()) j.erase(type_->compareField);
        j.erase("operator");
        j.erase("operation");
        return j;
    }

    std::vector<std::string> TypeValue::Validate() const {
        return condition_ ? condition_->Validate() : std::vector<std::string>{"missing condition"};
    }

    // ── Named value definitions ──────────────────────────────────────────────

    bool NamedValueDef::IsValidName(std::string_view name) {
        if (name.empty() || !(std::isalpha(static_cast<unsigned char>(name[0])) || name[0] == '_')) return false;
        return std::all_of(name.begin(), name.end(),
                           [](char c) { return std::isalnum(static_cast<unsigned char>(c)) || c == '_'; });
    }

    json NamedValueDef::ToJson() const {
        json j{{"name", name},
               {"label", label.empty() ? name : label},
               {"scope", global ? "global" : "actor"},
               {"pushed", pushed},
               {"source", source}};
        const auto meta = info.ToJson();
        for (const auto& [key, v] : meta.items()) j[key] = v;
        if (!expression.empty()) j["expression"] = expression;
        else if (value) j["expression"] = Expression::ToExpression(*value);
        if (fallback) j["fallback"] = *fallback;
        if (enabledWhen) j["enabledWhen"] = Expression::ToExpression(*enabledWhen);
        if (pushed) {
            j["pushedDefault"] = pushedDefault ? json(*pushedDefault) : json(nullptr);
            j["pushedTimeoutSeconds"] = pushedTimeoutSeconds;
        }
        if (!requiresPlugins.empty()) j["requiresPlugins"] = requiresPlugins;
        if (!requiresDlls.empty()) j["requiresDlls"] = requiresDlls;
        if (!refreshOn.empty()) j["refreshOn"] = refreshOn;
        if (!provides.empty()) {
            j["provides"] = provides;
            j["priority"] = priority;
        }
        if (auto providers = Registry::Get().ProvidersOf(name); !providers.empty()) {
            json list = json::array();
            for (const auto& p : providers) list.push_back({{"name", p->name}, {"priority", p->priority}, {"source", p->source}});
            j["providers"] = std::move(list);
        }
        if (!category.empty()) j["category"] = category;
        return j;
    }

    std::shared_ptr<NamedValueDef> NamedValueDef::Parse(const std::string& name, const json& definition,
                                                        const std::string& source, std::string* error) {
        auto fail = [&](std::string message) -> std::shared_ptr<NamedValueDef> {
            if (error) *error = std::move(message);
            return nullptr;
        };
        if (!IsValidName(name)) return fail("invalid value name '" + name + "' (letters, digits and _ only)");

        auto def = std::make_shared<NamedValueDef>();
        def->name = name;
        def->key = Lower(name);
        def->source = source;
        def->definition = definition;

        json valueSpec;
        if (definition.is_string() || definition.is_number()) {
            valueSpec = definition;
        } else if (definition.is_object() && definition.contains("type")) {
            valueSpec = definition;  // a bare value node
        } else if (definition.is_object()) {
            if (definition.contains("expr")) valueSpec = definition["expr"];
            else if (definition.contains("value")) valueSpec = definition["value"];

            def->label = definition.value("label", "");
            def->info.unit = definition.value("unit", "");
            def->info.integer = definition.value("integer", false);
            if (definition.contains("range") && definition["range"].is_array() && definition["range"].size() == 2) {
                const auto& range = definition["range"];
                if (range[0].is_number()) def->info.min = range[0].get<double>();
                if (range[1].is_number()) def->info.max = range[1].get<double>();
            }
            if (definition.contains("fallback")) {
                if (!definition["fallback"].is_number()) return fail("\"fallback\" must be a number");
                def->fallback = definition["fallback"].get<double>();
            }
            def->graceSeconds = definition.value("graceSeconds", 0.0);
            def->requiresPlugins = ReadStringList(definition, "requiresPlugins");
            def->category = definition.value("category", "");
            def->icon = definition.value("icon", "");
            def->description = definition.value("description", "");
            def->owner = definition.value("owner", "");
            def->tags = ReadStringList(definition, "tags");
            if (definition.contains("offer")) {
                auto offer = definition["offer"].is_string() ? ParseOffer(definition["offer"].get<std::string>()) : std::nullopt;
                if (!offer) return fail("\"offer\" must be everywhere, owner or nowhere");
                def->offer = *offer;
            }
            def->requiresDlls = ReadStringList(definition, "requiresDlls");
            def->refreshOn = ReadStringList(definition, "refreshOn");
            def->provides = ReadStringList(definition, "provides");
            def->priority = definition.value("priority", 0.0);
            for (const auto& target : def->provides) {
                if (!IsValidName(target)) return fail("invalid provides name '" + target + "'");
                if (Lower(target) == Lower(name)) return fail("a value cannot provide itself");
            }

            const std::string scope = definition.value("scope", "auto");
            if (IEquals(scope, "actor")) def->scope = Scope::Actor;
            else if (IEquals(scope, "global")) def->scope = Scope::Global;
            else if (!IEquals(scope, "auto")) return fail("\"scope\" must be auto, actor or global");

            if (definition.contains("pushed")) {
                const auto& pushed = definition["pushed"];
                if (pushed.is_boolean()) {
                    def->pushed = pushed.get<bool>();
                } else if (pushed.is_object()) {
                    def->pushed = true;
                    if (pushed.contains("default") && pushed["default"].is_number()) {
                        def->pushedDefault = pushed["default"].get<double>();
                    }
                    def->pushedTimeoutSeconds = pushed.value("timeoutSeconds", 0.0);
                } else {
                    return fail("\"pushed\" must be true or {\"default\", \"timeoutSeconds\"}");
                }
            }

            if (definition.contains("enabledWhen")) {
                const auto& when = definition["enabledWhen"];
                std::string conditionError;
                std::unique_ptr<Condition> condition;
                if (when.is_string()) condition = Expression::CompileAny(when.get<std::string>(), &conditionError);
                else if (when.is_object()) condition = Condition::FromJson(when);
                if (!condition) {
                    return fail("enabledWhen: " + (conditionError.empty() ? std::string("not a condition") : conditionError));
                }
                def->enabledWhen = std::move(condition);
            }
        } else {
            return fail("a value definition must be an expression, a value node or an object");
        }

        if (!valueSpec.is_null()) {
            std::string valueError;
            std::unique_ptr<Value> value;
            if (valueSpec.is_string()) {
                def->expression = valueSpec.get<std::string>();
                value = Expression::CompileValueAny(def->expression, &valueError);
            } else {
                value = Value::FromJson(valueSpec, &valueError);
            }
            if (!value) return fail(valueError.empty() ? "invalid value" : valueError);
            def->value = std::move(value);
        } else if (!def->pushed && !(definition.is_object() && definition.value("combined", false))) {
            return fail("needs \"expr\" (or \"pushed\" for a value set from scripts, or \"combined\": true for "
                        "a value read from its providers)");
        }

        switch (def->scope) {
            case Scope::Actor: def->global = false; break;
            case Scope::Global: def->global = true; break;
            default: {
                ResolvingGuard guard(Lower(name));  // a self-reference must not recurse
                const bool combined = definition.is_object() && definition.value("combined", false);
                def->global = def->value ? !def->value->ReadsActor() : combined;
                if (def->enabledWhen && ConditionReadsActor(*def->enabledWhen)) def->global = false;
                break;
            }
        }
        return def;
    }

} // namespace ConditionEngine
