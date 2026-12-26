/// @file Plugin.cpp
/// @brief SKSE entry point for the standalone ConditionEngine.dll.

#include "Console.h"
#include "OarConditions.h"
#include "Papyrus.h"
#include "Dials/Editor.h"
#include "Dials/Events.h"
#include "Dials/Papyrus.h"
#include "Dials/Serialization.h"
#include "Dials/Service.h"
#include "Dials/Settings.h"
#include "SkyrimNet/Bridge.h"

#include "ConditionEngine/People.h"
#include "ConditionEngine/Presets.h"
#include "ConditionEngine/Availability.h"
#include "ConditionEngine/Conditions/PapyrusCallCondition.h"
#include "ConditionEngine/Registry.h"
#include "ConditionEngine/Settings.h"
#include "ConditionEngine/Values/PushedValues.h"
#include "ConditionEngine/Watcher.h"
#include "ConditionEngine/Weather/WeatherProfiles.h"

#include <spdlog/sinks/basic_file_sink.h>

#include <atomic>

namespace {
    void InitializeLog() {
        auto path = SKSE::log::log_directory();
        if (!path) return;
        *path /= "ConditionEngine.log";

        auto sink = std::make_shared<spdlog::sinks::basic_file_sink_mt>(path->string(), true);
        auto log = std::make_shared<spdlog::logger>("ConditionEngine", std::move(sink));
        log->set_level(spdlog::level::info);
        log->flush_on(spdlog::level::info);
        spdlog::set_default_logger(std::move(log));
        spdlog::set_pattern("[%H:%M:%S.%e] [%^%l%$] %v");
    }

    // A load between kPreLoadGame and kPostLoadGame (the dials session starts at kPostLoadGame)
    std::atomic<bool> g_loadPending{false};

    // What a game load clears (pushed values, script state); a new game, or a load, comes next
    void ClearForLoad() {
        ConditionEngine::Availability::Get().RefreshLoadedPlugins();
        ConditionEngine::OarConditions::OnGameLoad();
        ConditionEngine::Papyrus::ClearScriptState();
        ConditionEngine::PushedValues::Get().ClearAll();  // pushed values are never saved
        ConditionEngine::PapyrusCalls::Get().ClearAll();
        ConditionEngine::ClearLastGoodValues();
        ConditionEngine::Watcher::Get().OnGameLoad();
    }

    void StartSession() {
        ConditionEngine::Dials::Service::Get().OnSessionStart();
        ConditionEngine::Dials::Events::OnSessionStart();
        ConditionEngine::SkyrimNet::OnSessionStart();
    }

    // "coc" from the main menu goes into the world with no kNewGame and no load. When the loading screen closes
    // in the world with no session, start one, the same as a new game.
    struct WorldWithoutLoad final : RE::BSTEventSink<RE::MenuOpenCloseEvent> {
        RE::BSEventNotifyControl ProcessEvent(const RE::MenuOpenCloseEvent* e, RE::BSTEventSource<RE::MenuOpenCloseEvent>*) override {
            if (!e || e->opening || e->menuName != RE::LoadingMenu::MENU_NAME) return RE::BSEventNotifyControl::kContinue;
            auto& dials = ConditionEngine::Dials::Service::Get();
            auto* player = RE::PlayerCharacter::GetSingleton();
            if (dials.InSession() || g_loadPending.load() || !player || !player->GetParentCell()) return RE::BSEventNotifyControl::kContinue;
            SKSE::log::info("Dials: in the world with no new game and no load (coc from the main menu?): starting the session");
            ClearForLoad();
            dials.OnSessionEnd();
            StartSession();
            return RE::BSEventNotifyControl::kContinue;
        }
    };
    WorldWithoutLoad g_worldWithoutLoad;

    void OnMessage(SKSE::MessagingInterface::Message* message) {
        switch (message->type) {
            case SKSE::MessagingInterface::kPostLoad:
                ConditionEngine::OarConditions::Register();
                ConditionEngine::Dials::Service::Get().Connect();
                break;
            case SKSE::MessagingInterface::kDataLoaded: {
                ConditionEngine::Availability::Get().RefreshLoadedPlugins();
                const auto settings = ConditionEngine::LoadSettings(ConditionEngine::GetDefaultSettingsPath());
                ConditionEngine::ApplyTemperatureSettings(settings);
                ConditionEngine::Weather::PrimeEditorIds();  // reads weather editor IDs on a worker

                const auto builtin = ConditionEngine::LoadBuiltinPresets();
                SKSE::log::info("Loaded {} built-in named conditions, values and people (survival, weather, people)", builtin);
                auto count = ConditionEngine::LoadPresetDirectory(ConditionEngine::GetDefaultPresetDirectory());
                SKSE::log::info("Loaded {} named conditions and values from presets", count);
                const auto people = ConditionEngine::People::LoadUserFile();
                SKSE::log::info("Important people: {} groups, {} of your own additions",
                                ConditionEngine::People::ListGroups().size(), people);

                auto& watcher = ConditionEngine::Watcher::Get();
                watcher.SetPollInterval(settings.pollInterval);
                watcher.Install(settings.detectInterval);
                ConditionEngine::Console::Install(settings.consoleCommand);

                // Dials, the editor and SkyrimNet. The dial files are read on the first main-thread task,
                // after every plugin's kDataLoaded, so other mods' named values exist by then.
                ConditionEngine::Dials::LoadSettings();
                ConditionEngine::Dials::Events::Install();
                ConditionEngine::Editor::Install();
                if (auto* tasks = SKSE::GetTaskInterface()) {
                    tasks->AddTask([]() {
                        auto& dials = ConditionEngine::Dials::Service::Get();
                        dials.Start();
                        ConditionEngine::Editor::InstallHotkey();
                        dials.onTick = [] { ConditionEngine::SkyrimNet::Tick(); };
                        ConditionEngine::SkyrimNet::Install();
                        if (auto* ui = RE::UI::GetSingleton()) ui->AddEventSink<RE::MenuOpenCloseEvent>(&g_worldWithoutLoad);
                    });
                }
                break;
            }
            case SKSE::MessagingInterface::kPreLoadGame:
            case SKSE::MessagingInterface::kNewGame:
                ClearForLoad();
                ConditionEngine::Dials::Service::Get().OnSessionEnd();
                if (message->type == SKSE::MessagingInterface::kPreLoadGame) {
                    g_loadPending.store(true);
                    break;
                }
                // a new game: no load follows
                g_loadPending.store(false);
                StartSession();
                break;
            case SKSE::MessagingInterface::kPostLoadGame:
                g_loadPending.store(false);
                ConditionEngine::Availability::Get().RefreshLoadedPlugins();
                StartSession();
                break;
            default:
                break;
        }
    }
}

SKSEPluginLoad(const SKSE::LoadInterface* a_skse) {
    SKSE::Init(a_skse);
    InitializeLog();

    SKSE::log::info("ConditionEngine loaded ({} condition types)",
                    ConditionEngine::Registry::Get().GetTypes().size());

    SKSE::GetMessagingInterface()->RegisterListener(OnMessage);
    ConditionEngine::Papyrus::Register();
    ConditionEngine::Dials::Papyrus::Install();
    // A bundled copy runs on its host's SKSE handle: the host keeps the dial values (ConditionEngine_SaveDials)
    ConditionEngine::Dials::Serialization::DetectHosted();
    ConditionEngine::Dials::Serialization::Install();
    return true;
}
