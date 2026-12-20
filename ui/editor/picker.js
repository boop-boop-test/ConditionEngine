// Condition pickers for the editor: an expression as rows you pick from, not text you type.
//   "Combat && $hunger >= 50 || @OutsideInRain"  <->  [is Combat] AND [Hunger >= 50] OR [is Outside in the rain]
// Each row is one condition: a named condition (@Name), a value compared to a number ($hunger >= 50), or a condition
// type with its fields (Time(20, 6), WeatherKind(Rain) >= 25). AND binds tighter than OR, the same as the expression.
// An expression the rows cannot show (brackets, arithmetic) stays as text.
(function () {
  'use strict';

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const lc = (s) => String(s || '').toLowerCase();
  const OPS = [['>=', 'at least'], ['>', 'more than'], ['<=', 'at most'], ['<', 'less than'], ['==', 'equal to'], ['!=', 'not equal to']];

  // ── Expression text <-> rows ─────────────────────────────────────────────
  // Splits at top-level && and ||. Returns [{join, text}] or null when brackets or quotes do not close.
  function splitTop(text) {
    const parts = [];
    let depth = 0, quote = false, start = 0, join = 'and';
    for (let i = 0; i < text.length; ++i) {
      const c = text[i];
      if (quote) { if (c === '\\') ++i; else if (c === '"') quote = false; continue; }
      if (c === '"') quote = true;
      else if (c === '(') ++depth;
      else if (c === ')') { if (--depth < 0) return null; }
      else if (depth === 0 && (text.startsWith('&&', i) || text.startsWith('||', i))) {
        parts.push({ join: join, text: text.slice(start, i).trim() });
        join = c === '&' ? 'and' : 'or';
        start = i + 2;
        ++i;
      }
    }
    if (depth !== 0 || quote) return null;
    parts.push({ join: join, text: text.slice(start).trim() });
    return parts;
  }

  // Splits "a, b, key=c" at top-level commas
  function splitArgs(text) {
    const out = [];
    let depth = 0, quote = false, start = 0;
    for (let i = 0; i < text.length; ++i) {
      const c = text[i];
      if (quote) { if (c === '\\') ++i; else if (c === '"') quote = false; continue; }
      if (c === '"') quote = true;
      else if (c === '(' || c === '[') ++depth;
      else if (c === ')' || c === ']') --depth;
      else if (c === ',' && depth === 0) { out.push(text.slice(start, i).trim()); start = i + 1; }
    }
    const last = text.slice(start).trim();
    if (last || out.length) out.push(last);
    return out;
  }
  const unquote = (s) => (/^".*"$/.test(s) ? s.slice(1, -1).replace(/\\"/g, '"') : s);
  const quoteArg = (v) => {
    const s = String(v);
    if (/^-?\d+(\.\d+)?$/.test(s) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) || /^[$@][A-Za-z_]\w*$/.test(s)) return s;
    if (/^\[[\s\S]*\]$/.test(s)) return s;  // a list: [a, b] (its items are quoted when it is made)
    return '"' + s.replace(/"/g, '\\"') + '"';
  };

  // One condition: !?(@Name | $name OP rhs | Type(args)? (OP rhs)? | true | false). null: not a simple condition.
  function parseAtom(text) {
    let t = text.trim();
    let not = false;
    while (t.startsWith('!')) { not = !not; t = t.slice(1).trim(); }
    if (!t || t.startsWith('(')) return null;
    if (t === 'true' || t === 'false') return { not: not, kind: 'literal', name: t };
    const head = /^([@$]?)([A-Za-z_][A-Za-z0-9_]*)/.exec(t);
    if (!head) return null;
    let rest = t.slice(head[0].length).trim();
    let args = null;
    if (head[1] === '' && rest.startsWith('(')) {
      let depth = 0, quote = false, end = -1;
      for (let i = 0; i < rest.length; ++i) {
        const c = rest[i];
        if (quote) { if (c === '\\') ++i; else if (c === '"') quote = false; continue; }
        if (c === '"') quote = true;
        else if (c === '(') ++depth;
        else if (c === ')' && --depth === 0) { end = i; break; }
      }
      if (end < 0) return null;
      args = rest.slice(1, end);
      rest = rest.slice(end + 1).trim();
    }
    let op = null, rhs = null;
    if (rest) {
      const m = /^(>=|<=|==|!=|>|<)\s*(.+)$/.exec(rest);
      if (!m || /&&|\|\|/.test(m[2])) return null;
      op = m[1];
      rhs = m[2].trim();
    }
    const kind = head[1] === '@' ? 'named' : head[1] === '$' ? 'value' : 'type';
    if (kind === 'named' && op) return null;
    return { not: not, kind: kind, name: head[2], args: args, op: op, rhs: rhs };
  }

  function parse(text) {
    const t = String(text === true ? '' : text || '').trim();
    if (!t) return [];
    const parts = splitTop(t);
    if (!parts) return null;
    const rows = [];
    for (const p of parts) {
      const atom = parseAtom(p.text);
      if (!atom) return null;
      atom.join = p.join;
      rows.push(atom);
    }
    return rows;
  }

  function atomText(r) {
    let s;
    if (r.kind === 'named') s = '@' + r.name;
    else if (r.kind === 'value') s = '$' + r.name;
    else if (r.kind === 'literal') s = r.name;
    else s = r.name + (r.args !== null && r.args !== undefined && r.args !== '' ? '(' + r.args + ')' : '');
    if (r.op) s += ' ' + r.op + ' ' + (r.rhs === null || r.rhs === '' ? '0' : r.rhs);
    return (r.not ? '!' : '') + s;
  }

  function print(rows) {
    return rows.map((r, i) => (i === 0 ? '' : r.join === 'or' ? ' || ' : ' && ') + atomText(r)).join('');
  }


  // ── The catalog as things to pick ────────────────────────────────────────
  function categoryInfo(catalog) {
    const out = {};
    for (const c of (catalog && catalog.categories) || []) out[c.id] = { label: c.label || c.id, icon: c.icon || '' };
    return out;
  }
  function typeOf(catalog, name) {
    return ((catalog && catalog.types) || []).find((t) => lc(t.name) === lc(name) || (t.aliases || []).some((a) => lc(a) === lc(name))) || null;
  }
  function valueOf(catalog, name) {
    return ((catalog && catalog.namedValues) || []).find((v) => lc(v.name) === lc(name)) || null;
  }
  function namedOf(catalog, name) {
    return ((catalog && catalog.namedConditions) || []).find((c) => lc(c.id) === lc(name)) || null;
  }
  const isValueType = (t) => !!(t && (t.value || (t.tags || []).indexOf('value') >= 0));
  const offered = (it) => it.offer !== 'nowhere' && !it.hidden;
  const unavailable = (it) => (it.availability && it.availability.available === false ? it.availability.reason || 'Not available' : '');

  // Entries for the list. kind: 'condition' (all) or 'value' (numbers only).
  function entries(catalog, kind) {
    const cats = categoryInfo(catalog);
    const group = (id, fallback) => (cats[id] ? cats[id].label : id || fallback);
    const icon = (it) => it.icon || (cats[it.category] ? cats[it.category].icon : '');
    const source = (it) => {
      const s = it.sourceLabel || it.source;
      return s && s !== 'ConditionEngine' ? s : '';
    };
    const out = [];
    if (kind !== 'value') {
      for (const c of (catalog && catalog.namedConditions) || []) {
        out.push({ kind: 'named', name: c.id, label: c.label || c.id, code: '@' + c.id, group: group(c.category, 'Named conditions'),
          note: c.description || c.expression, offered: offered(c), icon: icon(c), right: source(c) || '@' + c.id, reason: unavailable(c) });
      }
    }
    for (const v of (catalog && catalog.namedValues) || []) {
      out.push({ kind: 'value', name: v.name, label: v.label || v.name, code: '$' + v.name, group: group(v.category, 'Values'),
        note: v.description || '', offered: offered(v), number: true, icon: icon(v), right: source(v) || '$' + v.name, reason: unavailable(v) });
    }
    for (const t of (catalog && catalog.types) || []) {
      if (t.name === 'Logical' || t.name === 'Rule') continue;
      const number = isValueType(t);
      if (kind === 'value' && !number) continue;
      out.push({ kind: 'type', name: t.name, label: t.label || t.name, code: t.name, group: group(t.category, 'Other'),
        note: t.description || '', offered: offered(t), number: number, icon: icon(t), right: source(t), reason: unavailable(t) });
    }
    return out;
  }

  // ── What the page gives the picker: the form search and "true now" ───────
  //   forms(request) -> Promise<{items, total, labels}>   (ConditionEngine_SearchForms)
  //   now([expressions]) -> Promise<[true | false | null]>
  const host = { forms: null, now: null };
  function setHost(h) { Object.assign(host, h || {}); }

  // ── The search list ──────────────────────────────────────────────────────
  // Entries: {label, note, group, right, icon, value, offered, reason, disabled}. Options:
  //   current (the value picked now), placeholder, sort (groups and labels A-Z), custom(text) -> entry for typed text,
  //   search(text) -> Promise<entries> (the host searches; the list shows what comes back), foot (a line under the list)
  let openPop = null;
  let openAnchor = null;
  function closeList() {
    if (openPop) { openPop.remove(); openPop = null; }
    if (openAnchor) { openAnchor.classList.remove('open'); openAnchor = null; }
  }
  document.addEventListener('mousedown', (e) => {
    if (openPop && !openPop.contains(e.target) && !(openAnchor && openAnchor.contains(e.target))) closeList();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openPop) { closeList(); e.stopPropagation(); e.preventDefault(); } }, true);
  // The list stays where it opened: close it when the page under it scrolls
  document.addEventListener('scroll', (e) => { if (openPop && !openPop.contains(e.target)) closeList(); }, true);

  function marked(parent, text, q) {
    const t = String(text || '');
    const i = q ? t.toLowerCase().indexOf(q) : -1;
    if (i < 0) { parent.appendChild(document.createTextNode(t)); return; }
    parent.appendChild(document.createTextNode(t.slice(0, i)));
    parent.appendChild(el('mark', '', t.slice(i, i + q.length)));
    parent.appendChild(document.createTextNode(t.slice(i + q.length)));
  }
  const keyOf = (e) => String(e.value !== undefined ? e.value : e.label);

  function openList(anchor, list, onPick, o) {
    o = o || {};
    closeList();
    const pop = el('div', 'pk-pop');
    const head = el('div', 'pk-head');
    const search = el('input', 'pk-search');
    search.placeholder = o.placeholder || 'Find…';
    head.appendChild(search);
    const chips = el('div', 'pk-filters');
    head.appendChild(chips);
    const body = el('div', 'pk-body');
    const foot = el('div', 'pk-foot-line');
    pop.append(head, body, foot);
    let items = list || [];
    let filter = '';
    let showAll = false;
    let hl = 0;
    let shownRows = [];
    let waiting = !!o.search;

    function pick(e) {
      if (!e || e.disabled) return;
      closeList();
      onPick(e);
    }

    function renderChips() {
      chips.innerHTML = '';
      const groups = [];
      for (const e of items) if (e.group && groups.indexOf(e.group) < 0) groups.push(e.group);
      if (o.sort) groups.sort((a, b) => a.replace(/^\W+/, '').localeCompare(b.replace(/^\W+/, '')));
      const hidden = items.some((e) => e.offered === false);
      const useGroups = groups.length >= 2 && groups.length <= 14;
      if (!useGroups && !hidden) { chips.classList.add('hidden'); return; }
      chips.classList.remove('hidden');
      const chip = (label, on, fn) => {
        const b = el('button', on ? 'on' : '', label);
        b.type = 'button';
        b.addEventListener('mousedown', (ev) => ev.preventDefault());
        b.addEventListener('click', () => { fn(); hl = 0; renderChips(); render(); search.focus(); });
        chips.appendChild(b);
      };
      if (useGroups) {
        chip('All', !filter, () => { filter = ''; });
        for (const g of groups) chip(g, filter === g, () => { filter = filter === g ? '' : g; });
      }
      if (hidden) chip(showAll ? 'Show fewer' : 'Show all', showAll, () => { showAll = !showAll; });
    }

    function render() {
      const raw = search.value.trim();
      const q = lc(raw);
      body.innerHTML = '';
      let vis = items.filter((e) => (showAll || e.offered !== false) && (!filter || e.group === filter) &&
        (o.search || !q || lc(e.label + ' ' + (e.note || '') + ' ' + (e.right || '') + ' ' + (e.code || '') + ' ' + (e.group || '')).indexOf(q) >= 0));
      if (o.sort) {
        vis = vis.slice().sort((a, b) => (a.group || '').replace(/^\W+/, '').localeCompare((b.group || '').replace(/^\W+/, '')) ||
          a.label.localeCompare(b.label));
      }
      if (items.total !== undefined) vis.total = items.total;
      if (o.custom && raw && !vis.some((e) => lc(e.label) === q || lc(keyOf(e)) === q)) {
        const c = o.custom(raw);
        if (c) vis.push(c);  // after the matches: Enter picks a match first
      }
      shownRows = vis;
      if (hl >= vis.length) hl = Math.max(0, vis.length - 1);
      if (!vis.length) body.appendChild(el('div', 'pk-none', waiting ? 'Reading the game…' : raw ? 'Nothing has the text “' + raw + '”.' : 'The list is empty.'));
      let group = null;
      vis.forEach((e, i) => {
        if (!filter && e.group && e.group !== group && !e.custom) { group = e.group; body.appendChild(el('div', 'pk-group', e.group)); }
        if (e.custom && group !== null) { group = null; body.appendChild(el('div', 'pk-group', 'Your text')); }
        const row = el('div', 'pk-item' + (i === hl ? ' hl' : '') + (e.disabled ? ' off' : ''));
        const isCur = o.current !== undefined && o.current !== null && keyOf(e) === String(o.current);
        row.appendChild(el('span', 'pk-ic' + (isCur ? ' cur' : ''), isCur ? '✓' : e.icon || ''));
        const mid = el('span');
        mid.style.minWidth = '0';
        const lab = el('span', 'pk-label');
        marked(lab, e.label, q);
        mid.appendChild(lab);
        if (e.note) { const n = el('span', 'pk-note'); marked(n, e.note, q); mid.appendChild(n); }
        row.appendChild(mid);
        const right = el('span', 'pk-right' + (e.rightTrue ? ' t' : ''), e.reason || e.right || '');
        if (e.reason) right.style.color = 'var(--warn)';
        row.appendChild(right);
        row.addEventListener('mouseenter', () => {
          hl = i;
          for (const r of body.querySelectorAll('.pk-item')) r.classList.remove('hl');
          row.classList.add('hl');
        });
        row.addEventListener('mousedown', (ev) => ev.preventDefault());
        row.addEventListener('click', () => pick(e));
        body.appendChild(row);
      });
      const f = typeof o.foot === 'function' ? o.foot(vis) : o.foot;
      foot.textContent = f || '';
      foot.classList.toggle('hidden', !f);
    }

    let timer = 0;
    let asked = 0;
    function ask() {
      const n = ++asked;
      waiting = true;
      o.search(search.value.trim()).then((res) => {
        if (n !== asked || openPop !== pop) return;
        waiting = false;
        items = res || [];
        renderChips();
        render();
      }, () => { waiting = false; render(); });
    }
    search.addEventListener('input', () => {
      hl = 0;
      if (o.search) { clearTimeout(timer); timer = setTimeout(ask, 160); }
      render();
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { hl = Math.min(shownRows.length - 1, hl + 1); render(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { hl = Math.max(0, hl - 1); render(); e.preventDefault(); }
      else if (e.key === 'Enter') { pick(shownRows[hl]); e.preventDefault(); }
    });
    // Start at the item picked now
    if (o.current !== undefined && o.current !== null) {
      const at = items.findIndex((e) => keyOf(e) === String(o.current));
      if (at >= 0 && !o.sort) hl = at;
    }
    renderChips();
    render();
    if (o.search) ask();

    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const width = Math.min(window.innerWidth - 16, Math.max(o.width || 380, r.width));
    pop.style.width = width + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) + 'px';
    const below = window.innerHeight - r.bottom;
    if (below < 320 && r.top > below) { pop.style.bottom = (window.innerHeight - r.top + 4) + 'px'; pop.style.maxHeight = Math.min(460, r.top - 12) + 'px'; }
    else { pop.style.top = (r.bottom + 4) + 'px'; pop.style.maxHeight = Math.min(460, below - 12) + 'px'; }
    openPop = pop;
    openAnchor = anchor;
    anchor.classList.add('open');
    search.focus();
  }

  // ── A picker button in place of a <select> ───────────────────────────────
  // options: [[value, label, note, group]] or a function that returns them. o: {cls, placeholder, custom: 'note for
  // typed text', icon(value), width}. The button has .value and sends 'change'.
  function select(options, value, o) {
    o = o || {};
    const b = el('button', 'pk-pick' + (o.cls ? ' ' + o.cls : ''));
    b.type = 'button';
    const icon = el('span', 'pi');
    const label = el('span', 'pv');
    b.append(icon, label);
    let cur = value;
    let opts = options;
    const list = () => (typeof opts === 'function' ? opts() : opts) || [];
    function refresh() {
      const hit = list().find((x) => String(x[0]) === String(cur));
      const empty = cur === undefined || cur === null || cur === '';
      label.textContent = hit ? hit[1] : (!empty ? String(cur) : o.placeholder || '');
      const ic = o.icon ? o.icon(cur) : '';
      icon.textContent = ic || '';
      icon.classList.toggle('hidden', !ic);
      b.classList.toggle('ph', !hit && empty);
      b.title = hit && hit[2] ? hit[2] : '';
    }
    b.addEventListener('click', (e) => {
      e.preventDefault();
      if (openAnchor === b) { closeList(); return; }
      const items = list().map((x) => ({ value: x[0], label: x[1], note: x[2] || '', group: x[3] || '', icon: o.icon ? o.icon(x[0]) : '' }));
      openList(b, items, (en) => {
        cur = en.value;
        refresh();
        b.dispatchEvent(new Event('change'));
      }, {
        current: cur, width: o.width || Math.max(240, b.getBoundingClientRect().width),
        placeholder: o.placeholder ? 'Find: ' + o.placeholder : 'Find…', foot: o.foot,
        custom: o.custom ? (t) => ({ value: t, label: 'Use “' + t + '”', note: o.custom, custom: true }) : null
      });
    });
    Object.defineProperty(b, 'value', { get() { return cur; }, set(v) { cur = v; refresh(); }, configurable: true });
    b.setOptions = (next) => { opts = next; refresh(); };
    refresh();
    return b;
  }

  // Puts a picker button in place of a <select> in the page. The <select> stays (hidden) and keeps its value
  // and its 'change' event, so code that reads or sets it works the same.
  function upgradeSelect(sel, o) {
    if (!sel || sel.dataset.picker) return null;
    sel.dataset.picker = '1';
    const options = () => Array.prototype.map.call(sel.options, (x) => [x.value, x.textContent, x.title || '']);
    const native = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    const b = select(options, native.get.call(sel), o);
    sel.classList.add('pk-native');
    sel.parentNode.insertBefore(b, sel.nextSibling);
    b.addEventListener('change', () => { native.set.call(sel, b.value); sel.dispatchEvent(new Event('change')); });
    Object.defineProperty(sel, 'value', {
      get() { return native.get.call(sel); },
      set(v) { native.set.call(sel, v); b.value = native.get.call(sel); },
      configurable: true
    });
    sel.pickerButton = b;
    return b;
  }

  // ── Forms from the game: keywords, items, NPCs, factions… ────────────────
  // o: {value (a string; a list "[a, b]" when multi), multi, formTypes, placeholder, onChange(text), editorIds (false:
  // store the form string even when the form has an editor ID)}
  const labelCache = {};
  function formLabel(key) { return labelCache[key] || null; }
  function lookupLabels(keys) {
    const want = keys.filter((k) => k && !labelCache[k] && /\|/.test(k));
    if (!want.length || !host.forms) return Promise.resolve();
    return host.forms({ keys: want }).then((r) => { Object.assign(labelCache, (r && r.labels) || {}); }, () => {});
  }
  const splitList = (text) => {
    const t = String(text || '').trim();
    if (!t) return [];
    if (/^\[[\s\S]*\]$/.test(t)) return splitArgs(t.slice(1, -1)).map(unquote).filter(Boolean);
    return [unquote(t)];
  };
  function formSearch(types) {
    return (q) => host.forms({ formTypes: types, query: q, limit: 80, nearby: true }).then((r) => {
      const many = types.length > 1;
      const out = ((r && r.items) || []).map((it) => {
        const ed = it.editorId && it.editorId !== it.name ? it.editorId : '';
        labelCache[it.key] = { name: it.name, plugin: it.plugin, type: it.type };
        if (it.editorId) labelCache[it.editorId] = { name: it.name, plugin: it.plugin, type: it.type };
        return {
          value: it.key, editorId: it.editorId, label: it.name,
          note: [ed, it.plugin, many ? it.type : ''].filter(Boolean).join(' · '),
          right: it.nearby ? it.nearby + ' near you' : it.key.split('|')[0],
          rightTrue: !!it.nearby, group: it.nearby ? 'Near you' : many ? it.type : ''
        };
      });
      out.total = r && r.total;
      return out;
    });
  }
  function formPicker(o) {
    const wrap = el('span', 'pk-chips');
    let values = o.multi ? splitList(o.value) : (o.value ? [unquote(String(o.value))] : []);
    const types = o.formTypes && o.formTypes.length ? o.formTypes : ['Keyword'];
    const shown = (v) => {
      const l = formLabel(v);
      return l ? l.name : v;
    };
    const emit = () => {
      if (o.multi) o.onChange(values.length > 1 ? '[' + values.map(quoteArg).join(', ') + ']' : values[0] || '');
      else o.onChange(values[0] || '');
    };
    const store = (en) => (o.editorIds !== false && en.editorId ? en.editorId : en.value);
    const open = (anchor, index) => {
      openList(anchor, [], (en) => {
        if (index === undefined) values.push(store(en)); else values[index] = store(en);
        emit();
        render();
      }, {
        search: formSearch(types), placeholder: o.placeholder ? 'Find: ' + o.placeholder : 'Find', width: 460,
        current: index !== undefined ? values[index] : undefined,
        custom: (t) => ({ value: t, label: 'Use “' + t + '”', note: 'An editor ID, or a form string such as 0x12EB7|Skyrim.esm', custom: true }),
        foot: (vis) => 'Read from your game' + (vis.total !== undefined ? ': ' + vis.total + ' found' : '') + '. Forms that actors near you have come first.'
      });
    };
    function render() {
      wrap.innerHTML = '';
      if (!host.forms) {
        const i = el('input');
        i.value = o.multi ? (values.length > 1 ? '[' + values.join(', ') + ']' : values[0] || '') : values[0] || '';
        i.placeholder = o.placeholder || 'Editor ID or 0x12EB7|Skyrim.esm';
        i.addEventListener('input', () => { values = o.multi ? splitList(i.value) : (i.value.trim() ? [i.value.trim()] : []); emit(); });
        wrap.appendChild(i);
        return;
      }
      if (!o.multi) {
        const b = el('button', 'pk-pick acc' + (values[0] ? '' : ' ph'));
        b.type = 'button';
        b.appendChild(el('span', 'pv', values[0] ? shown(values[0]) : o.placeholder || 'Select'));
        const l = values[0] && formLabel(values[0]);
        if (l && l.plugin) b.appendChild(el('span', 'ps', l.plugin));
        b.title = values[0] || '';
        b.addEventListener('click', (e) => { e.preventDefault(); if (openAnchor === b) closeList(); else open(b, values[0] ? 0 : undefined); });
        wrap.appendChild(b);
        return;
      }
      values.forEach((v, i) => {
        const c = el('span', 'pk-chip');
        c.appendChild(el('span', '', shown(v)));
        const l = formLabel(v);
        if (l && l.plugin) c.appendChild(el('small', '', l.plugin));
        c.title = v;
        const x = el('button', 'pk-x', '✕');
        x.type = 'button';
        x.addEventListener('click', () => { values.splice(i, 1); emit(); render(); });
        c.appendChild(x);
        wrap.appendChild(c);
      });
      const add = el('button', 'pk-pick ph');
      add.type = 'button';
      add.appendChild(el('span', 'pv', values.length ? 'Add' : o.placeholder || 'Select'));
      add.addEventListener('click', (e) => { e.preventDefault(); if (openAnchor === add) closeList(); else open(add); });
      wrap.appendChild(add);
    }
    render();
    lookupLabels(values).then(render);
    return wrap;
  }

  // ── "True now" marks ─────────────────────────────────────────────────────
  // A mark is <span class="pk-now" data-expr="...">. refreshNow asks the host about every mark on the page at once.
  let nowTimer = 0;
  function queueNow() { if (!nowTimer) nowTimer = setTimeout(refreshNow, 80); }
  function refreshNow() {
    nowTimer = 0;
    if (!host.now) return;
    const marks = Array.prototype.slice.call(document.querySelectorAll('.pk-now[data-expr]'));
    if (!marks.length) return;
    const exprs = [];
    for (const m of marks) if (exprs.indexOf(m.dataset.expr) < 0) exprs.push(m.dataset.expr);
    host.now(exprs).then((res) => {
      for (const m of marks) {
        const v = res ? res[exprs.indexOf(m.dataset.expr)] : null;
        m.textContent = v === true ? '● true now' : v === false ? '○ false now' : '';
        m.classList.toggle('t', v === true);
        m.title = v === null || v === undefined ? '' : 'For the player, now';
      }
    }, () => {});
  }

  // ── Fields of a condition type ───────────────────────────────────────────
  // args text -> {key: text}. Positional args fill `positional` (or the field order) first.
  function readArgs(type, args) {
    const fields = (type && type.fields) || [];
    const order = (type && type.positional && type.positional.length ? type.positional : fields.map((f) => f.key));
    const out = {};
    let next = 0;
    for (const part of splitArgs(args || '')) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]*)$/.exec(part);
      if (m && fields.some((f) => lc(f.key) === lc(m[1]))) out[fields.find((f) => lc(f.key) === lc(m[1])).key] = unquote(m[2].trim());
      else if (next < order.length) out[order[next++]] = unquote(part);
      else return null;
    }
    return out;
  }
  function writeArgs(type, values) {
    const fields = (type && type.fields) || [];
    const order = (type && type.positional && type.positional.length ? type.positional : []);
    const parts = [];
    let positional = true;
    for (const key of order) {
      const v = values[key];
      if (v === undefined || v === '') { positional = false; continue; }
      if (positional) parts.push(quoteArg(v));
      else parts.push(key + '=' + quoteArg(v));
    }
    for (const f of fields) {
      if (order.indexOf(f.key) >= 0) continue;
      const v = values[f.key];
      if (v === undefined || v === '') continue;
      parts.push(f.key + '=' + quoteArg(v));
    }
    return parts.join(', ');
  }
  // The fields a row shows: required, positional, or with a value set. Not the compare field.
  function shownFields(type, values) {
    const fields = (type && type.fields) || [];
    return fields.filter((f) => f.key !== type.compareField && f.type !== 'comparison' && f.type !== 'conditions' &&
      (f.required || (type.positional || []).indexOf(f.key) >= 0 || (values[f.key] !== undefined && values[f.key] !== '')));
  }
  function defaultArgs(type) {
    const values = {};
    for (const f of shownFields(type, {})) {
      if (f.default !== undefined && f.default !== null && f.default !== '') values[f.key] = String(f.default);
      else if (f.required && f.options && f.options.length) values[f.key] = f.options[0].value;
    }
    return writeArgs(type, values);
  }
  function fieldControl(f, value, set) {
    let c;
    const opts = f.options || [];
    const isForm = f.type === 'form' || f.type === 'formList' || (f.formTypes && f.formTypes.length);
    if (f.type === 'bool') {
      const cur = value === undefined || value === '' ? String(f.default === undefined ? true : f.default) : value;
      c = select([['true', 'yes'], ['false', 'no']], cur);
      c.addEventListener('change', () => set(c.value));
    } else if (isForm) {
      c = formPicker({ value: value, multi: f.type === 'formList', formTypes: f.formTypes, placeholder: f.label || f.key, onChange: set });
    } else if (opts.length) {
      c = select(opts.map((o) => [o.value, o.label || o.value, o.description || '']), value === undefined ? '' : value,
        { placeholder: f.label || f.key, custom: f.allowCustom ? 'Your own value' : '' });
      c.addEventListener('change', () => set(String(c.value).trim()));
    } else {
      c = el('input');
      if (f.type === 'int' || f.type === 'float') { c.type = 'number'; c.step = f.type === 'int' ? '1' : 'any'; c.className = 'pk-num'; }
      c.value = value === undefined ? '' : value;
      c.placeholder = f.label || f.key;
      c.addEventListener('input', () => set(c.value.trim()));
    }
    const wrap = el('span', 'pk-field');
    wrap.appendChild(el('span', '', f.label || f.key));
    wrap.appendChild(c);
    if (f.description) wrap.title = f.description;
    return wrap;
  }

  // ── The picker ───────────────────────────────────────────────────────────
  // opts: {value, catalog(), onChange(text), empty: 'text when there is no condition', explain(text), readOnly, noNow}
  function conditionPicker(opts) {
    const root = el('div', 'pk');
    let text = String(opts.value === true ? '' : opts.value || '');
    let rows = parse(text);
    let textMode = rows === null;
    const catalog = () => (typeof opts.catalog === 'function' ? opts.catalog() : opts.catalog) || {};

    const emit = () => { text = print(rows); opts.onChange(text); };

    function itemOf(r) {
      const cat = catalog();
      return r.kind === 'named' ? namedOf(cat, r.name) : r.kind === 'value' ? valueOf(cat, r.name) : r.kind === 'type' ? typeOf(cat, r.name) : null;
    }
    function thingLabel(r) {
      if (r.kind === 'literal') return r.name === 'true' ? 'Always' : 'Never';
      const it = itemOf(r);
      if (!it) return (r.kind === 'named' ? '@' : r.kind === 'value' ? '$' : '') + r.name;
      return it.label || it.id || it.name;
    }
    function thingIcon(r) {
      const it = itemOf(r);
      if (!it) return '';
      const info = categoryInfo(catalog())[it.category];
      return it.icon || (info ? info.icon : '');
    }

    function pick(r, e) {
      const cat = catalog();
      r.kind = e.kind;
      r.name = e.name;
      r.args = null;
      r.op = null;
      r.rhs = null;
      if (e.kind === 'value' || (e.kind === 'type' && e.number)) {
        const v = e.kind === 'value' ? valueOf(cat, e.name) : null;
        const range = v && Array.isArray(v.range) ? v.range : null;
        r.op = '>=';
        r.rhs = range && range[1] !== null && range[1] !== undefined ? String(Math.round(((range[0] || 0) + range[1]) / 2)) : '50';
        r.not = false;
      }
      if (e.kind === 'type') {
        const t = typeOf(cat, e.name);
        const a = defaultArgs(t);
        r.args = a || null;
      }
    }

    function openThings(anchor, r, onPicked) {
      openList(anchor, entries(catalog(), 'condition'), onPicked, {
        sort: true, current: r ? thingLabel(r) : undefined, placeholder: 'Find a condition', width: 460,
        foot: 'The text on the right shows the mod that gives the item.'
      });
    }

    function rowEl(r, i) {
      const row = el('div', 'pk-row');
      const cat = catalog();
      if (i > 0) {
        const j = el('button', 'pk-join' + (r.join === 'or' ? ' or' : ''), r.join === 'or' ? 'OR' : 'AND');
        j.type = 'button';
        j.title = 'Click to change AND / OR. AND applies before OR.';
        j.addEventListener('click', () => { r.join = r.join === 'or' ? 'and' : 'or'; emit(); render(); });
        row.appendChild(j);
      } else {
        row.appendChild(el('span', 'pk-join first', 'IF'));
      }
      const compares = !!r.op;
      if (!compares && r.kind !== 'literal') {
        const isSel = select([['is', 'is'], ['not', 'not']], r.not ? 'not' : 'is');
        isSel.addEventListener('change', () => { r.not = isSel.value === 'not'; emit(); updateNow(); });
        row.appendChild(isSel);
      }
      const thing = el('button', 'pk-pick pk-thing');
      thing.type = 'button';
      const ic = thingIcon(r);
      if (ic) thing.appendChild(el('span', 'pi', ic));
      thing.appendChild(el('span', 'pv', thingLabel(r)));
      thing.title = atomText(r);
      thing.addEventListener('click', () => {
        if (openAnchor === thing) { closeList(); return; }
        openThings(thing, r, (e) => { pick(r, e); emit(); render(); });
      });
      row.appendChild(thing);
      if (r.kind === 'type') {
        const t = typeOf(cat, r.name);
        const values = t ? readArgs(t, r.args) : null;
        if (t && values) {
          for (const f of shownFields(t, values)) {
            row.appendChild(fieldControl(f, values[f.key], (v) => {
              if (v === '') delete values[f.key]; else values[f.key] = v;
              r.args = writeArgs(t, values) || null;
              emit();
              updateNow();
            }));
          }
        } else if (r.args !== null) {
          const a = el('input', 'pk-args');
          a.value = r.args;
          a.placeholder = 'fields';
          a.addEventListener('input', () => { r.args = a.value; emit(); });
          row.appendChild(a);
        }
      }
      if (compares) {
        const op = select(OPS, r.op);
        op.addEventListener('change', () => { r.op = op.value; emit(); updateNow(); });
        const rhs = el('input', 'pk-rhs');
        rhs.value = r.rhs;
        rhs.addEventListener('input', () => { r.rhs = rhs.value.trim(); emit(); updateNow(); });
        row.append(op, rhs);
        const v = r.kind === 'value' ? valueOf(cat, r.name) : null;
        if (v && v.unit) row.appendChild(el('span', 'pk-unit', v.unit));
      }
      if (!opts.noNow) {
        const now = el('span', 'pk-now');
        now.dataset.expr = atomText(r);
        row.appendChild(now);
      }
      const x = el('button', 'pk-x', '✕');
      x.type = 'button';
      x.title = 'Remove this condition';
      x.addEventListener('click', () => {
        rows.splice(i, 1);
        if (rows.length && i === 0) rows[0].join = 'and';
        emit();
        render();
      });
      row.appendChild(x);
      return row;
    }

    // The marks follow the rows as you type, then ask the game again
    let nowWait = 0;
    function updateNow() {
      if (opts.noNow) return;
      const marks = root.querySelectorAll('.pk-now');
      rows.forEach((r, i) => { if (marks[i]) marks[i].dataset.expr = atomText(r); });
      clearTimeout(nowWait);
      nowWait = setTimeout(queueNow, 300);
    }

    function render() {
      root.innerHTML = '';
      if (textMode) {
        const wrap = el('div', 'pk-text');
        const input = el('input', 'expr');
        input.value = text;
        input.placeholder = opts.empty || 'Combat && $hunger >= 50';
        input.setAttribute('list', 'names');
        input.addEventListener('input', () => { text = input.value; opts.onChange(text); });
        wrap.appendChild(input);
        if (opts.explain) {
          const why = el('button', 'small', 'Why?');
          why.type = 'button';
          why.title = 'Show why this is true or false now, for the player.';
          why.addEventListener('click', () => opts.explain(input.value));
          wrap.appendChild(why);
        }
        const back = el('button', 'small', 'Use lists');
        back.type = 'button';
        back.title = 'Edit this with lists again.';
        back.addEventListener('click', () => {
          const parsed = parse(input.value);
          if (parsed === null) { note.textContent = 'The lists cannot show this expression. Remove the brackets or the arithmetic first.'; return; }
          rows = parsed;
          textMode = false;
          render();
        });
        wrap.appendChild(back);
        root.appendChild(wrap);
        const note = el('div', 'pk-note-line');
        root.appendChild(note);
        return;
      }
      if (!rows.length && opts.empty) root.appendChild(el('div', 'pk-empty', opts.empty));
      rows.forEach((r, i) => root.appendChild(rowEl(r, i)));
      const foot = el('div', 'pk-foot');
      const add = el('button', 'link', '+ Add a condition');
      add.type = 'button';
      add.addEventListener('click', () => {
        if (openAnchor === add) { closeList(); return; }
        openThings(add, null, (e) => {
          const r = { join: 'and', not: false };
          pick(r, e);
          rows.push(r);
          emit();
          render();
        });
      });
      foot.appendChild(add);
      if (opts.explain && rows.length) {
        const why = el('button', 'link', 'Why?');
        why.type = 'button';
        why.title = 'Show why this is true or false now, for the player.';
        why.addEventListener('click', () => opts.explain(text));
        foot.appendChild(why);
      }
      const asText = el('button', 'link pk-astext', 'Edit as text');
      asText.type = 'button';
      asText.addEventListener('click', () => { textMode = true; render(); });
      foot.appendChild(asText);
      root.appendChild(foot);
      queueNow();
    }

    // Read only: show the rows, change nothing
    function lock() {
      if (!opts.readOnly) return;
      root.classList.add('pk-locked');
      for (const c of root.querySelectorAll('input, select, button')) {
        if (c.classList.contains('pk-x') || c.closest('.pk-foot')) c.remove();
        else c.disabled = true;
      }
    }
    const baseRender = render;
    render = function () { baseRender(); lock(); };

    render();
    return {
      el: root,
      set(value) { text = String(value === true ? '' : value || ''); rows = parse(text); textMode = rows === null; render(); },
      refresh() { if (!openPop) render(); }
    };
  }

  // A button that opens the list of values and puts the picked one into `input` at the cursor.
  function insertValueButton(input, catalog, onInsert) {
    const b = el('button', 'link', '$ Use a value');
    b.type = 'button';
    b.title = 'Put a value, such as $hunger, into the expression in place of a number.';
    b.addEventListener('click', () => {
      if (openAnchor === b) { closeList(); return; }
      const cat = (typeof catalog === 'function' ? catalog() : catalog) || {};
      openList(b, entries(cat, 'value'), (e) => {
        let code = e.code;
        if (e.kind === 'type') { const a = defaultArgs(typeOf(cat, e.name)); if (a) code += '(' + a + ')'; }
        const s = input.selectionStart === undefined || input.selectionStart === null ? input.value.length : input.selectionStart;
        const end = input.selectionEnd === undefined || input.selectionEnd === null ? s : input.selectionEnd;
        if (s > 0 && /[^\s(+\-*/,]/.test(input.value[s - 1])) code = ' ' + code;
        input.value = input.value.slice(0, s) + code + input.value.slice(end);
        input.focus();
        input.selectionStart = input.selectionEnd = s + code.length;
        if (onInsert) onInsert(input.value);
      }, { sort: true, placeholder: 'Find a value', width: 420 });
    });
    return b;
  }

  window.CEPicker = {
    parse: parse, print: print, conditionPicker: conditionPicker, insertValueButton: insertValueButton, openList: openList,
    closeList: closeList, entries: entries, select: select, upgradeSelect: upgradeSelect, formPicker: formPicker,
    setHost: setHost, refreshNow: refreshNow, lookupLabels: lookupLabels, formLabel: formLabel
  };
})();
