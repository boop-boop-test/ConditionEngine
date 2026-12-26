// Dials editor page. Talks to Dials.dll through Magelight's page core:
//   page -> host: magelight.send('dials', JSON {op, req, ...})
//   host -> page: dials_state, dials_live, dials_reply, dials_catalog, dials_focus
// In a plain browser a small mock stands in, so the page can be worked on without the game.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const parse = (raw) => {
    if (typeof raw !== 'string') return raw;
    try { return JSON.parse(raw); } catch (e) { return raw; }
  };
  const fmt = (v) => {
    if (typeof v !== 'number' || !isFinite(v)) return String(v);
    return Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : v.toFixed(Math.abs(v) < 10 ? 2 : 1);
  };

  // ── Bridge ─────────────────────────────────────────────────────────────────
  const core = window.magelight || makeMock();
  let reqN = 1;
  const pending = {};
  function send(op, data) {
    const req = reqN++;
    core.send('dials', JSON.stringify(Object.assign({ op: op, req: req }, data || {})));
    return req;
  }
  function request(op, data) {
    return new Promise((resolve) => { pending[send(op, data)] = resolve; });
  }

  // ── State ──────────────────────────────────────────────────────────────────
  let state = { dials: [], events: [], ready: true };
  let live = { values: {}, actors: {}, log: [] };
  let selectedKey = null;   // lower-case id of the dial shown (null: a new one)
  let draft = null;         // the dial's JSON being edited
  let draftId = '';
  let previousId = '';
  let dirty = false;
  let jsonMode = false;
  let idTouched = true;      // false: the name of a new item follows its label
  let validateTimer = 0;
  let tab = 'dials';         // dials | conditions | values
  let catalog = null;        // ConditionEngine's catalog (named conditions and values)
  let named = null;          // the condition or value shown: {kind, name, previousName, isUser, isNew, item, json}
  let snStatus = null;       // SkyrimNet bridge status
  let playerHasDial = null;  // does the player have the shown dial (true / false / null: not known yet)
  let playerHasKey = '';     // the dial and conditions that playerHasDial is for
  const SKYRIMNET_EVENTS = ['dialogue', 'dialogue_player_text', 'dialogue_player_stt', 'combat', 'hit', 'death',
    'activation', 'spell_cast', 'equip'];
  // SkyrimNet event types in words (they complete "When ...")
  const SKYRIMNET_WORDS = {
    dialogue: 'a person speaks', dialogue_player_text: 'the player types a line', dialogue_player_stt: 'the player speaks a line',
    combat: 'a fight starts', hit: 'an actor is hit', death: 'an actor dies', activation: 'an actor activates a thing',
    spell_cast: 'an actor casts a spell', equip: 'an actor equips an item'
  };
  const skyrimnetWords = (e) => SKYRIMNET_WORDS[e] || e;
  // Who is who in an event: [the actor of the event, the other actor (null: none)]
  const EVENT_ROLES = {
    Hit: ['the actor who is hit', 'the attacker'], CombatStart: ['the actor who starts to fight', 'the target'],
    CombatEnd: ['the actor who stops fighting', null], Death: ['the actor who dies', 'the killer'],
    Kill: ['the killer', 'the actor who is killed'], Equip: ['the actor who equips the item', null],
    Unequip: ['the actor who unequips the item', null], SpellCast: ['the caster', null],
    MagicEffect: ['the target of the effect', 'the caster'], Activate: ['the actor who activates', 'the actor who is activated'],
    ItemAdded: ['the actor who gets the items', 'the giver'], ItemRemoved: ['the actor who loses the items', 'the receiver'],
    LocationChange: ['the actor who moves', null], VampireFeed: ['the vampire', 'the actor who is fed on'],
    Load: ['the player', null], SleepStart: ['the player', null], SleepStop: ['the player', null], MenuOpen: ['the player', null],
    MenuClose: ['the player', null], Animation: ['the player', null], SkillUp: ['the player', null]
  };
  const SKYRIMNET_ROLES = {
    dialogue: ['the speaker', 'the actor who is spoken to'],
    dialogue_player_text: ['the player', 'the NPC who hears the line'], dialogue_player_stt: ['the player', 'the NPC who hears the line']
  };
  // The roles of a rule's trigger: who "the actor of the event" and "the other actor" are
  function rolesOf(r) {
    const t = triggerOf(r);
    if (t === 'on') return EVENT_ROLES[r.on] || ['the actor of the event', 'the other actor'];
    if (t === 'skyrimnet') return SKYRIMNET_ROLES[r.skyrimnet] || ['the actor of the event', 'the actor that the event is aimed at'];
    if (t === 'event') return ['the player, or the actor that the script gives', null];
    if (t === 'aiAction') return ['the NPC that the AI selected the action for', null];
    if (t === 'key') return ['the player', null];
    return ['each actor that has the dial', null];
  }
  // Who the rule changes, in words
  function changesWords(r) {
    const roles = rolesOf(r);
    if (r.actor === 'other') return roles[1] || 'the other actor';
    if (r.actor === 'player') return 'the player';
    if (r.actor === 'crosshair') return 'the actor in the crosshair';
    return roles[0];
  }
  const cap = (t) => String(t).replace(/^./, (c) => c.toUpperCase());
  // Game events in plain words (the host's help is for script authors)
  const EVENT_HELP = {
    Hit: 'An actor is hit by a weapon, a spell or an arrow. "The form is" can limit it to one weapon or spell.',
    CombatStart: 'An actor starts to fight. The other actor is the target.',
    CombatEnd: 'An actor stops fighting.',
    Death: 'An actor dies. The other actor is the killer.',
    Kill: 'An actor kills a different actor. The other actor is the actor who is killed.',
    Equip: 'An actor equips an item. "The form is" can limit it to one item.',
    Unequip: 'An actor unequips an item. "The form is" can limit it to one item.',
    SpellCast: 'An actor casts a spell, or uses a power, a shout or a potion. "The form is" can limit it to one spell.',
    MagicEffect: 'A magic effect starts on an actor. The other actor is the caster. "The form has the keyword" can limit it, for example to MagicDamageFire.',
    Activate: 'An actor activates a thing: a door, a container, an NPC. "The form is" is the thing.',
    ItemAdded: 'An actor gets items. The event number is the count. The other actor is the giver, if there is one.',
    ItemRemoved: 'An actor loses items. The event number is the count. The other actor is the receiver, if there is one.',
    LocationChange: 'An actor goes to a different location. "The form is" is the new location.',
    Load: 'A save game loads, or a new game starts.',
    SleepStart: 'The player goes to sleep.',
    SleepStop: 'The player wakes up. The event number is the hours of sleep.',
    MenuOpen: 'A menu opens. "The name is" can limit it to one menu, for example InventoryMenu.',
    MenuClose: 'A menu closes. "The name is" can limit it to one menu.',
    Animation: 'An animation event on the player, for example JumpUp. "The name is" selects the event.',
    SkillUp: 'A skill of the player increases. "The name is" selects the skill.',
    VampireFeed: 'A vampire feeds. The vampire is the player or an NPC. The other actor is the actor who is fed on.'
  };
  const SKYRIMNET_HELP = {
    dialogue: 'A person says a line in SkyrimNet. The other actor is the actor who is spoken to.',
    dialogue_player_text: 'The player types a line to an NPC. The player sends the line; the NPC hears it.',
    dialogue_player_stt: 'The player speaks a line into the microphone. The player sends the line; the NPC hears it.'
  };

  const GAME_EVENTS = () => state.events && state.events.length ? state.events : [{ name: 'Hit', help: '' }];
  // Each label completes "When …" and "Do …"
  const TRIGGERS = [
    ['on', 'a game event occurs'], ['event', 'a mod event occurs'], ['when', 'a condition changes'], ['while', 'a condition is true'],
    ['every', 'a time interval ends'], ['key', 'the player pushes a key'], ['skyrimnet', 'a SkyrimNet event occurs'], ['aiAction', 'the AI selects an action']
  ];
  const ACTIONS = [
    ['set', 'set the value to'], ['add', 'add'], ['multiply', 'multiply by'], ['toggle', 'switch on / off'], ['reset', 'reset'],
    ['cycle', 'go to the next option'], ['rate', 'change the value by'], ['approach', 'move the value toward'],
    ['send', 'send a mod event']
  ];
  const TRACK_PRESETS = ['IsPlayer || IsFollower', 'IsFollower && !IsPlayer', '!IsPlayer', 'true'];
  // Game events in words, and their group in the list
  const EVENT_INFO = {
    Hit: ['The actor is hit', 'Combat'], CombatStart: ['A fight starts', 'Combat'], CombatEnd: ['A fight ends', 'Combat'],
    Death: ['The actor dies', 'Combat'], Kill: ['The actor kills', 'Combat'],
    SpellCast: ['A spell is cast', 'Magic'], MagicEffect: ['A magic effect starts', 'Magic'], VampireFeed: ['A vampire feeds', 'Magic'],
    Equip: ['An item is equipped', 'Items'], Unequip: ['An item is unequipped', 'Items'], ItemAdded: ['An item is added', 'Items'],
    ItemRemoved: ['An item is removed', 'Items'], Activate: ['The actor activates a thing', 'Items'],
    LocationChange: ['The location changes', 'World'], Load: ['A save game loads', 'World'], SleepStart: ['Sleep starts', 'World'],
    SleepStop: ['Sleep ends', 'World'], SkillUp: ['A skill increases', 'World'], Animation: ['An animation event', 'World'],
    MenuOpen: ['A menu opens', 'Menus'], MenuClose: ['A menu closes', 'Menus']
  };
  const eventLabel = (name) => (EVENT_INFO[name] ? EVENT_INFO[name][0] : name);
  // The forms that the "The form is" filter of an event can find
  const ITEM_TYPES = ['Weapon', 'Armor', 'Ammo', 'Potion', 'Ingredient', 'Misc', 'Book', 'Scroll', 'SoulGem', 'Key', 'Light'];
  const FORM_TYPES = {
    Hit: ['Weapon', 'Spell', 'Ammo', 'Enchantment'], Equip: ITEM_TYPES.concat(['Spell', 'Shout']), Unequip: ITEM_TYPES.concat(['Spell', 'Shout']),
    SpellCast: ['Spell', 'Scroll', 'Shout'], MagicEffect: ['MagicEffect', 'Spell'], ItemAdded: ITEM_TYPES, ItemRemoved: ITEM_TYPES,
    Activate: ['Activator', 'Container', 'Door', 'Furniture', 'NPC', 'Book', 'Misc'], LocationChange: ['Location'],
    Kill: ['NPC', 'Race'], Death: ['NPC', 'Race'], VampireFeed: ['NPC', 'Race']
  };
  const SKILLS = ['OneHanded', 'TwoHanded', 'Marksman', 'Block', 'Smithing', 'HeavyArmor', 'LightArmor', 'Pickpocket', 'Lockpicking',
    'Sneak', 'Alchemy', 'Speechcraft', 'Alteration', 'Conjuration', 'Destruction', 'Illusion', 'Restoration', 'Enchanting'];
  const MENUS = ['InventoryMenu', 'MagicMenu', 'MapMenu', 'StatsMenu', 'Journal Menu', 'Dialogue Menu', 'BarterMenu', 'GiftMenu',
    'ContainerMenu', 'Crafting Menu', 'Lockpicking Menu', 'Sleep/Wait Menu', 'Book Menu', 'FavoritesMenu', 'TweenMenu', 'Console'];
  const ANIMATIONS = ['weaponSwing', 'weaponLeftSwing', 'bowDraw', 'BowRelease', 'arrowRelease', 'JumpUp', 'JumpDown', 'FootLeft',
    'FootRight', 'blockStartOut', 'BeginCastLeft', 'BeginCastRight', 'IdleChairSitting', 'IdleStop'];
  let lists = { modEvents: [], menus: [], aiActions: [] };  // names this game used (the host's "lists")
  const openRules = new Set();   // the rules shown open (indexes)
  const ruleExtras = new WeakMap();  // rule -> options the player added and did not fill yet
  const CONTINUOUS = ['rate', 'approach', 'set'];
  const DISCRETE = ['set', 'add', 'multiply', 'toggle', 'reset', 'cycle', 'send'];

  function findDial(key) { return state.dials.find((d) => d.id.toLowerCase() === key) || null; }
  function selectedDial() { return selectedKey ? findDial(selectedKey) : null; }

  // ── Host messages ──────────────────────────────────────────────────────────
  core.on('dials_state', (raw) => {
    state = parse(raw) || state;
    applyScale();
    renderList();
    renderStatus();
    fillLists();
    renderLog(state.log || []);
    if (tab !== 'dials') return;
    const d = selectedDial();
    if (d && !dirty) loadDial(d, d.id === draftId);
    else if (d) renderOrigin();
    if (!draft) renderEmpty();
  });
  core.on('dials_live', (raw) => {
    live = parse(raw) || live;
    remember();
    renderListValues();
    renderLive();
    renderLog(live.log || []);
  });
  core.on('dials_reply', (raw) => {
    const r = parse(raw);
    if (r && pending[r.req]) { pending[r.req](r); delete pending[r.req]; }
  });
  core.on('dials_catalog', (raw) => {
    catalog = parse(raw);
    fillNames(catalog);
    if (tab !== 'dials') renderList();
    if (named && !named.isNew) openNamed(named.kind, named.name, true);
  });
  core.on('dials_focus', (raw) => {
    const id = parse(raw);
    if (typeof id === 'string' && id) select(id.toLowerCase());
  });

  // ── The list ───────────────────────────────────────────────────────────────
  function valueOf(d) {
    if (live.values && live.values[d.id] !== undefined) return live.values[d.id];
    return d.value;
  }
  function shown(d, v) {
    if (v === undefined || v === null) return '';
    const label = d.options && d.options[String(Math.round(v))];
    if (d.kind === 'toggle') return v >= 0.5 ? 'on' : 'off';
    return label ? label : fmt(v) + (d.unit ? (d.unit === '%' ? '%' : ' ' + d.unit) : '');
  }
  function fraction(d, v) {
    if (typeof v !== 'number' || d.max === undefined || d.max === d.min) return 0;
    return Math.max(0, Math.min(1, (v - d.min) / (d.max - d.min)));
  }

  function renderList() {
    if (tab !== 'dials') return renderNamedList();
    const q = $('search').value.trim().toLowerCase();
    const list = $('list');
    list.innerHTML = '';
    const groups = {};
    for (const d of state.dials) {
      const hay = (d.id + ' ' + (d.label || '') + ' ' + (d.category || '') + ' ' + (d.source || '')).toLowerCase();
      if (q && hay.indexOf(q) < 0) continue;
      (groups[d.category || 'dials'] = groups[d.category || 'dials'] || []).push(d);
    }
    const names = Object.keys(groups).sort();
    if (!names.length) {
      list.appendChild(el('div', 'hint', state.dials.length ? 'No dial agrees with the search.' : 'There are no dials. Click + New dial to make one.'));
    }
    for (const g of names) {
      const box = el('div', 'group');
      box.appendChild(el('div', 'group-title', g));
      groups[g].sort((a, b) => (a.label || a.id).localeCompare(b.label || b.id));
      for (const d of groups[g]) {
        const item = el('div', 'dial');
        item.dataset.key = d.id.toLowerCase();
        if (item.dataset.key === selectedKey) item.classList.add('selected');
        if (!d.live || d.enabled === false) item.classList.add('off');
        const top = el('div', 'top');
        top.appendChild(el('span', 'name', d.label || d.id));
        if (d.errors && d.errors.length) top.appendChild(el('span', 'dot'));
        top.appendChild(el('span', 'val', d.live ? shown(d, valueOf(d)) : 'off'));
        item.appendChild(top);
        item.appendChild(el('div', 'id', '$' + d.id + '  ·  ' + originText(d)));
        const mini = el('div', 'mini');
        const fill = el('div');
        fill.style.width = (fraction(d, valueOf(d)) * 100) + '%';
        mini.appendChild(fill);
        item.appendChild(mini);
        item.addEventListener('click', () => select(item.dataset.key));
        box.appendChild(item);
      }
      list.appendChild(box);
    }
  }

  function renderListValues() {
    for (const item of document.querySelectorAll('#list .dial')) {
      const d = findDial(item.dataset.key);
      if (!d || !d.live) continue;
      const v = valueOf(d);
      item.querySelector('.val').textContent = shown(d, v);
      item.querySelector('.mini div').style.width = (fraction(d, v) * 100) + '%';
    }
  }

  function originText(d) {
    switch (d.origin) {
      case 'user': return 'Made by you';
      case 'override': return 'Your version of ' + d.source;
      case 'file': return 'From ' + d.source + '.json';
      default: return 'From ' + d.source;
    }
  }

  function renderStatus() {
    const s = $('status');
    s.classList.toggle('bad', !state.ready);
    if (!state.ready) { s.textContent = 'Dials do not run: ' + (state.why || 'ConditionEngine is not installed.'); return; }
    const n = state.dials.filter((d) => d.live).length;
    const errs = (state.fileErrors || []).length;
    s.textContent = n + (n === 1 ? ' dial runs' : ' dials run') + (state.inGame === false ? ' · No game is loaded' : '') +
      (errs ? ' · ' + errs + (errs === 1 ? ' file has a problem' : ' files have problems') : '');
    renderKeyRow();
    s.title = (state.fileErrors || []).join('\n');
  }

  const EMPTY = {
    dials: ['Dials: values that change',
      'A dial is a number. Rules change the number. For example, an event sets the dial to on, a condition sets it to 10, ' +
      'or a rate decreases it each second. Each dial is also a value ($name) that other mods can read. ' +
      'SkyrimNet prompts read all dials with get_dials(npc.UUID).'],
    conditions: ['Named conditions',
      'A named condition is a condition with a name (@Name). Mods, dials and you can make named conditions. ' +
      'No Talk Just Hands, OAR and scripts can use them. SkyrimNet prompts read them with ce_condition(npc.UUID, "Name").value. ' +
      'You can also give a condition a text. NPCs know this text while the condition is true for them.'],
    values: ['Named values',
      'A named value is a number with a name ($name). Some values combine many mods. For example, $hunger gives the value ' +
      'from the survival mod that you use. Dials are values too. To make a value, write an expression, for example ' +
      '$hunger * 0.5 + $fatigue * 0.5.']
  };
  function showPanel(which) {
    $('empty').classList.toggle('hidden', which !== 'empty');
    $('editor').classList.toggle('hidden', which !== 'editor');
    $('named').classList.toggle('hidden', which !== 'named');
  }
  function renderEmpty() {
    const [title, text] = EMPTY[tab];
    $('empty').querySelector('h2').textContent = title;
    const ps = $('empty').querySelectorAll('p');
    ps[0].textContent = text;
    ps[1].classList.toggle('hidden', tab !== 'dials');
    $('ideas').classList.toggle('hidden', tab !== 'dials');
    showPanel('empty');
  }

  // ── Size: the view's device scale, so the editor is not tiny at 1440p or 4K ──
  const SIZES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  // The screen height in real pixels (CSS px times the scale now)
  const screenHeight = () => window.innerHeight * (window.devicePixelRatio || 1);
  // The size by the screen: 100 % at 1080p, 133 % at 1440p, 200 % at 4K
  const autoScale = () => Math.min(3, Math.max(1, Math.round(screenHeight() / 1080 * 20) / 20));
  const wantedScale = () => (state.uiScale > 0 ? state.uiScale : autoScale());
  let sizePick = null;
  function applyScale() {
    if (!state.uiScaleCan) return;
    $('size-row').classList.remove('hidden');
    const want = wantedScale();
    if (Math.abs(want - (window.devicePixelRatio || 1)) > 0.02) send('setScale', { scale: want });
    const options = [[0, 'By the screen (' + Math.round(autoScale() * 100) + ' %)']].concat(SIZES.map((x) => [x, Math.round(x * 100) + ' %']));
    if (!sizePick) {
      sizePick = select2(options, state.uiScale > 0 ? state.uiScale : 0, { width: 220 });
      sizePick.addEventListener('change', () => {
        const choice = Number(sizePick.value) || 0;
        state.uiScale = choice;
        send('setScale', { scale: choice > 0 ? choice : autoScale(), choice: choice });
      });
      $('size-pick').appendChild(sizePick);
    } else {
      sizePick.setOptions(options);
    }
  }

  // ── Selecting, new, templates ──────────────────────────────────────────────
  function confirmLeave() {
    return !dirty || window.confirm('You did not save the changes to ' + (draft && draft.label || draftId) + '. Discard the changes?');
  }

  function select(key) {
    const d = findDial(key);
    if (!d || !confirmLeave()) return;
    selectedKey = key;
    loadDial(d);
    renderList();
  }

  // `refresh`: the same dial came back from the host; keep what the messages say
  function loadDial(d, refresh) {
    if (!refresh || d.id !== draftId) openRules.clear();
    draft = clone(d.json || {});
    draftId = d.id;
    previousId = d.id;
    idTouched = true;
    dirty = false;
    showEditor();
    if (!refresh || (d.errors || []).length) showMessages(d.errors || [], d.warnings || []);
  }

  function uniqueId(base) {
    let id = (base || 'dial').replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
    if (!findDial(id.toLowerCase())) return id;
    for (let i = 2; ; ++i) if (!findDial((id + '_' + i).toLowerCase())) return id + '_' + i;
  }

  // A name for expressions from a label: "Fear of the player" -> fear_of_the_player (dials, values), FearOfThePlayer (conditions)
  function slug(label, pascal) {
    const words = String(label || '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return '';
    const s = pascal ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join('') : words.join('_').toLowerCase();
    return /^\d/.test(s) ? '_' + s : s;
  }

  function startNew(json, id) {
    if (!confirmLeave()) return;
    selectedKey = null;
    draft = clone(json);
    draftId = uniqueId(id);
    openRules.clear();
    previousId = '';
    idTouched = false;
    dirty = true;
    showEditor();
    renderList();
    scheduleValidate();
    $('f-label').focus();
  }

  function renderTemplates() {
    const menu = $('templates');
    const ideas = $('ideas');
    menu.innerHTML = '';
    ideas.innerHTML = '';
    for (const t of window.DIAL_TEMPLATES || []) {
      const item = el('div', 'item');
      item.appendChild(el('b', '', t.title));
      item.appendChild(el('span', '', t.blurb));
      item.addEventListener('click', () => { menu.classList.add('hidden'); startNew(t.json, t.id); });
      menu.appendChild(item);
      const idea = el('div', 'idea');
      idea.appendChild(el('b', '', t.title));
      idea.appendChild(el('span', '', t.blurb));
      idea.addEventListener('click', () => startNew(t.json, t.id));
      ideas.appendChild(idea);
    }
  }

  // ── The editor ─────────────────────────────────────────────────────────────
  function showEditor() {
    showPanel('editor');
    renderEditor();
    renderSkyrimNetSection(true);
  }

  // ── In SkyrimNet: what SkyrimNet gets from this dial, per NPC ─────────────
  // The levels with knowledge and the AI actions of the dial
  function skyrimnetParts() {
    const conds = (draft && draft.conditions) || {};
    const knowledge = Object.keys(conds).filter((k) => conds[k] && typeof conds[k] === 'object' && String(conds[k].knowledge || '').trim());
    const actions = rules().filter((r) => r.aiAction).map((r) => String(r.aiAction));
    return { knowledge: knowledge, actions: actions };
  }
  function renderSkyrimNetSection(reset) {
    const parts = skyrimnetParts();
    const show = !!draft && (parts.knowledge.length > 0 || parts.actions.length > 0) && !(snStatus && snStatus.available === false);
    $('sn-sec').classList.toggle('hidden', !show);
    if (reset) $('sn-box').innerHTML = '<div class="hint pad">Click Check now. SkyrimNet answers for the player and the NPCs near you that have the dial.</div>';
  }
  function checkSkyrimNet() {
    const box = $('sn-box');
    const d = selectedDial();
    if (dirty || !d) { box.innerHTML = '<div class="hint pad">Save the dial first. SkyrimNet has only the saved dial.</div>'; return; }
    const parts = skyrimnetParts();
    const names = { '0x00000014': 'Player' };
    const actors = [];
    if (playerHasDial !== false) actors.push('0x00000014');
    for (const a of ((live.actors && live.actors[d.id]) || []).slice(0, 12)) { names[a.key] = a.name; if (a.key !== '0x00000014') actors.push(a.key); }
    box.innerHTML = '<div class="hint pad">Asking SkyrimNet…</div>';
    request('skyrimnetCheck', { actors: actors, knowledge: parts.knowledge, actions: parts.actions }).then((res) => {
      const j = parse(res.text || '{}') || {};
      box.innerHTML = '';
      if (!j.available) { box.appendChild(el('div', 'hint pad', 'SkyrimNet is not installed, or it is too old.')); return; }
      // What SkyrimNet has at all
      const reg = el('div', 'sn-reg');
      for (const n of parts.knowledge) {
        const okk = (j.knowledgeRegistered || {})[n];
        reg.appendChild(el('span', okk ? 'ok' : 'bad', (okk ? '✓ ' : '✕ ') + 'Knowledge of @' + n));
      }
      for (const n of parts.actions) {
        const oka = (j.actionsRegistered || {})[n];
        reg.appendChild(el('span', oka ? 'ok' : 'bad', (oka ? '✓ ' : '✕ ') + 'Action ' + n));
      }
      box.appendChild(reg);
      const rows = j.actors || [];
      if (!rows.length) { box.appendChild(el('div', 'hint pad', 'No actor near you has the dial.')); return; }
      const table = el('table', 'sn-table');
      const head = el('tr');
      head.appendChild(el('th', '', 'Actor'));
      for (const n of parts.knowledge) head.appendChild(el('th', '', 'Knows @' + n));
      for (const n of parts.actions) head.appendChild(el('th', '', 'Offered ' + n));
      table.appendChild(head);
      let mismatch = false;
      for (const row of rows) {
        const tr = el('tr');
        tr.appendChild(el('td', 'who', names[row.actor] || row.actor));
        for (const n of parts.knowledge) {
          const k = (row.knowledge || {})[n] || {};
          if (k.skyrimnet) tr.appendChild(el('td', 'ok', '✓ yes'));
          else if (k.condition) { mismatch = true; tr.appendChild(el('td', 'bad', '✕ no, but @' + n + ' is true')); }
          else tr.appendChild(el('td', 'no', 'no'));
        }
        for (const n of parts.actions) tr.appendChild(el('td', (row.actions || {})[n] ? 'ok' : 'no', (row.actions || {})[n] ? '✓ yes' : 'no'));
        table.appendChild(tr);
      }
      box.appendChild(table);
      const notes = ['"Knows" is the answer of SkyrimNet. "Offered" is the answer that ConditionEngine gives when SkyrimNet asks; the AI decides if it selects the action.'];
      if (mismatch) notes.unshift('SkyrimNet does not give some knowledge that is true. After a change, SkyrimNet can take about ten seconds; check again. If it stays, see ConditionEngine.log and SkyrimNet.log.');
      for (const t of notes) box.appendChild(el('div', 'hint pad', t));
      if (j.error) box.appendChild(el('div', 'hint pad bad', j.error));
    });
  }
  $('sn-check').addEventListener('click', checkSkyrimNet);

  function kindOf(j) {
    if (j.kind) return j.kind === 'bool' || j.kind === 'switch' ? 'toggle' : (j.kind === 'options' ? 'choice' : j.kind);
    return j.options ? 'choice' : 'number';
  }

  function optionsOf(j) {
    const out = [];
    if (Array.isArray(j.options)) j.options.forEach((label, i) => out.push([i, label]));
    else if (j.options && typeof j.options === 'object') {
      for (const k of Object.keys(j.options)) out.push([Number(k), j.options[k]]);
      out.sort((a, b) => a[0] - b[0]);
    }
    return out;
  }

  function renderEditor() {
    const j = draft;
    $('f-label').value = j.label || '';
    $('f-id').value = draftId;
    const kind = kindOf(j);
    for (const b of document.querySelectorAll('#f-kind-seg button')) b.classList.toggle('active', b.dataset.kind === kind);
    const range = Array.isArray(j.range) ? j.range : [j.min !== undefined ? j.min : 0, j.max !== undefined ? j.max : 100];
    $('f-min').value = range[0];
    $('f-max').value = range[1];
    renderDefault(kind);
    $('f-unit').value = j.unit || '';
    $('f-integer').checked = !!j.integer;
    $('f-description').value = j.description || '';
    $('f-category').value = j.category || '';
    $('f-icon').value = j.icon || '';
    const scope = (j.scope || 'global').toLowerCase();
    // An actor dial with no track is the player's alone
    const track = (j.track || j.actors || '').trim();
    $('f-scope').value = scope === 'global' ? 'global' : scope === 'player' || !track || track === 'IsPlayer' ? 'player' : 'actor';
    renderTrack(track);
    $('f-persist').checked = j.persist !== false;
    $('f-oar').checked = j.oar === true;
    $('f-thresholds').value = (j.thresholds || []).join(', ');
    $('f-precision').value = j.precision !== undefined ? j.precision : '';
    $('f-provides').value = [].concat(j.provides || []).join(', ');
    $('f-priority').value = j.priority !== undefined ? j.priority : '';
    $('f-enabled').checked = j.enabled !== false;
    for (const e of document.querySelectorAll('.when-number')) e.classList.toggle('hidden', kind !== 'number');
    for (const e of document.querySelectorAll('.when-choice')) e.classList.toggle('hidden', kind !== 'choice');
    for (const e of document.querySelectorAll('.when-actor')) e.classList.toggle('hidden', $('f-scope').value !== 'actor');
    renderOptions();
    renderRules();
    renderConditions();
    renderOrigin();
    renderLive();
    renderDialSnippets();
    $('json').value = JSON.stringify(draft, null, 2);
    $('form').classList.toggle('hidden', jsonMode);
    $('json-box').classList.toggle('hidden', !jsonMode);
  }

  // The start value: a number, on / off, or one of the options
  function renderDefault(kind) {
    const box = $('f-default-box');
    box.innerHTML = '';
    let c;
    if (kind === 'toggle' || kind === 'choice') {
      const opts = kind === 'toggle' ? [[0, 'Off'], [1, 'On']] : optionsOf(draft);
      const d = draft.default;
      const byLabel = typeof d === 'string' ? opts.find(([, l]) => l.toLowerCase() === d.toLowerCase()) : null;
      c = select2(opts.map(([v, l]) => [String(v), l]), byLabel ? String(byLabel[0]) : d !== undefined ? String(d) : String(opts.length ? opts[0][0] : 0));
      c.addEventListener('change', () => { setKey('default', Number(c.value) || undefined); changed(); });
    } else {
      c = el('input');
      c.type = 'text';
      c.style.width = '120px';
      c.placeholder = 'The lowest value';
      c.value = draft.default !== undefined ? draft.default : '';
      c.addEventListener('input', () => { setKey('default', numberOrText(c.value)); changed(); });
    }
    c.id = 'f-default';
    box.appendChild(c);
  }

  // Which actors have a per-actor dial: a preset, or conditions
  // `forceCustom`: show the conditions also for a preset
  function renderTrack(track, forceCustom) {
    const t = String(track || '').trim();
    const preset = TRACK_PRESETS.find((p) => p.replace(/\s/g, '') === t.replace(/\s/g, ''));
    const custom = forceCustom || (!preset && t !== '' && t !== 'IsPlayer');
    $('f-track-preset').value = custom ? 'custom' : preset || TRACK_PRESETS[0];
    const box = $('f-track-box');
    box.innerHTML = '';
    box.classList.toggle('hidden', !custom || $('f-scope').value !== 'actor');
    if (!custom) return;
    box.appendChild(el('div', 'hint', 'An actor has the dial when these conditions are true for the actor:'));
    box.appendChild(window.CEPicker.conditionPicker({
      value: t, catalog: catalogWithDraft, explain: (x) => explain(x, false),
      onChange: (x) => { delete draft.actors; setKey('track', x.trim()); changed(); }
    }).el);
  }

  function renderOrigin() {
    const d = selectedDial();
    const badge = $('origin');
    const revert = $('revert');
    const save = $('save');
    if (!d) {
      badge.textContent = 'New. Not saved.';
      revert.classList.add('hidden');
      save.textContent = 'Save';
    } else {
      badge.textContent = originText(d) + (d.live ? '' : ' · Off');
      revert.classList.toggle('hidden', d.origin !== 'user' && d.origin !== 'override');
      revert.textContent = d.origin === 'override' ? 'Use ' + d.source + '\'s version' : 'Delete';
      save.textContent = d.origin === 'file' || d.origin === 'mod' ? 'Save as my version' : 'Save';
    }
    save.disabled = !dirty && !!d;
    $('unsaved').classList.toggle('hidden', !dirty);
    $('f-tile').textContent = (draft && draft.icon) || categoryIcon(draft && draft.category) || '◉';
  }
  function categoryIcon(id) {
    const c = ((catalog && catalog.categories) || []).find((x) => x.id === (id || 'dials'));
    return c && c.icon ? c.icon : '';
  }

  function changed() {
    dirty = true;
    refreshUses();
    renderSkyrimNetSection(false);
    renderDialSnippets();
    $('json').value = JSON.stringify(draft, null, 2);
    renderOrigin();
    scheduleValidate();
  }

  function setKey(key, value) {
    if (value === undefined || value === '' || value === null) delete draft[key];
    else draft[key] = value;
  }

  function numberOrText(text) {
    const t = String(text).trim();
    if (t === '') return undefined;
    const n = Number(t);
    return isFinite(n) && t !== '' ? n : t;
  }

  function list(text) {
    return String(text).split(',').map((s) => s.trim()).filter(Boolean);
  }

  function bindBasics() {
    const on = (id, fn, ev) => $(id).addEventListener(ev || 'input', () => { fn($(id)); changed(); });
    on('f-label', (e) => {
      setKey('label', e.value);
      if (!idTouched && !selectedDial()) {
        draftId = uniqueId(slug(e.value) || 'dial');
        $('f-id').value = draftId;
        $('f-id').classList.remove('bad');
      }
    });
    $('f-id').addEventListener('input', () => {
      draftId = $('f-id').value.trim();
      idTouched = true;
      $('f-id').classList.toggle('bad', !/^[A-Za-z_][A-Za-z0-9_]*$/.test(draftId));
      changed();
    });
    for (const b of document.querySelectorAll('#f-kind-seg button')) {
      b.addEventListener('click', () => {
        const kind = b.dataset.kind;
        if (kind === kindOf(draft)) return;
        delete draft.kind; delete draft.options; delete draft.range; delete draft.min; delete draft.max; delete draft.integer;
        if (kind === 'toggle') draft.kind = 'toggle';
        if (kind === 'choice') { draft.kind = 'choice'; draft.options = ['Off', 'On']; }
        if (kind === 'number') draft.range = [0, 100];
        delete draft.default;
        renderEditor();
        changed();
      });
    }
    const range = () => {
      const min = Number($('f-min').value), max = Number($('f-max').value);
      draft.range = [isFinite(min) ? min : 0, isFinite(max) ? max : 100];
      delete draft.min; delete draft.max;
    };
    on('f-min', range);
    on('f-max', range);
    on('f-unit', (e) => setKey('unit', e.value.trim()));
    on('f-integer', (e) => setKey('integer', e.checked || undefined), 'change');
    on('f-description', (e) => setKey('description', e.value));
    on('f-category', (e) => setKey('category', e.value.trim()));
    on('f-icon', (e) => setKey('icon', e.value.trim()));
    on('f-scope', (e) => {
      setKey('scope', e.value === 'global' ? undefined : e.value);
      delete draft.actors;
      if (e.value !== 'actor') delete draft.track;
      else if (!draft.track) draft.track = TRACK_PRESETS[0];
      for (const x of document.querySelectorAll('.when-actor')) x.classList.toggle('hidden', e.value !== 'actor');
      renderTrack(draft.track);
    }, 'change');
    on('f-track-preset', (e) => {
      delete draft.actors;
      const custom = e.value === 'custom';
      if (!custom) draft.track = e.value;
      renderTrack(draft.track, custom);
    }, 'change');
    on('f-persist', (e) => setKey('persist', e.checked ? undefined : false), 'change');
    on('f-oar', (e) => setKey('oar', e.checked ? true : undefined), 'change');
    on('f-thresholds', (e) => {
      const t = list(e.value).map(Number).filter((n) => isFinite(n));
      setKey('thresholds', t.length ? t : undefined);
    });
    on('f-precision', (e) => setKey('precision', e.value === '' ? undefined : Number(e.value)));
    on('f-provides', (e) => { const p = list(e.value); setKey('provides', p.length ? p : undefined); });
    on('f-priority', (e) => setKey('priority', e.value === '' ? undefined : Number(e.value)));
    on('f-enabled', (e) => setKey('enabled', e.checked ? undefined : false), 'change');
  }

  // options
  function renderOptions() {
    const box = $('options');
    box.innerHTML = '';
    const opts = optionsOf(draft);
    opts.forEach(([value, label], i) => {
      const row = el('div', 'row');
      const v = el('input', 'narrow');
      v.type = 'number';
      v.value = value;
      const l = el('input', 'grow');
      l.value = label;
      const x = el('button', 'small', '✕');
      const write = () => {
        const o = {};
        document.querySelectorAll('#options .row').forEach((r) => {
          const ins = r.querySelectorAll('input');
          if (ins[1].value.trim() !== '') o[String(Math.round(Number(ins[0].value) || 0))] = ins[1].value;
        });
        draft.options = o;
        renderDefault('choice');
        changed();
      };
      v.title = 'The number of the option';
      l.placeholder = 'Name of the option';
      x.title = 'Remove this option';
      v.addEventListener('input', write);
      l.addEventListener('input', write);
      x.addEventListener('click', () => { row.remove(); write(); });
      row.append(v, l, x);
      box.appendChild(row);
    });
  }
  $('add-option').addEventListener('click', () => {
    const opts = optionsOf(draft);
    const next = opts.length ? opts[opts.length - 1][0] + 1 : 0;
    const o = {};
    for (const [v, l] of opts) o[String(v)] = l;
    o[String(next)] = 'Option ' + (next + 1);
    draft.options = o;
    renderOptions();
    renderDefault('choice');
    changed();
  });

  // conditions
  // A condition of the dial in short form: ">= 75" (a number), "== 1" (on / off), "Casual" (an option label).
  // Returns {op, value} or null for a full expression.
  function shortForm(text) {
    const t = String(text || '').trim();
    const m = /^(>=|<=|==|!=|>|<|=)\s*(-?\d+(?:\.\d+)?)$/.exec(t);
    if (m) return { op: m[1] === '=' ? '==' : m[1], value: Number(m[2]) };
    const opt = optionsOf(draft).find(([, label]) => label.toLowerCase() === t.toLowerCase());
    return opt ? { op: '==', value: opt[0] } : null;
  }

  // ── Links between a level and what uses it ──────────────────────────────
  const refRe = (name) => new RegExp('@' + String(name).replace(/[^A-Za-z0-9_]/g, '') + '(?![A-Za-z0-9_])', 'i');
  // Fields of a rule that hold text, not expressions
  const TEXT_KEYS = new Set(['label', 'description', 'tell', 'tellAs', 'tellTo', 'text', 'send', 'sendText', 'event', 'skyrimnet', 'aiAction', 'key', 'form', 'keyword']);
  function exprStrings(rule, fn) {
    for (const k of Object.keys(rule)) {
      if (TEXT_KEYS.has(k)) continue;
      if (typeof rule[k] === 'string') { const v = fn(rule[k], k); if (v !== undefined) rule[k] = v; }
    }
  }
  // The rules of this dial that use @name: [index]
  function rulesUsing(name) {
    const re = refRe(name);
    const out = [];
    rules().forEach((r, i) => { let hit = false; exprStrings(Object.assign({}, r), (t) => { if (re.test(t)) hit = true; }); if (hit) out.push(i); });
    return out;
  }
  // Other dials that use @name
  function dialsUsing(name) {
    const re = refRe(name);
    return state.dials.filter((d) => d.id.toLowerCase() !== String(draftId).toLowerCase() && re.test(JSON.stringify(d.json || {})));
  }
  // Rename @from to @to everywhere in this dial: rules, who has the dial, the other levels
  function renameLevel(from, to) {
    if (!from || !to || from === to) return 0;
    const re = new RegExp(refRe(from).source, 'gi');
    let n = 0;
    const swap = (t) => { const u = t.replace(re, () => { ++n; return '@' + to; }); return u === t ? undefined : u; };
    for (const r of rules()) exprStrings(r, swap);
    if (typeof draft.track === 'string') { const u = swap(draft.track); if (u !== undefined) draft.track = u; }
    const conds = draft.conditions || {};
    for (const k of Object.keys(conds)) {
      const e = conds[k];
      if (typeof e === 'string') { const u = swap(e); if (u !== undefined) conds[k] = u; }
      else if (e && typeof e.expr === 'string') { const u = swap(e.expr); if (u !== undefined) e.expr = u; }
    }
    return n;
  }
  function openRule(index) {
    openRules.add(index);
    renderRules();
    const card = document.querySelectorAll('#rules .rule')[index];
    if (card) card.scrollIntoView({ block: 'center' });
  }
  // Each level's "Used by" line again, after a change to the rules
  function refreshUses() {
    document.querySelectorAll('#conditions .uses[data-name]').forEach((u) => u.replaceWith(usesLine(u.dataset.name)));
  }
  // "Used by: rule 4 · The NPC forgives the player"
  function usesLine(name) {
    const line = el('div', 'uses');
    line.dataset.name = name;
    const mine = rulesUsing(name);
    const others = dialsUsing(name);
    if (!mine.length && !others.length) {
      line.appendChild(el('span', 'none', 'No rule uses @' + name + ' yet.'));
      return line;
    }
    line.appendChild(el('span', 'lbl', 'Used by'));
    for (const i of mine) {
      const r = rules()[i];
      const b = el('button', 'link', 'Rule ' + (i + 1) + (r.label ? ' · ' + r.label : ''));
      b.title = 'Open the rule';
      b.addEventListener('click', () => openRule(i));
      line.appendChild(b);
    }
    for (const d of others) {
      const b = el('button', 'link other', 'Dial ' + (d.json && d.json.label || d.id));
      b.title = 'This dial uses @' + name + ' too. Open it.';
      b.addEventListener('click', () => { if (confirmLeave()) select(d.id.toLowerCase()); });
      line.appendChild(b);
    }
    return line;
  }

  // The parts of SkyrimNet's character bio that a level can add text to (C++ kPromptHooks). [id, label, note]
  const BIO_HOOKS = [
    ['personality', 'Personality now', 'Mood and temper. Example: Restless; jumps from idea to idea.'],
    ['speech', 'Speech style now', 'How the actor talks. Example: Slurs words and repeats themself.'],
    ['appearance', 'What others see', 'Others see it too. Example: {name} is soaked through, clothes dripping.'],
    ['relationships', 'Feelings toward people', 'Example: {name} resents the player for hitting them.'],
    ['goals', 'Wants now', 'Example: Wants to get warm soon.'],
    ['state', 'Physical state', 'Others see it too. Example: Out of breath after the fight.'],
    ['action', 'Action hint', 'For the action choice of SkyrimNet. Example: Would welcome a fire or warmer clothes.']
  ];

  function renderConditions() {
    const box = $('conditions');
    box.innerHTML = '';
    const conds = draft.conditions || {};
    const rows = Object.keys(conds).map((name) => {
      const entry = conds[name];
      const obj = typeof entry === 'object' && entry;
      return { name: name, expr: obj ? entry.expr || '' : String(entry), knowledge: obj ? entry.knowledge || '' : '',
        bio: obj && entry.skyrimnet && typeof entry.skyrimnet === 'object' ? Object.assign({}, entry.skyrimnet) : {} };
    });
    if (!rows.length) { const h = el('div', 'hint', 'The dial has no levels.'); h.style.padding = '10px 16px'; box.appendChild(h); }
    const write = () => {
      const o = {};
      for (const r of rows) {
        const key = r.name.trim().replace(/^@/, '');
        if (!key) continue;
        const bio = {};
        // An empty text stays while it is being written; ConditionEngine skips empty texts
        for (const h of Object.keys(r.bio)) bio[h] = String(r.bio[h]).trim();
        if (!r.knowledge.trim() && !Object.keys(bio).length) { o[key] = r.expr; continue; }
        o[key] = { expr: r.expr };
        if (r.knowledge.trim()) o[key].knowledge = r.knowledge.trim();
        if (Object.keys(bio).length) o[key].skyrimnet = bio;
      }
      draft.conditions = o;
      if (!Object.keys(o).length) delete draft.conditions;
      changed();
    };
    const kind = kindOf(draft);
    rows.forEach((r, index) => {
      const wrap = el('div', 'cond-row');
      const row = el('div', 'row');
      const n = el('input', 'cond-name');
      n.value = r.name;
      n.title = 'The name that other mods use: @' + r.name;
      let named = r.name;  // the name that the rules use now
      n.addEventListener('input', () => { r.name = n.value; write(); });
      // When the name is done, the rules of this dial follow it
      n.addEventListener('change', () => {
        const to = n.value.trim().replace(/^@/, '');
        if (!/^[A-Za-z_]\w*$/.test(to) || to === named) return;
        const others = dialsUsing(named);
        const count = renameLevel(named, to);
        named = to;
        write();
        renderRules();
        renderConditions();
        const note = [];
        if (count) note.push('The rules of this dial now use @' + to + '.');
        if (others.length) note.push('Dial ' + others.map((d) => d.json && d.json.label || d.id).join(', ') + ' still uses the old name.');
        if (note.length) showMessages([], note);
      });
      row.append(el('span', 'dollar', '@'), n);
      n.addEventListener('input', () => { n.title = 'The name that other mods use: @' + n.value; });
      const short = shortForm(r.expr);
      if (short) {
        row.appendChild(el('span', 'word', 'is true when the value is'));
        if (kind === 'toggle' && short.op === '==' && (short.value === 0 || short.value === 1)) {
          const s = select2([['1', 'on'], ['0', 'off']], String(short.value));
          s.addEventListener('change', () => { r.expr = '== ' + s.value; write(); });
          row.appendChild(s);
        } else if (kind === 'choice' && short.op === '==') {
          const opts = optionsOf(draft);
          const s = select2(opts.map(([v, l]) => [String(v), l]), String(short.value));
          s.addEventListener('change', () => { const o = opts.find(([v]) => String(v) === s.value); r.expr = o ? o[1] : '== ' + s.value; write(); });
          row.appendChild(s);
        } else {
          const op = select2([['>=', 'at least'], ['>', 'more than'], ['<=', 'at most'], ['<', 'less than'], ['==', 'equal to'], ['!=', 'not equal to']], short.op);
          const v = el('input', 'cond-num');
          v.type = 'number';
          v.step = 'any';
          v.value = short.value;
          const upd = () => { r.expr = op.value + ' ' + (v.value === '' ? 0 : v.value); write(); };
          op.addEventListener('change', upd);
          v.addEventListener('input', upd);
          row.append(op, v);
        }
      } else {
        row.appendChild(el('span', 'word', 'is true when'));
      }
      row.appendChild(el('span', 'grow-gap'));
      const more = el('button', 'link', short ? 'Use other conditions' : 'Use only the value');
      more.title = short ? 'Use other conditions too, not only the value of this dial.' : 'Compare only the value of this dial.';
      more.addEventListener('click', () => {
        r.expr = short ? conditionExpr(r.expr) : '>= 50';
        write();
        renderConditions();
      });
      const x = el('button', 'x', '✕');
      x.title = 'Remove this level';
      x.addEventListener('click', () => { rows.splice(index, 1); write(); renderConditions(); });
      row.append(more, x);
      wrap.appendChild(row);
      if (!short) {
        wrap.appendChild(window.CEPicker.conditionPicker({
          value: r.expr, catalog: catalogWithDraft, explain: (t) => explain(t, false),
          onChange: (t) => { r.expr = t; write(); }
        }).el);
      }
      const k = el('input', 'knowledge');
      k.placeholder = 'What NPCs know while it is true (SkyrimNet). Optional.';
      k.value = r.knowledge;
      k.addEventListener('input', () => { r.knowledge = k.value; write(); });
      if (!r.knowledge) {
        k.classList.add('hidden');
        const add = el('button', 'link', '+ What NPCs know (SkyrimNet)');
        add.addEventListener('click', () => { add.remove(); k.classList.remove('hidden'); k.focus(); });
        wrap.appendChild(add);
      }
      wrap.appendChild(k);
      // Text for SkyrimNet's character bio while the level is true
      const bioBox = el('div', 'bio-rows');
      for (const [hook, label, note] of BIO_HOOKS) {
        if (r.bio[hook] === undefined) continue;
        const row2 = el('div', 'bio-row');
        row2.appendChild(el('span', 'bio-label', label));
        const t = el('input', 'bio-text');
        t.value = r.bio[hook];
        t.placeholder = note;
        t.title = '{name} becomes the name of the actor';
        t.addEventListener('input', () => { r.bio[hook] = t.value; write(); });
        const x2 = el('button', 'x', '✕');
        x2.title = 'Remove this text';
        x2.addEventListener('click', () => { delete r.bio[hook]; write(); renderConditions(); });
        row2.append(t, x2);
        bioBox.appendChild(row2);
      }
      if (bioBox.childNodes.length) wrap.appendChild(bioBox);
      const freeHooks = BIO_HOOKS.filter(([hook]) => r.bio[hook] === undefined);
      if (freeHooks.length) {
        const addBio = el('button', 'link', '+ Add to the SkyrimNet bio');
        addBio.title = 'Text in the character bio of an NPC while this level is true for the NPC';
        addBio.addEventListener('click', () => {
          window.CEPicker.openList(addBio, freeHooks.map(([hook, label, note]) => ({ value: hook, label: label, note: note })), (e) => {
            r.bio[e.value] = '';
            write();
            renderConditions();
            const inputs = document.querySelectorAll('#conditions .cond-row')[index].querySelectorAll('.bio-text');
            for (const i of inputs) if (!i.value) { i.focus(); break; }
          }, { placeholder: 'Find a part of the bio', width: 440 });
        });
        wrap.appendChild(addBio);
      }
      if (/^[A-Za-z_]\w*$/.test(r.name.trim())) wrap.appendChild(usesLine(r.name.trim()));
      box.appendChild(wrap);
    });
  }
  // The catalog plus this dial's own levels, so a rule can use a level before the dial is saved
  function catalogWithDraft() {
    const conds = (draft && draft.conditions) || {};
    const names = Object.keys(conds).filter((n) => /^[A-Za-z_]\w*$/.test(n));
    if (!catalog || !names.length) return catalog;
    const known = new Set((catalog.namedConditions || []).map((c) => String(c.id).toLowerCase()));
    const mine = names.filter((n) => !known.has(n.toLowerCase())).map((n) => {
      const e = conds[n];
      return { id: n, label: n, expression: conditionExpr(typeof e === 'object' && e ? e.expr || '' : String(e)),
        source: 'This dial', sourceLabel: 'This dial', category: 'dials' };
    });
    return mine.length ? Object.assign({}, catalog, { namedConditions: mine.concat(catalog.namedConditions || []) }) : catalog;
  }
  function conditionExpr(text) {
    const t = text.trim();
    if (/^(>=|<=|==|!=|>|<|=)/.test(t)) return '$' + draftId + ' ' + t.replace(/^=(?!=)/, '==');
    for (const [v, label] of optionsOf(draft)) if (label.toLowerCase() === t.toLowerCase()) return '$' + draftId + ' == ' + v;
    return t;
  }
  $('add-condition').addEventListener('click', () => {
    draft.conditions = draft.conditions || {};
    const kind = kindOf(draft);
    const opts = optionsOf(draft);
    const base = slug(draft.label || draftId, true) || 'Dial';
    let name = kind === 'toggle' ? base + 'On' : kind === 'choice' && opts.length ? base + slug(opts[opts.length - 1][1], true) : base + 'High';
    while (draft.conditions[name] !== undefined) name += '2';
    draft.conditions[name] = kind === 'toggle' ? '== 1' : kind === 'choice' && opts.length ? opts[opts.length - 1][1] : '>= 50';
    renderConditions();
    changed();
  });

  // ── Rules ──────────────────────────────────────────────────────────────────
  function triggerOf(r) { for (const [k] of TRIGGERS) if (r[k] !== undefined) return k; return 'on'; }
  function actionOf(r) { for (const [k] of ACTIONS) if (r[k] !== undefined) return k; return 'set'; }
  function rules() { return (draft.rules = Array.isArray(draft.rules) ? draft.rules : []); }

  // A picker button with the API of a <select>: .value and a 'change' event (picker.js)
  function select2(options, value, o) {
    return window.CEPicker.select(options, value, o);
  }

  function input(value, cls, placeholder) {
    const i = el('input', cls || '');
    i.value = value === undefined || value === null ? '' : value;
    if (placeholder) i.placeholder = placeholder;
    return i;
  }

  function exprInput(value, placeholder, isValue) {
    const wrap = el('span', 'expr-wrap');
    const i = input(value, 'expr', placeholder);
    i.setAttribute('list', 'names');
    const why = el('button', 'why', '?');
    why.title = isValue ? 'Show the value now, for the player, and how ConditionEngine calculates it.' : 'Show why this is true or false now, for the player.';
    why.addEventListener('click', () => explain(i.value, !!isValue));
    wrap.append(i, why);
    return { wrap: wrap, input: i };
  }

  function renderRules() {
    const box = $('rules');
    box.innerHTML = '';
    const rs = rules();
    $('rules-count').textContent = rs.length === 1 ? '1 rule' : rs.length + ' rules';
    if (!rs.length) box.appendChild(el('div', 'hint', 'The dial has no rules. Only a script, a mod or you can change it.'));
    rs.forEach((r, i) => box.appendChild(ruleCard(r, i)));
    updatePlayerHas();
    updateTestButtons();
    window.CEPicker.refreshNow();
  }

  // ── A rule as words: "While outside in the rain: increase by 1.5 each second." ──
  function condWords(expr) {
    const t = String(expr === true ? '' : expr || '').trim();
    if (!t || t === 'true') return null;
    const rows = window.CEPicker.parse(t);
    if (!rows) return t.length > 60 ? t.slice(0, 57) + '…' : t;
    const label = (r) => {
      const ents = window.CEPicker.entries(catalog || {}, 'condition');
      const e = ents.find((x) => x.kind === r.kind && lc(x.name) === lc(r.name));
      const code = (r.kind === 'named' ? '@' : r.kind === 'value' ? '$' : '') + r.name;
      // A label in words reads in the sentence; a label that is only the name ("HoldsGrudge") stays the name
      let s = e && /\s/.test(e.label) ? e.label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase()) : code;
      if (r.op) s += ' ' + (OPS_WORDS[r.op] || r.op) + ' ' + r.rhs;
      return (r.not ? 'not ' : '') + s;
    };
    return rows.map((r, i) => (i ? (r.join === 'or' ? ' or ' : ' and ') : '') + label(r)).join('');
  }
  const OPS_WORDS = { '>=': 'at least', '>': 'more than', '<=': 'at most', '<': 'less than', '==': 'equal to', '!=': 'not equal to' };
  const nice = (v) => String(Math.round(Number(v) * 10000) / 10000);  // a number without trailing zeros
  // Time units in the editor. The files keep seconds (real clock) or game hours (game clock); the editor converts.
  // [id, plural, singular, clock, size in the stored unit]
  const TIME_UNITS = [['s', 'seconds', 'second', 'real', 1], ['min', 'minutes', 'minute', 'real', 60], ['h', 'hours', 'hour', 'real', 3600],
    ['gh', 'game hours', 'game hour', 'game', 1], ['gd', 'game days', 'game day', 'game', 24]];
  const unitInfo = (id) => TIME_UNITS.find((u) => u[0] === id);
  const unitMemory = new WeakMap();  // rule -> {field: unit id}, so a unit that the user picked stays
  function guessUnit(r, v, perTime) {
    const game = r.clock === 'game';
    const n = Number(v);
    if (perTime || !isFinite(n) || n <= 0) return game ? 'gh' : 's';
    if (game) return n >= 24 && n % 24 === 0 ? 'gd' : 'gh';
    if (n >= 3600 && n % 3600 === 0) return 'h';
    if (n >= 60 && n % 60 === 0) return 'min';
    return 's';
  }
  function unitOf(r, key, perTime, fallback) {
    const m = unitMemory.get(r);
    const u = m && m[key] && unitInfo(m[key]);
    if (u && (u[3] === 'game') === (r.clock === 'game')) return u;
    return unitInfo(guessUnit(r, r[key] !== undefined ? r[key] : fallback, perTime));
  }
  function rememberUnit(r, key, id) {
    let m = unitMemory.get(r);
    if (!m) { m = {}; unitMemory.set(r, m); }
    m[key] = id;
  }
  // "30 seconds", "1 game day"
  function timeWords(r, key, fallback) {
    const u = unitOf(r, key, false, fallback);
    const n = Number(r[key] !== undefined ? r[key] : fallback) / u[4];
    return nice(n) + ' ' + (n === 1 ? u[2] : u[1]);
  }

  function ruleWords(r) {
    const parts = [];  // [text, emphasis]
    const t = (x) => parts.push([x, '']);
    const em = (x, a) => parts.push([String(x), a ? 'a' : 'e']);
    const trig = triggerOf(r);
    const cond = condWords(r[trig]);
    if (trig === 'while') { if (cond) { t('While '); em(cond); } else t('Always'); }
    else if (trig === 'when') { t('When '); em(cond || 'the conditions'); t(r.edge === 'falling' ? ' stops' : r.edge === 'both' ? ' changes' : ' starts'); }
    else if (trig === 'on') { t('When '); em(eventLabel(r.on).replace(/^./, (c) => c.toLowerCase())); if (r.keyword) { t(' with the keyword '); em(r.keyword); } }
    else if (trig === 'event') { t('When the mod event '); em(r.event || '?'); t(' occurs'); }
    else if (trig === 'every') { t('Each '); em(timeWords(r, 'every', 5)); }
    else if (trig === 'key') { t('When the player pushes '); em(r.key || '?'); }
    else if (trig === 'skyrimnet') { t('When '); em(skyrimnetWords(r.skyrimnet || '?')); t(' (SkyrimNet)'); }
    else if (trig === 'aiAction') { t('When the AI selects '); em(r.aiAction || '?'); }
    if (r.other === 'player') t(' by the player');
    else if (r.other === '!player') t(' not by the player');
    t(': ');
    const act = actionOf(r);
    const v = r[act];
    const neg = typeof v === 'number' && v < 0;
    const rateUnit = act === 'rate' ? unitOf(r, 'rate', true) : null;
    const amount = typeof v === 'number' ? (rateUnit ? nice(Math.abs(v * rateUnit[4])) : fmt(Math.abs(v))) : String(v);
    if (act === 'set') { t(trig === 'while' ? 'keep the value at ' : 'set the value to '); em(shownOption(v), true); }
    else if (act === 'add') { t(neg ? 'decrease by ' : 'increase by '); em(amount, true); }
    else if (act === 'multiply') { t('multiply by '); em(v, true); }
    else if (act === 'toggle') t('switch on or off');
    else if (act === 'reset') t('go back to the start value');
    else if (act === 'cycle') t(Number(v) < 0 ? 'go back ' + Math.abs(v) + ' option' + (Math.abs(v) === 1 ? '' : 's') : 'go to the next option');
    else if (act === 'rate') { t(neg ? 'decrease by ' : 'increase by '); em(amount, true); t(' each ' + rateUnit[2]); }
    else if (act === 'approach') { t('move toward '); em(v, true); t(', half the distance in '); em(timeWords(r, 'halfLife', 30), true); }
    else if (act === 'send') { t('send the mod event '); em(r.send || '?', true); }
    if (r.actor) { t(' for '); em(changesWords(r)); }
    if (r.if) { t('. Only if '); em(condWords(r.if)); }
    if (r.for) { t('. Undo after '); em(timeWords(r, 'for')); }
    if (r.chance !== undefined && r.chance < 1) { t('. Chance '); em(Math.round(r.chance * 100) + ' %'); }
    if (r.cooldown) { t('. Not again for '); em(timeWords(r, 'cooldown')); }
    t('.');
    const span = el('span', 'say');
    for (const [x, kind] of parts) span.appendChild(kind ? el('em', kind === 'a' ? 'a' : '', x) : document.createTextNode(x));
    return span;
  }
  function shownOption(v) {
    const opts = optionsOf(draft);
    const hit = typeof v === 'number' ? opts.find(([n]) => n === v) : null;
    if (kindOf(draft) === 'toggle' && (v === 0 || v === 1)) return v ? 'on' : 'off';
    return hit ? hit[1] : String(v);
  }
  function ranText(age) {
    if (age === null || age === undefined) return ['never', false];
    if (age < 1.5) return ['now', true];
    if (age < 60) return [Math.round(age) + ' s ago', false];
    if (age < 3600) return [Math.round(age / 60) + ' min ago', false];
    return [Math.round(age / 3600) + ' h ago', false];
  }
  function renderRuleAges() {
    const d = selectedDial();
    const ages = d && live.rules ? live.rules[d.id] : null;
    document.querySelectorAll('#rules .rule').forEach((card, i) => {
      const ran = card.querySelector('.ran');
      if (!ran) return;
      if (!ages || dirty) { ran.textContent = ''; return; }
      const [text, now] = ranText(ages[i]);
      ran.textContent = text;
      ran.classList.toggle('now', now);
    });
  }

  // Names of mod events: seen in this game, sent or heard by the dials
  function modEventOptions() {
    const out = [];
    const seen = new Set();
    const add = (name, label, note, group) => { if (!name || seen.has(lc(name))) return; seen.add(lc(name)); out.push([name, label || name, note || '', group]); };
    for (const e of lists.modEvents || []) {
      add(e.name, e.name, e.count + (e.count === 1 ? ' time' : ' times') + ' · last ' + ranText(e.ago)[0], 'Seen in this game');
    }
    for (const d of state.dials) {
      for (const r of (d.json && d.json.rules) || []) {
        if (r.send) add(r.send, r.send, 'Sent by ' + (d.label || d.id), 'Used by your dials');
        if (r.event) add(r.event, r.event, 'Heard by ' + (d.label || d.id), 'Used by your dials');
      }
    }
    add('Dials_Changed', 'Dials_Changed', 'Each dial sends it at its levels', 'Used by your dials');
    return out;
  }
  function refreshLists() {
    return request('lists', {}).then((res) => { const l = parse(res.text || '{}'); if (l && typeof l === 'object') lists = l; });
  }

  function ruleCard(r, index) {
    const isOpen = openRules.has(index);
    const card = el('div', 'rule' + (isOpen ? ' open' : '') + (r.enabled === false ? ' disabled' : ''));
    const rerender = () => { renderRules(); changed(); };

    // The head: number, name, the rule in words, when it ran, on / off, order
    const head = el('div', 'rule-head');
    head.appendChild(el('span', 'num', String(index + 1)));
    const box = el('span', 'say-box');
    box.appendChild(el('span', 'rname', r.label || 'Rule ' + (index + 1)));
    box.appendChild(ruleWords(r));
    head.appendChild(box);
    const acts = el('span', 'acts');
    acts.appendChild(el('span', 'ran', ''));
    const en = el('input');
    en.type = 'checkbox';
    en.checked = r.enabled !== false;
    en.title = 'On: the rule runs. Off: the rule stops, and the editor keeps it.';
    en.addEventListener('change', () => { if (en.checked) delete r.enabled; else r.enabled = false; card.classList.toggle('disabled', !en.checked); changed(); });
    const up = el('button', 'icon', '▲');
    const down = el('button', 'icon', '▼');
    up.title = 'Move the rule up';
    down.title = 'Move the rule down';
    up.disabled = index === 0;
    down.disabled = index === rules().length - 1;
    const move = (to) => {
      const rs = rules();
      rs.splice(to, 0, rs.splice(index, 1)[0]);
      const a = openRules.has(index), b = openRules.has(to);
      openRules.delete(index); openRules.delete(to);
      if (a) openRules.add(to);
      if (b) openRules.add(index);
      rerender();
    };
    up.addEventListener('click', () => move(index - 1));
    down.addEventListener('click', () => move(index + 1));
    acts.append(en, up, down);
    head.appendChild(acts);
    head.addEventListener('click', (e) => {
      if (e.target.closest('button, input')) return;
      if (openRules.has(index)) openRules.delete(index); else openRules.add(index);
      card.classList.toggle('open');
    });
    card.appendChild(head);

    const body = el('div', 'rule-body');
    card.appendChild(body);
    const line = (word, ...children) => {
      const l = el('div', 'rule-line');
      l.appendChild(el('span', 'word', word));
      const col = el('div', 'col');
      for (const c of children) if (c) col.appendChild(c);
      l.appendChild(col);
      body.appendChild(l);
      return col;
    };
    const fields = (...kids) => { const f = el('div', 'fields'); for (const k of kids) if (k) f.appendChild(typeof k === 'string' ? el('span', 'unit', k) : k); return f; };
    const num = (value, placeholder, onSet, width) => {
      const i = input(value, 'num', placeholder);
      i.type = 'number';
      i.step = 'any';
      if (width) i.style.width = width + 'px';
      i.addEventListener('input', () => { onSet(i.value === '' ? undefined : Number(i.value)); changed(); refreshWords(); });
      return i;
    };
    // A unit picker for a time: seconds, minutes, hours, game hours, game days. The rule stores seconds or game
    // hours; the number that is shown stays, and the editor stores it in the new unit.
    const unitPick = (key, numInput, perTime, fallback) => {
      const u = unitOf(r, key, perTime, fallback);
      const s = select2(TIME_UNITS.map((x) => [x[0], perTime ? x[2] : x[1], x[3] === 'game' ? 'Game clock: sleep and wait count' : 'Real time']), u[0]);
      s.title = 'Seconds, minutes and hours are real time. Game hours and game days follow the game clock, so sleep and wait count. All the times of one rule use the same clock.';
      s.addEventListener('change', () => {
        const nu = unitInfo(s.value);
        const familyChange = (nu[3] === 'game') !== (r.clock === 'game');
        if (nu[3] === 'game') r.clock = 'game'; else delete r.clock;
        if (familyChange) unitMemory.delete(r);
        rememberUnit(r, key, nu[0]);
        const shown = numInput && numInput.value !== '' ? Number(numInput.value) : NaN;
        if (isFinite(shown)) r[key] = perTime ? shown / nu[4] : shown * nu[4];
        rerender();
      });
      return s;
    };
    // A time: the number in the unit that is shown, and the unit picker
    const timeField = (key, placeholder, required, fallback) => {
      const u = unitOf(r, key, false, fallback);
      const i = input(r[key] !== undefined ? nice(Number(r[key]) / u[4]) : '', 'num', placeholder);
      i.type = 'number';
      i.step = 'any';
      i.style.width = '70px';
      i.addEventListener('input', () => {
        const cur = unitOf(r, key, false, fallback);
        if (i.value === '' || !isFinite(Number(i.value))) { if (required) r[key] = fallback; else delete r[key]; }
        else r[key] = Number(i.value) * cur[4];
        changed();
        refreshWords();
      });
      return [i, unitPick(key, i, false, fallback)];
    };
    const refreshWords = () => { const old = box.querySelector('.say'); if (old) box.replaceChild(ruleWords(r), old); };

    // NAME
    const label = input(r.label, 'wide', 'A name for the rule (optional)');
    label.addEventListener('input', () => {
      if (label.value) r.label = label.value; else delete r.label;
      box.querySelector('.rname').textContent = r.label || 'Rule ' + (index + 1);
      changed();
    });
    line('Name', fields(label));

    // WHEN
    const trig = triggerOf(r);
    const trigSel = select2(TRIGGERS.map(([k, l]) => [k, l.charAt(0).toUpperCase() + l.slice(1)]), trig, { cls: 'word' });
    const tf = fields(trigSel);
    let help = '';
    if (trig === 'on') {
      const evs = GAME_EVENTS().map((e) => [e.name, eventLabel(e.name), EVENT_HELP[e.name] || e.help || '', EVENT_INFO[e.name] ? EVENT_INFO[e.name][1] : 'Other']);
      const s = select2(evs, r.on, { cls: 'acc', placeholder: 'a game event' });
      s.addEventListener('change', () => { r.on = s.value; rerender(); });
      tf.appendChild(s);
      const ev = GAME_EVENTS().find((e) => e.name === r.on);
      help = EVENT_HELP[r.on] || (ev ? ev.help : '');
    } else if (trig === 'event') {
      const s = select2(modEventOptions, r.event, { cls: 'acc', placeholder: 'Name of the mod event', custom: 'A different mod event', width: 380 });
      s.addEventListener('change', () => { r.event = String(s.value).trim(); rerender(); });
      tf.appendChild(s);
      help = 'An SKSE mod event (SendModEvent), or Dials.Signal from a script. DialsEvent gives the number of the event.';
    } else if (trig === 'when') {
      const edge = select2([['rising', 'starts (becomes true)'], ['falling', 'stops (becomes false)'], ['both', 'changes (true or false)']], r.edge || 'rising');
      edge.addEventListener('change', () => { if (edge.value === 'rising') delete r.edge; else r.edge = edge.value; changed(); refreshWords(); });
      tf.append(el('span', 'unit', 'and the result'), edge);
      help = 'ConditionEngine examines the conditions at each tick. The rule runs one time when the result changes.';
    } else if (trig === 'while') {
      help = 'The rule runs at each tick while the conditions are true. With no conditions, the rule runs always.';
    } else if (trig === 'every') {
      tf.append(el('span', 'unit', 'each'), ...timeField('every', '5', true, 5));
    } else if (trig === 'skyrimnet') {
      const names = SKYRIMNET_EVENTS.concat(SKYRIMNET_EVENTS.indexOf(r.skyrimnet) < 0 && r.skyrimnet ? [r.skyrimnet] : []);
      const s = select2(names.map((e) => [e, cap(skyrimnetWords(e)), (SKYRIMNET_HELP[e] ? SKYRIMNET_HELP[e] + ' ' : '') + '(' + e + ')']), r.skyrimnet, { cls: 'acc', custom: 'A different SkyrimNet event' });
      s.addEventListener('change', () => {
        r.skyrimnet = s.value;
        // A line from the player: the rule is almost always about the NPC who hears it
        if (/^dialogue_player/.test(r.skyrimnet) && !r.actor) r.actor = 'other';
        rerender();
      });
      tf.appendChild(s);
      help = SKYRIMNET_HELP[r.skyrimnet] || 'SkyrimNet sends this event about an actor.';
    } else if (trig === 'aiAction') {
      const known = (lists.aiActions || []).map((a) => [a.name, a.name, a.description || '', 'Actions of your dials']);
      const s = select2(known, r.aiAction, { cls: 'acc', placeholder: 'What the NPC does', custom: 'A new action' });
      s.addEventListener('change', () => { r.aiAction = String(s.value).trim(); changed(); refreshWords(); });
      const d = input(r.description, 'wide', 'When the NPC does this. Example: Calms down after a manic period');
      d.addEventListener('input', () => { r.description = d.value; changed(); });
      tf.append(s, d);
      help = 'SkyrimNet shows this action to an NPC that has the dial, when "Only for actors that" is true. The NPC sees only the name, so use a name that says what the NPC does, for example CalmDown. SkyrimNet compares the text with the reply. If it agrees, this rule runs.';
    } else if (trig === 'key') {
      const keys = KEY_CHOICES.indexOf(r.key) < 0 && r.key ? [r.key].concat(KEY_CHOICES) : KEY_CHOICES;
      const s = select2(keys.map((k) => [k, k]), r.key, { cls: 'acc' });
      s.addEventListener('change', () => { r.key = s.value; changed(); refreshWords(); });
      tf.appendChild(s);
      help = 'A key on the keyboard. It does not work in menus. To change the actor in the crosshair, set "Changes" to the actor in the crosshair.';
    }
    const whenCol = line('When', tf);
    if (trig === 'when' || trig === 'while') {
      whenCol.appendChild(window.CEPicker.conditionPicker({
        value: r[trig], catalog: catalogWithDraft, explain: (t) => explain(t, false),
        empty: trig === 'while' ? 'No conditions: the rule runs always.' : 'Add a condition.',
        onChange: (t) => { r[trig] = trig === 'while' && !t.trim() ? true : t; changed(); refreshWords(); }
      }).el);
    }
    // CHANGES: whose value the rule changes. Shown for each rule, because the default differs per trigger.
    // When, while and every always run for each actor that has the dial.
    if (((draft.scope || 'global') === 'actor' || r.actor) && ['when', 'while', 'every'].indexOf(trig) < 0) {
      const roles = rolesOf(r);
      const choices = [['auto', cap(roles[0]), 'The default for this trigger']];
      if (roles[1]) choices.push(['other', cap(roles[1]), 'The other actor of the event']);
      if (roles[0] !== 'the player') choices.push(['player', 'The player', '']);
      choices.push(['crosshair', 'The actor in the crosshair', 'The actor that the player looks at']);
      const who = select2(choices, r.actor && choices.some((c) => c[0] === r.actor) ? r.actor : 'auto', { cls: 'acc' });
      who.addEventListener('change', () => { if (who.value === 'auto') delete r.actor; else r.actor = who.value; changed(); refreshWords(); });
      const changesCol = line('Changes', fields(who, el('span', 'unit', 'the value of this actor')));
      if (/^dialogue_player/.test(r.skyrimnet || '') && !r.actor) {
        changesCol.appendChild(el('div', 'help warn', 'This changes the value of the player, who sends the line. To change the NPC, select the NPC who hears the line.'));
      }
    }
    trigSel.addEventListener('change', () => {
      for (const [k] of TRIGGERS) delete r[k];
      const t = trigSel.value;
      r[t] = t === 'on' ? 'Hit' : t === 'event' ? (modEventOptions()[0] || ['MyMod_Event'])[0] : t === 'while' ? true : t === 'every' ? 5 : t === 'key' ? 'F7' :
        t === 'skyrimnet' ? 'dialogue' : t === 'aiAction' ? 'MyAction' : 'Combat';
      if (t === 'aiAction' && !r.description) r.description = 'Describe when the NPC should do this';
      if (t !== 'aiAction') delete r.description;
      const a = actionOf(r);
      const allowed = t === 'while' ? CONTINUOUS : DISCRETE;
      if (allowed.indexOf(a) < 0) { delete r[a]; delete r.halfLife; delete r.sendNumber; delete r.sendText; r[allowed[0]] = 1; }
      if (t === 'when' || t === 'while' || t === 'every') delete r.actor;
      if (t === 'while') { delete r.cooldown; delete r.chance; delete r.for; delete r.tell; delete r.tellAs; delete r.tellTo; }
      if (t !== 'on' && t !== 'event' && t !== 'skyrimnet') { delete r.form; delete r.keyword; delete r.text; delete r.other; delete r.otherIf; }
      rerender();
    });

    // DO
    const act = actionOf(r);
    const allowed = trig === 'while' ? CONTINUOUS : DISCRETE;
    const words = { set: trig === 'while' ? 'Keep the value at' : 'Set the value to', add: 'Add', multiply: 'Multiply by', toggle: 'Switch on or off',
      reset: 'Go back to the start value', cycle: 'Go to the next option', rate: 'Change the value by', approach: 'Move the value toward', send: 'Send a mod event' };
    const actSel = select2(ACTIONS.filter(([k]) => allowed.indexOf(k) >= 0).map(([k]) => [k, words[k]]), act, { cls: 'word' });
    const af = fields(actSel);
    let doHelp = '';
    if (act === 'send') {
      const name = select2(modEventOptions, r.send, { cls: 'acc', placeholder: 'Name of the mod event', custom: 'A new mod event', width: 380 });
      name.addEventListener('change', () => { r.send = String(name.value).trim(); changed(); refreshWords(); });
      const n = input(r.sendNumber, 'num', 'Dial value');
      n.style.width = '110px';
      n.title = 'The number of the event (numArg). Empty: the value of the dial.';
      n.addEventListener('input', () => { const v = numberOrText(n.value); if (v === undefined) delete r.sendNumber; else r.sendNumber = v; changed(); });
      const txt = input(r.sendText, '', 'Text');
      txt.style.width = '140px';
      txt.title = 'The text of the event (strArg)';
      txt.addEventListener('input', () => { if (txt.value) r.sendText = txt.value; else delete r.sendText; changed(); });
      af.append(name, el('span', 'unit', 'number'), n, el('span', 'unit', 'text'), txt);
      doHelp = 'Scripts get the event with RegisterForModEvent. The event goes out at the next tick. This dial does not get its own event.';
    } else if (act !== 'toggle' && act !== 'reset') {
      const x = exprInput(r[act] === true ? '' : r[act], act === 'cycle' ? '1, or -1 to go back' : 'A number, or a value such as $hunger / 10', true);
      // A rate is stored per second or per game hour; the field shows it per the picked unit
      const perUnit = () => (act === 'rate' ? unitOf(r, 'rate', true)[4] : 1);
      if (act === 'rate' && typeof r.rate === 'number') x.input.value = nice(r.rate * perUnit());
      x.input.addEventListener('input', () => {
        r[act] = numberOrText(x.input.value);
        if (r[act] === undefined) r[act] = act === 'cycle' ? 1 : 0;
        if (act === 'rate' && typeof r.rate === 'number') r.rate = r.rate / perUnit();
        changed();
        refreshWords();
      });
      x.wrap.insertBefore(window.CEPicker.insertValueButton(x.input, () => catalog, () => {
        r[act] = numberOrText(x.input.value);
        changed();
        refreshWords();
      }), x.wrap.lastChild);
      x.wrap.style.flex = '0 1 300px';
      af.appendChild(x.wrap);
      if (act === 'rate') af.appendChild(el('span', 'unit', 'each'));
      if (act === 'rate') af.appendChild(unitPick('rate', x.input, true));
      if (act === 'approach') {
        af.append(el('span', 'unit', 'half the distance in'), ...timeField('halfLife', '30', true, 30));
        doHelp = 'Fast at first, then slower. After ' + timeWords(r, 'halfLife', 30) + ' the value has moved half the distance, and after two times as long, three quarters.';
      }
      if (act === 'rate') doHelp = 'A negative number decreases the value.';
    }
    actSel.addEventListener('change', () => {
      const old = actionOf(r);
      const keep = old === 'send' ? undefined : r[old];  // an event name is not an amount
      delete r[old];
      const a = actSel.value;
      if (old === 'send') { delete r.sendNumber; delete r.sendText; }
      if (a === 'send') { r.send = (modEventOptions()[0] || ['MyMod_Event'])[0]; delete r.for; }
      else if (a === 'toggle' || a === 'reset') r[a] = true;
      else r[a] = typeof keep === 'number' || typeof keep === 'string' ? keep : (a === 'cycle' ? 1 : a === 'multiply' ? 1 : 0);
      if (a === 'approach' && !r.halfLife) r.halfLife = 30;
      if (a !== 'approach') delete r.halfLife;
      rerender();
    });
    const doCol = line('Do', af);
    if (doHelp) doCol.appendChild(el('div', 'help', doHelp));
    if (help) whenCol.appendChild(el('div', 'help', help));

    // ALSO: the options that are set, and a list to add the others
    const extras = ruleExtras.get(r) || new Set();
    ruleExtras.set(r, extras);
    const isEvent = trig === 'on' || trig === 'event' || trig === 'skyrimnet';
    const OPTIONS = [
      ['if', 'Only for actors that', 'The rule runs only for the actors that agree with conditions.', true],
      ['for', 'Undo after a time', 'The change goes back after some seconds or game hours.', trig !== 'while' && act !== 'send'],
      ['cooldown', 'Do not run again for a time', 'A wait after the rule runs.', trig !== 'while'],
      ['chance', 'Chance', 'The rule runs only some of the times.', trig !== 'while'],
      ['tell', 'Tell SkyrimNet', 'NPCs get a memory or an event, or the NPC says or thinks something at once.', trig !== 'while'],
      ['form', 'The form is', 'An item, a spell or an NPC from your game.', isEvent],
      ['keyword', 'The form has the keyword', 'A keyword from your game.', isEvent],
      ['text', trig === 'event' ? 'The text is' : 'The name is', 'The menu, the animation event or the skill.', isEvent],
      ['other', cap(rolesOf(r)[1] || 'the other actor') + ' is', 'The player, not the player, or any actor.', isEvent && (rolesOf(r)[1] || trig !== 'on')],
      ['otherIf', cap(rolesOf(r)[1] || 'the other actor') + ' agrees with', 'Conditions on that actor.', isEvent && (rolesOf(r)[1] || trig !== 'on')]
    ].filter((o) => o[3]);
    const has = (k) => r[k] !== undefined || extras.has(k);
    const opts = el('div', 'opts');
    const drop = (k) => () => { delete r[k]; if (k === 'tell') { delete r.tellAs; delete r.tellTo; } extras.delete(k); rerender(); };
    const optRow = (key, word, control, block) => {
      const row = el('div', 'opt-row' + (block ? ' block' : ''));
      row.appendChild(el('span', 'on', word));
      row.appendChild(control);
      const x = el('button', 'x', '✕');
      x.title = 'Remove this option';
      x.addEventListener('click', drop(key));
      row.appendChild(x);
      opts.appendChild(row);
    };
    for (const [key, word] of OPTIONS) {
      if (!has(key)) continue;
      if (key === 'if' || key === 'otherIf') {
        optRow(key, word + ':', window.CEPicker.conditionPicker({
          value: r[key], catalog: catalogWithDraft, explain: (t) => explain(t, false), empty: 'Add a condition.',
          onChange: (t) => { if (t.trim()) r[key] = t; else delete r[key]; changed(); refreshWords(); }
        }).el, true);
      } else if (key === 'for' || key === 'cooldown') {
        optRow(key, key === 'for' ? 'Undo after' : 'Do not run again for',
          fields(...timeField(key, '5', false),
            key === 'for' ? 'then the change goes back' : ''));
      } else if (key === 'chance') {
        const c = num(r.chance !== undefined ? Math.round(r.chance * 1000) / 10 : '', '100', (v) => {
          if (v === undefined) delete r.chance; else r.chance = Math.max(0, Math.min(100, v)) / 100;
        }, 70);
        optRow(key, word, fields(c, '% of the times'));
      } else if (key === 'tell') {
        const t = input(r.tell, 'wide', '{name} becomes calm.');
        t.title = '{name} is the name of the actor';
        t.addEventListener('input', () => { if (t.value) r.tell = t.value; else delete r.tell; changed(); });
        const as = select2([['memory', 'as a memory'], ['narration', 'as an event that NPCs react to'],
          ['say', 'as a cue: the NPC says something now', 'Only this NPC gets the text. SkyrimNet API 20 or newer.'],
          ['think', 'as a cue: the actor thinks something now', 'Only this actor gets the text. SkyrimNet API 20 or newer.']], r.tellAs || 'memory');
        const cue = r.tellAs === 'say' || r.tellAs === 'think';
        as.addEventListener('change', () => {
          if (as.value === 'memory') delete r.tellAs; else r.tellAs = as.value;
          if (as.value === 'say' || as.value === 'think') delete r.tellTo;
          rerender();
        });
        const to = select2([['nearby', 'for everyone near'], ['self', 'for this actor only', 'Other NPCs do not know about it.']], r.tellTo || 'nearby');
        to.addEventListener('change', () => { if (to.value === 'nearby') delete r.tellTo; else r.tellTo = to.value; changed(); });
        const box = cue ? fields(t, as) : fields(t, as, to);
        if (cue && snStatus && snStatus.available && !snStatus.cues) {
          box.appendChild(el('div', 'help warn', 'The installed SkyrimNet (API ' + snStatus.version + ') is too old for this. Nothing occurs.'));
        }
        optRow(key, word, box);
      } else if (key === 'form') {
        const types = (trig === 'on' && FORM_TYPES[r.on]) || ITEM_TYPES.concat(['Spell', 'NPC']);
        optRow(key, word, fields(window.CEPicker.formPicker({ value: r.form, formTypes: types, editorIds: false, placeholder: 'Select a form',
          onChange: (v) => { if (v) r.form = v; else delete r.form; changed(); refreshWords(); } })));
      } else if (key === 'keyword') {
        optRow(key, word, fields(window.CEPicker.formPicker({ value: r.keyword, formTypes: ['Keyword'], placeholder: 'Select a keyword',
          onChange: (v) => { if (v) r.keyword = v; else delete r.keyword; changed(); refreshWords(); } })));
      } else if (key === 'text') {
        const ev = trig === 'on' ? r.on : '';
        let names = [];
        if (ev === 'MenuOpen' || ev === 'MenuClose') {
          const seen = (lists.menus || []).map((m) => [m.name, m.name, 'Opened ' + m.count + (m.count === 1 ? ' time' : ' times'), 'Seen in this game']);
          names = seen.concat(MENUS.filter((m) => !seen.some((x) => x[0] === m)).map((m) => [m, m, '', 'Game menus']));
        } else if (ev === 'SkillUp') names = SKILLS.map((x) => [x, x, '', 'Skills']);
        else if (ev === 'Animation') names = ANIMATIONS.map((x) => [x, x, '', 'Animation events']);
        const s = select2(names, r.text, { placeholder: 'A name', custom: 'This exact text' });
        s.addEventListener('change', () => { if (s.value) r.text = String(s.value); else delete r.text; changed(); });
        optRow(key, word, fields(s));
      } else if (key === 'other') {
        const s = select2([['any', 'any actor'], ['player', 'the player'], ['!player', 'not the player']], r.other || 'any');
        s.addEventListener('change', () => { if (s.value === 'any') delete r.other; else r.other = s.value; changed(); });
        optRow(key, word, fields(s));
      }
    }
    const addOpt = el('button', 'link', '+ Add an option');
    const missing = OPTIONS.filter(([k]) => !has(k));
    addOpt.addEventListener('click', () => {
      window.CEPicker.openList(addOpt, missing.map(([k, w, d]) => ({ value: k, label: w, note: d })), (e) => {
        extras.add(e.value);
        if (e.value === 'chance') r.chance = 0.5;
        else if (e.value === 'cooldown') r.cooldown = 5;
        else if (e.value === 'for') r.for = 10;
        else if (e.value === 'tell') r.tell = '{name} ';
        openRules.add(index);
        rerender();
      }, { placeholder: 'Find an option', width: 420 });
    });
    const alsoCol = line('Also');
    if (opts.childNodes.length) alsoCol.appendChild(opts);
    if (missing.length) alsoCol.appendChild(fields(addOpt, el('span', 'help', missing.map((o) => o[1].replace(/^./, (c) => c.toLowerCase())).slice(0, 4).join(', ') + (missing.length > 4 ? '…' : ''))));

    // The foot: test, copy, remove
    const foot = el('div', 'rule-foot');
    const test = el('button', 'small test', '▶ Test');
    test.addEventListener('click', () => {
      if (dirty) { showMessages([], ['Save the dial first. Test runs the saved rules.']); return; }
      const t = testActor();
      if (!t) return;
      request('fire', { id: draftId, rule: index, actor: t.key || undefined })
        .then((res) => showResult(res, 'Rule ' + (index + 1) + ' ran on ' + t.name + '.'));
    });
    const copy = el('button', 'link', 'Make a copy');
    copy.addEventListener('click', () => { rules().splice(index + 1, 0, clone(r)); openRules.add(index + 1); rerender(); });
    const del = el('button', 'link', 'Remove the rule');
    del.style.color = 'var(--danger)';
    del.addEventListener('click', () => {
      rules().splice(index, 1);
      const next = new Set();
      for (const i of openRules) if (i !== index) next.add(i > index ? i - 1 : i);
      openRules.clear();
      for (const i of next) openRules.add(i);
      rerender();
    });
    foot.append(test, el('span', 'gap'), copy, del);
    body.appendChild(foot);
    return card;
  }

  // New rules start from a usual shape
  const RULE_STARTS = [
    ['Increase while a condition is true', 'Example: rain makes you wet.', () => ({ while: 'Combat', rate: 1 })],
    ['Go back to a value slowly', 'Example: you become dry indoors.', () => ({ while: true, approach: 0, halfLife: 30 })],
    ['Change it when a thing occurs', 'Example: a hit adds 10.', () => ({ on: 'Hit', add: 10 })],
    ['Change it when a mod event occurs', 'From a script or a different mod.', () => ({ event: (modEventOptions()[0] || ['MyMod_Event'])[0], set: 1 })],
    ['Go to the next option with a key', 'For a dial with options.', () => ({ key: 'F7', cycle: 1 })],
    ['Change it each hour', 'Example: hours awake.', () => ({ every: 1, clock: 'game', add: 1 })],
    ['Send a mod event when a condition starts', 'Tell other mods.', () => ({ when: 'Combat', send: 'MyMod_Event' })]
  ];
  $('add-rule').addEventListener('click', () => {
    window.CEPicker.openList($('add-rule'), RULE_STARTS.map(([l, n, make]) => ({ label: l, note: n, make: make })), (e) => {
      rules().push(e.make());
      openRules.add(rules().length - 1);
      renderRules();
      changed();
    }, { placeholder: 'Start a rule from', width: 420 });
  });

  // ── Live values ────────────────────────────────────────────────────────────
  const history = {};      // "id|actor" -> the last values (2 a second, 2 minutes)
  let liveActor = '';      // the actor the live card shows ('' = the player, or the dial's one value)
  function remember() {
    const push = (key, v) => {
      if (typeof v !== 'number') return;
      const h = history[key] = history[key] || [];
      h.push(v);
      if (h.length > 240) h.shift();
    };
    for (const id of Object.keys(live.values || {})) push(id + '|', live.values[id]);
    for (const id of Object.keys(live.actors || {})) for (const a of live.actors[id] || []) push(id + '|' + a.key, a.value);
  }
  function levelsOf(d) {
    const out = [];
    for (const name of Object.keys((d.json && d.json.conditions) || {})) {
      const entry = d.json.conditions[name];
      const s = shortForm(typeof entry === 'object' && entry ? entry.expr : entry);
      if (s) out.push({ name: name, op: s.op, value: s.value });
    }
    return out;
  }
  const holds = (v, op, n) => (op === '>=' ? v >= n : op === '>' ? v > n : op === '<=' ? v <= n : op === '<' ? v < n : op === '==' ? Math.abs(v - n) < 1e-6 : Math.abs(v - n) >= 1e-6);

  // Does the player have the shown dial? true / false, or null while unknown. An actor dial follows the actors
  // of its "Which actors" conditions, and the player is often not one of them.
  function updatePlayerHas() {
    const j = draft || {};  // the dial as edited: the player check follows unsaved changes too
    const scope = j.scope || 'global';
    const track = String(j.track || '').trim();
    if (scope !== 'actor' || !track) { playerHasDial = true; playerHasKey = ''; return; }
    const key = draftId + '|' + track;
    if (key === playerHasKey) return;
    playerHasKey = key;
    playerHasDial = null;
    request('now', { exprs: [track] }).then((res) => {
      if (playerHasKey !== key) return;
      const r = parse(res.text || '[]');
      playerHasDial = Array.isArray(r) && typeof r[0] === 'boolean' ? r[0] : null;
      renderLive();
      updateTestButtons();
    });
  }
  // The actor that "Test" runs a rule on: the actor shown in the live card, else the player if the player has
  // the dial, else the first actor near the player that has it
  function testActor() {
    const d = selectedDial();
    const actors = d ? ((live.actors && live.actors[d.id]) || []).filter((a) => a.key !== '0x00000014') : [];
    const cur = liveActor && actors.find((a) => a.key === liveActor);
    if (cur) return { key: cur.key, name: cur.name };
    if (playerHasDial !== false) return { key: '', name: 'the player' };
    return actors.length ? { key: actors[0].key, name: actors[0].name } : null;
  }
  function updateTestButtons() {
    const t = testActor();
    document.querySelectorAll('#rules .rule-foot .test').forEach((b) => {
      b.textContent = '▶ Test on ' + (t ? t.name : 'an actor');
      b.disabled = !t;
      b.title = t ? 'Run the saved version of this rule one time now, on ' + t.name + '.' : 'No actor near you has the dial now.';
    });
  }

  function renderLive() {
    const d = selectedDial();
    const box = $('live');
    if (!d || !d.live) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    updatePlayerHas();
    const actors = ((live.actors && live.actors[d.id]) || d.actors || []).filter((a) => a.key !== '0x00000014');
    if (liveActor && !actors.some((a) => a.key === liveActor)) liveActor = '';
    // The player does not have this dial: show the first NPC, not the player's empty value
    if (!liveActor && playerHasDial === false && d.scope === 'actor' && actors.length) liveActor = actors[0].key;
    updateTestButtons();
    const cur = liveActor ? actors.find((a) => a.key === liveActor) : null;
    const v = cur ? cur.value : valueOf(d);
    $('live-name').textContent = cur ? cur.name : d.scope === 'global' ? 'The game' : playerHasDial === false ? 'No actor near you' : 'Player';
    const label = d.options && d.options[String(Math.round(v))];
    $('live-number').textContent = d.kind === 'toggle' ? (v >= 0.5 ? 'on' : 'off') : label || fmt(v);
    $('live-unit').textContent = d.kind === 'number' ? d.unit || '' : '';
    const levels = levelsOf(d);
    const on = levels.filter((l) => holds(v, l.op, l.value)).map((l) => l.name);
    $('live-level').innerHTML = '';
    if (levels.length) {
      $('live-level').appendChild(document.createTextNode(on.length ? 'Level: ' : 'No level is true'));
      if (on.length) $('live-level').appendChild(el('b', '', on.map((n) => '@' + n).join(', ')));
    }
    $('live-who').textContent = d.scope === 'actor' ? (d.tracked || 0) + (d.tracked === 1 ? ' actor near you has' : ' actors near you have') + ' the dial.' : d.scope === 'player' ? 'The player only.' : 'One value for the game.';
    // Who: the player and each actor with a value
    const who = $('live-actors');
    who.innerHTML = '';
    if (d.scope === 'actor' && actors.length) {
      const chip = (key, name, value) => {
        const b = el('button', 'who-chip' + (liveActor === key ? ' on' : ''));
        b.appendChild(el('span', 'av', (name || '?').charAt(0).toUpperCase()));
        b.appendChild(document.createTextNode(name));
        b.appendChild(el('span', 'mv', shown(d, value)));
        b.addEventListener('click', () => { liveActor = key; renderLive(); });
        if (key) {
          b.title = 'Right-click: reset the value of ' + name;
          b.addEventListener('contextmenu', (e) => { e.preventDefault(); send('reset', { id: d.id, actor: key }); });
        }
        who.appendChild(b);
      };
      if (playerHasDial !== false) chip('', 'Player', valueOf(d));
      for (const a of actors.slice(0, 12)) chip(a.key, a.name, a.value);
    }
    // The graph: the last two minutes, with the levels
    const h = history[d.id + '|' + liveActor] || [];
    // Drawn at the size it has on the page, so the level names are not stretched
    const spark = $('live-spark');
    const W = Math.max(120, Math.round(spark.clientWidth || 600)), H = Math.max(40, Math.round(spark.clientHeight || 70));
    spark.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    const min = d.min, max = d.max === d.min ? d.min + 1 : d.max;
    const y = (x) => (H - 4 - (Math.max(min, Math.min(max, x)) - min) / (max - min) * (H - 8)).toFixed(1);
    let svg = '';
    for (const l of levels) {
      if (l.value <= min || l.value >= max) continue;
      svg += '<line x1="0" x2="' + W + '" y1="' + y(l.value) + '" y2="' + y(l.value) + '" stroke="#f6d36b" stroke-opacity="0.35" stroke-dasharray="3 4"/>' +
        '<text x="4" y="' + (y(l.value) - 3) + '" fill="#f6d36b" fill-opacity="0.65" font-size="11">' + l.name + '</text>';
    }
    if (h.length > 1) {
      const step = W / 239;  // two minutes of samples across the width
      const x0 = W - (h.length - 1) * step;
      const pts = h.map((x, i) => (x0 + i * step).toFixed(1) + ' ' + y(x));
      svg += '<path d="M' + pts.join(' L') + ' L' + W + ' ' + H + ' L' + x0.toFixed(1) + ' ' + H + ' Z" fill="#7fd6ff" fill-opacity="0.12"/>' +
        '<path d="M' + pts.join(' L') + '" fill="none" stroke="#7fd6ff" stroke-width="1.6"/>';
    }
    spark.innerHTML = svg;
    // The track
    const f = fraction(d, v) * 100;
    const track = $('live-track');
    if (!dragging) {
      track.querySelector('.fill').style.width = f + '%';
      track.querySelector('.knob').style.left = f + '%';
    }
    for (const t of track.querySelectorAll('.tick')) t.remove();
    for (const l of levels) {
      const fl = fraction(d, l.value);
      if (fl <= 0 || fl >= 1) continue;
      const t = el('span', 'tick');
      t.style.left = (fl * 100) + '%';
      t.title = '@' + l.name;
      track.appendChild(t);
    }
    $('live-toggle').classList.toggle('hidden', d.kind !== 'toggle');
    $('live-cycle').classList.toggle('hidden', d.kind !== 'choice');
    renderRuleAges();
  }
  // The track: click or drag to set the value (test)
  let dragging = false;
  function trackValue(e) {
    const d = selectedDial();
    const r = $('live-track').getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    let v = d.min + f * (d.max - d.min);
    if (d.integer || d.kind !== 'number') v = Math.round(v);
    $('live-track').querySelector('.fill').style.width = (fraction(d, v) * 100) + '%';
    $('live-track').querySelector('.knob').style.left = (fraction(d, v) * 100) + '%';
    return v;
  }
  $('live-track').addEventListener('mousedown', (e) => { if (selectedDial()) { dragging = true; trackValue(e); e.preventDefault(); } });
  document.addEventListener('mousemove', (e) => { if (dragging) trackValue(e); });
  document.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    const d = selectedDial();
    if (d) send('set', { id: d.id, value: trackValue(e), actor: liveActor || undefined });
  });
  $('live-reset').addEventListener('click', () => { const d = selectedDial(); if (d) send('reset', { id: d.id, actor: liveActor || undefined }); });
  $('live-toggle').addEventListener('click', () => { const d = selectedDial(); if (d) send('toggle', { id: d.id, actor: liveActor || undefined }); });
  $('live-cycle').addEventListener('click', () => { const d = selectedDial(); if (d) send('cycle', { id: d.id, step: 1, actor: liveActor || undefined }); });

  // ── Validation, saving ─────────────────────────────────────────────────────
  function showMessages(errors, warnings, ok) {
    const box = $('messages');
    box.innerHTML = '';
    for (const e of errors || []) box.appendChild(el('div', 'msg error', e));
    for (const w of warnings || []) box.appendChild(el('div', 'msg warn', w));
    if (ok) box.appendChild(el('div', 'msg ok', ok));
  }

  function showResult(res, okText) {
    showMessages(res.errors, res.warnings, res.ok ? okText : '');
  }

  function scheduleValidate() {
    clearTimeout(validateTimer);
    validateTimer = setTimeout(() => {
      if (!draft) return;
      const id = draftId;
      request('validate', { id: id, json: draft }).then((res) => {
        if (id !== draftId) return;
        showMessages(res.errors, res.warnings);
        $('save').disabled = !res.ok;
      });
    }, 350);
  }

  $('save').addEventListener('click', () => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(draftId)) { showMessages(['Use only letters, digits and _ in the name. Do not start the name with a digit.'], []); return; }
    request('save', { id: draftId, json: draft, previousId: previousId }).then((res) => {
      showResult(res, 'Saved. $' + draftId + ' runs now.');
      if (res.ok) {
        dirty = false;
        previousId = draftId;
        selectedKey = draftId.toLowerCase();
        renderOrigin();
      }
    });
  });

  $('revert').addEventListener('click', () => {
    const d = selectedDial();
    if (!d) return;
    const what = d.origin === 'override' ? 'Discard your version and use the version from ' + d.source + '?' : 'Delete ' + (d.label || d.id) + '?';
    if (!window.confirm(what)) return;
    dirty = false;
    if (d.origin === 'user') { selectedKey = null; draft = null; renderEmpty(); }
    send('revert', { id: d.id });
  });

  $('duplicate').addEventListener('click', () => {
    const copy = clone(draft);
    copy.label = (copy.label || draftId) + ' (copy)';
    delete copy.conditions;  // condition names must be unique
    startNew(copy, draftId + '_copy');
    idTouched = true;
  });

  $('mode').addEventListener('click', () => { jsonMode = true; renderEditor(); });
  $('mode-back').addEventListener('click', () => { jsonMode = false; renderEditor(); });
  $('json').addEventListener('input', () => {
    try {
      draft = JSON.parse($('json').value);
      $('json').classList.remove('bad');
      dirty = true;
      renderOrigin();
      scheduleValidate();
    } catch (e) {
      $('json').classList.add('bad');
      showMessages(['The JSON text has an error: ' + e.message], []);
    }
  });

  // ── Explain ────────────────────────────────────────────────────────────────
  function explain(expr, isValue) {
    if (!expr || !String(expr).trim()) return;
    request('explain', { expr: String(expr), value: !!isValue }).then((res) => {
      $('explain-text').textContent = expr + '\n\n' + (res.text || (res.errors || []).join('\n') || 'ConditionEngine gave no answer.');
      $('explain').classList.remove('hidden');
    });
  }
  $('explain-close').addEventListener('click', () => $('explain').classList.add('hidden'));
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('button.why[data-for]');
    if (b) explain($(b.dataset.for).value, false);
  });

  // ── Activity, signals ──────────────────────────────────────────────────────
  function renderLog(entries) {
    const box = $('log');
    box.innerHTML = '';
    if (!entries.length) { box.appendChild(el('div', 'hint', 'When a rule changes a dial, the change shows here.')); return; }
    for (const e of entries.slice().reverse()) {
      const row = el('div', 'log-row');
      row.appendChild(el('div', 't', fmt(e.t) + ' s'));
      const what = el('div', 'what');
      const d = e.id ? findDial(e.id.toLowerCase()) : null;
      what.appendChild(el('b', '', d ? d.label || d.id : e.id ? '$' + e.id : 'Dials'));
      if (e.id && e.from !== e.to) what.appendChild(el('span', '', (d ? shown(d, e.from) : fmt(e.from)) + ' → ' + (d ? shown(d, e.to) : fmt(e.to))));
      row.appendChild(what);
      row.appendChild(el('div', 'why', e.cause + (e.actor && e.actor !== 'global' && e.actor !== 'player' ? ' · ' + e.actor : '')));
      if (d) { row.style.cursor = 'pointer'; row.title = 'Open ' + (d.label || d.id); row.addEventListener('click', () => { if (tab !== 'dials') setTab('dials'); select(d.id.toLowerCase()); }); }
      box.appendChild(row);
    }
  }
  // The event to send: a picker of the names this game used, or a new name (made when the page is ready)
  function setupSignalPicker() {
    const old = $('sig-name');
    const pick = select2(modEventOptions, '', { placeholder: 'Event name', custom: 'A new mod event', width: 300 });
    pick.id = 'sig-name';
    pick.style.flex = '1';
    old.replaceWith(pick);
    pick.addEventListener('click', () => refreshLists());
  }
  $('sig-send').addEventListener('click', () => {
    const name = $('sig-name').value.trim();
    if (name) send('signal', { event: name, number: Number($('sig-number').value) || 0 });
  });

  // ── Suggestions ────────────────────────────────────────────────────────────
  function fillLists() {
    const cats = new Set(['dials']);
    const events = new Set();
    for (const d of state.dials) {
      if (d.category) cats.add(d.category);
      for (const r of (d.json && d.json.rules) || []) if (r.event) events.add(r.event);
    }
    $('categories').innerHTML = '';
    for (const c of cats) { const o = el('option'); o.value = c; $('categories').appendChild(o); }
    $('event-names').innerHTML = '';
    for (const e of events) { const o = el('option'); o.value = e; $('event-names').appendChild(o); }
  }

  function fillNames(catalog) {
    if (!catalog || typeof catalog !== 'object') return;
    const names = $('names');
    names.innerHTML = '';
    const add = (value, label) => { const o = el('option'); o.value = value; if (label) o.label = label; names.appendChild(o); };
    for (const t of catalog.types || []) add(t.name, t.label);
    for (const v of catalog.namedValues || catalog.values || []) add('$' + v.name, v.label);
    for (const c of catalog.namedConditions || catalog.conditions || []) add('@' + (c.id || c.name), c.label);
  }

  // ── Snippets: lines to copy into prompts, expressions, scripts ─────────────
  function copyText(input, button) {
    input.focus();
    input.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    if (!ok && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(input.value).then(() => { button.textContent = 'Copied'; }, () => {});
    }
    button.textContent = ok ? 'Copied' : 'Push Ctrl+C';
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  }

  function snippetRows(box, rows) {
    box.innerHTML = '';
    for (const [what, code] of rows) {
      const row = el('div', 'snippet');
      row.appendChild(el('span', 'what', what));
      const i = el('input');
      i.readOnly = true;
      i.value = code;
      i.addEventListener('focus', () => i.select());
      const b = el('button', 'small', 'Copy');
      b.addEventListener('click', () => copyText(i, b));
      row.append(i, b);
      box.appendChild(row);
    }
  }

  function dialSnippetRows(id, j) {
    const kind = kindOf(j);
    const opts = optionsOf(j);
    const rows = [['Prompt: the value', '{{ get_dials(npc.UUID).' + id + ' }}']];
    if (kind === 'toggle') rows.push(['Prompt: only when on', '{% if get_dials(npc.UUID).' + id + ' %} … {% endif %}']);
    else if (kind === 'choice' && opts.length) rows.push(['Prompt: one option', '{% if get_dials(npc.UUID).' + id + ' == "' + opts[opts.length - 1][1] + '" %} … {% endif %}']);
    else rows.push(['Prompt: at a level or more', '{% if get_dials(npc.UUID).' + id + ' >= 50 %} … {% endif %}']);
    for (const name of Object.keys(j.conditions || {})) {
      rows.push(['Prompt: @' + name, '{% if ce_condition(npc.UUID, "' + name + '").value %} … {% endif %}']);
    }
    rows.push(['Expression', kind === 'toggle' ? '$' + id + ' == 1' : '$' + id + ' >= 50']);
    for (const name of Object.keys(j.conditions || {})) rows.push(['Expression: @' + name, '@' + name]);
    rows.push(['Papyrus', 'Dials.GetValue("' + id + '", akActor)']);
    if (j.oar === true) {
      const value = kind === 'toggle' ? 1 : kind === 'choice' && opts.length ? opts[opts.length - 1][0] : 50;
      const comparison = kind === 'number' ? '>=' : '==';
      rows.push(['OAR config.json', JSON.stringify({ condition: 'ConditionEngineDial', requiredPlugin: 'ConditionEngine', requiredVersion: '1.6.0.0', Dial: id, Comparison: comparison, Value: { value } })]);
    }
    return rows;
  }

  function renderDialSnippets() {
    if (!draft || !$('dial-snippets')) return;
    snippetRows($('dial-snippets'), dialSnippetRows(draftId || 'name', draft));
  }

  // ── Conditions and values tabs ─────────────────────────────────────────────
  function namedItems(kind) {
    const list = kind === 'value' ? (catalog && catalog.namedValues) || [] : (catalog && catalog.namedConditions) || [];
    const user = (kind === 'value' ? state.userValues : state.userConditions) || {};
    const out = list.map((it) => {
      const name = kind === 'value' ? it.name : it.id;
      const own = Object.keys(user).find((k) => k.toLowerCase() === String(name).toLowerCase());
      return { name: name, item: it, isUser: !!own, json: own ? user[own] : null };
    });
    for (const k of Object.keys(user)) {
      if (!out.some((o) => String(o.name).toLowerCase() === k.toLowerCase())) out.push({ name: k, item: { source: 'User', category: 'mine' }, isUser: true, json: user[k] });
    }
    return out;
  }

  function renderNamedList() {
    const kind = tab === 'values' ? 'value' : 'condition';
    const q = $('search').value.trim().toLowerCase();
    const list = $('list');
    list.innerHTML = '';
    if (!catalog) { list.appendChild(el('div', 'hint', 'The editor reads ConditionEngine…')); return; }
    const groups = {};
    const cats = {};
    for (const c of catalog.categories || []) cats[c.id] = (c.icon ? c.icon + '  ' : '') + (c.label || c.id);
    for (const n of namedItems(kind)) {
      const it = n.item || {};
      const hay = (n.name + ' ' + (it.label || '') + ' ' + (it.category || '') + ' ' + (it.source || '') + ' ' + (it.expression || '')).toLowerCase();
      if (q && hay.indexOf(q) < 0) continue;
      const g = n.isUser ? 'Yours' : cats[it.category] || it.category || 'Other';
      (groups[g] = groups[g] || []).push(n);
    }
    const names = Object.keys(groups).sort((a, b) => (a === 'Yours' ? -1 : b === 'Yours' ? 1 : a.replace(/^\W+/, '').localeCompare(b.replace(/^\W+/, ''))));
    if (!names.length) list.appendChild(el('div', 'hint', 'No item agrees with the search.'));
    const isOpen = (x) => named && named.kind === kind && lc(named.name) === lc(x.name);
    for (const g of names) {
      const box = el('div', 'group');
      box.appendChild(el('div', 'group-title', g));
      groups[g].sort((a, b) => String((a.item || {}).label || a.name).localeCompare(String((b.item || {}).label || b.name)));
      // Items that mods keep out of lists (each survival mod on its own, stages) fold away, unless you search
      const hidden = groups[g].filter((n) => !n.isUser && (n.item || {}).offer === 'nowhere' && !q && !isOpen(n));
      for (const n of groups[g]) {
        if (hidden.indexOf(n) >= 0 && !openGroups.has(kind + ':' + g)) continue;
        box.appendChild(namedListItem(kind, n));
      }
      if (hidden.length) {
        const key = kind + ':' + g;
        const t = el('button', 'link fold-link', openGroups.has(key) ? 'Show fewer' : hidden.length + ' more (not in the lists of other mods)');
        t.addEventListener('click', () => { if (openGroups.has(key)) openGroups.delete(key); else openGroups.add(key); renderNamedList(); });
        box.appendChild(t);
      }
      list.appendChild(box);
    }
  }
  const openGroups = new Set();

  function namedListItem(kind, n) {
    const it = n.item || {};
    const item = el('div', 'dial');
    if (named && named.kind === kind && lc(named.name) === lc(n.name)) item.classList.add('selected');
    const top = el('div', 'top');
    top.appendChild(el('span', 'name', it.label || n.name));
    top.appendChild(el('span', 'val', n.isUser ? 'yours' : ''));
    item.appendChild(top);
    const feeds = it.provides ? '  ·  gives to ' + [].concat(it.provides).map((p) => '$' + p).join(', ') : '';
    item.appendChild(el('div', 'id', (kind === 'value' ? '$' : '@') + n.name + '  ·  ' + (n.isUser ? 'made by you' : 'from ' + (it.sourceLabel || it.source || '?')) + feeds));
    const expr = n.json ? (typeof n.json === 'string' ? n.json : n.json.expr) : it.expression;
    if (expr) item.appendChild(el('div', 'tagline', expr));
    item.addEventListener('click', () => openNamed(kind, n.name));
    return item;
  }

  function setTab(t) {
    if (t === tab) return;
    if (tab === 'dials' && !confirmLeave()) return;
    tab = t;
    dirty = false;
    for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.tab === t);
    $('new').textContent = t === 'dials' ? '+ New dial' : t === 'conditions' ? '+ New condition' : '+ New value';
    $('search').value = '';
    $('search').placeholder = t === 'dials' ? 'Find a dial' : t === 'conditions' ? 'Find a condition' : 'Find a value';
    named = null;
    renderList();
    if (t === 'dials') {
      const d = selectedDial();
      if (d) loadDial(d); else if (draft && !selectedKey) showEditor(); else renderEmpty();
    } else {
      renderEmpty();
    }
  }

  function namedJson(kind, n) {
    if (n.json) return typeof n.json === 'string' ? { expr: n.json } : clone(n.json);
    const it = n.item || {};
    const j = { expr: it.expression || '' };
    if (it.label) j.label = it.label;
    if (it.description) j.description = it.description;
    if (it.category) j.category = it.category;
    if (kind === 'value') {
      if (it.unit) j.unit = it.unit;
      if (Array.isArray(it.range)) j.range = it.range;
    }
    return j;
  }

  function openNamed(kind, name, keepMessages) {
    const n = namedItems(kind).find((x) => String(x.name).toLowerCase() === String(name).toLowerCase());
    if (!n) return;
    named = { kind: kind, name: n.name, previousName: n.name, isUser: n.isUser, isNew: false, item: n.item, json: namedJson(kind, n), nameTouched: true };
    renderNamed();
    if (!keepMessages) $('n-messages').innerHTML = '';
    renderNamedList();
  }

  function uniqueNamed(kind, base) {
    const taken = (x) => namedItems(kind).some((it) => lc(it.name) === lc(x)) && !(named && !named.isNew && lc(named.name) === lc(x));
    let name = base;
    for (let i = 2; taken(name); ++i) name = base + i;
    return name;
  }

  function newNamed(copyOf) {
    const kind = tab === 'values' ? 'value' : 'condition';
    const label = copyOf ? (copyOf.json.label || copyOf.name) + ' (mine)' : kind === 'value' ? 'My value' : 'My condition';
    named = { kind: kind, name: '', previousName: '', isUser: true, isNew: true, item: null, nameTouched: false,
      json: copyOf ? clone(copyOf.json) : { expr: kind === 'value' ? '$hunger * 0.5' : 'Combat', label: label } };
    named.json.label = label;
    named.name = uniqueNamed(kind, copyOf ? copyOf.name + '_mine' : slug(label, kind === 'condition'));
    renderNamed();
    $('n-messages').innerHTML = '';
    $('n-label').focus();
    $('n-label').select();
  }

  let namedPicker = null;
  function renderNamed() {
    if (!named) return;
    showPanel('named');
    const isValue = named.kind === 'value';
    const j = named.json;
    const editable = named.isUser;
    $('n-sigil').textContent = isValue ? '$' : '@';
    $('n-name').value = named.name;
    $('n-expr-label').textContent = isValue ? 'The value is' : 'True when';
    $('n-expr').value = j.expr || '';
    const pickerBox = $('n-picker');
    pickerBox.innerHTML = '';
    namedPicker = null;
    if (!isValue) {
      namedPicker = window.CEPicker.conditionPicker({
        value: j.expr || '', catalog: () => catalog, readOnly: !editable,
        empty: 'Add a condition.',
        onChange: (t) => { if (named && named.isUser) { named.json.expr = t.trim(); if (!named.json.expr) delete named.json.expr; renderNamedSnippets(); } }
      });
      pickerBox.appendChild(namedPicker.el);
    }
    const tools = $('n-value-tools');
    tools.innerHTML = '';
    if (isValue && editable) {
      tools.appendChild(window.CEPicker.insertValueButton($('n-expr'), () => catalog, () => readNamedForm()));
      const why = el('button', 'small', 'Why?');
      why.title = 'Show the value now, for the player, and how ConditionEngine calculates it.';
      why.addEventListener('click', () => $('n-explain').click());
      tools.appendChild(why);
      tools.appendChild(el('span', 'hint', 'Use + - * / and functions such as min, max, clamp and lerp.'));
    }
    $('n-knowledge-box').open = !!j.knowledge;
    $('n-label').value = j.label || '';
    $('n-category').value = j.category || '';
    $('n-description').value = j.description || '';
    $('n-knowledge').value = j.knowledge || '';
    $('n-unit').value = j.unit || '';
    $('n-min').value = Array.isArray(j.range) ? j.range[0] : '';
    $('n-max').value = Array.isArray(j.range) ? j.range[1] : '';
    $('n-provides').value = [].concat(j.provides || []).join(', ');
    $('n-priority').value = j.priority !== undefined ? j.priority : '';
    for (const e of document.querySelectorAll('.n-value-only')) e.classList.toggle('hidden', !isValue);
    for (const e of document.querySelectorAll('.n-condition-only')) e.classList.toggle('hidden', isValue);
    for (const id of ['n-name', 'n-expr', 'n-label', 'n-category', 'n-description', 'n-knowledge', 'n-unit', 'n-min', 'n-max', 'n-provides', 'n-priority']) {
      $(id).readOnly = !editable;
    }
    const it = named.item || {};
    $('n-origin').textContent = named.isNew ? 'New. Not saved.' : named.isUser ? 'Made by you' :
      'From ' + (it.sourceLabel || it.source || '?') + (it.file ? ' (' + it.file + ')' : '') + ' · You cannot change it';
    $('n-copy').classList.toggle('hidden', editable);
    $('n-delete').classList.toggle('hidden', !editable || named.isNew);
    $('n-save').classList.toggle('hidden', !editable);
    $('n-why').classList.add('hidden');
    renderNamedLinks();
    renderNamedSnippets();
  }

  // ── How a named item ties to the others ────────────────────────────────────
  // A combined value's sources (highest priority first), the value a source feeds, what an expression reads and
  // what reads this one (the levels: "@HungerMild  >= 25", "$hunger_stage"). Each opens on click.
  const lc = (s) => String(s || '').toLowerCase();
  function exprOfNamed(n) {
    const j = n.json;
    return j ? (typeof j === 'string' ? j : j.expr || '') : (n.item || {}).expression || '';
  }
  function refsIn(expr) {
    const out = { value: [], condition: [] };
    String(expr || '').replace(/([$@])([A-Za-z_][A-Za-z0-9_]*)/g, (m, sigil, name) => {
      const list = out[sigil === '$' ? 'value' : 'condition'];
      if (!list.some((x) => lc(x) === lc(name))) list.push(name);
      return m;
    });
    return out;
  }
  function mentions(expr, sigil, name) {
    return new RegExp('\\' + sigil + name.replace(/[^A-Za-z0-9_]/g, '') + '(?![A-Za-z0-9_])', 'i').test(String(expr || ''));
  }
  // "$hunger >= 25" -> ">= 25", the level a condition picks out of the value
  function thresholdOf(expr, name) {
    const m = new RegExp('\\$' + name + '\\s*(>=|<=|==|!=|>|<)\\s*(-?[0-9.]+)', 'i').exec(String(expr || ''));
    return m ? m[1] + ' ' + m[2] : '';
  }
  function renderNamedLinks() {
    const box = $('n-links');
    box.innerHTML = '';
    const it = named && named.item || {};
    if (!named || named.isNew || !catalog) { box.classList.add('hidden'); return; }
    const isValue = named.kind === 'value';
    const ref = (kind, name, extra, title) => {
      const b = el('button', 'ref', (kind === 'value' ? '$' : '@') + name);
      if (extra) b.appendChild(el('span', 'faint', extra));
      const found = namedItems(kind).find((x) => lc(x.name) === lc(name));
      if (found && found.item && found.item.offer === 'nowhere') b.title = (title ? title + '\n' : '') + 'Not in the lists of other mods';
      else if (title) b.title = title;
      b.addEventListener('click', () => {
        if (kind !== named.kind) setTab(kind === 'value' ? 'values' : 'conditions');
        openNamed(kind, name);
      });
      return b;
    };
    const row = (what, refs, note) => {
      if (!refs.length && !note) return;
      const r = el('div', 'link-row');
      r.appendChild(el('span', 'what', what));
      for (const x of refs) r.appendChild(x);
      if (note) r.appendChild(el('span', 'note', note));
      box.appendChild(r);
    };
    const values = (catalog.namedValues || []);
    if (isValue && Array.isArray(it.providers) && it.providers.length) {
      const ps = it.providers.slice().sort((a, b) => (b.priority || 0) - (a.priority || 0));
      row('Gets its value from', ps.map((p) => ref('value', p.name, 'priority ' + p.priority)),
        'For each actor, the first source that has a value gives the value. "Why?" shows which source.');
    }
    if (isValue && it.provides) {
      for (const target of [].concat(it.provides)) {
        const master = values.find((v) => lc(v.name) === lc(target));
        const ps = (master && master.providers || []).slice().sort((a, b) => (b.priority || 0) - (a.priority || 0));
        const rank = ps.findIndex((p) => lc(p.name) === lc(named.name));
        row('Gives its value to', [ref('value', target, rank >= 0 ? (rank + 1) + ' of ' + ps.length : '')],
          'Only when no source with a higher priority has a value for the actor.');
      }
    }
    const own = refsIn(exprOfNamed(named));
    row('Uses', own.value.filter((n) => lc(n) !== lc(named.name)).map((n) => ref('value', n))
      .concat(own.condition.filter((n) => lc(n) !== lc(named.name)).map((n) => ref('condition', n))));
    const sigil = isValue ? '$' : '@';
    const users = [];
    for (const kind of ['condition', 'value']) {
      for (const n of namedItems(kind)) {
        if (kind === named.kind && lc(n.name) === lc(named.name)) continue;
        const e = exprOfNamed(n);
        if (mentions(e, sigil, named.name)) users.push(ref(kind, n.name, isValue ? thresholdOf(e, named.name) : '', (n.item || {}).label));
      }
    }
    row('Used by', users);
    if (it.offer === 'nowhere') row('', [], 'This item is not in the lists of other mods, for example No Talk Just Hands. Expressions, prompts and Papyrus can use it.');
    else if (it.offer === 'owner') row('', [], 'Only the lists of ' + (it.sourceLabel || it.owner || it.source) + ' show this item.');
    box.classList.toggle('hidden', !box.childNodes.length);
  }

  function renderNamedSnippets() {
    const n = named.name;
    const rows = named.kind === 'value'
      ? [['Prompt: the value', '{{ ce_value(npc.UUID, "' + n + '").value }}'],
         ['Prompt: at a level or more', '{% if ce_value(npc.UUID, "' + n + '").value >= 50 %} … {% endif %}'],
         ['Expression', '$' + n + ' >= 50']]
      : [['Prompt: only when true', '{% if ce_condition(npc.UUID, "' + n + '").value %} … {% endif %}'],
         ['Prompt: only when false', '{% if not ce_condition(npc.UUID, "' + n + '").value %} … {% endif %}'],
         ['Expression', '@' + n],
         ['Papyrus', 'ConditionEngine.EvaluateNamed(akActor, "' + n + '")']];
    snippetRows($('n-snippets'), rows);
  }

  function readNamedForm() {
    const j = named.json;
    const put = (k, v) => { if (v === '' || v === undefined || (Array.isArray(v) && !v.length)) delete j[k]; else j[k] = v; };
    named.name = $('n-name').value.trim().replace(/^[@$]/, '');
    if (named.kind === 'value') put('expr', $('n-expr').value.trim());
    put('label', $('n-label').value.trim());
    put('category', $('n-category').value.trim());
    put('description', $('n-description').value.trim());
    if (named.kind === 'value') {
      put('unit', $('n-unit').value.trim());
      const min = $('n-min').value, max = $('n-max').value;
      put('range', min !== '' && max !== '' ? [Number(min), Number(max)] : undefined);
      put('provides', list($('n-provides').value));
      put('priority', $('n-priority').value === '' ? undefined : Number($('n-priority').value));
    } else {
      put('knowledge', $('n-knowledge').value.trim());
    }
    renderNamedSnippets();
  }

  for (const id of ['n-name', 'n-expr', 'n-label', 'n-category', 'n-description', 'n-knowledge', 'n-unit', 'n-min', 'n-max', 'n-provides', 'n-priority']) {
    $(id).addEventListener('input', () => {
      if (!named || !named.isUser) return;
      if (id === 'n-name') named.nameTouched = true;
      // The name of a new item follows its label until you change the name
      if (id === 'n-label' && named.isNew && !named.nameTouched) {
        $('n-name').value = uniqueNamed(named.kind, slug($('n-label').value, named.kind === 'condition') || (named.kind === 'value' ? 'my_value' : 'MyCondition'));
      }
      readNamedForm();
    });
  }
  $('n-save').addEventListener('click', () => {
    if (!named) return;
    readNamedForm();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(named.name)) {
      $('n-messages').innerHTML = '';
      $('n-messages').appendChild(el('div', 'msg error', 'Use only letters, digits and _ in the name. Do not start the name with a digit.'));
      return;
    }
    request('saveNamed', { kind: named.kind, name: named.name, json: named.json, previousName: named.previousName }).then((res) => {
      const box = $('n-messages');
      box.innerHTML = '';
      for (const e of res.errors || []) box.appendChild(el('div', 'msg error', e));
      for (const w of res.warnings || []) box.appendChild(el('div', 'msg warn', w));
      if (res.ok) {
        box.appendChild(el('div', 'msg ok', 'Saved. ' + (named.kind === 'value' ? '$' : '@') + named.name + ' works now.'));
        named.isNew = false;
        named.previousName = named.name;
        send('catalog');
        refreshSkyrimNet();
      }
    });
  });
  $('n-delete').addEventListener('click', () => {
    if (!named || !window.confirm('Delete ' + (named.kind === 'value' ? '$' : '@') + named.name + '?')) return;
    send('deleteNamed', { kind: named.kind, name: named.name });
    named = null;
    renderEmpty();
    send('catalog');
  });
  $('n-copy').addEventListener('click', () => { if (named) newNamed({ name: named.name, json: named.json }); });
  $('n-explain').addEventListener('click', () => {
    if (!named) return;
    const isValue = named.kind === 'value';
    const expr = named.isNew || named.isUser ? (isValue ? $('n-expr').value : named.json.expr || 'false') : (isValue ? '$' : '@') + named.name;
    request('explain', { expr: expr, value: isValue }).then((res) => {
      $('n-why').textContent = res.text || (res.errors || []).join('\n') || 'ConditionEngine gave no answer.';
      $('n-why').classList.remove('hidden');
    });
  });
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => setTab(b.dataset.tab));

  // ── SkyrimNet status ───────────────────────────────────────────────────────
  function refreshSkyrimNet() {
    request('skyrimnet', {}).then((res) => {
      snStatus = parse(res.text || '{}');
      const s = $('sn-status');
      if (!snStatus || !snStatus.available) {
        s.textContent = 'SkyrimNet is not installed. Prompts cannot read the dials.';
        s.title = ((snStatus && snStatus.problems) || []).join('\n');
        return;
      }
      const parts = ['SkyrimNet API ' + snStatus.version, (snStatus.decorators || []).join(' + ')];
      if ((snStatus.actions || []).length) parts.push(snStatus.actions.length + ' AI action' + (snStatus.actions.length === 1 ? '' : 's'));
      if (snStatus.knowledge) parts.push(snStatus.knowledge + ' NPC knowledge text' + (snStatus.knowledge === 1 ? '' : 's'));
      if ((snStatus.problems || []).length) parts.push(snStatus.problems.length + ' problem' + (snStatus.problems.length === 1 ? '' : 's'));
      s.textContent = parts.join(' · ');
      s.title = (snStatus.problems || []).join('\n');
      s.classList.toggle('bad', (snStatus.problems || []).length > 0);
    });
  }

  // ── The key that opens the editor ──────────────────────────────────────────
  const KEY_CHOICES = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'Insert', 'Delete', 'Home', 'End',
    'PageUp', 'PageDown', 'Num0', 'Num1', 'Num2', 'Num3', 'Num4', 'Num5', 'Num6', 'Num7', 'Num8', 'Num9', 'NumDivide',
    'NumMultiply', 'NumMinus', 'NumPlus', 'NumPeriod', 'Tilde', 'Backslash']
    .concat('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')).concat('0123456789'.split(''));
  // KeyboardEvent.code -> the names ConditionEngine's ParseKey knows
  const CODE_NAMES = {
    Escape: 'Esc', Backquote: 'Tilde', Minus: 'Minus', Equal: 'Equals', Backspace: 'Backspace', Tab: 'Tab',
    BracketLeft: 'LeftBracket', BracketRight: 'RightBracket', Enter: 'Enter', ControlLeft: 'LeftCtrl', Semicolon: 'Semicolon',
    Quote: 'Apostrophe', ShiftLeft: 'LeftShift', Backslash: 'Backslash', Comma: 'Comma', Period: 'Period', Slash: 'Slash',
    ShiftRight: 'RightShift', NumpadMultiply: 'NumMultiply', AltLeft: 'LeftAlt', Space: 'Space', CapsLock: 'CapsLock',
    NumLock: 'NumLock', ScrollLock: 'ScrollLock', NumpadSubtract: 'NumMinus', NumpadAdd: 'NumPlus', NumpadDecimal: 'NumPeriod',
    NumpadEnter: 'NumEnter', ControlRight: 'RightCtrl', NumpadDivide: 'NumDivide', AltRight: 'RightAlt', Home: 'Home',
    ArrowUp: 'Up', PageUp: 'PageUp', ArrowLeft: 'Left', ArrowRight: 'Right', End: 'End', ArrowDown: 'Down',
    PageDown: 'PageDown', Insert: 'Insert', Delete: 'Delete'
  };
  // keyCode fallback, for a host without KeyboardEvent.code
  const KEYCODE_NAMES = { 27: 'Esc', 192: 'Tilde', 9: 'Tab', 13: 'Enter', 32: 'Space', 45: 'Insert', 46: 'Delete', 36: 'Home',
    35: 'End', 33: 'PageUp', 34: 'PageDown', 37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 106: 'NumMultiply', 107: 'NumPlus',
    109: 'NumMinus', 110: 'NumPeriod', 111: 'NumDivide', 220: 'Backslash' };

  function keyNameOf(e) {
    const code = e.code || '';
    if (CODE_NAMES[code]) return CODE_NAMES[code];
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1];
    m = /^Digit([0-9])$/.exec(code);
    if (m) return m[1];
    m = /^Numpad([0-9])$/.exec(code);
    if (m) return 'Num' + m[1];
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    const k = e.keyCode || e.which || 0;
    if (KEYCODE_NAMES[k]) return KEYCODE_NAMES[k];
    if (k >= 112 && k <= 123) return 'F' + (k - 111);
    if (k >= 65 && k <= 90) return String.fromCharCode(k);
    if (k >= 48 && k <= 57) return String.fromCharCode(k);
    if (k >= 96 && k <= 105) return 'Num' + (k - 96);
    return '';
  }

  let keyPick = '';         // the key chosen in the panel, without modifiers ('' = none)
  const MOD_CODES = ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'];

  // "Ctrl+Shift+F10" -> {key: 'F10', shift, ctrl, alt}
  function splitCombo(text) {
    const parts = String(text || '').split('+');
    const out = { key: '', shift: false, ctrl: false, alt: false };
    while (parts.length > 1) {
      const p = parts.shift().trim().toLowerCase();
      if (p === 'shift') out.shift = true;
      else if (p === 'ctrl' || p === 'control') out.ctrl = true;
      else if (p === 'alt') out.alt = true;
    }
    out.key = parts[0] ? parts[0].trim() : '';
    return out;
  }

  function comboText() {
    if (!keyPick) return '';
    return ($('key-ctrl').checked ? 'Ctrl+' : '') + ($('key-alt').checked ? 'Alt+' : '') +
      ($('key-shift').checked ? 'Shift+' : '') + keyPick;
  }

  function showCombo() {
    const text = comboText();
    $('key-capture').textContent = text ? text + '  (push a different key to change it)' : 'Push a key';
  }
  let capturing = false;

  function renderKeyRow() {
    const name = state.editorKey || '';
    $('key-name').textContent = name || 'no key';
    $('key-row').title = state.editorKeyVia === 'InputManager' ? 'Bound in InputManager' : '';
    $('key-row').classList.toggle('bad', !!state.editorKeyError);
  }

  function setKeyPick(text, keepMods) {
    const c = splitCombo(text);
    const name = c.key;
    if (!keepMods) {
      $('key-shift').checked = c.shift;
      $('key-ctrl').checked = c.ctrl;
      $('key-alt').checked = c.alt;
    }
    keyPick = name;
    const sel = $('key-select');
    if (name && !Array.prototype.some.call(sel.options, (o) => o.value === name)) {
      const o = el('option', '', name);
      o.value = name;
      sel.appendChild(o);
    }
    sel.value = name;
    showCombo();
  }

  function openKeyPanel() {
    const sel = $('key-select');
    if (!sel.options.length) {
      const none = el('option', '', 'No key (use the console command: ce ui)');
      none.value = '';
      sel.appendChild(none);
      for (const k of KEY_CHOICES) { const o = el('option', '', k); o.value = k; sel.appendChild(o); }
    }
    setKeyPick(state.editorKey || '');
    $('key-pause').checked = state.pauseGame !== false;
    const notes = [];
    if (state.editorKeyVia === 'InputManager') {
      notes.push('InputManager controls this key. You can also change the key, or set a gamepad button, in the InputManager menu.');
      if (state.editorKeyGamepad) notes.push('InputManager also has a gamepad button for the editor.');
    } else {
      notes.push('The key works outside menus. Esc closes the editor.');
    }
    if (state.editorKeyError) notes.push(state.editorKeyError);
    $('key-note').textContent = notes.join(' ');
    $('key-messages').innerHTML = '';
    capturing = false;
    $('key-panel').classList.remove('hidden');
  }

  function closeKeyPanel() {
    capturing = false;
    $('key-panel').classList.add('hidden');
  }

  $('key-change').addEventListener('click', openKeyPanel);
  $('key-cancel').addEventListener('click', closeKeyPanel);
  $('key-select').addEventListener('change', () => setKeyPick($('key-select').value, true));
  for (const id of ['key-shift', 'key-ctrl', 'key-alt']) $(id).addEventListener('change', showCombo);
  $('key-capture').addEventListener('click', () => {
    capturing = true;
    $('key-capture').textContent = 'Push a key. You can hold Shift, Ctrl or Alt. Push Esc to stop.';
  });
  document.addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (MOD_CODES.indexOf(e.code) >= 0 || ['Shift', 'Control', 'Alt', 'Meta'].indexOf(e.key) >= 0) return;  // wait for the key
    capturing = false;
    if (e.key === 'Escape' || e.code === 'Escape') { showCombo(); return; }
    const name = keyNameOf(e);
    if (!name) { $('key-capture').textContent = 'You cannot use that key. Select a key from the list.'; return; }
    setKeyPick((e.ctrlKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + name);
  }, true);
  $('key-save').addEventListener('click', () => {
    request('setEditorKey', { key: comboText(), pauseGame: $('key-pause').checked }).then((res) => {
      const box = $('key-messages');
      box.innerHTML = '';
      for (const e of res.errors || []) box.appendChild(el('div', 'msg error', e));
      for (const w of res.warnings || []) box.appendChild(el('div', 'msg warn', w));
      if (res.ok) closeKeyPanel();
    });
  });

  // ── Wiring ─────────────────────────────────────────────────────────────────
  window.CEPicker.setHost({
    forms: (req) => request('forms', { request: req }).then((res) => parse(res.text || '{}')),
    now: (exprs) => request('now', { exprs: exprs }).then((res) => parse(res.text || '[]'))
  });
  for (const id of ['f-scope', 'f-track-preset', 'key-select']) window.CEPicker.upgradeSelect($(id), { width: 300 });
  $('act-toggle').addEventListener('click', () => {
    const off = $('app').classList.toggle('no-activity');
    $('act-toggle').classList.toggle('on', !off);
  });
  setInterval(() => { if (!document.hidden) window.CEPicker.refreshNow(); }, 2000);
  setupSignalPicker();
  bindBasics();
  renderTemplates();
  $('search').addEventListener('input', renderList);
  $('new').addEventListener('click', (e) => {
    e.stopPropagation();
    if (tab === 'dials') $('templates').classList.toggle('hidden');
    else newNamed();
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.new-wrap')) $('templates').classList.add('hidden'); });
  $('close').addEventListener('click', () => { if (confirmLeave()) send('close'); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('key-panel').classList.contains('hidden')) { closeKeyPanel(); e.preventDefault(); return; }
    if (e.key === 'Escape' && !$('explain').classList.contains('hidden')) { $('explain').classList.add('hidden'); e.preventDefault(); }
    if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('save').click(); }
  });
  renderEmpty();
  send('ready');
  send('catalog');
  refreshSkyrimNet();
  refreshLists();

  // ── Browser mock ───────────────────────────────────────────────────────────
  function makeMock() {
    // The host's help for each game event (src/Dials/Definition.cpp kEvents), for the browser mock
    const MOCK_EVENT_HELP = {
      Load: 'a save loaded or a new game started (the player)',
      Hit: 'an actor was hit: the one hit; other = the attacker; form = weapon or spell',
      CombatStart: 'an actor entered combat; other = its target', CombatEnd: 'an actor left combat',
      Death: 'an actor died; other = the killer', Kill: 'an actor killed someone: the killer; other = the one killed',
      Equip: 'an actor equipped an item; form = the item', Unequip: 'an actor unequipped an item; form = the item',
      SpellCast: 'an actor cast a spell (or used a power, shout or potion); form = the spell',
      MagicEffect: 'a magic effect landed on an actor; other = the caster; form = the effect',
      Activate: "an actor activated something; form = the activated object's base",
      ItemAdded: 'an actor got items; form = the item; number = the count; other = the giver',
      ItemRemoved: 'an actor lost items; form = the item; number = the count; other = the receiver',
      LocationChange: 'an actor moved to another location; form = the new location',
      SleepStart: 'the player went to sleep', SleepStop: 'the player woke up; number = hours slept',
      MenuOpen: 'a menu opened (the player); text = the menu (InventoryMenu, Dialogue Menu, ...)', MenuClose: 'a menu closed (the player); text = the menu',
      Animation: 'an animation event on the player; text = its tag (JumpUp, weaponSwing, ...)',
      SkillUp: 'a player skill went up; text = the skill (OneHanded, Destruction, ...)',
      VampireFeed: 'a vampire fed: the feeder (the player or an NPC); other = the one fed on; number = 1 when lethal (when known)'
    };
    const subs = {};
    const emit = (ch, payload) => setTimeout(() => (subs[ch] || []).forEach((f) => f(JSON.stringify(payload))), 30);
    const sample = ['alarm', 'wetness', 'outfit_mode', 'kills_today'];
    const dials = {};
    const values = {};
    const mockDial = (id, json, origin, source) => {
      const kind = json.kind || (json.options ? 'choice' : 'number');
      const opts = {};
      if (Array.isArray(json.options)) json.options.forEach((l, i) => (opts[i] = l));
      else Object.assign(opts, json.options || {});
      const keys = Object.keys(opts).map(Number);
      const range = kind === 'toggle' ? [0, 1] : kind === 'choice' ? [Math.min.apply(null, keys), Math.max.apply(null, keys)] : (json.range || [0, 100]);
      if (values[id] === undefined) values[id] = typeof json.default === 'number' ? json.default : range[0];
      dials[id.toLowerCase()] = {
        id: id, origin: origin, source: source, json: json, errors: [], warnings: [], live: true, label: json.label || id,
        category: json.category || 'dials', kind: kind, scope: json.scope === 'actor' ? 'actor' : 'global',
        min: range[0], max: range[1], integer: !!json.integer || kind !== 'number', unit: json.unit || '', options: opts,
        value: values[id], actors: [], tracked: 2, enabled: json.enabled !== false
      };
    };
    for (const t of window.DIAL_TEMPLATES || []) {
      if (sample.indexOf(t.id) >= 0) mockDial(t.id, t.json, t.id === 'outfit_mode' ? 'user' : 'file', t.id === 'outfit_mode' ? 'User' : 'Examples');
    }
    const log = [];
    let editorKey = 'Shift+F10';
    let pauseGame = true;
    const userConditions = { Restless: { expr: '$alarm >= 3 && !Sitting', label: 'Restless', knowledge: 'You cannot sit still; you pace and fidget.' } };
    const userValues = { my_mood: { expr: '100 - $alarm * 10', label: 'Mood', unit: '%' } };
    const mockCatalog = () => ({
      categories: [
        { id: 'actor', label: 'Actor', icon: '🧍' }, { id: 'world', label: 'World', icon: '🌍' }, { id: 'weather', label: 'Weather', icon: '🌧' },
        { id: 'people', label: 'Important People', icon: '👑' }, { id: 'survival', label: 'Survival', icon: '🍖' },
        { id: 'dials', label: 'Dials', icon: '◉' }, { id: 'mine', label: 'Yours' }
      ],
      types: [
        { name: 'Combat', label: 'In combat', category: 'actor', description: 'The actor is in combat.', fields: [] },
        { name: 'Sneaking', label: 'Sneaking', category: 'actor', fields: [] },
        { name: 'Sitting', label: 'Sitting', category: 'actor', fields: [] },
        { name: 'InWater', label: 'In water', category: 'actor', fields: [] },
        { name: 'IsPlayer', label: 'Is the player', category: 'actor', fields: [] },
        { name: 'IsFollower', label: 'Is a follower', category: 'actor', fields: [] },
        { name: 'WeaponDrawn', label: 'Weapon drawn', category: 'actor', fields: [] },
        { name: 'Time', label: 'Time of day', category: 'world', description: 'The game hour is between start and end.', positional: ['start', 'end'],
          fields: [{ key: 'start', label: 'From hour', type: 'float', required: true, default: 20 }, { key: 'end', label: 'To hour', type: 'float', required: true, default: 6 }] },
        { name: 'InteriorExterior', label: 'Inside or outside', category: 'world', positional: ['interior'],
          fields: [{ key: 'interior', label: 'Inside', type: 'bool', required: true, default: true }] },
        { name: 'WeatherKind', label: 'Weather strength', category: 'weather', value: { unit: '%', range: [0, 100] }, positional: ['kind'],
          fields: [{ key: 'kind', label: 'Kind', type: 'enum', required: true, options: ['Rain', 'Snow', 'Storm', 'Fog', 'Wind'].map((v) => ({ value: v, label: v })) }] },
        { name: 'ActorValue', label: 'Actor value', category: 'actor', value: {}, positional: ['actorValue'],
          fields: [{ key: 'actorValue', label: 'Actor value', type: 'enum', required: true, allowCustom: true, options: ['Health', 'Magicka', 'Stamina'].map((v) => ({ value: v, label: v })) },
            { key: 'usePercentage', label: 'As a percentage', type: 'bool', default: false }] },
        { name: 'ImportantPerson', label: 'Important Person', category: 'people', icon: '👑', positional: ['groups'],
          description: 'Actor is one of the important people: in any of the selected groups (none selected = any group)',
          fields: [{ key: 'groups', label: 'Groups', type: 'enumList', allowCustom: true, description: 'None selected = any group',
            options: [['court', 'Jarls & their courts'], ['leaders', 'Leaders & royalty'], ['guilds', 'Guild members'], ['quest', 'Main & DLC quest people'],
              ['followers', 'Your followers'], ['spouse', 'Your spouse'], ['household', 'Your housecarls & family'], ['essential', 'Essential characters'],
              ['custom', 'Added by you']].map(([value, label]) => ({ value, label })) },
            { key: 'includePlayer', label: 'Count the player too', type: 'bool', default: false }] },
        { name: 'Logical', label: 'And / or', hidden: true, offer: 'nowhere', fields: [] }
      ],
      namedConditions: [
        { id: 'OutsideInRain', label: 'Outside in the rain', expression: 'WeatherKind(Rain) >= 25 && !InteriorExterior(true)', source: 'ConditionEngine', category: 'weather' },
        { id: 'Alarmed', label: 'Alarmed', expression: '$alarm >= 5', source: 'Dials', category: 'dials' },
        { id: 'WarmthPoor', label: 'Poorly dressed for the cold', expression: '$warmth < 25', source: 'ConditionEngine', category: 'survival' },
        { id: 'HungerMild', label: 'Hunger: mild or worse', expression: '$hunger >= 25', source: 'ConditionEngine', category: 'survival', offer: 'nowhere' },
        { id: 'HungerModerate', label: 'Hunger: moderate or worse', expression: '$hunger >= 50', source: 'ConditionEngine', category: 'survival' },
        { id: 'HungerSevere', label: 'Hunger: severe', expression: '$hunger >= 75', source: 'ConditionEngine', category: 'survival', offer: 'nowhere' }
      ].concat(Object.keys(userConditions).map((k) => ({ id: k, label: userConditions[k].label || k, expression: userConditions[k].expr, source: 'User', category: 'mine' }))),
      namedValues: [
        { name: 'hunger', label: 'Hunger', expression: '', combined: true, source: 'ConditionEngine', category: 'survival', unit: '%',
          providers: [{ name: 'severactions_hunger', priority: 40 }, { name: 'sunhelm_hunger', priority: 80 }, { name: 'lastseed_hunger', priority: 70 }] },
        { name: 'sunhelm_hunger', label: 'Hunger (SunHelm)', expression: 'piecewise(GlobalVariable("0xEAAE|SunHelmSurvival.esp"), 0, 0, 80, 25, 140, 50, 240, 75, 360, 100)',
          source: 'SunHelm', sourceLabel: 'SunHelm', category: 'survival', unit: '%', offer: 'nowhere', provides: ['hunger'], priority: 80 },
        { name: 'lastseed_hunger', label: 'Hunger (Last Seed)', expression: 'piecewise(GlobalVariable("0x29CD|LastSeed.esp"), 0, 0, 40, 25, 60, 50, 80, 75, 120, 100)',
          source: 'LastSeed', sourceLabel: 'Last Seed', category: 'survival', unit: '%', offer: 'nowhere', provides: ['hunger'], priority: 70 },
        { name: 'severactions_hunger', label: 'Hunger (SeverActions)', expression: 'clamp(PapyrusCall(SeverActionsNative, Native_Survival_GetHunger), 0, 100)',
          source: 'SeverActions', sourceLabel: 'SeverActions', category: 'survival', unit: '%', offer: 'nowhere', provides: ['hunger'], priority: 40 },
        { name: 'hunger_stage', label: 'Hunger stage', expression: 'steps($hunger, 25, 50, 75)', source: 'ConditionEngine', category: 'survival', offer: 'nowhere' },
        { name: 'alarm', label: 'Alarm', pushed: true, source: 'Dials', category: 'dials' }
      ].concat(Object.keys(userValues).map((k) => ({ name: k, label: userValues[k].label || k, expression: userValues[k].expr, source: 'User', category: 'mine', unit: userValues[k].unit })))
    });
    const snapshot = () => ({
      ready: true, inGame: true, dials: Object.keys(dials).map((k) => Object.assign({}, dials[k], { value: values[dials[k].id] })),
      events: ['Load', 'Hit', 'CombatStart', 'CombatEnd', 'Death', 'Kill', 'Equip', 'Unequip', 'SpellCast', 'MagicEffect',
        'Activate', 'ItemAdded', 'ItemRemoved', 'LocationChange', 'SleepStart', 'SleepStop', 'MenuOpen', 'MenuClose',
        'Animation', 'SkillUp', 'VampireFeed'].map((n) => ({ name: n, help: MOCK_EVENT_HELP[n] || '' })),
      fileErrors: [], editorKey: editorKey, editorKeyVia: 'ConditionEngine', editorKeyGamepad: false, editorKeyError: '',
      pauseGame: pauseGame, log: log, userConditions: userConditions, userValues: userValues
    });
    // Actor dials: two NPCs near the player, each with a value
    const NEAR = [['0x00013486', 'Orgnar'], ['0x00013485', 'Delphine']];
    const actorValues = {};
    const actorsOf = (id) => {
      const d = dials[String(id).toLowerCase()];
      if (!d || (d.json.scope || 'global') !== 'actor') return null;
      if (id === 'wetness') return [{ key: '0x000A2C94', name: 'Lydia', value: Math.min(100, values.wetness + 25) }, { key: '0x00013BBC', name: 'Faralda', value: 0 }];
      return NEAR.map(([key, name]) => ({ key: key, name: name, value: (actorValues[id] || {})[key] || 0 }));
    };
    const liveNow = () => ({
      values: Object.assign({}, values), log: log, inGame: true,
      actors: Object.keys(dials).reduce((o, k) => { const a = actorsOf(dials[k].id); if (a) o[dials[k].id] = a; return o; }, {}),
      rules: Object.keys(dials).reduce((o, k) => { o[dials[k].id] = (dials[k].json.rules || []).map((r, i) => (i === 0 ? 0.2 : i === 1 ? 130 : null)); return o; }, {})
    });
    const FORMS = [
      ['Keyword', 'MagicDamageFire', '', 'Skyrim.esm', '0x1CEAD'], ['Keyword', 'MagicDamageFrost', '', 'Skyrim.esm', '0x1CEAE'],
      ['Keyword', 'MagicDamageShock', '', 'Skyrim.esm', '0x1CEAF'], ['Keyword', 'WeapTypeSword', '', 'Skyrim.esm', '0x1E711'],
      ['Keyword', 'ArmorHeavy', '', 'Skyrim.esm', '0x6BBD2'], ['Keyword', 'ArmorLight', '', 'Skyrim.esm', '0x6BBD3'],
      ['Keyword', 'ActorTypeNPC', '', 'Skyrim.esm', '0x13794', 3], ['Keyword', 'VendorItemFood', '', 'Skyrim.esm', '0x8CDEA'],
      ['Keyword', 'LocTypeInn', '', 'Skyrim.esm', '0x1CB87'], ['Keyword', 'LocTypeCity', '', 'Skyrim.esm', '0x13168', 2],
      ['Weapon', 'IronSword', 'Iron Sword', 'Skyrim.esm', '0x12EB7'], ['Misc', '', 'Sweetroll', 'Skyrim.esm', '0x64B3D'],
      ['Potion', '', 'Ale', 'Skyrim.esm', '0x34C5E'], ['NPC', '', 'Lydia', 'Skyrim.esm', '0xA2C8E', 1],
      ['Faction', 'CurrentFollowerFaction', '', 'Skyrim.esm', '0x5C84E', 1], ['Spell', '', 'Flames', 'Skyrim.esm', '0x12FCD'],
      ['MagicEffect', '', 'Fire Damage', 'Skyrim.esm', '0x13CA9'], ['Location', '', 'Whiterun', 'Skyrim.esm', '0x18A56', 2]
    ];
    const mockForms = (q) => {
      const out = { items: [], total: 0, labels: {} };
      for (const k of q.keys || []) { const f = FORMS.find((x) => x[4] + '|' + x[3] === k || x[1] === k); if (f) out.labels[k] = { name: f[2] || f[1], plugin: f[3], type: f[0] }; }
      const types = (q.formTypes || []).map((t) => t.toLowerCase());
      const text = String(q.query || '').toLowerCase();
      const hits = FORMS.filter((f) => types.indexOf(f[0].toLowerCase()) >= 0 && (!text || (f[1] + ' ' + f[2]).toLowerCase().indexOf(text) >= 0));
      out.total = hits.length;
      out.items = hits.map((f) => ({ key: f[4] + '|' + f[3], name: f[2] || f[1], editorId: f[1], plugin: f[3], type: f[0], nearby: f[5] || 0 }))
        .sort((a, b) => b.nearby - a.nearby);
      return out;
    };
    setInterval(() => {
      values.alarm = Math.max(0, (values.alarm || 0) - 0.25);
      values.wetness = Math.min(100, (values.wetness || 0) + 0.4);
      emit('dials_live', liveNow());
    }, 500);
    const change = (id, to, cause) => {
      log.push({ t: performance.now() / 1000, id: id, actor: 'player', from: values[id], to: to, cause: cause });
      values[id] = to;
    };
    console.info('Dials editor: no Magelight host, using the browser mock');
    return {
      on(ch, fn) { (subs[ch] = subs[ch] || []).push(fn); return () => {}; },
      send(ch, payload) {
        const m = JSON.parse(payload);
        const reply = (extra) => emit('dials_reply', Object.assign({ req: m.req, op: m.op, ok: true, errors: [], warnings: [] }, extra || {}));
        switch (m.op) {
          case 'ready': case 'state': emit('dials_state', snapshot()); break;
          case 'catalog': emit('dials_catalog', mockCatalog()); break;
          case 'saveNamed': {
            const store = m.kind === 'value' ? userValues : userConditions;
            if (m.previousName && m.previousName !== m.name) delete store[m.previousName];
            store[m.name] = m.json;
            reply();
            emit('dials_state', snapshot());
            emit('dials_catalog', mockCatalog());
            break;
          }
          case 'deleteNamed': delete (m.kind === 'value' ? userValues : userConditions)[m.name]; reply(); emit('dials_state', snapshot()); emit('dials_catalog', mockCatalog()); break;
          case 'setEditorKey':
            if (m.key === 'G' || m.key === 'X') { reply({ ok: false, errors: ['G is not free: NoTalkJustHands holds it (browser mock)'] }); break; }
            editorKey = m.key;
            pauseGame = m.pauseGame;
            reply();
            emit('dials_state', snapshot());
            break;
          case 'skyrimnet': reply({ text: JSON.stringify({ available: true, version: 22, cues: true, decorators: ['get_dials', 'condition_engine', 'get_dial', 'ce_condition', 'ce_value'], actions: ['calmdown'], events: ['dialogue'], knowledge: 2, problems: [], dials: { alarm: values.alarm, wetness: values.wetness } }) }); break;
          case 'validate': reply(m.json.rules && m.json.rules.some((r) => r.rate !== undefined && r.while === undefined) ? { ok: false, errors: ['rate runs over time, so it needs "while"'] } : {}); break;
          case 'save': {
            const old = dials[m.id.toLowerCase()];
            mockDial(m.id, m.json, old && old.origin !== 'user' ? 'override' : 'user', old ? old.source : 'User');
            if (m.previousId && m.previousId.toLowerCase() !== m.id.toLowerCase()) delete dials[m.previousId.toLowerCase()];
            reply();
            emit('dials_state', snapshot());
            break;
          }
          case 'revert': delete dials[m.id.toLowerCase()]; reply(); emit('dials_state', snapshot()); break;
          case 'skyrimnetCheck': {
            const d = dials[String(selectedKey || '').toLowerCase()];
            const conds = (d && d.json.conditions) || {};
            const rows = (m.actors || []).map((key) => {
              const v = key === '0x00000014' ? values[d && d.id] || 0 : ((actorValues[d && d.id] || {})[key] || 0);
              const knowledge = {};
              for (const n of m.knowledge || []) {
                const e = conds[n];
                const mm = /(>=|>|<=|<|==)\s*(-?[\d.]+)/.exec(typeof e === 'object' ? e.expr : String(e || ''));
                const t = mm ? ({ '>=': v >= +mm[2], '>': v > +mm[2], '<=': v <= +mm[2], '<': v < +mm[2], '==': v === +mm[2] })[mm[1]] : false;
                knowledge[n] = { condition: t, skyrimnet: t };
              }
              const actions = {};
              for (const n of m.actions || []) actions[n] = Object.values(knowledge).some((k) => k.condition);
              return { actor: key, loaded: true, knowledge: knowledge, actions: actions };
            });
            const reg = (names) => (names || []).reduce((o, n) => { o[n] = true; return o; }, {});
            setTimeout(() => reply({ text: JSON.stringify({ available: true, version: 12, knowledgeRegistered: reg(m.knowledge), actionsRegistered: reg(m.actions), actors: rows }) }), 300);
            break;
          }
          case 'set':
            if (m.actor) { (actorValues[m.id] = actorValues[m.id] || {})[m.actor] = m.value; log.push({ t: performance.now() / 1000, id: m.id, actor: m.actor, from: 0, to: m.value, cause: 'editor' }); }
            else change(m.id, m.value, 'editor');
            emit('dials_live', liveNow()); reply(); break;
          case 'reset': change(m.id, 0, 'editor'); reply(); break;
          case 'toggle': change(m.id, values[m.id] >= 0.5 ? 0 : 1, 'editor'); reply(); break;
          case 'cycle': change(m.id, ((values[m.id] || 0) + 1) % 3, 'editor'); reply(); break;
          case 'fire': change(m.id, 10, 'rule ' + (m.rule + 1) + ' (test)'); reply(); break;
          case 'signal': reply(); break;
          case 'explain': reply({ text: '[T] ' + m.expr + '   (browser mock)' }); break;
          case 'forms': reply({ text: JSON.stringify(mockForms(m.request || {})) }); break;
          case 'lists': reply({ text: JSON.stringify({
            modEvents: [{ name: 'Bard_Start', count: 3, ago: 140 }, { name: 'Bard_Stop', count: 2, ago: 75 }, { name: 'SilentGesture', count: 14, ago: 9 }],
            menus: [{ name: 'InventoryMenu', count: 6, ago: 30 }, { name: 'MapMenu', count: 1, ago: 400 }],
            aiActions: [{ name: 'CalmDown', description: 'Breathe slowly and become calm' }] }) }); break;
          case 'now': reply({ text: JSON.stringify((m.exprs || []).map((e) => (/Rain/.test(e) ? !/^!/.test(e) : /IsPlayer|WeaponDrawn|@WarmthPoor|true/.test(e) ? !/^!/.test(e) : /^!/.test(e)))) }); break;
          case 'close': console.info('close'); break;
          default: break;
        }
      }
    };
  }
})();
