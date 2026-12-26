# Tutorial: an NPC who holds a grudge

In this tutorial you make a dial in the in-game editor. No JSON and no scripts. When you hit an NPC, the NPC
becomes angry with you. SkyrimNet knows the anger, so the NPC gives you short answers. The anger goes away slowly,
and talk makes it smaller. When you apologise, the AI can select an action that ends the anger.

You use these parts of a dial:

| Part | In this tutorial |
|---|---|
| A value for each actor | Each NPC has their own grudge, from 0 to 100 |
| A game event | A hit from the player adds 25 |
| A rule that is always on | The grudge moves back to 0 over game days |
| A SkyrimNet event | Each line that you type to the NPC subtracts 3 |
| A level with a name | `@HoldsGrudge` is true at 40 or more |
| SkyrimNet knowledge | While `@HoldsGrudge` is true, the NPC knows that they are angry with you |
| A SkyrimNet memory | The NPC remembers the hit, and the apology |
| An AI action | `ForgivePlayer` sets the grudge to 0 |

**You need:** ConditionEngine and SkyrimNet. The editor opens with **Shift+F10**, or type `ce ui` in the console.

## The fast way: start from the example

Click **+ New dial**, then select **Grudge (SkyrimNet)** on the start page. The editor fills in all the parts below.
Read the steps to learn what each part does, change the words if you want to, and click **Save**.

![The start page of the editor, with the dial examples. Grudge (SkyrimNet) is at the bottom left.](images/grudge/01-starters.png)

To make the dial yourself, click **+ New dial**, select **Empty**, and do steps 1 to 4.

## Step 1: The dial

At the top, type the name: **Grudge**. The editor makes the name for expressions from it: `$grudge`.

Go down to **The dial**:

- **Kind**: Number.
- **Range**: from 0 to 100.
- **Who has a value**: Each actor. Each NPC has a grudge of their own.
- **Which actors**: All NPCs. To keep the grudge for your followers only, select *Followers*.

![The dial settings: Number, range 0 to 100, each actor, all NPCs.](images/grudge/04-the-dial.png)

## Step 2: The level that SkyrimNet knows

Under **Levels with names**, click **+ Add a level**.

- Name: `HoldsGrudge`.
- *is true when the value is* **at least 40**.
- Click **+ What NPCs know (SkyrimNet)**, and type what the NPC knows while the level is true. Write it to the
  NPC, as "you": *You are angry with the player because the player hit you. You give short answers to the player
  until the player makes it right.*

![The level HoldsGrudge: true at 40 or more, with the text that NPCs know.](images/grudge/03-level.png)

After you save, ConditionEngine gives this text to SkyrimNet as world knowledge. SkyrimNet adds it to the prompt of
each NPC whose grudge is 40 or more. Other NPCs do not get it. You do not edit a prompt.

Under the level, **Used by** shows the rules that use `@HoldsGrudge`. Click one to open it. If you change the name of
the level, the rules of the dial change with it.

## Step 3: The rules

A rule changes the dial when a thing occurs. Click **+ Add a rule** for each rule. The list gives starts for
rules; you can change all of it after.

![The + Add a rule list.](images/grudge/10-add-rule.png)

Click a rule to open it. Each rule has **WHEN** (what starts it), **CHANGES** (whose value it changes), **DO** (how
it changes the value) and **ALSO** (options). To add an option, click **+ Add an option**:

![The + Add an option list: only for actors that, undo after a time, chance, acts on, and more.](images/grudge/06-add-option.png)

### Rule 1: The player hits the NPC

- **WHEN**: *A game event occurs* → *The actor is hit*.
- **CHANGES**: *The actor who is hit*. This is the default for this event.
- **DO**: *Add* 25.
- **ALSO**:
  - *The attacker is* → *the player*. Hits from other actors do not count.
  - *Do not run again for* 10 seconds. A fast series of hits counts one time.
  - *Tell SkyrimNet*: `{name} was hit by the player and does not forget it.`, *as a memory*. The NPC and the
    people near the NPC get this memory. `{name}` becomes the name of the NPC.

![Rule 1 open: when the actor is hit by the player, add 25.](images/grudge/05-rule-hit.png)

### Rule 2: The anger goes away slowly

Start it from **Go back to a value slowly**.

- **WHEN**: *A condition is true*, with no conditions. The rule is always on.
- **CHANGES**: *Each actor that has the dial*.
- **DO**: *Move the value toward* 0, half the distance in **1**, and set the unit to **game days**.

The start uses seconds. Each time has a unit list: seconds, minutes and hours are real time; game hours and game
days follow the game clock, so sleep and wait count. With 1 game day, the grudge is half after one game day, and a
quarter after two game days.

![Rule 2 open: always move toward 0, half the distance in 24 game hours.](images/grudge/07-rule-fade.png)

### Rule 3: The player talks to the NPC

- **WHEN**: *A SkyrimNet event occurs* → *The player types a line*. For a microphone, select *The player speaks a
  line*.
- **CHANGES**: *The NPC who hears the line*. The editor selects it for you: the player sends the line, so without it
  the rule changes the value of the player.
- **DO**: *Add* −3.
- **ALSO**: *Do not run again for* 30 seconds.

![Rule 3 open: when the player types a line, decrease by 3 for the NPC who hears the line.](images/grudge/08-rule-talk.png)

### Rule 4: The NPC forgives the player

- **WHEN**: *The AI selects an action* → type the name **ForgivePlayer**. In the box next to it, write when the NPC
  does it: *Stop being angry with the player after a sincere apology*. The NPC sees only the name.
  SkyrimNet compares this text with the reply.
- **CHANGES**: *The NPC that the AI selected the action for*.
- **DO**: *Set the value to* 0.
- **ALSO**:
  - *Only for actors that* → `@HoldsGrudge`. SkyrimNet shows the action only to NPCs who are angry.
  - *Tell SkyrimNet*: `{name} forgives the player.`, *as a memory*.

![Rule 4 open: when the AI selects ForgivePlayer, set the value to 0, only if @HoldsGrudge.](images/grudge/09-rule-forgive.png)

The list for *Only for actors that* shows the levels of this dial under *This dial*, also before you save.

### Read the rules

Close the rules. Each closed rule is one sentence. Read them and make sure that they say what you want:

![The four rules, closed. Each one is a sentence.](images/grudge/02-rules.png)

## Step 4: Save and test

Click **Save**. The dial starts at once. You do not restart the game. SkyrimNet gets the knowledge after about two
seconds, and the AI action at once.

The live card at the top shows the value now. Click an NPC to see the value of that NPC. The player is not in the
list, because this dial is for NPCs only. To test, drag the **Set now (test)** bar to 80, or select the NPC in the
console and type `ce dials set grudge 80`. **▶ Test on Orgnar** under a rule runs that rule one time on the NPC in
the live card.

![The live card: Orgnar has 79.9, so @HoldsGrudge is true.](images/grudge/11-live.png)

### Check SkyrimNet

Under **In SkyrimNet**, click **Check now**. ConditionEngine asks SkyrimNet which NPCs near you get the knowledge of
each level now, and shows which NPCs it offers the AI action to:

![In SkyrimNet: SkyrimNet has the knowledge and the action. Orgnar knows @HoldsGrudge and is offered ForgivePlayer; Delphine is not.](images/grudge/12-skyrimnet.png)

- **Knows @HoldsGrudge** is the answer of SkyrimNet itself.
- **Offered ForgivePlayer** is the answer that ConditionEngine gives when SkyrimNet asks. The AI decides if it
  selects the action.
- A red **✕** in the top line means that SkyrimNet does not have the knowledge or the action. A red cell means that
  `@HoldsGrudge` is true but SkyrimNet does not give the knowledge.

Then talk to the NPC:

1. Say hello. The NPC gives a short answer, because of the knowledge from step 2.
2. Ask what is wrong. The NPC remembers the hit (rule 1), if you hit the NPC.
3. Apologise. The AI can select **ForgivePlayer** (rule 4). The grudge goes to 0, and the NPC gets the memory
   that they forgave you.

An example from a test, with Orgnar at 80:

> **Player:** hi, how is it going?
> **Orgnar:** Still sore at you. What do you want.
> **Player:** why are you upset with me
> **Orgnar:** You know what you did. Don't play dumb.
> **Player:** i apologize... i'll sweep or something
> **Orgnar:** *(selects ForgivePlayer)* \*sighs\* Fine. Just stay out of my way.

The AI decides. Some apologies do not work, and an NPC can forgive you without the action. To see the value,
select the NPC and type `ce dials skyrimnet grudge`.

## If it does not work

| Problem | What to do |
|---|---|
| The NPC is not angry | The value must be 40 or more. Select the NPC and type `ce dials skyrimnet grudge`. Make sure that *Which actors* includes the NPC. |
| The NPC does not know about the anger | Click **Check now** under **In SkyrimNet**. The NPC must show **✓ yes** under *Knows @HoldsGrudge*. The SkyrimNet dashboard also has the entry, under World knowledge: `ConditionEngine: HoldsGrudge`. |
| The AI never selects ForgivePlayer | SkyrimNet shows the action only while `@HoldsGrudge` is true for that NPC. The NPC sees only the name of the action, so the name must say what the NPC does. The NPC must also forgive the player aloud, in the reply. |
| The grudge goes away too fast | Rule 2 uses seconds. Set the unit to game days. |
| Talk does not change the grudge | **CHANGES** of rule 3 must be *The NPC who hears the line*. If you use a microphone, select *The player speaks a line*. |

## More

- [Dials](dials.md): all triggers, actions and options of a rule.
- [SkyrimNet](skyrimnet.md): `get_dials()` and `condition_engine()` in your own prompts, events, memories, knowledge
  and AI actions.
- In a prompt, `{% if get_dials(npc.UUID).grudge >= 70 %}` reads the grudge itself.
- [examples/dials.json](examples/dials.json) has this dial as JSON (`example_grudge`), for a preset file of a mod.
