// RobustnessTests.cpp - What cannot be read is not "false", a part that cannot be built keeps its place, loops end,
// and what is saved reads back the same. Out of the game: numbers of an actor are unreadable (there is no actor).

#include "ConditionEngine/AllConditions.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/ConditionEngine.h"
#include "ConditionEngine/Expression.h"
#include "ConditionEngine/FirstMatchList.h"
#include "ConditionEngine/Values/PushedValues.h"
#include "ConditionEngine/Values/ValueNodes.h"

namespace {
    using json = nlohmann::json;
    using namespace ConditionEngine;

    using CheckFn = void (*)(bool ok, const std::string& what);
    CheckFn Check = nullptr;

    std::shared_ptr<const Condition> Compile(const std::string& source) {
        std::string error;
        std::shared_ptr<const Condition> condition(Expression::CompileAny(source, &error));
        Check(condition != nullptr, "compile '" + source + "': " + error);
        return condition;
    }

    void Expect(const std::string& source, TriState expected) {
        const auto condition = Compile(source);
        if (!condition) return;
        EvaluationContext context(nullptr);
        const auto tri = condition->EvaluateTri(context);
        Check(tri.state == expected, "state of '" + source + "' is " + std::to_string(static_cast<int>(tri.state)) + " (" + tri.reason + ")");
        EvaluationContext second(nullptr);
        Check(condition->Evaluate(second) == (expected == TriState::True), "Evaluate agrees on '" + source + "'");
    }

    void Refused(const std::string& source, const std::string& part) {
        std::string error;
        const auto condition = Expression::CompileAny(source, &error);
        Check(!condition && error.find(part) != std::string::npos, "'" + source + "' is refused and names '" + part + "': " + error);
    }

    void Define(const std::string& name, const json& definition) {
        std::string error;
        auto def = NamedValueDef::Parse(name, definition, "robustness-tests", &error);
        Check(def != nullptr, "define $" + name + ": " + error);
        if (def) Registry::Get().RegisterNamedValue(def);
    }

    // Saved and read back: the same JSON, and the same expression
    json Again(const std::string& source) {
        const auto condition = Compile(source);
        if (!condition) return {};
        const auto saved = condition->ToJsonComplete();
        const auto loaded = Condition::FromJson(saved);
        Check(loaded && loaded->ToJsonComplete() == saved, "'" + source + "' is the same after a save: " + saved.dump());
        return saved;
    }

    void UndecidedTests() {
        Define("rb_none", json{{"pushed", true}});
        Expect("$rb_none > 25", TriState::Unavailable);
        Expect("!($rb_none > 25)", TriState::Unavailable);
        Expect("!!($rb_none > 25)", TriState::Unavailable);
        Expect("!($rb_none > 25) || true", TriState::True);
        Expect("!($rb_none > 25) && false", TriState::False);
        Expect("!(Combat && $rb_none > 25)", TriState::True);  // not in combat: the group is decided
        for (const char* number : {"Level > 5", "ActorValue(Health) > 5", "ItemCount(Gold001) > 5", "ArmorWarmth(Warmth) > 5"}) {
            Expect(number, TriState::Unavailable);
            Expect(std::string("!(") + number + ")", TriState::Unavailable);
        }
        // Through a named condition, and through its "inverted" field
        auto& registry = Registry::Get();
        registry.RegisterNamed("RbUnread", Compile("$rb_none > 25"));
        Expect("!@RbUnread", TriState::Unavailable);
        Expect(R"({"type": "Rule", "ruleName": "RbUnread", "inverted": true})", TriState::Unavailable);
        Expect("@RbUnread || !@RbUnread", TriState::Unavailable);  // the second read comes from the memo
        registry.RegisterNamed("RbYes", Compile("true"));
        Expect(R"({"type": "Rule", "ruleName": "RbYes", "inverted": true})", TriState::False);
        registry.UnregisterNamed("RbUnread");
        registry.UnregisterNamed("RbYes");
        Expect("!@RbUnread", TriState::Unavailable);  // no such name
    }

    void LoopTests() {
        auto& registry = Registry::Get();
        registry.RegisterNamed("RbLoopA", Compile("Combat || @RbLoopB"));
        registry.RegisterNamed("RbLoopB", Compile("Sneaking || @RbLoopA"));
        const auto loop = Compile("!@RbLoopA");
        const auto deps = loop->GetEffectiveEventDependencies();
        Check(HasDependency(deps, EventDependency::Combat) && HasDependency(deps, EventDependency::ActorState),
              "a loop of rules ends, with what every rule in it listens to");
        Check(!CollectValueKeys(loop->ToJsonComplete()).contains("x"), "value keys of a loop end");
        EvaluationContext context(nullptr);
        Check(!loop->Evaluate(context) && loop->EvaluateTri(context).state == TriState::Unavailable, "not of a loop is not true");
        Check(!loop->EvaluateAvailable(context) && !loop->CheckAvailability().Ready(), "a loop is unavailable");
        registry.UnregisterNamed("RbLoopA");
        registry.UnregisterNamed("RbLoopB");
    }

    void UnbuiltTests() {
        const json saved = {{"type", "Logical"}, {"operator", "And"},
                            {"children", {{{"type", "Constant"}, {"value", true}}, {{"type", "RbLate"}, {"power", 9000}}}}};
        const auto group = Condition::FromJson(saved);
        Check(group != nullptr, "a group with an unknown part is kept");
        if (!group) return;
        EvaluationContext context(nullptr);
        Check(!group->Evaluate(context) && !group->EvaluateAvailable(context), "a group does not match without its unknown part");
        Check(group->ToJsonComplete() == saved, "the unknown part is saved again as it was: " + group->ToJsonComplete().dump());
        const auto errors = group->Validate();
        Check(!errors.empty() && errors.front().find("RbLate") != std::string::npos, "Validate names the unknown type");
        const json negated = {{"type", "Logical"}, {"operator", "Not"}, {"children", {{{"type", "RbLate"}}}}};
        Check(!Condition::FromJson(negated)->Evaluate(context), "not of an unknown part is not true");
        const json broken = {{"type", "Logical"}, {"operator", "Or"}, {"children", {json(nullptr), json(5), json::object()}}};
        const auto odd = Condition::FromJson(broken);
        Check(odd && !odd->Evaluate(context) && odd->ToJsonComplete() == broken && !odd->Clone()->Evaluate(context),
              "parts that are no conditions at all");
        (void)Expression::ToExpression(*odd);

        // The type is registered later: the saved group works without being read again
        TypeBuilder("RbLate", "Late type", "world").Fields({Field::Int("power", "Power", 0)}).Factory([](const json& j) {
            return std::make_unique<ConstantCondition>(j.value("power", 0) > 9);
        }).Register(Registry::Get());
        Check(group->EvaluateAvailable(context), "a type that is registered later completes the group");
        Check(group->Validate().empty(), "and it is valid then");

        // In text a part that cannot be built is a mistake, unless it waits for its parameter
        Refused("Combat && WeatherKind(Raain)", "Raain");
        Refused("!(Combat || LocationType(Vilage))", "Vilage");
        const auto waiting = Compile("true && Random(\"${chance}\")");
        if (waiting) {
            Check(!waiting->Evaluate(context), "a part without its parameter does not match");
            const auto resolved = waiting->ResolveParameters({{"chance", "100"}});
            Check(resolved && resolved->ToJsonComplete()["children"].size() == 2 &&
                      resolved->ToJsonComplete()["children"][1].value("chance", 0) == 100,
                  "the parameter reaches the part: " + resolved->ToJsonComplete().dump());
        }

        // Broken text in a field: the error is reported, not thrown
        const json bytes = {{"type", "WeatherKind"}, {"kind", std::string("Ra\xFFin")}};
        Check(Condition::FromJson(bytes) == nullptr, "broken characters in a field are refused");
        const json inGroup = {{"type", "Logical"}, {"operator", "And"}, {"children", {bytes}}};
        Check(Condition::FromJson(inGroup) != nullptr, "and in a group they keep their place");
    }

    void TemperatureTests() {
        const auto reads = [](const json& j, const std::string& expected) {
            const auto condition = Condition::FromJson(j);
            const auto text = condition ? condition->GetDescription() : "nothing";
            Check(text.starts_with(expected), j.dump() + " reads as '" + text + "', expected '" + expected + "'");
        };
        for (const char* source : {"Temperature >= 45", "Temperature < 40", "Temperature >= 40", "Temperature == 0", "Temperature > 90",
                                   "Temperature(Cold)", "Temperature(Hot)", "Temperature(-5.5)"}) {
            Again(source);
        }
        reads(Again("Temperature >= 45"), "Temperature >= 45");
        reads(Again("Temperature >= 40"), "Temperature >= 40");
        reads(Again("Temperature(30)"), "Temperature >= 30");
        reads(Again("Temperature(Comfortable)"), "Temperature >= 55");
        Check(Expression::ToExpression(*Compile("Temperature >= 45")) == "Temperature >= 45.0", "an exact temperature prints as it was written");
        // Files of older versions: the range name was only a label
        reads({{"type", "Temperature"}, {"targetTemperature", 45}, {"operator", "GreaterOrEqual"}, {"temperatureRange", "Comfortable"}},
              "Temperature >= 45");
        reads({{"type", "Temperature"}, {"targetTemperature", 40}, {"operator", "Less"}, {"temperatureRange", "Cold"}}, "Temperature < 40");
        // A range that was picked over an older number
        reads({{"type", "Temperature"}, {"targetTemperature", 45}, {"operator", "GreaterOrEqual"}, {"temperatureRange", "Hot"}},
              "Temperature >= 90");
        reads({{"type", "Temperature"}, {"temperature", 12}}, "Temperature == 12");
        Refused("Temperature(Boiling)", "Boiling");
    }

    void ScriptValueTests() {
        const auto holds = [](RE::BSScript::Variable& v, const char* target, ComparisonOperator op, TriState expected, const char* what) {
            Check(ScriptValueCondition::Compare(v, target, op).state == expected, std::string("property: ") + what);
        };
        using enum ComparisonOperator;
        RE::BSScript::Variable number;
        number.SetSInt(30);
        holds(number, "20", GreaterEqual, TriState::True, "a whole number against text");
        holds(number, "30.0", Equal, TriState::True, "a whole number against a decimal");
        holds(number, "hello", Equal, TriState::Unavailable, "a number is not compared with a word");
        holds(number, "", NotEqual, TriState::Unavailable, "nothing to compare with");
        number.SetFloat(0.7f);
        holds(number, "0.7", GreaterEqual, TriState::True, "0.7 is 0.7");
        holds(number, "0.7", GreaterThan, TriState::False, "and not more");
        number.SetBool(true);
        holds(number, "true", Equal, TriState::True, "a bool");
        holds(number, "1", Equal, TriState::True, "a bool as 1");
        holds(number, "False", NotEqual, TriState::True, "a bool that differs");
    }

    void NumberTests() {
        using enum ComparisonOperator;
        const double papyrus = 0.7f;  // 0.69999998807
        Check(CompareValues(papyrus, GreaterEqual, 0.7) && CompareValues(papyrus, Equal, 0.7) && !CompareValues(papyrus, LessThan, 0.7) &&
                  !CompareValues(papyrus, NotEqual, 0.7), "a 32-bit 0.7 is 0.7");
        Check(CompareValues(0.71, GreaterThan, 0.7) && CompareValues(0.69, LessThan, 0.7) && !CompareValues(3, Equal, 4), "other numbers differ");
        Check(!CompareValues(16777217, Equal, 16777216) && CompareValues(16777217, GreaterThan, 16777216), "large whole numbers stay exact");
        Define("rb_pushed", json{{"pushed", true}});
        PushedValues::Get().Set(nullptr, "rb_pushed", 0.7f);
        Expect("$rb_pushed >= 0.7", TriState::True);
        Expect("$rb_pushed < 0.7", TriState::False);
    }

    void FieldTests() {
        // One number where a list is expected
        Check(Again("HasSlotsEquipped(32)")["slots"] == json::array({32}), "one slot number is a list of one");
        Check(Again("HasSlotsEquipped([32, 33])")["slots"] == json::array({32, 33}), "a list of slots");
        Check(!Condition::FromJson({{"type", "HasSlotsEquipped"}, {"slots", json::array()}})->Validate().empty(), "no slots: Validate says so");
        Check(!Compile("HasSlotsEquipped(12)")->Validate().empty(), "a number that is no slot: Validate says so");
        Refused("HasSlotsEquipped(head)", "head");

        Check(Again("LocationType(inn)")["category"] == "Inn", "a location category in small letters");
        Refused("LocationType(Tavern)", "Tavern");
        Check(Condition::FromJson({{"type", "LocationType"}})->ToJson()["category"] == "Town", "no category: Town, as before");
        Check(Condition::FromJson({{"type", "LocationType"}, {"category", 99}}) == nullptr, "a category number that does not exist");

        Assumptions rain;
        rain.weather = Weather::PresetOf("Rainy");
        rain.hour = 20.0f;
        EvaluationContext context(nullptr);
        context.assumptions = &rain;
        Check(Compile("Weather(rainy)")->Evaluate(context) && Compile("Weather(RAIN)")->Evaluate(context), "weather names in any case");
        Check(!Compile("Time(8, 20)")->Evaluate(context) && Compile("Time(20, 6)")->Evaluate(context), "the end hour is outside, the start inside");
        rain.hour = 6.0f;
        Check(!Compile("Time(20, 6)")->Evaluate(context), "and past midnight too");

        // What the catalog calls the default is what a left-out field reads as
        for (const char* type : {"Faction", "ActorValue", "QuestStage", "GlobalVariable", "ArmorWarmth", "WeatherKind", "Level", "ItemCount"}) {
            const auto* info = Registry::Get().FindType(type);
            json full{{"type", type}}, bare{{"type", type}};
            for (const auto& f : info->fields) {
                if (f.required) full[f.key] = bare[f.key] = "X";
                else if (!f.defaultValue.is_null()) full[f.key] = f.defaultValue;
            }
            if (std::string(type) == "ActorValue") bare["actorValue"] = "Health";
            const auto a = Condition::FromJson(full), b = Condition::FromJson(bare);
            Check(a && b && a->ToJson() == b->ToJson(), std::string(type) + ": the catalog's defaults are the real ones: " +
                                                             (a ? a->ToJson().dump() : "") + " / " + (b ? b->ToJson().dump() : ""));
        }
    }

    void ValueScopeTests() {
        const auto readsActor = [](const std::string& text) {
            std::string error;
            const auto value = Expression::CompileValueAny(text, &error);
            Check(value != nullptr, "value '" + text + "': " + error);
            return value && value->ReadsActor();
        };
        for (const char* text : {"IsPlayer", "Sex(Female)", "Race(NordRace)", "HasKeyword(ActorTypeNPC)", "IsActor(Player)", "Level",
                                 "1 + IsPlayer * 2", "!IsPlayer"}) {
            Check(readsActor(text), std::string(text) + " is read for each actor");
        }
        for (const char* text : {"Time", "WeatherKind(Rain)", "true", "2 * 3", "GlobalVariable(GameHour)"}) {
            Check(!readsActor(text), std::string(text) + " is the same for every actor");
        }
        Registry::Get().RegisterNamed("RbIsPlayer", Compile("IsPlayer"));
        Check(readsActor("Rule(RbIsPlayer)"), "through a named condition");
        Registry::Get().UnregisterNamed("RbIsPlayer");
        Define("rb_scope", json("IsPlayer * 5"));
        Check(!Registry::Get().FindNamedValue("rb_scope")->global, "a named value of IsPlayer is per actor");
        Define("rb_time", json("Time / 24"));
        Check(Registry::Get().FindNamedValue("rb_time")->global, "a named value of the hour is global");
    }

    void SourceTests() {
        EvaluationContext context(nullptr);
        const auto read = [&](const std::string& text) {
            std::string error;
            const auto value = Expression::CompileValueAny(text, &error);
            Check(value != nullptr, "value '" + text + "': " + error);
            return value ? ReadValueAvailable(*value, context) : ValueResult::Fail(ValueStatus::Error, error);
        };
        // orElse with a first part whose mod is missing
        const auto fallback = read(R"(orElse(GlobalVariable("0x800|NotInstalled.esp"), 2))");
        Check(fallback.Ok() && fallback.value == 2, "orElse gives the backup when the mod is missing: " + fallback.reason);
        Check(!read(R"(orElse(GlobalVariable("0x800|NotInstalled.esp"), GlobalVariable("0x801|NotInstalled.esp")))").Ok(), "both missing");
        Check(!read(R"(1 + GlobalVariable("0x800|NotInstalled.esp"))").Ok(), "other math still needs every part");

        // A combined value whose only source is missing, and a push
        Define("rb_combined", json{{"combined", true}, {"pushed", true}});
        Define("rb_source", json{{"expr", "5"}, {"provides", {"rb_combined"}}, {"requiresPlugins", {"NotInstalled.esp"}}});
        Check(!read("$rb_combined").Ok(), "nothing pushed and no source");
        PushedValues::Get().Set(nullptr, "rb_combined", 7);
        const auto pushed = read("$rb_combined");
        Check(pushed.Ok() && pushed.value == 7, "a push makes a combined value readable: " + pushed.reason);

        // The last good value ends with the game it came from; an assumption reads it and does not write it
        Define("rb_grace", json{{"expr", "$rb_feed"}, {"graceSeconds", 60}});
        Define("rb_feed", json{{"pushed", true}});
        PushedValues::Get().Set(nullptr, "rb_feed", 3);
        Check(read("$rb_grace").value == 3, "a value to keep");
        PushedValues::Get().Clear(nullptr, "rb_feed");
        Check(read("$rb_grace").Ok() && read("$rb_grace").value == 3, "it is kept");
        Assumptions nothing;
        context.assumptions = &nothing;
        Check(read("$rb_grace").Ok(), "and read with assumptions too");
        PushedValues::Get().Set(nullptr, "rb_feed", 9);
        Check(read("$rb_grace").value == 9, "an assumed evaluation reads the new one");
        PushedValues::Get().Clear(nullptr, "rb_feed");
        context.assumptions = nullptr;
        Check(read("$rb_grace").value == 3, "but keeps nothing");
        ClearLastGoodValues();
        Check(!read("$rb_grace").Ok(), "a game load forgets it");
    }

    void ListTests() {
        class Switch : public Condition {
        public:
            Switch(const TriState* s, EventDependency d) : state(s), deps(d) {}
            const TriState* state;
            EventDependency deps;
            bool Evaluate(const EvaluationContext&) const override { return *state == TriState::True; }
            TriResult EvaluateTri(const EvaluationContext&) const override { return {*state, "test"}; }
            std::string GetDescription() const override { return "switch"; }
            json ToJson() const override { return {{"type", "Constant"}, {"value", true}}; }
            std::unique_ptr<Condition> Clone() const override { return std::make_unique<Switch>(state, deps); }
            EventDependency GetEventDependencies() const override { return deps; }
        };
        TriState a = TriState::Pending, b = TriState::False, c = TriState::True;
        const auto make = [&] {
            return FirstMatchList({std::make_shared<Switch>(&a, EventDependency::Time), std::make_shared<Switch>(&b, EventDependency::Weather),
                                   std::make_shared<Switch>(&c, EventDependency::Location)});
        };
        EvaluationContext context(nullptr);
        auto late = make();
        Check(late.EvaluateAll(context) == -1, "the first rule waits: no winner yet");
        a = TriState::False;
        Check(late.EvaluateChanged(context, EventDependency::Time) == 2, "its late \"no\" lets the rule below win at once");

        a = TriState::Pending;
        auto touched = make();
        touched.EvaluateAll(context);
        b = TriState::True;
        Check(touched.EvaluateChanged(context, EventDependency::Weather) == -1, "a rule below an undecided one does not win");
        a = TriState::False;
        Check(touched.EvaluateChanged(context, EventDependency::Time) == 1, "until that one is decided");

        // Held below an undecided rule; then the rule between them is seen
        a = TriState::False, b = TriState::False;
        auto held = make();
        Check(held.EvaluateAll(context) == 2, "the last rule wins");
        a = TriState::Pending;
        Check(held.EvaluateAll(context) == 2, "and is held while the first one waits");
        b = TriState::True;
        a = TriState::False;
        Check(held.EvaluateChanged(context, EventDependency::Time) == 1, "the first \"no\" reads the rules between");
        // Two rules that wait, one after the other
        a = TriState::Pending, b = TriState::Pending;
        auto two = make();
        two.EvaluateAll(context);
        a = TriState::False;
        Check(two.EvaluateChanged(context, EventDependency::Time) == -1, "the second one still waits");
        b = TriState::False;
        Check(two.EvaluateChanged(context, EventDependency::Weather) == 2, "then the last one wins");
    }

    void AssumedWeatherTests() {
        const auto holds = [](const char* weather, const char* condition) {
            Assumptions a;
            a.weather = Weather::PresetOf(weather);
            EvaluationContext context(nullptr);
            context.assumptions = &a;
            Check(Compile(condition)->Evaluate(context), std::string("assumed ") + weather + ": " + condition);
        };
        holds("Cloudy", "Weather(Overcast)");  // a weather that is classed cloudy has clouds 75
        holds("Thunderstorm", "WeatherKind(Storm) >= 100");
        holds("SkyrimClear", "Weather(Clear) && WeatherKind(Clear) >= 75");
        holds("SkyrimStormRain", "Weather(Rainy) && WeatherKind(Rain) >= 75 && Weather(Stormy)");
        holds("SkyrimSnow", "Weather(Snowy) && WeatherKind(Snow) >= 50");
        holds("SkyrimFog", "Weather(Cloudy) && Weather(Foggy)");
    }
}

void RunRobustnessTests(CheckFn check) {
    Check = check;
    UndecidedTests();
    LoopTests();
    UnbuiltTests();
    TemperatureTests();
    ScriptValueTests();
    NumberTests();
    FieldTests();
    ValueScopeTests();
    SourceTests();
    ListTests();
    AssumedWeatherTests();
}
