#include "ConditionEngine/Forms.h"

#include <cctype>
#include <format>
#include <shared_mutex>

namespace ConditionEngine::Forms {

    namespace {
        std::shared_mutex                                     g_pluginMutex;
        std::unordered_map<std::string, const RE::TESFile*>   g_pluginCache;
        bool                                                  g_pluginCacheReady = false;

        std::string LowerAscii(std::string_view s) {
            std::string out;
            out.reserve(s.size());
            for (const unsigned char c : s) out.push_back(static_cast<char>(std::tolower(c)));
            return out;
        }

        // Caller holds unique_lock on g_pluginMutex.
        bool PopulatePluginCacheLocked(const RE::TESDataHandler* data) {
            if (!data) return false;
            const auto add = [&](const RE::TESFile* const* files, std::size_t count) {
                for (std::size_t i = 0; files && i < count; ++i) {
                    if (files[i]) g_pluginCache[LowerAscii(files[i]->GetFilename())] = files[i];
                }
            };
            const std::size_t fullCount  = data->GetLoadedModCount();
            const std::size_t lightCount = data->GetLoadedLightModCount();
            if (fullCount == 0 && lightCount == 0) return false;
            g_pluginCache.clear();
            g_pluginCache.reserve(fullCount + lightCount);
            add(data->GetLoadedMods(), fullCount);
            add(data->GetLoadedLightMods(), lightCount);
            g_pluginCacheReady = true;
            return true;
        }
    }

    void RefreshPluginCache() {
        const auto* data = RE::TESDataHandler::GetSingleton();
        std::unique_lock lock(g_pluginMutex);
        PopulatePluginCacheLocked(data);
    }

    const RE::TESFile* LookupLoadedMod(std::string_view modName) {
        if (modName.empty()) return nullptr;
        const auto key = LowerAscii(modName);
        {
            std::shared_lock lock(g_pluginMutex);
            if (g_pluginCacheReady) {
                const auto it = g_pluginCache.find(key);
                return it != g_pluginCache.end() ? it->second : nullptr;
            }
        }
        auto* data = RE::TESDataHandler::GetSingleton();
        if (!data) return nullptr;
        {
            std::unique_lock lock(g_pluginMutex);
            if (g_pluginCacheReady || PopulatePluginCacheLocked(data)) {
                const auto it = g_pluginCache.find(key);
                return it != g_pluginCache.end() ? it->second : nullptr;
            }
        }
        // Fallback before kDataLoaded when loaded mod arrays are not populated yet
        if (const auto* full = data->LookupLoadedModByName(modName)) return full;
        return data->LookupLoadedLightModByName(modName);
    }

    bool IsFormString(const std::string& str) {
        if (str.size() < 4 || str.find('|') == std::string::npos) return false;
        return str.ends_with(".esp") || str.ends_with(".esm") || str.ends_with(".esl") || str.ends_with(".FF");
    }

    RE::TESForm* ParseFormString(const std::string& str) {
        if (!IsFormString(str)) return nullptr;

        const std::size_t pos = str.find('|');
        const std::string idPart = str.substr(0, pos);
        std::string mod = str.substr(pos + 1);

        std::uint32_t baseId = 0;
        try {
            baseId = idPart.rfind("0x", 0) == 0 ? std::stoul(idPart, nullptr, 16)
                                                : static_cast<std::uint32_t>(std::stoul(idPart));
        } catch (const std::exception& e) {
            SKSE::log::warn("ConditionEngine: failed to parse form id '{}': {}", idPart, e.what());
            return nullptr;
        }

        // Temp objects: "0xID|<formType>.FF"
        if (str.ends_with(".FF")) {
            mod.resize(mod.length() - 3);
            std::uint8_t expectedType = 0;
            try {
                expectedType = static_cast<std::uint8_t>(std::stoi(mod));
            } catch (...) {
                return nullptr;
            }
            const std::uint32_t formId = (0xFFu << 24) | baseId;
            auto* form = RE::TESForm::LookupByID(formId);
            if (!form || static_cast<std::uint8_t>(form->GetFormType()) != expectedType) return nullptr;
            return form;
        }

        auto* dataHandler = RE::TESDataHandler::GetSingleton();
        if (!dataHandler) return nullptr;

        const RE::TESFile* file = LookupLoadedMod(mod);
        if (!file) {
            SKSE::log::warn("ConditionEngine: plugin not loaded for form string '{}'", str);
            return nullptr;
        }

        std::uint32_t formId = 0;
        if (file->IsLight()) {
            formId = 0xFE000000 | (static_cast<std::uint32_t>(file->GetSmallFileCompileIndex()) << 12) | (baseId & 0xFFF);
        } else {
            formId = (static_cast<std::uint32_t>(file->GetCompileIndex()) << 24) | (baseId & 0x00FFFFFF);
        }
        return RE::TESForm::LookupByID(formId);
    }

    RE::TESForm* LookupAny(const std::string& text) {
        if (text.empty()) return nullptr;
        if (_stricmp(text.c_str(), "player") == 0 || _stricmp(text.c_str(), "PlayerRef") == 0) {
            return RE::PlayerCharacter::GetSingleton();
        }
        if (IsFormString(text)) return ParseFormString(text);
        if (text.size() > 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X')) {
            try {
                std::size_t pos = 0;
                auto id = static_cast<RE::FormID>(std::stoul(text, &pos, 16));
                if (pos == text.size()) return RE::TESForm::LookupByID(id);
            } catch (...) {
            }
        }
        return RE::TESForm::LookupByEditorID(text);
    }

    std::string KeyOf(const RE::TESForm* form) {
        const auto* file = form ? form->GetFile(0) : nullptr;
        if (!file || form->IsDynamicForm()) return {};
        return std::format("0x{:X}|{}", form->GetLocalFormID(), file->GetFilename());
    }

    namespace {
        struct TypeName {
            const char* name;
            RE::FormType type;
        };
        // The catalog's formTypes -> the game's form types
        constexpr TypeName kTypes[] = {
            {"Faction", RE::FormType::Faction},     {"Race", RE::FormType::Race},
            {"NPC", RE::FormType::NPC},             {"Actor", RE::FormType::NPC},
            {"Keyword", RE::FormType::Keyword},     {"Location", RE::FormType::Location},
            {"Quest", RE::FormType::Quest},         {"Global", RE::FormType::Global},
            {"WorldSpace", RE::FormType::WorldSpace}, {"Perk", RE::FormType::Perk},
            {"Spell", RE::FormType::Spell},         {"MagicEffect", RE::FormType::MagicEffect},
            {"Armor", RE::FormType::Armor},         {"Weapon", RE::FormType::Weapon},
            {"Ammo", RE::FormType::Ammo},           {"Ingredient", RE::FormType::Ingredient},
            {"Misc", RE::FormType::Misc},           {"Potion", RE::FormType::AlchemyItem},
            {"Book", RE::FormType::Book},           {"Scroll", RE::FormType::Scroll},
            {"SoulGem", RE::FormType::SoulGem},     {"Key", RE::FormType::KeyMaster},
            {"Light", RE::FormType::Light},         {"VoiceType", RE::FormType::VoiceType},
            {"Class", RE::FormType::Class},
            {"Shout", RE::FormType::Shout},         {"Enchantment", RE::FormType::Enchantment},
            {"Weather", RE::FormType::Weather},     {"Activator", RE::FormType::Activator},
            {"Container", RE::FormType::Container}, {"Door", RE::FormType::Door},
            {"Furniture", RE::FormType::Furniture}, {"FormList", RE::FormType::FormList},
            {"Outfit", RE::FormType::Outfit},
        };

        const char* NameOfType(RE::FormType t) {
            for (const auto& k : kTypes) {
                if (k.type == t && std::string_view(k.name) != "Actor") return k.name;
            }
            return "";
        }

        std::string Lower(std::string s) {
            std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
            return s;
        }

        std::string DisplayName(const RE::TESForm* f, const std::string& key) {
            const char* n = f->GetName();
            if (n && *n) return n;
            const char* ed = f->GetFormEditorID();
            return ed && *ed ? std::string(ed) : key;
        }

        // How many loaded actors near the player carry each form: factions, race and its keywords, the base and
        // its keywords, voice, class, the location and its parents.
        std::unordered_map<RE::FormID, int> NearbyCounts() {
            std::unordered_map<RE::FormID, int> counts;
            auto* lists = RE::ProcessLists::GetSingleton();
            auto* player = RE::PlayerCharacter::GetSingleton();
            if (!lists || !player) return counts;
            constexpr float kNear = 4096.0f;
            auto visit = [&](RE::Actor* a) {
                std::unordered_set<RE::FormID> seen;
                auto add = [&](const RE::TESForm* f) {
                    if (f && seen.insert(f->GetFormID()).second) ++counts[f->GetFormID()];
                };
                a->VisitFactions([&](RE::TESFaction* f, std::int8_t rank) {
                    if (rank >= 0) add(f);
                    return false;
                });
                if (auto* race = a->GetRace()) {
                    add(race);
                    for (std::uint32_t i = 0; i < race->numKeywords; ++i) add(race->keywords ? race->keywords[i] : nullptr);
                }
                if (auto* base = a->GetActorBase()) {
                    add(base);
                    for (std::uint32_t i = 0; i < base->numKeywords; ++i) add(base->keywords ? base->keywords[i] : nullptr);
                    add(base->voiceType);
                    add(base->npcClass);
                }
                for (auto* loc = a->GetCurrentLocation(); loc; loc = loc->parentLoc) add(loc);
            };
            visit(player);
            for (auto& h : lists->highActorHandles) {
                auto ptr = h.get();
                auto* a = ptr.get();
                if (!a || !a->Is3DLoaded() || a->GetPosition().GetDistance(player->GetPosition()) > kNear) continue;
                visit(a);
            }
            return counts;
        }
    }

    nlohmann::json Search(const nlohmann::json& request) {
        using json = nlohmann::json;
        json out = {{"items", json::array()}, {"total", 0}, {"labels", json::object()}};

        if (const auto keys = request.find("keys"); keys != request.end() && keys->is_array()) {
            for (const auto& k : *keys) {
                if (!k.is_string()) continue;
                const auto s = k.get<std::string>();
                const auto* f = LookupAny(s);
                if (!f) continue;
                const auto key = KeyOf(f);
                out["labels"][s] = {{"name", DisplayName(f, s)}, {"plugin", key.empty() ? "" : key.substr(key.find('|') + 1)},
                                    {"type", NameOfType(f->GetFormType())}};
            }
        }

        std::vector<RE::FormType> types;
        if (const auto t = request.find("formTypes"); t != request.end() && t->is_array()) {
            for (const auto& name : *t) {
                if (!name.is_string()) continue;
                for (const auto& k : kTypes) {
                    if (_stricmp(name.get<std::string>().c_str(), k.name) == 0 &&
                        std::find(types.begin(), types.end(), k.type) == types.end()) {
                        types.push_back(k.type);
                    }
                }
            }
        }
        if (types.empty()) return out;

        const std::string q = Lower(request.value("query", std::string()));
        const std::size_t limit = std::clamp<std::size_t>(request.value("limit", 60u), 1, 200);
        const auto counts = request.value("nearby", true) ? NearbyCounts() : std::unordered_map<RE::FormID, int>{};

        struct Row {
            std::string name, editorId, key;
            RE::FormType type;
            int nearby = 0;
            int rank = 0;
        };
        std::vector<Row> rows;
        auto consider = [&](const RE::TESForm* f) {
            if (!f) return;
            Row r{};
            r.key = KeyOf(f);
            if (r.key.empty()) return;
            const char* n = f->GetName();
            const char* ed = f->GetFormEditorID();
            r.name = n && *n ? n : "";
            r.editorId = ed && *ed ? ed : "";
            r.type = f->GetFormType();
            if (const auto it = counts.find(f->GetFormID()); it != counts.end()) r.nearby = it->second;
            if (!q.empty()) {
                const auto ln = Lower(r.name), le = Lower(r.editorId);
                if (ln.starts_with(q) || le.starts_with(q)) r.rank = 0;
                else if (ln.find(q) != std::string::npos || le.find(q) != std::string::npos) r.rank = 1;
                else if (Lower(r.key).find(q) != std::string::npos) r.rank = 2;
                else return;
            } else if (r.name.empty() && r.editorId.empty() && r.nearby == 0) {
                return;  // no name and nobody near carries it: noise in a list
            }
            rows.push_back(std::move(r));
        };
        if (auto* dh = RE::TESDataHandler::GetSingleton()) {
            for (const auto t : types) {
                for (auto* f : dh->GetFormArray(t)) consider(f);
            }
        }
        const auto shown = [](const Row& r) -> const std::string& { return r.name.empty() ? r.editorId : r.name; };
        const std::size_t keep = std::min(limit, rows.size());
        std::partial_sort(rows.begin(), rows.begin() + static_cast<std::ptrdiff_t>(keep), rows.end(),
                          [&](const Row& a, const Row& b) {
                              if ((a.nearby > 0) != (b.nearby > 0)) return a.nearby > 0;
                              if (a.rank != b.rank) return a.rank < b.rank;
                              if (a.nearby != b.nearby) return a.nearby > b.nearby;
                              return _stricmp(shown(a).c_str(), shown(b).c_str()) < 0;
                          });
        for (std::size_t i = 0; i < keep; ++i) {
            const auto& r = rows[i];
            out["items"].push_back({{"key", r.key},
                                    {"name", r.name.empty() ? (r.editorId.empty() ? r.key : r.editorId) : r.name},
                                    {"editorId", r.editorId},
                                    {"plugin", r.key.substr(r.key.find('|') + 1)},
                                    {"type", NameOfType(r.type)},
                                    {"nearby", r.nearby}});
        }
        out["total"] = rows.size();
        return out;
    }

} // namespace ConditionEngine::Forms
