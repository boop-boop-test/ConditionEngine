#pragma once

// Bridge.h - ConditionEngine and dials in SkyrimNet (SkyrimNet public API v5+, loaded at run time;
// without SkyrimNet every call here is a no-op):
//
//   Decorators   get_dials(actorUUID)         every dial's value for that actor (an object)
//                condition_engine(actorUUID)  {"conditions": {Name: bool}, "values": {name: number}, "ready"}
//                get_dial(actorUUID, "wetness"), ce_condition(actorUUID, "Soaked" or an expression),
//                ce_value(actorUUID, "hunger" or an expression): one answer, {"value", "found", ...} (API 18)
//   Events       dial rules {"skyrimnet": "dialogue"} fire on SkyrimNet events about the actor
//   Memory       dial rules with "tell" register an event ("{name} had a manic spell."), for the people nearby or
//                for the actor only; "tellAs" say / think makes the actor speak or think at once (API 20)
//   Knowledge    conditions with "knowledge" become world knowledge, injected while true
//   Actions      dial rules {"aiAction": "CalmDown", "description": ...} become AI actions; an actions v2 file can
//                change a dial with nativeHandler: ConditionEngine.ChangeDial (API 22)
//
// SkyrimNet calls decorators and action eligibility on its own threads, where game state is not
// safe: they answer from a cache this bridge refreshes on the main thread for the actors SkyrimNet
// has asked about recently, and for the single conditions and values that templates asked for. A first question
// waits (briefly) for the main thread.

#include <nlohmann/json.hpp>

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace ConditionEngine::SkyrimNet {

    void Install();         // main thread, after the dials started (once)
    void OnSessionStart();  // world knowledge is synced again once SkyrimNet's memory is ready
    void Tick();            // main thread, from the dials tick
    bool Available();
    nlohmann::json Status();  // for the editor: version, what is registered, last problems

    // For the editor: ask SkyrimNet which of `knowledge` (condition names) each actor gets, and say which of
    // `actions` ConditionEngine offers each actor. Main thread; SkyrimNet is asked on a worker thread, and `done`
    // runs on the main thread with
    // {"available", "knowledgeRegistered": {Name: bool}, "actionsRegistered": {Name: bool},
    //  "actors": [{"actor": "0x14", "knowledge": {Name: {"skyrimnet": bool, "condition": bool}}, "actions": {Name: bool}}]}
    void Check(std::vector<std::uint32_t> actors, std::vector<std::string> knowledge, std::vector<std::string> actions,
               std::function<void(nlohmann::json)> done);

} // namespace ConditionEngine::SkyrimNet
