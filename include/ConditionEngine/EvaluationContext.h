#pragma once

// EvaluationContext.h - Snapshot of game state that conditions evaluate against.
//
// Hosts may derive from this class to carry extra per-evaluation state for
// their own condition types (e.g. a host's pending equipment state); such
// conditions dynamic_cast the context and fall back gracefully when it is a
// plain EvaluationContext.

#include "ConditionEngine/Common.h"
#include "ConditionEngine/Condition.h"
#include "ConditionEngine/Weather/WeatherProfile.h"

namespace ConditionEngine {

    // "What if": circumstances to assume instead of reading them from the game. A field that is not set is read as
    // usual. The conditions that read engine functions, forms, scripts or another plugin keep reading the game.
    // An evaluation with assumptions changes nothing: no Papyrus call is made and no last good value is kept.
    struct Assumptions {
        std::optional<bool> combat;
        std::optional<bool> swimming;  // true also means in water, unless inWater says otherwise
        std::optional<bool> inWater;
        std::optional<bool> sleeping;
        std::optional<bool> sneaking;
        std::optional<bool> weaponDrawn;
        std::optional<bool> mounted;
        std::optional<bool> loveScene;
        std::optional<bool> interior;
        std::optional<float> hour;  // 0-24; the date stays the game's
        std::optional<float> temperature;
        std::optional<Weather::Preset> weather;                  // Weather::PresetOf(name)
        std::optional<std::vector<std::string>> locationTypes;   // LocationType categories; empty = wilderness

        // Whether the assumed place is of this LocationType category. Needs locationTypes.
        bool IsLocationType(std::string_view category) const;
        // The same for a location keyword (LocTypeInn). A keyword without a category is not on an assumed place.
        bool HasLocationKeyword(std::string_view keyword) const;
    };

    class EvaluationContext {
    public:
        explicit EvaluationContext(RE::Actor* actor = nullptr);
        virtual ~EvaluationContext() = default;

        EvaluationContext(const EvaluationContext&) = default;
        EvaluationContext& operator=(const EvaluationContext&) = default;

        // Re-snapshot game state for the current actor. The snapshot is taken lazily and in
        // groups (time, location, weather, temperature, actor state, love scene), each on its
        // first getter call, so a context that only reads the hour never queries the rest.
        void UpdateFromGameState();

        RE::Actor* GetActor() const { return actor; }
        RE::BGSLocation* GetCurrentLocation() const { Snapshot(kLocation); return currentLocation; }
        // nullptr while a weather is assumed: no record stands for it
        RE::TESWeather* GetCurrentWeather() const {
            if (assumptions && assumptions->weather) return nullptr;
            Snapshot(kWeather);
            return currentWeather;
        }
        float GetCurrentTime() const {
            if (assumptions && assumptions->hour) return *assumptions->hour;
            Snapshot(kTime);
            return currentTime;
        }
        int GetCurrentDay() const { Snapshot(kTime); return currentDay; }
        int GetCurrentMonth() const { Snapshot(kTime); return currentMonth; }
        float GetTemperature() const {
            if (assumptions && assumptions->temperature) return *assumptions->temperature;
            Snapshot(kTemperature);
            return temperature;
        }

        // Poll-based actor state getters
        bool IsSwimming() const {
            if (assumptions && assumptions->swimming) return *assumptions->swimming;
            if (assumptions && assumptions->inWater == false) return false;
            Snapshot(kActorState);
            return isSwimming;
        }
        bool IsSleeping() const {
            if (assumptions && assumptions->sleeping) return *assumptions->sleeping;
            Snapshot(kActorState);
            return isSleeping;
        }
        bool IsMounted() const {
            if (assumptions && assumptions->mounted) return *assumptions->mounted;
            Snapshot(kActorState);
            return isMounted;
        }
        bool IsInWater() const {
            if (assumptions && assumptions->inWater) return *assumptions->inWater;
            if (assumptions && assumptions->swimming == true) return true;
            Snapshot(kActorState);
            return isInWater;
        }
        bool IsInLoveScene() const {
            if (assumptions && assumptions->loveScene) return *assumptions->loveScene;
            Snapshot(kLoveScene);
            return isInLoveScene;
        }
        bool IsInCombat() const {
            if (assumptions && assumptions->combat) return *assumptions->combat;
            Snapshot(kActorState);
            return isInCombat;
        }
        // Whether the actor's cell is an interior; nullopt without an actor or cell
        std::optional<bool> IsInInterior() const;

        // Not owned; nullptr = everything is read from the game
        const Assumptions* assumptions = nullptr;

        // Named-condition (Rule reference) memoization and cycle detection
        mutable std::unordered_map<std::string, TriResult> ruleMemo;
        mutable std::unordered_set<std::string> rulesInProgress;

        // Named-value ($name) cycle detection: definitions being read
        mutable std::vector<const void*> valuesInProgress;

        // Opaque pointer forwarded to C-API custom condition callbacks.
        void* userData = nullptr;

    private:
        enum SnapshotGroup : std::uint8_t {
            kTime = 1 << 0,
            kLocation = 1 << 1,
            kWeather = 1 << 2,
            kTemperature = 1 << 3,
            kActorState = 1 << 4,
            kLoveScene = 1 << 5,
        };
        void Snapshot(SnapshotGroup group) const {
            if (!(taken & group)) TakeSnapshot(group);
        }
        void TakeSnapshot(SnapshotGroup group) const;

        RE::Actor* actor = nullptr;
        mutable std::uint8_t taken = 0;  // SnapshotGroup bits already read
        mutable RE::BGSLocation* currentLocation = nullptr;
        mutable RE::TESWeather* currentWeather = nullptr;
        mutable float currentTime = 0.0f;
        mutable int currentDay = 0;
        mutable int currentMonth = 0;
        mutable float temperature = 20.0f;

        mutable bool isSwimming = false;
        mutable bool isSleeping = false;
        mutable bool isMounted = false;
        mutable bool isInWater = false;
        mutable bool isInLoveScene = false;
        mutable bool isInCombat = false;
    };

    // Returns true when the actor is in a sit/sleep state between "sleeping" and "want to wake"
    bool IsActorSleeping(RE::Actor* actor);

} // namespace ConditionEngine
