#include "Bridge.h"

#include "../ApiInternal.h"
#include "../Dials/CEApi.h"
#include "../Dials/GameHost.h"
#include "../Dials/Service.h"
#include "../Dials/Settings.h"
#include "ConditionEngine/ConditionEngineAPI.h"
#include "Requests.h"

// SkyrimNet's plugin header, as it ships (MIT, CppAPI/LICENSE): function pointers, null when the installed SkyrimNet is older
#include "CppAPI/PublicAPI.h"

#include <condition_variable>
#include <format>
#include <thread>
#include <unordered_set>

namespace ConditionEngine::SkyrimNet {

    namespace {
        using Dials::ActorKey;
        using Dials::kPlayer;
        using Dials::Service;
        using Clock = std::chrono::steady_clock;

        constexpr const char* kDialsDecorator = "get_dials";
        constexpr const char* kConditionsDecorator = "condition_engine";
        constexpr const char* kDialDecorator = "get_dial";            // API 18: decorators with several arguments
        constexpr const char* kConditionDecorator = "ce_condition";
        constexpr const char* kValueDecorator = "ce_value";
        constexpr const char* kSayEvent = "conditionengine_say";      // API 20: event types that act on their originator
        constexpr const char* kThinkEvent = "conditionengine_think";
        constexpr const char* kChangeDialHandler = "ConditionEngine.ChangeDial";  // API 22: actions v2
        constexpr const char* kKnowledgePrefix = "ConditionEngine: ";
        constexpr auto kForgetAfter = std::chrono::seconds(30);  // an actor nobody asked about for this long
        constexpr std::size_t kMaxActors = 16;
        constexpr auto kFirstAnswerWait = std::chrono::milliseconds(300);

        constexpr std::size_t kMaxAnswers = 256;      // single conditions and values kept
        constexpr std::size_t kMaxAnswersPerTick = 64;  // read again per refresh
        constexpr auto kAnswerStale = std::chrono::seconds(5);  // older than this: read it again before the answer

        bool g_available = false;
        bool g_cues = false;  // the say and think event types are registered
        std::vector<std::string> g_decorators;  // registered
        int g_version = 0;
        std::atomic<bool> g_definitionsDirty{true};
        std::atomic<bool> g_knowledgeDirty{true};
        Clock::time_point g_lastRefresh{};
        Clock::time_point g_lastDefinitionsChange{};
        std::vector<std::string> g_problems;

        // ── The cache SkyrimNet's threads read ───────────────────────────────
        struct Entry {
            std::string text = R"({"conditions": {}, "values": {}, "ready": false})";
            std::unordered_map<std::string, bool> eligible;  // AI action name -> offered
            bool ready = false;
            bool queued = false;
            Clock::time_point askedAt{};
            Clock::time_point readAt{};  // zero = never
        };
        std::mutex g_mutex;
        std::condition_variable g_ready;
        std::unordered_map<RE::FormID, Entry> g_cache;

        // One condition or value that a template asked for, for one actor (ce_condition, ce_value)
        struct Answer {
            RE::FormID actor = 0;
            bool isValue = false;
            std::string text;
            bool found = false;
            nlohmann::json value;
            std::string error;
            bool queued = false;
            Clock::time_point askedAt{};
            Clock::time_point readAt{};  // zero = never
        };
        std::unordered_map<std::string, Answer> g_answers;  // g_mutex
        std::unordered_set<std::string> g_reported;         // g_mutex: wrong calls already in the log
        std::unordered_map<std::string, CE_Handle> g_askedConditions;    // expression -> compiled (main thread)
        std::unordered_map<std::string, CE_ValueHandle> g_askedValues;

        // Names worth answering, and compiled values: rebuilt when definitions change (main thread)
        std::vector<std::string> g_conditionNames;
        std::vector<std::pair<std::string, CE_ValueHandle>> g_values;
        std::vector<Service::AiAction> g_actions;
        std::vector<Service::PromptText> g_prompts;  // levels' text for SkyrimNet's character bio

        std::unordered_set<std::string> g_eventTypes;  // callbacks registered
        std::unordered_set<std::string> g_actionNames;  // actions registered

        RE::FormID Fid(RE::Actor* actor) { return actor ? actor->GetFormID() : kPlayer; }

        void Problem(std::string text) {
            SKSE::log::warn("SkyrimNet bridge: {}", text);
            g_problems.push_back(std::move(text));
            if (g_problems.size() > 20) g_problems.erase(g_problems.begin());
        }

        // Any thread. A wrong call in a prompt: one line in the log and in the editor, not one per render
        void ReportOnce(const std::string& text) {
            {
                std::lock_guard lock(g_mutex);
                if (g_reported.size() >= kMaxAnswers || !g_reported.insert(text).second) return;
            }
            if (auto* tasks = SKSE::GetTaskInterface()) tasks->AddTask([text]() { Problem(text); });
        }

        void ReleaseAsked() {
            for (auto& [_, h] : g_askedConditions) ConditionEngine_Release(h);
            for (auto& [_, h] : g_askedValues) ConditionEngine_ReleaseValue(h);
            g_askedConditions.clear();
            g_askedValues.clear();
        }

        // ── Main thread: what condition_engine() answers ─────────────────────
        void RebuildNames() {
            ReleaseAsked();
            for (auto& [_, h] : g_values) ConditionEngine_ReleaseValue(h);
            g_values.clear();
            g_conditionNames.clear();
            const auto catalog = Dials::CE::ReadString([](char* b, std::uint32_t n) {
                return ConditionEngine_GetCatalog(R"({"include": ["values", "conditions"], "offered": false})", b, n);
            });
            try {
                const auto j = nlohmann::json::parse(catalog);
                for (const auto& c : j.value("namedConditions", nlohmann::json::array())) {
                    if (auto id = c.value("id", std::string()); !id.empty()) g_conditionNames.push_back(id);
                }
                for (const auto& v : j.value("namedValues", nlohmann::json::array())) {
                    const auto name = v.value("name", std::string());
                    if (name.empty()) continue;
                    char error[256] = {};
                    if (const auto h = ConditionEngine_CompileValue(name.c_str(), error, sizeof(error))) g_values.emplace_back(name, h);
                }
            } catch (const std::exception& e) {
                Problem(std::string("catalog not readable: ") + e.what());
            }
            g_actions = Service::Get().AiActions();
            g_prompts = Service::Get().PromptTexts();
        }

        void Refresh(RE::FormID fid) {
            auto* actor = Dials::ActorOf(fid);
            nlohmann::json conditions = nlohmann::json::object();
            nlohmann::json values = nlohmann::json::object();
            std::unordered_map<std::string, bool> eligible;
            if (actor) {
                for (const auto& name : g_conditionNames) {
                    const auto r = ConditionEngine_EvaluateNamed(name.c_str(), actor);
                    if (r >= 0) conditions[name] = r == 1;
                }
                for (const auto& [name, handle] : g_values) {
                    CE_ValueSample sample{};
                    sample.structSize = sizeof(sample);
                    if (ConditionEngine_EvaluateValue(handle, actor, &sample, nullptr, 0) == CE_OK &&
                        sample.status == CE_VALUE_OK) {
                        values[name] = std::round(sample.value * 100.0) / 100.0;
                    }
                }
                auto& engine = Service::Get().GetEngine();
                for (const auto& action : g_actions) {
                    bool any = false;
                    for (const auto& [dial, rule] : action.rules) any = any || engine.Eligible(dial, rule, fid);
                    eligible[action.name] = any;
                }
            }
            // The bio hooks: "hook_speech" etc., one line ("- text") per true level, "" when none. Flat keys, because
            // SkyrimNet follows one dot after a decorator: condition_engine(actorUUID).hook_speech
            std::map<std::string, std::string> hooks;
            for (const auto h : Dials::kPromptHooks) hooks[std::string(h)];
            if (actor) {
                const char* name = actor->GetName();
                const std::string who = name && *name ? name : "Someone";
                for (const auto& p : g_prompts) {
                    bool on = false;
                    if (auto it = conditions.find(p.condition); it != conditions.end()) on = it->get<bool>();
                    else on = ConditionEngine_EvaluateNamed(p.condition.c_str(), actor) == 1;
                    if (!on) continue;
                    std::string text = p.text;
                    for (auto pos = text.find("{name}"); pos != std::string::npos; pos = text.find("{name}", pos + who.size())) {
                        text.replace(pos, 6, who);
                    }
                    auto& out = hooks[p.hook];
                    if (!out.empty()) out += "\n";
                    out += "- " + text;
                }
            }
            nlohmann::json answer = {{"conditions", std::move(conditions)}, {"values", std::move(values)}, {"ready", actor != nullptr}};
            for (auto& [hook, text] : hooks) answer["hook_" + hook] = std::move(text);
            {
                std::lock_guard lock(g_mutex);
                auto& e = g_cache[fid];
                e.text = answer.dump();
                e.eligible = std::move(eligible);
                e.ready = true;
                e.queued = false;
                e.readAt = Clock::now();
            }
            g_ready.notify_all();
        }

        // ── One condition or value at a time (ce_condition, ce_value) ─────────
        // Main thread. An expression that does not compile is tried again at the next read: its name may come later.
        void ReadCondition(Answer& a, RE::Actor* actor) {
            const auto answer = [&a](const ApiInternal::Decision& decision) {
                a.found = decision.result.Decided();
                if (a.found) {
                    a.value = decision.result.state == TriState::True;
                    return;
                }
                a.error = decision.result.reason.empty() ? "cannot be read now" : decision.result.reason;
                if (decision.missing && decision.result.state == TriState::Unavailable) {
                    ReportOnce(std::string(kConditionDecorator) + "(\"" + a.text + "\"): " + a.error);
                }
            };
            if (IsName(a.text)) {
                if (const auto decision = ApiInternal::DecideNamed(a.text, actor)) return answer(*decision);
            }
            auto it = g_askedConditions.find(a.text);
            if (it == g_askedConditions.end()) {
                char error[256] = {};
                const auto h = ConditionEngine_Compile(a.text.c_str(), error, sizeof(error));
                if (!h) {
                    a.error = error;
                    ReportOnce(std::string(kConditionDecorator) + "(\"" + a.text + "\"): " + a.error);
                    return;
                }
                it = g_askedConditions.emplace(a.text, h).first;
            }
            if (const auto decision = ApiInternal::Decide(it->second, actor)) answer(*decision);
        }

        void ReadValue(Answer& a, RE::Actor* actor) {
            auto it = g_askedValues.find(a.text);
            char text[256] = {};
            if (it == g_askedValues.end()) {
                const auto h = ConditionEngine_CompileValue(a.text.c_str(), text, sizeof(text));
                if (!h) {
                    a.error = text;
                    ReportOnce(std::string(kValueDecorator) + "(\"" + a.text + "\"): " + a.error);
                    return;
                }
                it = g_askedValues.emplace(a.text, h).first;
            }
            CE_ValueSample sample{};
            sample.structSize = sizeof(sample);
            if (ConditionEngine_EvaluateValue(it->second, actor, &sample, text, sizeof(text)) == CE_OK && sample.status == CE_VALUE_OK) {
                a.found = true;
                a.value = std::round(sample.value * 100.0) / 100.0;
            } else {
                a.error = *text ? text : "not available for this actor";
            }
        }

        void ReadAnswer(const std::string& key) {
            Answer a;
            {
                std::lock_guard lock(g_mutex);
                const auto it = g_answers.find(key);
                if (it == g_answers.end()) return;
                a = it->second;
            }
            a.found = false;
            a.value = nullptr;
            a.error.clear();
            if (g_askedConditions.size() + g_askedValues.size() >= kMaxAnswers) ReleaseAsked();
            if (auto* actor = Dials::ActorOf(a.actor); !actor) a.error = "the actor is not loaded";
            else if (a.isValue) ReadValue(a, actor);
            else ReadCondition(a, actor);
            {
                std::lock_guard lock(g_mutex);
                if (const auto it = g_answers.find(key); it != g_answers.end()) {
                    a.askedAt = it->second.askedAt;
                    a.queued = false;
                    a.readAt = Clock::now();
                    it->second = std::move(a);
                }
            }
            g_ready.notify_all();
        }

        // The answers that templates asked for lately, the oldest reads first
        void RefreshAnswers(Clock::time_point now) {
            std::vector<std::pair<Clock::time_point, std::string>> due;
            {
                std::lock_guard lock(g_mutex);
                for (auto it = g_answers.begin(); it != g_answers.end();) {
                    if (now - it->second.askedAt > kForgetAfter) {
                        it = g_answers.erase(it);
                    } else {
                        due.emplace_back(it->second.readAt, it->first);
                        ++it;
                    }
                }
            }
            std::ranges::sort(due);
            if (due.size() > kMaxAnswersPerTick) due.resize(kMaxAnswersPerTick);
            for (const auto& [_, key] : due) ReadAnswer(key);
        }

        // SkyrimNet's thread. 0: no such actor in the game (a virtual NPC, or not met yet)
        RE::FormID FormIdOf(const Request& request) {
            if (request.IsFormId()) return static_cast<RE::FormID>(request.actor);
            return PublicUUIDToFormID ? PublicUUIDToFormID(request.actor) : 0;
        }

        // SkyrimNet's thread
        std::string AnswerOne(const char* argumentsJson, bool isValue) {
            const auto request = ParseRequest(argumentsJson, isValue ? '$' : '@');
            const nlohmann::json otherwise = isValue ? nlohmann::json(0) : nlohmann::json(false);
            if (!request.Ok()) {
                ReportOnce(std::string(isValue ? kValueDecorator : kConditionDecorator) + " " + request.error);
                return NoAnswer(request, otherwise, request.error).dump();
            }
            const auto fid = FormIdOf(request);
            if (!fid) return NoAnswer(request, otherwise, "the actor is not in the game world").dump();

            const auto key = std::format("{:08X}{}{}", fid, isValue ? '$' : '@', request.what);
            std::unique_lock lock(g_mutex);
            if (g_answers.size() >= kMaxAnswers && !g_answers.contains(key)) g_answers.clear();
            auto& entry = g_answers[key];
            const auto now = Clock::now();
            entry.actor = fid;
            entry.isValue = isValue;
            entry.text = request.what;
            entry.askedAt = now;
            if (now - entry.readAt > kAnswerStale) {
                if (!entry.queued) {
                    entry.queued = true;
                    if (auto* tasks = SKSE::GetTaskInterface()) tasks->AddTask([key]() { ReadAnswer(key); });
                }
                g_ready.wait_for(lock, kFirstAnswerWait, [&] {
                    const auto it = g_answers.find(key);
                    return it == g_answers.end() || it->second.readAt >= now;
                });
            }
            const auto it = g_answers.find(key);
            if (it == g_answers.end() || it->second.readAt == Clock::time_point{}) {
                return NoAnswer(request, otherwise, "not read yet").dump();
            }
            if (!it->second.found) return NoAnswer(request, otherwise, it->second.error).dump();
            return nlohmann::json{{"found", true}, {"value", it->second.value}, {"error", ""}}.dump();
        }

        // SkyrimNet's thread. Dial values are stored, so no read on the main thread is necessary
        std::string AnswerDial(const char* argumentsJson) {
            const auto request = ParseRequest(argumentsJson, '$');
            const auto no = [&](const std::string& error, bool report) {
                if (report) ReportOnce(std::string(kDialDecorator) + " " + error);
                return NoAnswer(request, 0, error).dump();
            };
            if (!request.Ok()) return no(request.error, true);
            auto& engine = Service::Get().GetEngine();
            const auto def = engine.Find(request.what);
            if (!def) return no("no dial '" + request.what + "'", true);
            const auto fid = FormIdOf(request);
            if (!fid && def->scope == Dials::Scope::Actor) return no("the actor is not in the game world", false);
            return DialAnswer(*def, engine.Get(def->id, fid).value_or(def->defaultValue)).dump();
        }

        // Any thread: queue a main-thread refresh (once)
        void Queue(RE::FormID fid) {
            {
                std::lock_guard lock(g_mutex);
                auto& e = g_cache[fid];
                if (e.queued) return;
                e.queued = true;
            }
            if (auto* tasks = SKSE::GetTaskInterface()) tasks->AddTask([fid]() { Refresh(fid); });
        }

        // SkyrimNet's thread
        std::string AnswerConditions(RE::Actor* actor) {
            const auto fid = Fid(actor);
            std::unique_lock lock(g_mutex);
            if (g_cache.size() >= kMaxActors * 4 && !g_cache.contains(fid)) g_cache.clear();
            auto& e = g_cache[fid];
            e.askedAt = Clock::now();
            if (!e.ready) {
                lock.unlock();
                Queue(fid);
                lock.lock();
                g_ready.wait_for(lock, kFirstAnswerWait, [&] { return g_cache[fid].ready; });
            }
            return g_cache[fid].text;
        }

        bool AnswerEligible(const std::string& action, RE::Actor* actor) {
            const auto fid = Fid(actor);
            std::unique_lock lock(g_mutex);
            auto& e = g_cache[fid];
            e.askedAt = Clock::now();
            if (!e.ready) {
                lock.unlock();
                Queue(fid);
                return false;
            }
            auto it = e.eligible.find(action);
            return it != e.eligible.end() && it->second;
        }

        // ── Registration ─────────────────────────────────────────────────────
        void RegisterDecorators() {
            if (!PublicRegisterDecorator) return;
            const bool dials = PublicRegisterDecorator(
                kDialsDecorator,
                "ConditionEngine dials: every dial's value for this actor, as an object. Numbers, toggles as "
                "true / false, choice dials as their option label: {{ get_dials(npc.UUID).wetness }}, "
                "{% if get_dials(npc.UUID).manic %}. Global dials read the same for everyone; player-only dials "
                "read their default for anyone else. Make dials in the ConditionEngine editor (ce ui).",
                [](RE::Actor* actor) -> std::string { return Service::Get().DialsFor(Fid(actor)).dump(); });
            const bool conditions = PublicRegisterDecorator(
                kConditionsDecorator,
                "ConditionEngine: every named condition (true / false) and named value (a number) for this actor: "
                "{% if default(at(condition_engine(npc.UUID).conditions, \"Soaked\"), false) %}, "
                "{{ default(at(condition_engine(npc.UUID).values, \"hunger\"), 0) }}. Read names with at(): SkyrimNet does not "
                "follow a second dot after a decorator. Kept fresh every second or two; "
                "\"ready\" is false until the first read for an actor arrives. Wrap names in default(): a "
                "condition whose mod is missing is left out.",
                [](RE::Actor* actor) -> std::string { return AnswerConditions(actor); });
            const auto done = [](const char* name, bool ok) {
                if (ok) g_decorators.emplace_back(name);
                else Problem(std::string("decorator ") + name + " not registered (name taken?)");
            };
            done(kDialsDecorator, dials);
            done(kConditionsDecorator, conditions);

            if (g_version >= 18 && PublicRegisterDecoratorArgs) {
                done(kDialDecorator, PublicRegisterDecoratorArgs(
                    kDialDecorator,
                    "ConditionEngine: one dial for this actor. {{ get_dial(npc.UUID, \"wetness\").value }}. The value is a number, "
                    "true / false for a toggle, or the option label of a choice dial. Also: .percent (0 to 100 of the range), "
                    ".label, .unit, .min, .max, .found. Third argument: the value when there is no such dial.",
                    [](const char* arguments) -> std::string { return AnswerDial(arguments); }));
                done(kConditionDecorator, PublicRegisterDecoratorArgs(
                    kConditionDecorator,
                    "ConditionEngine: is one condition true for this actor? A name, {% if ce_condition(npc.UUID, "
                    "\"Soaked\").value %}, or an expression, {% if ce_condition(npc.UUID, \"$hunger > 60 && Combat\").value %}. "
                    "Always read .value. Third argument: the value when there is no such condition (false). "
                    "In an eligibility rule: resultPath: value.",
                    [](const char* arguments) -> std::string { return AnswerOne(arguments, false); }));
                done(kValueDecorator, PublicRegisterDecoratorArgs(
                    kValueDecorator,
                    "ConditionEngine: one number for this actor. A name, {{ ce_value(npc.UUID, \"hunger\").value }}, or an "
                    "expression, {{ ce_value(npc.UUID, \"ActorValue(Health, usePercentage=true)\").value }}. Always read .value. "
                    "Third argument: the value when it is not available (0).",
                    [](const char* arguments) -> std::string { return AnswerOne(arguments, true); }));
            }
            std::string names;
            for (const auto& name : g_decorators) names += (names.empty() ? "" : ", ") + name;
            SKSE::log::info("SkyrimNet bridge: decorators {}", names);
        }

        // Event types that make their originator speak or think at once. Not stored, and in that one prompt only;
        // the bundle's 0790_conditionengine_cue.prompt prints the cue for a spoken line.
        void RegisterCues() {
            if (g_version < 20 || !PublicRegisterEventSchema) return;
            constexpr const char* fields =
                R"([{"name": "data", "type": 0, "required": true, "description": "The cue, from a dial rule"}])";
            constexpr const char* formats =
                R"({"recent_events": "{{data}}", "raw": "{{data}}", "compact": "{{data}}", "verbose": "{{data}}"})";
            g_cues = PublicRegisterEventSchema(kSayEvent, "ConditionEngine: say", "A dial rule makes an NPC say something now",
                                               fields, formats, R"({"ephemeral": true, "shortLived": false, "directed": "speak"})") &&
                     PublicRegisterEventSchema(kThinkEvent, "ConditionEngine: think", "A dial rule makes someone think something now",
                                               fields, formats, R"({"ephemeral": true, "shortLived": false, "directed": "think"})");
            if (!g_cues) Problem("the say and think events are not registered");
        }

        // An actions v2 file can change a dial: nativeHandler: ConditionEngine.ChangeDial. SkyrimNet runs it on the main thread.
        bool ChangeDial(std::uint64_t entity, const char* paramsJson) {
            const auto change = ParseDialChange(paramsJson);
            const auto fail = [](const std::string& why) {
                ReportOnce(std::string(kChangeDialHandler) + ": " + why);
                return false;
            };
            if (!change.Ok()) return fail(change.error);
            auto& service = Service::Get();
            auto& engine = service.GetEngine();
            const auto def = engine.Find(change.dial);
            if (!def) return fail("no dial '" + change.dial + "'");
            Request who;
            who.actor = change.actor ? change.actor : entity;
            const auto fid = FormIdOf(who);
            if (!fid && def->scope == Dials::Scope::Actor) return false;  // a virtual NPC has no actor dials
            std::optional<double> amount;
            if (!change.amount.is_null()) {
                amount = ToDialValue(*def, change.amount);
                if (!amount) return fail("dial '" + def->id + "' cannot use " + change.amount.dump());
            }
            const std::string cause = "a SkyrimNet action";
            bool ok = false;
            switch (change.action) {
                case Dials::ActionKind::Set: ok = engine.Set(def->id, fid, *amount, cause); break;
                case Dials::ActionKind::Add: ok = engine.Add(def->id, fid, *amount, cause); break;
                case Dials::ActionKind::Toggle: ok = engine.Toggle(def->id, fid, cause); break;
                case Dials::ActionKind::Cycle: ok = engine.Cycle(def->id, fid, static_cast<int>(std::lround(*amount)), cause); break;
                default: ok = engine.Reset(def->id, fid, cause); break;
            }
            service.Publish();
            return ok;
        }

        void RegisterHandlers() {
            if (g_version < 22 || !PublicRegisterNativeActionHandler) return;
            if (PublicRegisterNativeActionHandler(kChangeDialHandler, {}, ChangeDial)) {
                SKSE::log::info("SkyrimNet bridge: action handler {}", kChangeDialHandler);
            } else {
                Problem(std::string(kChangeDialHandler) + " not registered");
            }
        }

        void RegisterEventCallbacks() {
            if (!PublicRegisterEventCallback) return;
            for (const auto& type : Service::Get().SkyrimNetEventTypes()) {
                if (g_eventTypes.contains(type)) continue;
                const auto id = PublicRegisterEventCallback(type.c_str(), [type](const char* raw) {
                    // SkyrimNet's ThreadPool: copy what we need, run the rules on the main thread
                    Dials::EventInfo info;
                    try {
                        const auto j = nlohmann::json::parse(raw ? raw : "{}");
                        info.actor = j.value("originatingActorFormId", 0u);
                        info.other = j.value("targetActorFormId", 0u);
                        if (auto data = j.find("data"); data != j.end()) info.text = EventText(*data);
                    } catch (...) {
                        return;
                    }
                    if (auto* tasks = SKSE::GetTaskInterface()) {
                        tasks->AddTask([type, info]() {
                            auto& s = Service::Get();
                            if (!s.InSession()) return;
                            s.GetEngine().OnModEvent("SkyrimNet:" + type, info);
                            s.Publish();
                        });
                    }
                });
                if (id) {
                    g_eventTypes.insert(type);
                    SKSE::log::info("SkyrimNet bridge: listening for '{}' events", type);
                } else {
                    Problem("could not listen for SkyrimNet '" + type + "' events");
                }
            }
        }

        void RegisterActions(bool late) {
            if (!PublicRegisterCPPAction) return;
            for (const auto& action : Service::Get().AiActions()) {
                if (g_actionNames.contains(Dials::Lower(action.name))) continue;
                const auto name = action.name;
                const bool ok = PublicRegisterCPPAction(
                    name, action.description, [name](RE::Actor* actor) { return AnswerEligible(name, actor); },
                    [name](RE::Actor* actor, std::string) {
                        if (!actor) return false;
                        Dials::EventInfo info;
                        info.actor = actor->GetFormID();
                        const std::string event = "SkyrimNetAction:" + name;
                        if (auto* tasks = SKSE::GetTaskInterface()) {
                            tasks->AddTask([event, info]() {
                                auto& s = Service::Get();
                                s.GetEngine().OnModEvent(event, info);
                                s.Publish();
                            });
                        }
                        return true;
                    },
                    // No tags: SkyrimNet treats each tag as an eligibility gate, and a tag without an
                    // eligibility function never passes, so a tagged action is never offered
                    "", "Social", 50, "{}", "", "", "");
                if (ok) {
                    g_actionNames.insert(Dials::Lower(name));
                    SKSE::log::info("SkyrimNet bridge: AI action '{}'{}", name,
                                    late ? " (added after start-up)" : "");
                } else {
                    Problem("AI action '" + name + "' not registered (name taken?)");
                }
            }
        }

        // World knowledge: ours carry a display name with our prefix; every sync replaces them all
        void SyncKnowledge() {
            if (!PublicAddWorldKnowledge || !PublicGetWorldKnowledge || !PublicRemoveWorldKnowledge) return;
            if (PublicIsMemorySystemReady && !PublicIsMemorySystemReady()) return;  // try again next tick
            if (PublicGetTimelineState && PublicGetTimelineState() == 1) return;  // SkyrimNet may still delete entries after the load
            g_knowledgeDirty.store(false);
            std::size_t removed = 0, added = 0;
            try {
                const auto existing = nlohmann::json::parse(PublicGetWorldKnowledge(1000));
                for (const auto& k : existing) {
                    if (!k.is_object() || !k.value("display_name", std::string()).starts_with(kKnowledgePrefix)) continue;
                    if (PublicRemoveWorldKnowledge(k.value("id", 0))) ++removed;
                }
            } catch (const std::exception& e) {
                Problem(std::string("world knowledge not readable: ") + e.what());
            }
            for (const auto& k : Service::Get().KnowledgeEntries()) {
                const auto condition = std::format("default(at(condition_engine(actorUUID).conditions, \"{}\"), false)", k.condition);
                const auto display = kKnowledgePrefix + k.condition;
                if (PublicAddWorldKnowledge(k.text.c_str(), condition.c_str(), true, 0.7f, display.c_str()) > 0) ++added;
                else Problem("world knowledge for @" + k.condition + " not added");
            }
            if (removed || added) SKSE::log::info("SkyrimNet bridge: world knowledge synced ({} replaced, {} now)", removed, added);
        }

        std::string Fill(std::string text, const Dials::Note& note) {
            auto replace = [&](std::string_view key, const std::string& with) {
                for (auto pos = text.find(key); pos != std::string::npos; pos = text.find(key, pos + with.size())) {
                    text.replace(pos, key.size(), with);
                }
            };
            auto* actor = Dials::ActorOf(note.actor);
            const char* name = actor ? actor->GetName() : nullptr;
            replace("{name}", name && *name ? name : "Someone");
            replace("{value}", std::format("{:g}", note.value));
            replace("{label}", note.label);
            return text;
        }

        void Tell(std::vector<Dials::Note>&& notes) {
            if (!PublicRegisterEvent) return;
            for (const auto& note : notes) {
                const bool cue = note.as == Dials::TellAs::Say || note.as == Dials::TellAs::Think;
                if (cue && !g_cues) {
                    ReportOnce("dial '" + note.id + "': \"tellAs\": \"" + std::string(Dials::TellAsName(note.as)) +
                               "\" needs SkyrimNet API 20 (installed: " + std::to_string(g_version) + ")");
                    continue;
                }
                if (note.as == Dials::TellAs::Say && note.actor == kPlayer) {
                    ReportOnce("dial '" + note.id + "': \"tellAs\": \"say\" needs an NPC, not the player");
                    continue;
                }
                auto* actor = Dials::ActorOf(note.actor);
                if (!actor || !actor->Is3DLoaded()) continue;  // SkyrimNet only takes loaded actors
                const auto text = Fill(note.text, note);
                const std::uint32_t self = actor->GetFormID();
                const bool isPrivate = cue || note.self;
                const char* type = note.as == Dials::TellAs::Say     ? kSayEvent
                                   : note.as == Dials::TellAs::Think ? kThinkEvent
                                   : note.as == Dials::TellAs::Narration ? "direct_narration"
                                                                         : "persistent_generic";
                const auto id = PublicRegisterEvent(type, text.c_str(), self, 0, isPrivate ? &self : nullptr, isPrivate ? 1 : 0);
                if (!id && !cue) {  // a cue is never stored, so it has no id
                    Problem("SkyrimNet did not take the event '" + text + "'");
                }
            }
        }
    }

    // ── Public ───────────────────────────────────────────────────────────────

    void Install() {
        static bool installed = false;
        if (installed) return;
        installed = true;
        if (!Dials::GetSettings().skyrimNet) {
            SKSE::log::info("SkyrimNet bridge: off ([SkyrimNet] bEnable)");
            return;
        }
        if (!FindFunctions()) {
            SKSE::log::info("SkyrimNet bridge: SkyrimNet not installed");
            return;
        }
        g_version = PublicGetVersion ? PublicGetVersion() : 0;
        if (g_version < 5) {
            Problem(std::format("SkyrimNet API {} is older than 5 (no decorators)", g_version));
            return;
        }
        g_available = true;
        auto& service = Service::Get();
        service.onNotes = [](std::vector<Dials::Note>&& notes) { Tell(std::move(notes)); };
        service.onDefinitionsChanged = [] {
            g_definitionsDirty.store(true);
            g_knowledgeDirty.store(true);
        };
        RebuildNames();
        RegisterDecorators();
        RegisterCues();
        RegisterHandlers();
        RegisterEventCallbacks();
        RegisterActions(false);
        g_definitionsDirty.store(false);
        SKSE::log::info("SkyrimNet bridge: SkyrimNet API {}", g_version);
    }

    void OnSessionStart() {
        if (!g_available) return;
        {
            std::lock_guard lock(g_mutex);
            g_cache.clear();  // last session's actors
            g_answers.clear();
        }
        g_knowledgeDirty.store(true);
    }

    void Tick() {
        if (!g_available) return;
        const auto now = Clock::now();
        if (g_definitionsDirty.exchange(false)) {
            g_lastDefinitionsChange = now;
            RebuildNames();
            RegisterEventCallbacks();
            RegisterActions(true);
        }
        // Knowledge waits for edits to settle, and for SkyrimNet's memory after a load
        if (g_knowledgeDirty.load() && now - g_lastDefinitionsChange > std::chrono::seconds(2)) SyncKnowledge();

        const auto every = std::chrono::duration_cast<Clock::duration>(
            std::chrono::duration<double>(Dials::GetSettings().skyrimNetRefresh));
        if (now - g_lastRefresh < every) return;
        g_lastRefresh = now;
        std::vector<std::pair<Clock::time_point, RE::FormID>> asked;
        {
            std::lock_guard lock(g_mutex);
            for (auto it = g_cache.begin(); it != g_cache.end();) {
                if (now - it->second.askedAt > kForgetAfter) {
                    it = g_cache.erase(it);
                } else {
                    asked.emplace_back(it->second.readAt, it->first);
                    ++it;
                }
            }
        }
        std::ranges::sort(asked);  // the oldest answers first, so with many actors each one has its turn
        if (asked.size() > kMaxActors) asked.resize(kMaxActors);
        for (const auto& [_, fid] : asked) Refresh(fid);
        RefreshAnswers(now);
    }

    bool Available() { return g_available; }

    nlohmann::json Status() {
        nlohmann::json actions = nlohmann::json::array();
        for (const auto& a : g_actionNames) actions.push_back(a);
        nlohmann::json events = nlohmann::json::array();
        for (const auto& e : g_eventTypes) events.push_back(e);
        std::size_t cached = 0;
        {
            std::lock_guard lock(g_mutex);
            cached = g_cache.size();
        }
        return {{"available", g_available},
                {"version", g_version},
                {"decorators", g_decorators},
                {"cues", g_cues},
                {"actions", std::move(actions)},
                {"events", std::move(events)},
                {"knowledge", Service::Get().KnowledgeEntries().size()},
                {"promptTexts", Service::Get().PromptTexts().size()},
                {"actorsCached", cached},
                {"problems", g_problems}};
    }

    void Check(std::vector<std::uint32_t> actors, std::vector<std::string> knowledge, std::vector<std::string> actions,
               std::function<void(nlohmann::json)> done) {
        nlohmann::json out = {{"available", g_available}, {"version", g_version}};
        if (!g_available) {
            done(std::move(out));
            return;
        }
        // Main thread: what ConditionEngine says (the conditions, and the answer to SkyrimNet's action question)
        auto& engine = Service::Get().GetEngine();
        nlohmann::json rows = nlohmann::json::array();
        for (const auto fid : actors) {
            auto* actor = Dials::ActorOf(fid);
            nlohmann::json row = {{"actor", std::format("0x{:08X}", fid)}, {"loaded", actor && actor->Is3DLoaded()}};
            nlohmann::json k = nlohmann::json::object();
            for (const auto& name : knowledge) {
                const auto r = actor ? ConditionEngine_EvaluateNamed(name.c_str(), actor) : -1;
                k[name] = {{"condition", r == 1}, {"skyrimnet", false}};
            }
            row["knowledge"] = std::move(k);
            nlohmann::json a = nlohmann::json::object();
            for (const auto& name : actions) {
                bool any = false;
                for (const auto& action : g_actions) {
                    if (Dials::Lower(action.name) != Dials::Lower(name)) continue;
                    for (const auto& [dial, rule] : action.rules) any = any || engine.Eligible(dial, rule, fid);
                }
                a[name] = any;
            }
            row["actions"] = std::move(a);
            rows.push_back(std::move(row));
        }
        nlohmann::json registered = nlohmann::json::object();
        for (const auto& name : actions) registered[name] = g_actionNames.contains(Dials::Lower(name));
        out["actionsRegistered"] = std::move(registered);

        // A worker thread asks SkyrimNet: its knowledge lookup runs our decorator, which may wait for this thread
        std::thread([out = std::move(out), rows = std::move(rows), actors, knowledge, done = std::move(done)]() mutable {
            nlohmann::json registered = nlohmann::json::object();
            for (const auto& name : knowledge) registered[name] = false;
            try {
                if (PublicGetWorldKnowledge) {
                    for (const auto& k : nlohmann::json::parse(PublicGetWorldKnowledge(1000))) {
                        const auto display = k.value("display_name", std::string());
                        for (const auto& name : knowledge) {
                            if (display == kKnowledgePrefix + name) registered[name] = true;
                        }
                    }
                }
                for (std::size_t i = 0; i < actors.size() && i < rows.size(); ++i) {
                    if (!PublicGetWorldKnowledgeForActor) break;
                    const auto list = nlohmann::json::parse(PublicGetWorldKnowledgeForActor(actors[i], 100, ""));
                    for (const auto& k : list) {
                        const auto display = k.value("display_name", std::string());
                        for (const auto& name : knowledge) {
                            if (display == kKnowledgePrefix + name) rows[i]["knowledge"][name]["skyrimnet"] = true;
                        }
                    }
                }
            } catch (const std::exception& e) {
                out["error"] = e.what();
            }
            out["knowledgeRegistered"] = std::move(registered);
            out["actors"] = std::move(rows);
            if (auto* tasks = SKSE::GetTaskInterface()) {
                tasks->AddTask([out = std::move(out), done = std::move(done)]() mutable { done(std::move(out)); });
            }
        }).detach();
    }

} // namespace ConditionEngine::SkyrimNet
