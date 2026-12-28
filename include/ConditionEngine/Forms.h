#pragma once

// Forms.h - Form string helpers ("0x12345|Plugin.esp").
// Same format most SKSE mods use for persisting form references.

#include "ConditionEngine/Common.h"

namespace ConditionEngine::Forms {

    // True when the string looks like "0xID|Plugin.esp" (or .esm/.esl, or "0xID|TYPE.FF" for temp forms)
    bool IsFormString(const std::string& str);

    // Resolve a form string to a form. Returns nullptr when it cannot be resolved.
    RE::TESForm* ParseFormString(const std::string& str);

    // O(1) case-insensitive lookup of a loaded plugin (full or light) by filename.
    // Falls back to TESDataHandler's list scan only before loaded mods are available.
    const RE::TESFile* LookupLoadedMod(std::string_view modName);

    // Rebuild the loaded-plugin cache from TESDataHandler (called on kDataLoaded / load).
    void RefreshPluginCache();

    // Resolve any form reference: "player"/"PlayerRef", a form string, a raw hex
    // FormID ("0x14") or an editor ID. Editor IDs only resolve for form types the
    // game keeps editor IDs for (keywords, races, globals, cells, worldspaces,
    // quests...) unless powerofthree's Tweaks is installed.
    RE::TESForm* LookupAny(const std::string& text);

    // "0x12EB7|Skyrim.esm" for a form from a plugin; empty for a form made in game (it has no file).
    std::string KeyOf(const RE::TESForm* form);

    // Finds loaded forms for a picker (main thread). Request:
    //   {"formTypes": ["Keyword", "Weapon", ...], "query": "fire", "limit": 60, "nearby": true, "keys": [...]}
    // Type names are the catalog's formTypes (Faction, Race, NPC, Keyword, Location, Spell, MagicEffect, Armor,
    // Weapon, Potion, ...). A match at the start of the name or editor ID comes first; with "nearby", the forms
    // that actors near the player carry (faction, race, keywords, base, location) come before all others.
    // "keys" also resolves those form strings to names (for the labels of values already picked).
    // Reply: {"items": [{key, name, editorId, plugin, type, nearby}], "total", "labels": {key: {name, plugin, type}}}
    nlohmann::json Search(const nlohmann::json& request);

    // Resolve either a form string or an editor ID to a form of type T.
    template <class T>
    T* LookupForm(const std::string& idOrEditorId) {
        if (idOrEditorId.empty()) return nullptr;
        if (IsFormString(idOrEditorId)) {
            auto* form = ParseFormString(idOrEditorId);
            return form ? form->As<T>() : nullptr;
        }
        return RE::TESForm::LookupByEditorID<T>(idOrEditorId);
    }

} // namespace ConditionEngine::Forms
