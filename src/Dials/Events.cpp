#include "Events.h"
#include "Service.h"

#include <atomic>
#include <chrono>
#include <charconv>
#include <mutex>
#include <vector>

// Declared but not defined by CommonLib
namespace RE {
    struct TESSleepStartEvent {
        float startTime;
        float endTime;
    };
}

namespace ConditionEngine::Dials::Events {

    namespace {
        std::atomic<RE::FormID> g_crosshair{0};
        std::atomic<double> g_sleepStartHours{-1.0};

        ActorKey Key(const RE::TESObjectREFR* ref) { return KeyOf(ref); }

        double GameHours() {
            auto* calendar = RE::Calendar::GetSingleton();
            return calendar ? static_cast<double>(calendar->GetCurrentGameTime()) * 24.0 : 0.0;
        }

        // Events can arrive mid-update or off the main thread: rules run on the next task
        void Post(GameEvent event, EventInfo info) {
            auto& service = Service::Get();
            if (!service.InSession() || !service.Uses(event)) return;
            info.crosshair = g_crosshair.load();
            if (auto* tasks = SKSE::GetTaskInterface()) {
                tasks->AddTask([event, info = std::move(info)]() {
                    auto& s = Service::Get();
                    if (!s.InSession()) return;
                    s.GetEngine().OnGameEvent(event, info);
                    s.Publish();
                });
            }
        }

        // ── Vampire feeding ─────────────────────────────────────────────────
        // A feed reaches us twice at most: the Papyrus event OnVampireFeed (vanilla feeding sends it to the
        // player; Vampire Feed Proxy's SendFeedEvent sends it to any feeder) and, for NPCs fed through the proxy,
        // its NpcVampireFeed mod event. The same feeder and target within a few seconds is one feed.
        constexpr auto kSameFeed = std::chrono::seconds(5);
        struct RecentFeed {
            ActorKey feeder = 0;
            ActorKey target = 0;
            std::chrono::steady_clock::time_point at;
        };
        std::mutex g_feedMutex;
        std::vector<RecentFeed> g_recentFeeds;

        void ReportFeed(ActorKey feeder, ActorKey target, double lethal) {
            if (!feeder) return;
            const auto now = std::chrono::steady_clock::now();
            {
                std::lock_guard lock(g_feedMutex);
                std::erase_if(g_recentFeeds, [&](const RecentFeed& f) { return now - f.at > kSameFeed; });
                for (const auto& f : g_recentFeeds) {
                    if (f.feeder == feeder && (f.target == target || !f.target || !target)) return;
                }
                g_recentFeeds.push_back({feeder, target, now});
            }
            EventInfo info;
            info.actor = feeder;
            info.other = target;
            info.number = lethal;
            Post(GameEvent::VampireFeed, info);
        }

        // NpcVampireFeed's strArg: the target's form ID as Papyrus prints an int (decimal, may be negative for
        // created references), or hex
        ActorKey ParseFormId(std::string_view text) {
            while (!text.empty() && text.front() == ' ') text.remove_prefix(1);
            int base = 10;
            if (text.starts_with("0x") || text.starts_with("0X")) {
                text.remove_prefix(2);
                base = 16;
            }
            long long value = 0;
            const auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), value, base);
            if (ec != std::errc{} || end == text.data()) return 0;
            const auto id = static_cast<RE::FormID>(static_cast<std::uint32_t>(value));
            return KeyOf(RE::TESForm::LookupByID(id));
        }

        // IVirtualMachine::SendEvent, slot 0x24 (0x26 on VR, which has two more slots before it). The Papyrus VM
        // implementation and its vtable are unchanged on 1.7 (CommonLibVR-ng-mit docs/1.7-changes.md).
        using SendEventFn = void (*)(RE::BSScript::IVirtualMachine*, RE::VMHandle, const RE::BSFixedString&,
                                     RE::BSScript::IFunctionArguments*);
        SendEventFn g_sendEvent = nullptr;
        const char* g_onVampireFeed = nullptr;  // the interned "OnVampireFeed": names compare by pointer

        void OnSendEvent(RE::BSScript::IVirtualMachine* vm, RE::VMHandle handle, const RE::BSFixedString& name,
                         RE::BSScript::IFunctionArguments* args) {
            if (name.data() == g_onVampireFeed && g_onVampireFeed && Service::Get().InSession() &&
                Service::Get().Uses(GameEvent::VampireFeed)) {
                // Sent to the actor, then to each of its aliases and active effects: only the actor's own counts
                auto* policy = vm ? vm->GetObjectHandlePolicy() : nullptr;
                constexpr auto kCharacter = RE::FormType::ActorCharacter;
                if (policy && policy->HandleIsType(kCharacter, handle)) {
                    const ActorKey feeder = KeyOf(policy->GetObjectForHandle(kCharacter, handle));
                    ActorKey target = 0;
                    if (args) {
                        RE::BSScrapArray<RE::BSScript::Variable> values;
                        if ((*args)(values) && !values.empty()) {
                            target = KeyOf(RE::BSScript::UnpackValue<RE::Actor*>(&values[0]));
                        }
                    }
                    ReportFeed(feeder, target, 0.0);
                }
            }
            g_sendEvent(vm, handle, name, args);
        }

        class Sink final : public RE::BSTEventSink<RE::TESHitEvent>,
                           public RE::BSTEventSink<RE::TESCombatEvent>,
                           public RE::BSTEventSink<RE::TESDeathEvent>,
                           public RE::BSTEventSink<RE::TESEquipEvent>,
                           public RE::BSTEventSink<RE::TESSpellCastEvent>,
                           public RE::BSTEventSink<RE::TESMagicEffectApplyEvent>,
                           public RE::BSTEventSink<RE::TESActivateEvent>,
                           public RE::BSTEventSink<RE::TESContainerChangedEvent>,
                           public RE::BSTEventSink<RE::TESActorLocationChangeEvent>,
                           public RE::BSTEventSink<RE::TESSleepStartEvent>,
                           public RE::BSTEventSink<RE::TESSleepStopEvent>,
                           public RE::BSTEventSink<RE::MenuOpenCloseEvent>,
                           public RE::BSTEventSink<RE::BSAnimationGraphEvent>,
                           public RE::BSTEventSink<RE::SkillIncrease::Event>,
                           public RE::BSTEventSink<SKSE::ModCallbackEvent>,
                           public RE::BSTEventSink<SKSE::CrosshairRefEvent>,
                           public RE::BSTEventSink<RE::InputEvent*> {
        public:
            using Control = RE::BSEventNotifyControl;

            static Sink* Get() {
                static Sink sink;
                return &sink;
            }

            Control ProcessEvent(const RE::TESHitEvent* e, RE::BSTEventSource<RE::TESHitEvent>*) override {
                if (e && e->target) {
                    EventInfo info;
                    info.actor = Key(e->target.get());
                    info.other = Key(e->cause.get());
                    info.form = e->source;
                    if (info.actor) Post(GameEvent::Hit, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESCombatEvent* e, RE::BSTEventSource<RE::TESCombatEvent>*) override {
                if (e && e->actor) {
                    EventInfo info;
                    info.actor = Key(e->actor.get());
                    info.other = Key(e->targetActor.get());
                    const auto state = e->newState.get();
                    if (info.actor && state == RE::ACTOR_COMBAT_STATE::kCombat) Post(GameEvent::CombatStart, info);
                    if (info.actor && state == RE::ACTOR_COMBAT_STATE::kNone) Post(GameEvent::CombatEnd, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESDeathEvent* e, RE::BSTEventSource<RE::TESDeathEvent>*) override {
                if (e && e->dead && e->actorDying) {
                    EventInfo death;
                    death.actor = Key(e->actorDying.get());
                    death.other = Key(e->actorKiller.get());
                    if (death.actor) Post(GameEvent::Death, death);
                    if (death.other) {
                        EventInfo kill;
                        kill.actor = death.other;
                        kill.other = death.actor;
                        Post(GameEvent::Kill, kill);
                    }
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESEquipEvent* e, RE::BSTEventSource<RE::TESEquipEvent>*) override {
                if (e && e->actor) {
                    EventInfo info;
                    info.actor = Key(e->actor.get());
                    info.form = e->baseObject;
                    if (info.actor) Post(e->equipped ? GameEvent::Equip : GameEvent::Unequip, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESSpellCastEvent* e, RE::BSTEventSource<RE::TESSpellCastEvent>*) override {
                if (e && e->object) {
                    EventInfo info;
                    info.actor = Key(e->object.get());
                    info.form = e->spell;
                    if (info.actor) Post(GameEvent::SpellCast, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESMagicEffectApplyEvent* e,
                                 RE::BSTEventSource<RE::TESMagicEffectApplyEvent>*) override {
                if (e && e->target) {
                    EventInfo info;
                    info.actor = Key(e->target.get());
                    info.other = Key(e->caster.get());
                    info.form = e->magicEffect;
                    if (info.actor) Post(GameEvent::MagicEffect, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESActivateEvent* e, RE::BSTEventSource<RE::TESActivateEvent>*) override {
                if (e && e->actionRef && e->objectActivated) {
                    EventInfo info;
                    info.actor = Key(e->actionRef.get());
                    const auto* base = e->objectActivated->GetBaseObject();
                    info.form = base ? base->GetFormID() : e->objectActivated->GetFormID();
                    info.other = Key(e->objectActivated.get());
                    if (info.actor) Post(GameEvent::Activate, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESContainerChangedEvent* e,
                                 RE::BSTEventSource<RE::TESContainerChangedEvent>*) override {
                auto& service = Service::Get();
                if (!e || (!service.Uses(GameEvent::ItemAdded) && !service.Uses(GameEvent::ItemRemoved))) {
                    return Control::kContinue;
                }
                const auto actorAt = [](RE::FormID id) -> ActorKey {
                    auto* form = id ? RE::TESForm::LookupByID(id) : nullptr;
                    return KeyOf(form);
                };
                const ActorKey to = actorAt(e->newContainer);
                const ActorKey from = actorAt(e->oldContainer);
                const double count = std::abs(e->itemCount);
                if (to) Post(GameEvent::ItemAdded, {to, from, e->baseObj, {}, count, 0});
                if (from) Post(GameEvent::ItemRemoved, {from, to, e->baseObj, {}, count, 0});
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESActorLocationChangeEvent* e,
                                 RE::BSTEventSource<RE::TESActorLocationChangeEvent>*) override {
                if (e && e->actor) {
                    EventInfo info;
                    info.actor = Key(e->actor.get());
                    info.form = e->newLoc ? e->newLoc->GetFormID() : 0;
                    if (info.actor) Post(GameEvent::LocationChange, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESSleepStartEvent*, RE::BSTEventSource<RE::TESSleepStartEvent>*) override {
                g_sleepStartHours.store(GameHours());
                EventInfo info;
                info.actor = kPlayer;
                Post(GameEvent::SleepStart, info);
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::TESSleepStopEvent*, RE::BSTEventSource<RE::TESSleepStopEvent>*) override {
                EventInfo info;
                info.actor = kPlayer;
                const double start = g_sleepStartHours.exchange(-1.0);
                info.number = start >= 0 ? std::max(0.0, GameHours() - start) : 0.0;
                Post(GameEvent::SleepStop, info);
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::MenuOpenCloseEvent* e, RE::BSTEventSource<RE::MenuOpenCloseEvent>*) override {
                if (e) {
                    EventInfo info;
                    info.actor = kPlayer;
                    info.text = e->menuName.c_str();
                    if (e->opening) Service::Get().NoteSeen(true, info.text);
                    Post(e->opening ? GameEvent::MenuOpen : GameEvent::MenuClose, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::BSAnimationGraphEvent* e,
                                 RE::BSTEventSource<RE::BSAnimationGraphEvent>*) override {
                if (e && Service::Get().Uses(GameEvent::Animation)) {
                    EventInfo info;
                    info.actor = kPlayer;
                    info.text = e->tag.c_str();
                    Post(GameEvent::Animation, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const RE::SkillIncrease::Event* e,
                                 RE::BSTEventSource<RE::SkillIncrease::Event>*) override {
                if (e) {
                    EventInfo info;
                    info.actor = kPlayer;
                    info.text = std::string(RE::ActorValueToString(e->actorValue));
                    Post(GameEvent::SkillUp, info);
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const SKSE::ModCallbackEvent* e, RE::BSTEventSource<SKSE::ModCallbackEvent>*) override {
                auto& service = Service::Get();
                if (e) service.NoteSeen(false, e->eventName.c_str());
                if (!e || !service.InSession()) return Control::kContinue;
                EventInfo info;
                info.actor = KeyOf(e->sender);
                info.text = e->strArg.c_str();
                info.number = e->numArg;
                info.crosshair = g_crosshair.load();
                info.fromDial = Service::SendingDial();  // a dial's own "send": that dial does not hear it
                std::string name = e->eventName.c_str();
                if (IEquals(name, "NpcVampireFeed") && service.Uses(GameEvent::VampireFeed)) {
                    ReportFeed(info.actor, ParseFormId(info.text), info.number);
                }
                if (auto* tasks = SKSE::GetTaskInterface()) {
                    tasks->AddTask([name = std::move(name), info = std::move(info)]() {
                        auto& s = Service::Get();
                        if (!s.InSession()) return;
                        s.GetEngine().OnModEvent(name, info);
                        s.Publish();
                    });
                }
                return Control::kContinue;
            }

            Control ProcessEvent(const SKSE::CrosshairRefEvent* e, RE::BSTEventSource<SKSE::CrosshairRefEvent>*) override {
                g_crosshair.store(e && e->crosshairRef ? KeyOf(e->crosshairRef.get()) : 0);
                return Control::kContinue;
            }

            Control ProcessEvent(RE::InputEvent* const* events, RE::BSTEventSource<RE::InputEvent*>*) override {
                if (!events || !Service::Get().InSession()) return Control::kContinue;
                auto* ui = RE::UI::GetSingleton();
                if (ui && (ui->GameIsPaused() || ui->IsMenuOpen(RE::Console::MENU_NAME))) return Control::kContinue;
                for (auto* e = *events; e; e = e->next) {
                    if (e->GetEventType() != RE::INPUT_EVENT_TYPE::kButton) continue;
                    const auto* button = e->AsButtonEvent();
                    if (!button || button->GetDevice() != RE::INPUT_DEVICE::kKeyboard || !button->IsDown()) continue;
                    const auto code = button->GetIDCode();
                    if (!Service::Get().UsesKey(code)) continue;
                    // Input arrives on the main thread, between frames: run now
                    auto& s = Service::Get();
                    s.GetEngine().OnKey(code, g_crosshair.load());
                    s.Publish();
                }
                return Control::kContinue;
            }
        };
    }

    void Install() {
        auto* sink = Sink::Get();
        if (auto* holder = RE::ScriptEventSourceHolder::GetSingleton()) {
            holder->AddEventSink<RE::TESHitEvent>(sink);
            holder->AddEventSink<RE::TESCombatEvent>(sink);
            holder->AddEventSink<RE::TESDeathEvent>(sink);
            holder->AddEventSink<RE::TESEquipEvent>(sink);
            holder->AddEventSink<RE::TESSpellCastEvent>(sink);
            holder->AddEventSink<RE::TESMagicEffectApplyEvent>(sink);
            holder->AddEventSink<RE::TESActivateEvent>(sink);
            holder->AddEventSink<RE::TESContainerChangedEvent>(sink);
            holder->AddEventSink<RE::TESActorLocationChangeEvent>(sink);
            holder->AddEventSink<RE::TESSleepStartEvent>(sink);
            holder->AddEventSink<RE::TESSleepStopEvent>(sink);
        }
        if (auto* ui = RE::UI::GetSingleton()) ui->AddEventSink<RE::MenuOpenCloseEvent>(sink);
        if (auto* skills = RE::SkillIncrease::GetEventSource()) skills->AddEventSink(sink);
        if (auto* mods = SKSE::GetModCallbackEventSource()) mods->AddEventSink(sink);
        if (auto* crosshair = SKSE::GetCrosshairRefEventSource()) crosshair->AddEventSink(sink);
        if (auto* input = RE::BSInputDeviceManager::GetSingleton()) input->AddEventSink(sink);
        SKSE::log::info("Dials: event sinks installed");
    }

    void InstallVampireFeedHook(RE::BSScript::IVirtualMachine* vm) {
        if (!vm || g_sendEvent) return;
        static const RE::BSFixedString kName("OnVampireFeed");  // keeps the interned string alive
        g_onVampireFeed = kName.data();
        const std::size_t slot = REL::Module::IsVR() ? 0x26 : 0x24;
        auto** vtable = *reinterpret_cast<void***>(vm);
        void* original = vtable[slot];
        void* hook = reinterpret_cast<void*>(&OnSendEvent);
        g_sendEvent = reinterpret_cast<SendEventFn>(original);
        if (!REL::safe_write(reinterpret_cast<std::uintptr_t>(&vtable[slot]), &hook, sizeof(hook), &original, sizeof(original))) {
            g_sendEvent = nullptr;
            SKSE::log::warn("Dials: could not watch Papyrus events; the VampireFeed event sees NpcVampireFeed only");
            return;
        }
        SKSE::log::info("Dials: watching OnVampireFeed (the VampireFeed event)");
    }

    void OnSessionStart() {
        if (auto* player = RE::PlayerCharacter::GetSingleton()) {
            auto* sink = static_cast<RE::BSTEventSink<RE::BSAnimationGraphEvent>*>(Sink::Get());
            player->RemoveAnimationGraphEventSink(sink);
            player->AddAnimationGraphEventSink(sink);
        }
    }

    RE::FormID Crosshair() { return g_crosshair.load(); }

} // namespace ConditionEngine::Dials::Events
