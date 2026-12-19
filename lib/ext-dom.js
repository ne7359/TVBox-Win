'use strict';
/**
 * Minimal zero-dependency HTML parser + drpy-compatible selector engine.
 * Implements the subset of drpy's pdfh/pdfa/pd rule syntax used by spider sources:
 *   - rule := alt ( '||' alt )*
 *   - alt  := step ( '&&' step )*        (descendant navigation, first-match)
 *   - step := simpleSelector [ ':' 'eq' '(' n ')' ]
 *   - final step may carry '@attr' (Text/text/html/Html/outerHtml/ownText or an attribute name)
 *   - simpleSelector := [tag] [.class]* [#id] ([attr] | [attr=val] | [attr^=val] | [attr$=val])*  and '*'
 */
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT_TAGS = new Set(['script', 'style']);
const MAX_DEPTH = 512; // guard against stack overflow on pathological nesting

function decodeEntities(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return ''; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return ''; } })
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function parseAttrs(tagText) {
  // tagText is the full "<name ...>" opening tag source
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const inner = tagText.replace(/^<[a-zA-Z][^\s/>]*/, '').replace(/\/?>$/, '');
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(inner)) !== null) {
    const name = m[1].toLowerCase();
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    const value = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    if (!(name in attrs)) attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/** Parse HTML into a lightweight tree. Nodes: {tag, attrs, children[], parent, text} (text only for text nodes). */
function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  let parent = root;

  const pushNode = (node) => { node.parent = parent; parent.children.push(node); };
  // 只扫描标签开头。未闭合的注释和 CDATA 各自至多搜索一次到文末。
  const start = /<!--|<!\[CDATA\[|<\/?[a-zA-Z]/g;
  const missingEnd = new Set();
  const text = (from, to) => {
    if (to > from) pushNode({ tag: '#text', attrs: {}, children: [], parent: null, text: decodeEntities(html.slice(from, to)) });
  };
  let idx = 0, m;
  while ((m = start.exec(html))) {
    if (m[0][1] === '!') {
      const cdata = m[0] === '<![CDATA[';
      const suffix = cdata ? ']]>' : '-->';
      if (missingEnd.has(suffix)) continue;
      const end = html.indexOf(suffix, start.lastIndex);
      if (end < 0) { missingEnd.add(suffix); continue; }
      text(idx, m.index);
      if (cdata && end > start.lastIndex) {
        pushNode({ tag: '#text', attrs: {}, children: [], parent: null, text: html.slice(start.lastIndex, end) });
      }
      idx = start.lastIndex = end + suffix.length;
      continue;
    }
    const end = html.indexOf('>', start.lastIndex);
    if (end < 0) break;
    text(idx, m.index);
    idx = start.lastIndex = end + 1;
    if (m[0][1] === '/') {
      // closing tag: pop until matching (case-insensitive)
      const closeTag = html.slice(m.index + 2, end).trimEnd().toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          parent = stack[stack.length - 1];
          break;
        }
      }
    } else {
      let raw = html.slice(m.index + 1, end);
      const selfClose = raw.endsWith('/');
      if (selfClose) raw = raw.slice(0, -1);
      const spacePos = raw.search(/[\s/>]/);
      const tag = (spacePos === -1 ? raw : raw.slice(0, spacePos)).toLowerCase();
      if (!tag) continue;
      const attrs = parseAttrs('<' + raw + '>');
      const node = { tag, attrs, children: [], parent: null };
      pushNode(node);
      if (!selfClose && !VOID_TAGS.has(tag)) {
        if (RAW_TEXT_TAGS.has(tag)) {
          // consume raw text until the matching close tag
          const closeRe = new RegExp('</' + tag + '\\s*>', 'i');
          const rest = html.slice(idx);
          const closeM = rest.match(closeRe);
          const rawContent = closeM ? rest.slice(0, closeM.index) : rest;
          if (tag === 'script' || tag === 'style') {
            // keep scripts/styles out of text selectors but available via @html
            node.children.push({ tag: '#text', attrs: {}, children: [], parent: node, text: rawContent });
          }
          idx += closeM ? closeM.index + closeM[0].length : rest.length;
          start.lastIndex = idx;
        } else if (stack.length < MAX_DEPTH) {
          stack.push(node);
          parent = node;
        }
        // beyond MAX_DEPTH: element stays attached but not pushed — flattens the tree
      }
    }
  }
  text(idx, html.length);
  return root;
}

function nodeText(node) {
  if (node.tag === '#text') return node.text || '';
  let out = '';
  for (const c of node.children) out += nodeText(c);
  return out;
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function serialize(node) {
  if (node.tag === '#text') return node.text || '';
  const attrs = Object.entries(node.attrs)
    .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`))
    .join('');
  const inner = node.children.map(serialize).join('');
  if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrs}>`;
  return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

function innerHtml(node) {
  return node.children.map(serialize).join('');
}

/** Parse a single "simple selector" (no && / || / @attr). Returns predicate or null if unsupported.
 *  Supports jsoup-style space descendants: 'div .item' = .item with a div ancestor. */
function splitSelectorWords(sel) {
  const parts = [];
  let current = '', quote = '', brackets = 0, parens = 0;
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    if (quote) {
      current += c;
      if (c === quote && sel[i - 1] !== '\\') quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    if (c === '[') brackets++;
    else if (c === ']') brackets = Math.max(0, brackets - 1);
    else if (c === '(') parens++;
    else if (c === ')') parens = Math.max(0, parens - 1);
    if (/\s/.test(c) && brackets === 0 && parens === 0) {
      if (current) { parts.push(current); current = ''; }
    } else current += c;
  }
  if (current) parts.push(current);
  return parts;
}

function extractSimplePseudo(sel) {
  let base = '', rest = '', quote = '', brackets = 0, parens = 0;
  let splitAt = -1;
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    if (quote) {
      if (c === quote && sel[i - 1] !== '\\') quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[') brackets++;
    else if (c === ']') brackets = Math.max(0, brackets - 1);
    else if (c === '(') parens++;
    else if (c === ')') parens = Math.max(0, parens - 1);
    if (c === ':' && brackets === 0 && parens === 0) { splitAt = i; break; }
  }
  if (splitAt < 0) return { base: sel, predicates: [] };
  base = sel.slice(0, splitAt);
  rest = sel.slice(splitAt);
  const predicates = [];
  while (rest) {
    if (!rest.startsWith(':')) return null;
    const m = /^:([a-zA-Z-]+)\(/.exec(rest);
    if (!m) return null;
    const name = m[1].toLowerCase();
    if (name !== 'has' && name !== 'contains' && name !== 'not') return null;
    let depth = 1, quote = '', j = m[0].length, arg = '';
    for (; j < rest.length && depth > 0; j++) {
      const c = rest[j];
      if (quote) {
        arg += c;
        if (c === quote && rest[j - 1] !== '\\') quote = '';
        continue;
      }
      if (c === '"' || c === "'") { quote = c; arg += c; continue; }
      if (c === '(') { depth++; arg += c; continue; }
      if (c === ')') {
        depth--;
        if (depth === 0) { j++; break; }
        arg += c; continue;
      }
      arg += c;
    }
    if (depth !== 0) return null;
    rest = rest.slice(j);
    if (name === 'contains') {
      let text = arg.trim();
      if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text[text.length - 1] === text[0]) {
        text = text.slice(1, -1).replace(/\\(["'])/g, '$1');
      }
      const needle = text.toLowerCase();
      predicates.push((node) => nodeText(node).toLowerCase().includes(needle));
    } else if (name === 'not') {
      const inner = compileSimple(arg.trim());
      if (!inner) return null;
      predicates.push((node) => !inner(node));
    } else {
      const inner = compileSimple(arg.trim());
      if (!inner) return null;
      predicates.push((node) => {
        for (const child of walk(node)) if (inner(child)) return true;
        return false;
      });
    }
  }
  return { base, predicates };
}

function compileSimple(sel) {
  sel = sel.trim();
  if (!sel || sel === '*') return () => true;
  const pseudo = extractSimplePseudo(sel);
  if (!pseudo) return null;
  sel = pseudo.base;
  if (!sel && pseudo.predicates.length) return (node) => pseudo.predicates.every((pred) => pred(node));
  const parts = splitSelectorWords(sel);
  if (parts.length > 1) {
    // descendant chain: last compound matches the node, others must match ancestors (nearest-first)
    const preds = parts.map((p) => compileSimple(p));
    if (preds.some((p) => p === null)) return null;
    return (node) => {
      if (!pseudo.predicates.every((pred) => pred(node))) return false;
      if (!preds[preds.length - 1](node)) return false;
      let pi = preds.length - 2;
      let anc = node.parent;
      while (pi >= 0 && anc) {
        if (preds[pi](anc)) pi--;
        anc = anc.parent;
      }
      return pi < 0;
    };
  }
  // id 段必须在 class 段之前：css 语法是 tag#id.class（旧正则把 class
  // 放前面，div#main.item / #main.item 全部解析失败并静默返回空结果）
  let m = sel.match(/^([a-zA-Z][\w-]*)?(#[\w-]+)?((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/);
  if (!m) return null;
  const tag = m[1] ? m[1].toLowerCase() : null;
  const id = m[2] ? m[2].slice(1) : null;
  const classes = m[3] ? m[3].split('.').filter(Boolean) : [];
  const attrConds = [];
  if (m[4]) {
    const are = /\[([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:([\^\$]?=)("([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
    let am;
    while ((am = are.exec(m[4])) !== null) {
      attrConds.push({ name: am[1].toLowerCase(), op: am[2] || null, value: am[4] !== undefined ? am[4] : (am[5] !== undefined ? am[5] : am[6]) });
    }
  }
  if (!tag && !classes.length && !id && !attrConds.length) return null;
  return (node) => {
    if (!pseudo.predicates.every((pred) => pred(node))) return false;
    if (node.tag === '#text' || node.tag === '#root') return false;
    if (tag && node.tag !== tag) return false;
    if (id && node.attrs.id !== id) return false;
    if (classes.length) {
      const cls = String(node.attrs['class'] || '');
      for (const c of classes) {
        if (!(' ' + cls + ' ').includes(' ' + c + ' ')) return false;
      }
    }
    for (const cond of attrConds) {
      const v = node.attrs[cond.name];
      if (v === undefined) return false;
      if (cond.op === '=') {
        if (v !== cond.value) return false;
      } else if (cond.op === '^=') {
        if (!v.startsWith(cond.value)) return false;
      } else if (cond.op === '$=') {
        if (!v.endsWith(cond.value)) return false;
      }
    }
    return true;
  };
}

/** All descendant element nodes (pre-order). */
function* walk(node) {
  for (const c of node.children) {
    if (c.tag !== '#text') {
      yield c;
      yield* walk(c);
    }
  }
}

function parseStep(step) {
  let eq = null;
  let gt = null;
  let lt = null;
  let rangeMatch;
  while ((rangeMatch = step.match(/:(eq|gt|lt)\((-?\d+)\)$/))) {
    const value = parseInt(rangeMatch[2], 10);
    if (rangeMatch[1] === 'eq') eq = value;
    else if (rangeMatch[1] === 'gt') gt = value;
    else if (rangeMatch[1] === 'lt') lt = value;
    step = step.slice(0, rangeMatch.index).trim();
  }
  const at = step.lastIndexOf('@');
  let attr = null;
  if (at > 0) {
    const tail = step.slice(at + 1).trim();
    if (tail) {
      attr = tail;
      step = step.slice(0, at).trim();
    }
  }
  const pred = compileSimple(step);
  return { pred, eq, gt, lt, attr };
}

function applyStepRange(nodes, step) {
  if (step.eq != null) {
    const index = step.eq < 0 ? nodes.length + step.eq : step.eq;
    return index >= 0 && index < nodes.length ? [nodes[index]] : [];
  }
  if (step.gt != null || step.lt != null) {
    const start = step.gt != null ? Math.max(0, step.gt + 1) : 0;
    const end = step.lt != null ? Math.max(0, step.lt) : nodes.length;
    return nodes.slice(start, end);
  }
  return nodes;
}

const ATTR_KEYWORDS = /^(Text|text|Html|html|innerHtml|outerHtml|outer|ownText)$/;

function runAlt(root, alt) {
  // Returns {nodes, attr} — nodes are matched element nodes for the final selector step.
  // drpy semantics: the last '&&' segment may be an attribute name rather than a
  // selector ('a&&href', 'img&&data-src') when it matches no elements.
  const steps = alt.split('&&').map((s) => s.trim()).filter(Boolean);
  if (!steps.length) return null;
  let nodes = [root];
  let attr = null;

  for (let i = 0; i < steps.length; i++) {
    const isLast = i === steps.length - 1;
    // drpy treats the first `body`/`html` step as the current fragment root.
    if (i === 0 && /^(?:body|html)$/i.test(steps[i])) continue;
    const step = parseStep(steps[i]);
    const { pred, attr: stepAttr } = step;
    if (stepAttr) attr = stepAttr;

    if (isLast && i > 0 && !stepAttr && ATTR_KEYWORDS.test(steps[i])) {
      return { nodes, attr: steps[i] };
    }
    if (!pred) {
      if (isLast && i > 0 && !stepAttr) {
        // not a parseable selector: treat as attribute name against previous nodes
        return { nodes, attr: steps[i] };
      }
      return null;
    }

    const next = [];
    for (const base of nodes) {
      for (const d of walk(base)) {
        if (pred(d)) {
          next.push(d);
          if (step.eq == null && step.gt == null && step.lt == null) break; // plain && keeps FIRST match per base
        }
      }
    }
    if (!next.length) {
      if (isLast && i > 0 && !stepAttr && !ATTR_KEYWORDS.test(steps[i])) {
        // selector matched nothing: drpy falls back to attribute extraction
        return { nodes, attr: steps[i] };
      }
      return null;
    }
    const stepNodes = applyStepRange(next, step);
    if (!stepNodes.length) return null;
    nodes = stepNodes;
  }
  return { nodes, attr };
}

function extractValue(node, attr) {
  if (!attr || attr === 'Text' || attr === 'text' || attr === 'ownText') {
    if (attr === 'ownText') {
      let out = '';
      for (const c of node.children) if (c.tag === '#text') out += c.text || '';
      return out.trim();
    }
    return nodeText(node).trim();
  }
  if (attr === 'html' || attr === 'Html' || attr === 'innerHtml') return innerHtml(node).trim();
  if (attr === 'outerHtml' || attr === 'outer') return serialize(node);
  const v = node.attrs[attr.toLowerCase()];
  if (v === undefined) return '';
  return v;
}

/** drpy pdfh: first match; returns '' when nothing matched. */
function pdfh(html, rule) {
  if (typeof html !== 'string' || !rule) return '';
  const root = parseHtml(html);
  for (const alt of String(rule).split('||')) {
    const r = runAlt(root, alt);
    if (r && r.nodes.length) return extractValue(r.nodes[0], r.attr);
  }
  return '';
}

/** drpy pdfa: all matches of the final step (outer html strings). */
function pdfa(html, rule) {
  if (typeof html !== 'string' || !rule) return [];
  const root = parseHtml(html);
  for (const alt of String(rule).split('||')) {
    const steps = alt.split('&&').map((s) => s.trim()).filter(Boolean);
    if (!steps.length) continue;
    const lastEqMatch = steps[steps.length - 1].match(/:eq\((\d+)\)$/);
    // eq() on last step does not make sense for pdfa; strip it
    if (lastEqMatch) steps[steps.length - 1] = steps[steps.length - 1].slice(0, lastEqMatch.index);
    let nodes = [root];
    let ok = true;
    for (let i = 0; i < steps.length; i++) {
      if (i === 0 && /^(?:body|html)$/i.test(steps[i])) continue;
      const step = parseStep(steps[i]);
      const { pred } = step;
      if (!pred) { ok = false; break; }
      const next = [];
      for (const base of nodes) {
        for (const d of walk(base)) {
          if (pred(d)) next.push(d);
        }
      }
      const ranged = applyStepRange(next, step);
      if (!ranged.length) { ok = false; break; }
      nodes = ranged;
    }
    if (ok && nodes.length) {
      // exclude the root itself from results
      return nodes.filter((n) => n !== root).map((n) => serialize(n));
    }
  }
  return [];
}

/** drpy pd: pdfh + resolve relative URL against the current page url. */
function pd(html, rule, baseUrl) {
  const v = pdfh(html, rule);
  if (!v) return '';
  if (/^https?:\/\//i.test(v) || /^(data|blob|mailto|javascript):/i.test(v)) return v;
  if (!baseUrl) return v;
  try {
    return new URL(v, baseUrl).href;
  } catch (e) {
    return v;
  }
}

module.exports = { parseHtml, pdfh, pdfa, pd, nodeText, innerHtml, serialize };
