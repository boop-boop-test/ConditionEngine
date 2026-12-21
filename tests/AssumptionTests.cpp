// AssumptionTests.cpp - Out-of-game tests for EvaluationContext::assumptions: what is assumed is used by the getters,
// the conditions and Explain, and what is not assumed is read as usual (here: nothing, there is no game).

#include "ConditionEngine/ConditionEngine.h"
#include "ConditionEngine/Explain.h"
#include "ConditionEngine/Expression.h"

namespace {
    using namespace ConditionEngine;
    using Weather::Kind;

    using CheckFn = void (*)(bool ok, const std::string& what);
    CheckFn Check = nullptr;

    bool Holds(const char* text, const Assumptions* assumptions) {
        std::string error;
        const auto condition = Expression::CompileAny(text, &error);
        Check(condition != nullptr, std::string(text) + " compiles: " + error);
        if (!condition) return false;
        EvaluationContext context(nullptr);
        context.assumptions = assumptions;
        const bool result = condition->Evaluate(context);
        const auto explained = Explain::ExplainCondition(*condition, context);
        Check((explained.value("state", "") == "true") == result, std::string("Explain agrees on ") + text);
        return result;
    }

    void Expect(const char* text, const Assumptions& assumptions, bool expected) {
        Check(Holds(text, &assumptions) == expected, std::string("assumed: ") + text + (expected ? " holds" : " does not hold"));
    }
}

void RunAssumptionTests(CheckFn check) {
    Check = check;

    {
        Assumptions a;
        a.combat = a.sneaking = a.weaponDrawn = a.mounted = a.loveScene = a.sleeping = a.swimming = true;
        for (const char* text : {"Combat", "Sneaking", "WeaponDrawn", "Swimming", "InWater", "Sleeping", "Mounted"}) {
            Expect(text, a, true);
            Check(!Holds(text, nullptr), std::string("nothing assumed: ") + text);
        }
        a.combat = a.sneaking = false;
        Expect("Combat", a, false);
        Expect("!Combat && !Sneaking && WeaponDrawn", a, true);
        a.inWater = false;
        Expect("InWater", a, false);

        Assumptions none;
        Expect("Combat || Sneaking || WeaponDrawn || Swimming", none, false);
    }
    {
        Assumptions a;
        a.hour = 21.5f;
        a.temperature = -10.0f;
        Expect("Time(20, 6)", a, true);
        Expect("Time(8, 20)", a, false);
        EvaluationContext context(nullptr);
        context.assumptions = &a;
        Check(context.GetTemperature() == -10.0f, "assumed temperature");
    }
    {
        Assumptions a;
        a.interior = true;
        Expect("InteriorExterior(true)", a, true);
        Expect("InteriorExterior(false)", a, false);
        a.interior = false;
        Expect("InteriorExterior(false)", a, true);

        a.locationTypes = {"Town", "Inn"};
        Expect("LocationType(Inn) && LocationType(Town)", a, true);
        Expect("LocationType(Dungeon) || LocationType(Wilderness)", a, false);
        Expect("LocationKeyword(LocTypeInn)", a, true);
        Expect("LocationKeyword(LocTypeStore)", a, false);
        a.locationTypes = {"PlayerHome", "Military", "Farm"};
        Expect("LocationKeyword(LocTypePlayerHouse) && LocationKeyword(LocTypeBarracks) && LocationKeyword(LocTypeLumberMill)", a, true);
        a.locationTypes = std::vector<std::string>{};
        Expect("LocationType(Wilderness)", a, true);
        Expect("LocationType(Town)", a, false);
    }
    {
        const struct { const char* weather; const char* holds; const char* fails; } cases[] = {
            {"Clear", "Weather(Clear)", "Weather(Cloudy)"},
            {"Rainy", "Weather(Rainy) && WeatherKind(Rain) >= 50", "Weather(Stormy)"},
            {"Snowy", "Weather(Snowy) && Weather(Precipitation)", "Weather(Blizzard)"},
            {"Thunderstorm", "Weather(Thunderstorm) && Weather(Stormy)", "Weather(Snowy)"},
            {"Blizzard", "Weather(Blizzard) && WeatherKind(Snow) >= 75", "Weather(Rainy)"},
            {"Foggy", "Weather(Foggy) && Weather(Misty)", "Weather(Clear)"},
            {"Misty", "Weather(Misty)", "Weather(Foggy)"},
            {"Windy", "Weather(Windy)", "WeatherKind(Wind) >= 65"},
            {"Ashfall", "Weather(Ashfall)", "Weather(Sandstorm)"},
            {"Sandstorm", "Weather(Sandstorm)", "Weather(Ashfall)"},
            {"Aurora", "Weather(Aurora) && Weather(Clear)", "Weather(Cloudy)"},
            {"Overcast", "Weather(Overcast) && Weather(Cloudy)", "Weather(Clear)"},
            {"SkyrimStormRain", "Weather(\"SkyrimStorm*\")", "Weather(Clear)"},
        };
        for (const auto& c : cases) {
            Assumptions a;
            a.weather = Weather::PresetOf(c.weather);
            Expect(c.holds, a, true);
            Expect(c.fails, a, false);
        }
    }
}
