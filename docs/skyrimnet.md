# SkyrimNet

With SkyrimNet installed (public API 5 or newer), ConditionEngine connects to it on its own. Prompts can then read
every dial, named condition and named value, and dials can react to SkyrimNet, tell it things, give NPCs knowledge
and offer them actions. Without SkyrimNet none of this runs and nothing else changes. `[SkyrimNet] bEnable = false`
in `ConditionEngine.ini` turns it off.

| ConditionEngine can | SkyrimNet API |
|---|---|
| `get_dials`, `condition_engine`, events, knowledge, AI actions, bio text | 5 |
| `"tell"`, for everyone near or for the actor only | 11 |
| `get_dial`, `ce_condition`, `ce_value` | 18 |
| `"tellAs": "say"` and `"think"` | 20 |
| `ConditionEngine.ChangeDial` for actions v2 files | 22 |

A newer feature is off on an older SkyrimNet. The other features work as before. The SkyrimNet dashboard and the
editor's sidebar show the API version.

## In prompts: ask for one thing

Use these when a prompt needs one dial, one condition or one number. They need SkyrimNet API 18.

```
{{ get_dial(npc.UUID, "wetness").value }}
{% if ce_condition(npc.UUID, "Soaked").value %}{{ decnpc(npc.UUID).name }} is soaked through.{% endif %}
{% if ce_condition(npc.UUID, "$hunger > 60 && Combat").value %}Hungry, and still in a fight.{% endif %}
{{ ce_value(npc.UUID, "hunger").value }}
```

| Decorator | Second argument | `.value` |
|---|---|---|
| `get_dial(actor, dial, fallback)` | The dial's name | A number, `true` / `false` for a toggle, the option label of a choice dial |
| `ce_condition(actor, condition, fallback)` | A named condition, or an [expression](../README.md#expression-syntax) | `true` / `false` |
| `ce_value(actor, value, fallback)` | A named value, or a [value expression](values.md) | A number with two decimals |

**Always read `.value`.** SkyrimNet gives a template the plain answer of a decorator as text, and text is always
true: `{% if %}` on the text `false` runs, and `"0" > 5` is true. Inside an object the types are correct.

- **Actor**: `npc.UUID`, `player.UUID`, `actorUUID`, `responseTarget.UUID`.
- **Fallback** (optional): the `.value` when there is no answer. Without it: `0`, or `false` for a condition.
  `ce_value(npc.UUID, "hunger", -1).value`
- **More fields**: `.found` is `false` when there is no answer, and `.error` says why. `get_dial` also has `.label`,
  `.unit`, `.min`, `.max` and `.percent` (0 to 100: where the value is in the range).
- **An expression needs no named condition.** Write the text that you would write in a preset file or in the editor.
- **A condition that cannot be read** for this actor (a missing mod, a name that nobody defined, no value for this
  actor) has `.found` false: the answer is the fallback.
- **A wrong name or expression** is one line in `ConditionEngine.log` and in the editor's sidebar.

On a SkyrimNet older than API 18 these functions do not exist: a `{% if %}` is false, and a `{{ }}` line can show as
plain text in the prompt. If your prompt must also work there, use the two decorators below.

### In eligibility rules

A SkyrimNet action or trigger can use every ConditionEngine condition. Read the field `value`:

```yaml
eligibilityRules:
  - conditions:
      - decoratorName: ce_condition
        arguments: ["currentActor", "$grudge >= 40 && !Combat"]
        resultPath: value
        comparisonOperator: "=="
        expectedValue: true
    logicalOperator: "AND"
    required: true
```

## In prompts: everything at once

These two take only the actor. Each answers with an object that the template reads into.

**`get_dials(actorUUID)`**: every dial's value for that actor. Toggles read `true` / `false`, choice dials read
their option label, and numbers read as numbers.

```
{{ get_dials(npc.UUID).wetness }}
{% if get_dials(npc.UUID).manic %}{{ decnpc(npc.UUID).name }} is restless and talks too fast.{% endif %}
{% if get_dials(npc.UUID).outfit_mode == "Battle" %} … {% endif %}
{% for name, value in get_dials(npc.UUID) %}{{ name }}: {{ value }}
{% endfor %}
```

Every dial is always in the object. Global dials read the same for everyone. Player-only dials read their default
for anyone but the player. Actor dials read the actor's own value, or the default if the actor has none.

**`condition_engine(actorUUID)`**: `{"conditions": {Name: true/false}, "values": {name: number}, "ready": bool}`
for every named condition and value: your own, the ones dials name, the built-ins (`OutsideInRain`, `WarmthPoor`,
`$hunger`, `$cold` …) and any mod's.

```
{% if default(at(condition_engine(npc.UUID).conditions, "Soaked"), false) %}{{ decnpc(npc.UUID).name }} is soaked through.{% endif %}
Hunger: {{ default(at(condition_engine(npc.UUID).values, "hunger"), 0) }}
```

Read a name with `at(...)`. SkyrimNet follows one dot after a decorator (`get_dials(npc.UUID).manic`,
`condition_engine(npc.UUID).ready`) but not two: `condition_engine(npc.UUID).conditions.Soaked` always reads as
missing. Wrap it in `default(...)`: a condition whose mod is missing is left out, and the first read for an actor
may come before their answer is ready.

The editor (`ce ui`) shows these lines for every dial, condition and value under **Use it**, ready to copy.

### How fresh

SkyrimNet calls decorators on its own threads, but game state can only be read on the main thread.
- `get_dials` reads stored dial values, so it is always current.
- `get_dial` reads stored dial values too.
- `ce_condition` and `ce_value` read only what was asked. An answer is kept, and read again every
  `fRefreshSeconds`, while prompts ask for it (up to 64 at a time). A first question waits up to 300 ms. If the game
  has no answer by then, `.value` is the fallback.
- SkyrimNet itself keeps a decorator's answer for the length of one turn.
- `condition_engine` answers from a cache, refreshed every `[SkyrimNet] fRefreshSeconds` (1.5 s) for the actors
  SkyrimNet asked about in the last 30 seconds (up to 16). The first question about an actor waits up to 300 ms for
  its answer.

SkyrimNet's docs say a mod decorator only resolves for the speaker and the target. That note is written for
Papyrus decorators. These C++ ones answer for any actor: in game (SkyrimNet API 12), the dashboard's
world-knowledge test read both for NPCs who were not in a conversation.

## From dials to SkyrimNet

These keys go in dial rules and conditions (format: [dials.md](dials.md)).

**React to SkyrimNet events.** `{"skyrimnet": "dialogue", ...}` fires on a SkyrimNet event of that type. The
event's actor is whoever it comes from; `"actor": "other"` acts on whoever it was aimed at. The types include
`dialogue`, `dialogue_player_text`, `dialogue_player_stt`, `combat`, `hit`, `death`, `activation`, `spell_cast` and
`equip`. The rule's `text` filter compares the event's text.

```json
{"label": "Someone spoke to them", "skyrimnet": "dialogue", "actor": "other", "add": 4, "cooldown": 5}
```

**Tell SkyrimNet.** `"tell"` on a rule registers an event when the rule fires. By default it is a memory event
(`persistent_generic`) that the actor and the people nearby have in their history. With `"tellAs": "narration"` it
is narration they react to (`direct_narration`). `{name}`, `{value}` and `{label}` are filled in. SkyrimNet only
takes actors who are loaded.

`"tellTo": "self"` makes it private: only the actor has it. The people nearby, and the player, do not know about it.
Use it for a feeling that nobody can see. It works for a memory and for a narration.

```json
{"every": 1, "clock": "game", "chance": 0.05, "cooldown": 20, "set": 1, "for": 0.5,
 "tell": "{name} is suddenly gripped by a manic restlessness."}
```

**Make an NPC speak or think now** (API 20). `"tellAs": "say"` makes the actor say something at once. `"tellAs":
"think"` gives the actor a thought at once. The text is a private cue for that one prompt: it is not a memory, and no
other NPC sees it. Write what it is about, not the words to say. The player can think, but not say. On an older
SkyrimNet the rule does its action, but the cue does nothing, and the log says so.

```json
{"when": "$cold >= 75", "add": 1, "cooldown": 300, "tell": "{name} is freezing and wants to go inside.", "tellAs": "say"}
```

**Knowledge while a condition is true.** A dial condition (or a condition you make in the editor) can carry
`"knowledge"`. It becomes SkyrimNet world knowledge, injected for every NPC while that condition is true for them,
with no prompt editing. Under the hood the entry's condition is
`default(at(condition_engine(actorUUID).conditions, "Name"), false)`.

```json
"conditions": {
  "Manic": {"expr": "== 1", "knowledge": "You are in a manic phase: restless, talking fast, jumping between ideas."}
}
```

The entries are named `ConditionEngine: <Name>` in SkyrimNet. They are replaced every session and after every
change, once SkyrimNet's memory is ready. SkyrimNet evaluates them per NPC (checked in game, SkyrimNet API 12);
its dashboard's world-knowledge page can test the condition for an NPC.

**AI actions.** `{"aiAction": "CalmDown", "description": "...", ...}` registers a SkyrimNet action. The AI can pick
it for an NPC who has the dial, wherever the rule's `if` holds and its cooldown has passed. Choosing it runs the
rule. Actions defined after start-up (in the editor, a reload, or a late `Define`) are registered at once;
SkyrimNet lists them without a restart (checked in game, SkyrimNet API 12). The actions carry no tags: SkyrimNet
treats each tag as an eligibility gate.

With actions v2 (API 22), the name and the description have different jobs:
- **The name is all that the NPC sees.** The menu shows a label that SkyrimNet makes from it. Use a name that says what
  the NPC does: `CalmDown`, `ForgivePlayer`.
- **The description is read after the reply**, to check that the NPC did it. Say when it is true, and when it is not.
- **The NPC must do it in the reply.** SkyrimNet 1.5.0 is strict here (it must be 60 % sure). A change of mood that nobody
  can hear in the line can fail. For a looser check, use an action file with its own `minConfidence`
  ([below](#change-a-dial-from-an-actions-v2-file)).

```json
{"aiAction": "CalmDown", "description": "Take a breath and calm down after a manic spell, when someone helps you settle",
 "if": "@Manic", "set": 0, "tell": "{name} calms down."}
```

**Text in the character bio.** A level can also put text into SkyrimNet's character bio while it is true for an
NPC: `"skyrimnet": {"part": "text"}` next to `"expr"`. In the editor: **+ Add to the SkyrimNet bio** under a level.
`{name}` is the NPC's name.

```json
"conditions": {
  "HoldsGrudge": {"expr": ">= 40",
    "skyrimnet": {"relationships": "{name} resents the player for the hit.", "speech": "Gives the player short, cold answers."}}
}
```

| Part | Heading in the bio | Shown when |
|---|---|---|
| `personality` | Mood Right Now | the NPC speaks, thinks, writes the diary |
| `speech` | Speaking Right Now | the NPC speaks |
| `appearance` | How (name) Looks Right Now | the NPC speaks, and when others talk to the NPC |
| `relationships` | Feelings Right Now | the NPC speaks, thinks, writes the diary |
| `goals` | Wants Right Now | the NPC speaks, thinks, writes the diary |
| `state` | Body Right Now | the NPC speaks, and when others talk to the NPC |
| `action` | Needs Right Now | SkyrimNet selects an action; with actions v2, the NPC speaks |

ConditionEngine ships these parts as a SkyrimNet bundle, `SKSE/Plugins/SkyrimNet/external/boop-boop-test.conditionengine`:
one prompt file per part (`submodules/character_bio/0405_conditionengine_appearance.prompt`, ...). SkyrimNet builds
each bio from every file in `submodules/character_bio/` in number order. When the NPC speaks, the parts print with the
NPC's present state, after the event history and near the reply. Each file reads one text from the decorator: `condition_engine(actorUUID).hook_appearance` is the lines (`- text`) of the
levels that are true for the actor, or `""`. A part with no true level prints nothing. Switch off a part, or the
whole bundle, in SkyrimNet's dashboard.

Knowledge and bio text work together: knowledge is a fact the NPC knows ("You are angry with the player"); bio text
changes the character where SkyrimNet itself describes it, and `appearance` and `state` are the only way for other
NPCs to notice it.

## Change a dial from an actions v2 file

With actions v2 (API 22), an action file can change a dial. It needs no script and no plugin. Put `nativeHandler:
ConditionEngine.ChangeDial` in the file, and give the same words as in a dial rule as parameters:

```yaml
version: 2
name: MyMod_Forgive
label: forgive
summary: "Let go of your anger at the player."
description: >
  You accept the apology now. Do NOT use when you only promise to think about it.
category: relationships
risk: medium
nativeHandler: ConditionEngine.ChangeDial
parameterMapping:
  - type: static
    name: dial
    value: grudge
  - type: static
    name: add
    value: -40
eligibilityRules:
  - conditions:
      - decoratorName: ce_condition
        arguments: ["currentActor", "$grudge >= 40"]
        resultPath: value
        comparisonOperator: "=="
        expectedValue: true
    logicalOperator: "AND"
    required: true
```

| Parameter | Meaning |
|---|---|
| `dial` | The dial's name (required) |
| `set` | A number, `true` / `false`, or an option label of a choice dial |
| `add`, `cycle` | A number (it can be negative) |
| `toggle`, `reset` | `true` |
| `actor` | Whose dial changes: a `kind: actor` parameter. Without it: the NPC who does the action |

Give exactly one of `set`, `add`, `toggle`, `cycle` and `reset`. A `dynamic` parameter also works: SkyrimNet then
selects the number or the option from the conversation. An `aiAction` rule is easier when the dial is yours. Use an
action file when you want the v2 fields: label, category, risk and parameters.

Not checked in game yet: it needs a SkyrimNet with API 22.

## The whole manic example

For a step-by-step example in the editor, see the tutorial [An NPC who holds a grudge](tutorial-grudge.md).

```json
{
  "dials": {
    "manic": {
      "kind": "toggle", "label": "Manic", "scope": "actor", "track": "IsFollower && !IsPlayer",
      "rules": [
        {"label": "A spell starts (about once in two days)", "every": 1, "clock": "game", "chance": 0.05, "cooldown": 20,
         "set": 1, "for": 0.5, "tell": "{name} is suddenly gripped by a manic restlessness."},
        {"label": "Being talked down", "aiAction": "CalmDown",
         "description": "Take a breath and calm down after a manic spell, when someone helps you settle",
         "if": "@Manic", "set": 0, "tell": "{name} calms down."}
      ],
      "conditions": {
        "Manic": {"expr": "== 1", "knowledge": "You are in a manic phase: restless, talking fast, jumping between ideas, hard to calm."}
      }
    }
  }
}
```

Every game hour each follower has a 5% chance (with a 20-hour cooldown) of a 30-minute manic spell. SkyrimNet gets
a memory of it, the NPC knows they are manic while it lasts, and anyone can try to talk them down. Prompts can
also check `{% if get_dials(npc.UUID).manic %}` themselves.

## Checking it

- `ce dials skyrimnet [dial]`: what `get_dials` answers for the selected actor.
- `ce dials check <dial>`: asks SkyrimNet what the selected actor gets from the dial: each knowledge entry
  (registered, its condition, and whether SkyrimNet gives it to the actor) and each AI action (registered, offered).
  The editor's **In SkyrimNet** section shows the same for the actors near you. After a change SkyrimNet can take
  about ten seconds to give or take back the knowledge.
- The editor's sidebar shows the SkyrimNet API version, what is registered, and any problems (hover for details).
- `ConditionEngine.log`: lines starting with `SkyrimNet bridge:`.
- The bio text: SkyrimNet's MCP server (`config/MCP.yaml`, port 8889) has `render_template`. Render
  `{{ render_character_profile("full", actorUUID) }}` (or `"dialogue_target"`, `"speech_style"`) with the NPC's UUID
  as `actor_uuid` to see the bio with the parts from ConditionEngine. After changing a bundle file, SkyrimNet's
  `reload_content` (or the dashboard) reads it again.
