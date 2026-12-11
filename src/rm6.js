/*
 * RM6 — a local-first learning memory engine for AI agents.
 *
 * Memories get stronger when they are recalled and marked useful, decay
 * when they sit unused, are superseded (not deleted) when a fact changes,
 * and recall packs the best matches into a token budget.
 *
 * Zero dependencies. Runs in Node.js (>=18) and in the browser.
 * MIT License — see LICENSE.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.RM6 = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '1.0.0';
  var TYPES = ['fact', 'preference', 'procedure', 'episode'];
  var STATUSES = ['active', 'superseded', 'archived', 'quarantined'];

  // How fast an unused memory fades, per type (days to half recency weight).
  var HALF_LIFE_DAYS = {
    episode: 7,
    procedure: 90,
    fact: 180,
    preference: 365
  };

  var STOPWORDS = {};
  ('a an the and or but if then else of at by for with about into through ' +
   'after over between out against during without before under around among ' +
   'is are was were be been being have has had do does did will would shall ' +
   'should can could may might must i you he she it we they me him her us ' +
   'them my your his its our their this that these those am as to in on ' +
   'not no yes so too very just')
    .split(' ')
    .forEach(function (w) { STOPWORDS[w] = true; });

  // ---------------------------------------------------------------- utils

  function clamp01(n) {
    n = Number(n);
    if (!isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  function nowMs(now) {
    if (now === undefined || now === null) return Date.now();
    if (now instanceof Date) return now.getTime();
    if (typeof now === 'string') {
      var t = Date.parse(now);
      return isNaN(t) ? Date.now() : t;
    }
    return Number(now);
  }

  function iso(ms) { return new Date(ms).toISOString(); }

  /** Split text into lowercase content tokens (stopwords removed). */
  function tokenize(text) {
    if (!text) return [];
    var parts = String(text).toLowerCase().split(/[^a-z0-9]+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var w = parts[i];
      if (w.length <= 1 || STOPWORDS[w]) continue;
      // Light plural stemming so "answers" matches "answer", "uses" -> "use".
      if (w.length > 3 && w.charAt(w.length - 1) === 's' &&
          w.slice(-2) !== 'ss') {
        w = w.slice(0, -1);
      }
      out.push(w);
    }
    return out;
  }

  /** Rough token estimate (~4 characters per token). Approximate by design. */
  function estimateTokens(text) {
    if (!text) return 0;
    return Math.ceil(String(text).length / 4);
  }

  function jaccard(aTokens, bTokens) {
    var a = {}, b = {}, i, inter = 0, union = 0;
    for (i = 0; i < aTokens.length; i++) a[aTokens[i]] = true;
    for (i = 0; i < bTokens.length; i++) b[bTokens[i]] = true;
    var seen = {};
    for (var k in a) { seen[k] = true; union++; if (b[k]) inter++; }
    for (var k2 in b) { if (!seen[k2]) union++; }
    if (union === 0) return 0;
    return inter / union;
  }

  // ------------------------------------------------------------- redaction

  var SECRET_PATTERNS = [
    /\bsk-[A-Za-z0-9_-]{8,}\b/g,                       // OpenAI-style keys
    /\bghp_[A-Za-z0-9]{8,}\b/g,                        // GitHub tokens
    /\bgho_[A-Za-z0-9]{8,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,                           // AWS access key ids
    /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,                // Slack tokens
    /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,             // bearer tokens
    /\b(password|passwd|pwd|api[_-]?key|secret|token)\s*[:=]\s*\S+/gi
  ];

  function containsSecret(text) {
    for (var i = 0; i < SECRET_PATTERNS.length; i++) {
      SECRET_PATTERNS[i].lastIndex = 0;
      if (SECRET_PATTERNS[i].test(text)) return true;
    }
    return false;
  }

  /** Replace anything that looks like a credential with [redacted]. */
  function redact(text) {
    var out = String(text);
    var found = false;
    for (var i = 0; i < SECRET_PATTERNS.length; i++) {
      SECRET_PATTERNS[i].lastIndex = 0;
      out = out.replace(SECRET_PATTERNS[i], function (match, label) {
        found = true;
        // Keep the label ("password=[redacted]") when there is one.
        return label ? label + '=[redacted]' : '[redacted]';
      });
    }
    return { text: out, redacted: found };
  }

  // ----------------------------------------------------------------- store

  function createStore() {
    return {
      version: 1,
      createdAt: iso(Date.now()),
      seq: 0,
      memories: []
    };
  }

  function hash36(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) {
      h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    }
    return h.toString(36);
  }

  function nextId(store, text, ms) {
    store.seq = (store.seq || 0) + 1;
    return 'm_' + hash36(text + '|' + ms + '|' + store.seq) +
      store.seq.toString(36);
  }

  function findById(store, id) {
    for (var i = 0; i < store.memories.length; i++) {
      if (store.memories[i].id === id) return store.memories[i];
    }
    return null;
  }

  function normalizeType(type) {
    return TYPES.indexOf(type) !== -1 ? type : 'fact';
  }

  function normalizeTags(tags) {
    if (!tags) return [];
    var list = Array.isArray(tags) ? tags : String(tags).split(',');
    var out = [], seen = {};
    list.forEach(function (t) {
      var tag = String(t).trim().toLowerCase();
      if (tag && !seen[tag]) { seen[tag] = true; out.push(tag); }
    });
    return out;
  }

  // -------------------------------------------------------------- remember

  /**
   * Add a memory. Near-duplicates (token Jaccard >= 0.85, same type) are
   * merged into the existing memory, boosting it instead of duplicating.
   * If opts.subject matches an active memory holding different text, the
   * old memory is superseded (kept as history) and linked both ways.
   * Secrets are redacted before storage.
   *
   * Returns { memory, merged, redacted }.
   */
  function remember(store, text, opts) {
    opts = opts || {};
    if (text === undefined || text === null || !String(text).trim()) {
      throw new Error('remember: text must be a non-empty string');
    }
    var ms = nowMs(opts.now);
    var clean = redact(String(text).trim());
    var type = normalizeType(opts.type);
    var tags = normalizeTags(opts.tags);
    var tokens = tokenize(clean.text);

    // 1) Near-duplicate merge.
    for (var i = 0; i < store.memories.length; i++) {
      var existing = store.memories[i];
      if (existing.status !== 'active' || existing.type !== type) continue;
      if (jaccard(tokens, tokenize(existing.text)) >= 0.85) {
        existing.importance = clamp01(existing.importance + 0.05);
        existing.confidence = clamp01(existing.confidence + 0.05);
        existing.updatedAt = iso(ms);
        tags.forEach(function (t) {
          if (existing.tags.indexOf(t) === -1) existing.tags.push(t);
        });
        if (clean.redacted) existing.redacted = true;
        return { memory: existing, merged: true, redacted: clean.redacted };
      }
    }

    var memory = {
      id: nextId(store, clean.text, ms),
      text: clean.text,
      type: type,
      tags: tags,
      subject: opts.subject ? String(opts.subject) : null,
      importance: opts.importance === undefined ? 0.6 : clamp01(opts.importance),
      confidence: opts.confidence === undefined ? 0.8 : clamp01(opts.confidence),
      source: opts.source ? String(opts.source) : 'manual',
      createdAt: iso(ms),
      updatedAt: iso(ms),
      lastRecalledAt: null,
      recallCount: 0,
      usefulCount: 0,
      wrongCount: 0,
      status: 'active',
      supersedes: null,
      supersededBy: null,
      redacted: clean.redacted
    };

    // 2) Subject supersede: the fact changed, keep the old one as history.
    if (memory.subject) {
      for (var j = 0; j < store.memories.length; j++) {
        var old = store.memories[j];
        if (old.status === 'active' && old.subject === memory.subject &&
            old.text !== memory.text) {
          old.status = 'superseded';
          old.supersededBy = memory.id;
          old.updatedAt = iso(ms);
          memory.supersedes = old.id;
        }
      }
    }

    store.memories.push(memory);
    return { memory: memory, merged: false, redacted: clean.redacted };
  }

  // -------------------------------------------------------------- strength

  /**
   * Strength in [0,1]: importance + confidence, faded by an age decay with
   * a per-type half-life, reinforced by recalls and "useful" feedback,
   * penalised by "wrong" feedback. Deterministic for a given `now`.
   */
  function strength(memory, now) {
    var ms = nowMs(now);
    var base = 0.55 * clamp01(memory.importance) +
               0.45 * clamp01(memory.confidence);
    var reference = memory.lastRecalledAt
      ? Date.parse(memory.lastRecalledAt)
      : Date.parse(memory.createdAt);
    var ageDays = Math.max(0, (ms - reference) / 86400000);
    var halfLife = HALF_LIFE_DAYS[memory.type] || HALF_LIFE_DAYS.fact;
    var decay = Math.pow(0.5, ageDays / halfLife);
    var reinforcement = Math.min(
      0.25,
      0.03 * (memory.recallCount || 0) + 0.06 * (memory.usefulCount || 0)
    );
    var penalty = 0.15 * (memory.wrongCount || 0);
    return clamp01(base * (0.35 + 0.65 * decay) + reinforcement - penalty);
  }

  // ---------------------------------------------------------------- recall

  /**
   * Recall active memories matching `query`, ranked by BM25-style lexical
   * relevance plus strength and importance, packed into a token budget.
   * Items that do not fit the remaining budget are skipped (smaller later
   * items may still fit). Returned memories get recallCount/lastRecalledAt
   * updated — being recalled is what keeps a memory alive.
   *
   * opts: { limit=8, budgetTokens=512, type, tags, now }
   * Returns { results: [{memory, score}], pack, tokensUsed }.
   */
  function recall(store, query, opts) {
    opts = opts || {};
    var ms = nowMs(opts.now);
    var limit = opts.limit === undefined ? 8 : Math.max(0, opts.limit);
    var budget = opts.budgetTokens === undefined
      ? 512 : Math.max(0, opts.budgetTokens);
    var wantTags = normalizeTags(opts.tags);
    var qTokens = tokenize(query || '');

    var candidates = store.memories.filter(function (m) {
      if (m.status !== 'active') return false;
      if (opts.type && m.type !== opts.type) return false;
      for (var i = 0; i < wantTags.length; i++) {
        if (m.tags.indexOf(wantTags[i]) === -1) return false;
      }
      return true;
    });

    // BM25 over the active corpus.
    var docs = candidates.map(function (m) { return tokenize(m.text); });
    var avgLen = docs.length
      ? docs.reduce(function (s, d) { return s + d.length; }, 0) / docs.length
      : 0;
    var docFreq = {};
    docs.forEach(function (d) {
      var seen = {};
      d.forEach(function (w) {
        if (!seen[w]) { seen[w] = true; docFreq[w] = (docFreq[w] || 0) + 1; }
      });
    });

    var k1 = 1.4, b = 0.75, N = candidates.length;
    var scored = candidates.map(function (m, idx) {
      var doc = docs[idx];
      var tf = {};
      doc.forEach(function (w) { tf[w] = (tf[w] || 0) + 1; });
      var bm25 = 0;
      qTokens.forEach(function (w) {
        if (!tf[w]) return;
        var df = docFreq[w] || 0;
        var idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        var denom = tf[w] + k1 * (1 - b + b * (avgLen ? doc.length / avgLen : 1));
        bm25 += idf * (tf[w] * (k1 + 1)) / denom;
      });
      var s = strength(m, ms);
      var score = bm25 + 0.8 * s + 0.4 * clamp01(m.importance);
      // With a real query, require at least some lexical overlap.
      var relevant = qTokens.length === 0 || bm25 > 0;
      return { memory: m, score: score, relevant: relevant };
    }).filter(function (r) { return r.relevant; });

    scored.sort(function (a, b2) { return b2.score - a.score; });

    var results = [];
    var lines = [];
    var tokensUsed = 0;
    for (var i = 0; i < scored.length && results.length < limit; i++) {
      var line = '- [' + scored[i].memory.type + '] ' + scored[i].memory.text;
      var cost = estimateTokens(line);
      if (tokensUsed + cost > budget) continue; // skip, try smaller items
      tokensUsed += cost;
      lines.push(line);
      results.push({ memory: scored[i].memory, score: scored[i].score });
    }

    results.forEach(function (r) {
      r.memory.recallCount = (r.memory.recallCount || 0) + 1;
      r.memory.lastRecalledAt = iso(ms);
    });

    var pack = results.length
      ? '## Recalled memories\n' + lines.join('\n')
      : '## Recalled memories\n(none)';
    return { results: results, pack: pack, tokensUsed: tokensUsed };
  }

  // ----------------------------------------------------------------- learn

  // Pattern-based extraction. Only what a pattern actually matches is
  // stored — nothing is inferred beyond the sentence itself.
  var LEARN_PATTERNS = [
    {
      re: /^(?:please\s+)?remember(?:\s+that)?[:\s]+(.+)$/i,
      type: 'fact', confidence: 0.9, importance: 0.8,
      text: function (m) { return capitalize(m[1]); }
    },
    {
      re: /\bmy name is\s+([A-Za-z][A-Za-z .'-]{0,60})$/i,
      type: 'fact', confidence: 0.95, importance: 0.9, subject: 'user.name',
      text: function (m) { return "User's name is " + m[1].trim(); }
    },
    {
      re: /\bi (?:really\s+)?(?:prefer|like|love)\s+(.+)$/i,
      type: 'preference', confidence: 0.85, importance: 0.7,
      text: function (m) { return 'User prefers ' + m[1].trim(); }
    },
    {
      re: /\bi (?:always\s+)?use\s+(.+)$/i,
      type: 'preference', confidence: 0.8, importance: 0.65,
      text: function (m) { return 'User uses ' + m[1].trim(); }
    },
    {
      re: /\bthe project (?:uses|is built with|runs on)\s+(.+)$/i,
      type: 'fact', confidence: 0.85, importance: 0.75,
      subject: 'project.stack',
      text: function (m) { return 'The project uses ' + m[1].trim(); }
    },
    {
      re: /\bwe decided(?:\s+to)?\s+(.+)$/i,
      type: 'fact', confidence: 0.85, importance: 0.8,
      text: function (m) { return 'Decision: ' + m[1].trim(); }
    },
    {
      re: /^(?:always|never)\s+(.+)$/i,
      type: 'procedure', confidence: 0.8, importance: 0.75,
      text: function (m, whole) { return capitalize(whole); }
    }
  ];

  function capitalize(s) {
    s = String(s).trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }

  /**
   * Extract candidate memories from transcript text, line by line.
   * Questions and lines containing secrets are skipped entirely.
   * Returns the list of newly added memories.
   */
  function learn(store, transcriptText, opts) {
    opts = opts || {};
    var added = [];
    var lines = String(transcriptText || '').split(/\r?\n/);
    lines.forEach(function (raw) {
      var line = raw.replace(/^\s*(?:[-*>•]|\d+[.)])\s*/, '').trim();
      if (!line || line.length < 4) return;
      if (line.slice(-1) === '?') return;          // questions teach nothing
      if (containsSecret(line)) return;            // never learn credentials
      var sentence = line.replace(/[.!]+$/, '').trim();
      for (var i = 0; i < LEARN_PATTERNS.length; i++) {
        var p = LEARN_PATTERNS[i];
        var m = sentence.match(p.re);
        if (!m) continue;
        var text = p.text(m, sentence);
        if (!text || text.length < 4) break;
        var result = remember(store, text, {
          type: p.type,
          confidence: p.confidence,
          importance: p.importance,
          subject: p.subject || null,
          tags: ['learned'],
          source: opts.source || 'learn',
          now: opts.now
        });
        if (!result.merged) added.push(result.memory);
        break; // one memory per line
      }
    });
    return added;
  }

  // -------------------------------------------------------------- feedback

  /**
   * Mark a memory 'useful' (boost confidence/importance) or 'wrong'
   * (lower confidence; quarantined after 2 wrongs or confidence < 0.2,
   * so it stops being recalled but stays inspectable).
   */
  function feedback(store, id, verdict, opts) {
    opts = opts || {};
    var memory = findById(store, id);
    if (!memory) throw new Error('feedback: no memory with id ' + id);
    if (verdict !== 'useful' && verdict !== 'wrong') {
      throw new Error("feedback: verdict must be 'useful' or 'wrong'");
    }
    if (verdict === 'useful') {
      memory.usefulCount = (memory.usefulCount || 0) + 1;
      memory.confidence = clamp01(memory.confidence + 0.07);
      memory.importance = clamp01(memory.importance + 0.03);
    } else {
      memory.wrongCount = (memory.wrongCount || 0) + 1;
      memory.confidence = clamp01(memory.confidence - 0.25);
      if (memory.wrongCount >= 2 || memory.confidence < 0.2) {
        memory.status = 'quarantined';
      }
    }
    memory.updatedAt = iso(nowMs(opts.now));
    return memory;
  }

  // ----------------------------------------------------------- consolidate

  /**
   * Housekeeping: merge near-duplicate active memories (keeping the
   * stronger one) and archive active memories that have decayed below
   * `pruneBelow` strength without ever being recalled.
   * Returns { merged, archived, active }.
   */
  function consolidate(store, opts) {
    opts = opts || {};
    var ms = nowMs(opts.now);
    var pruneBelow = opts.pruneBelow === undefined ? 0.15 : opts.pruneBelow;
    var merged = 0, archived = 0;

    var actives = store.memories.filter(function (m) {
      return m.status === 'active';
    });
    for (var i = 0; i < actives.length; i++) {
      var a = actives[i];
      if (a.status !== 'active') continue;
      for (var j = i + 1; j < actives.length; j++) {
        var bMem = actives[j];
        if (bMem.status !== 'active' || bMem.type !== a.type) continue;
        if (jaccard(tokenize(a.text), tokenize(bMem.text)) < 0.85) continue;
        var keeper = strength(a, ms) >= strength(bMem, ms) ? a : bMem;
        var loser = keeper === a ? bMem : a;
        keeper.importance = clamp01(Math.max(keeper.importance, loser.importance) + 0.03);
        keeper.confidence = clamp01(Math.max(keeper.confidence, loser.confidence));
        keeper.recallCount = (keeper.recallCount || 0) + (loser.recallCount || 0);
        loser.tags.forEach(function (t) {
          if (keeper.tags.indexOf(t) === -1) keeper.tags.push(t);
        });
        keeper.updatedAt = iso(ms);
        loser.status = 'archived';
        loser.supersededBy = keeper.id;
        loser.updatedAt = iso(ms);
        merged++;
        if (loser === a) break;
      }
    }

    store.memories.forEach(function (m) {
      if (m.status !== 'active') return;
      if ((m.recallCount || 0) === 0 && strength(m, ms) < pruneBelow) {
        m.status = 'archived';
        m.updatedAt = iso(ms);
        archived++;
      }
    });

    var active = store.memories.filter(function (m) {
      return m.status === 'active';
    }).length;
    return { merged: merged, archived: archived, active: active };
  }

  // ------------------------------------------------------------ misc CRUD

  function forget(store, id) {
    for (var i = 0; i < store.memories.length; i++) {
      if (store.memories[i].id === id) {
        store.memories.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  /** List memories, optionally filtered by type/status/tag/subject/query. */
  function list(store, filters) {
    filters = filters || {};
    var q = filters.query ? tokenize(filters.query) : null;
    return store.memories.filter(function (m) {
      if (filters.type && m.type !== filters.type) return false;
      if (filters.status && m.status !== filters.status) return false;
      if (filters.subject && m.subject !== filters.subject) return false;
      if (filters.tag && m.tags.indexOf(String(filters.tag).toLowerCase()) === -1) {
        return false;
      }
      if (q && q.length) {
        var doc = tokenize(m.text);
        var hit = q.some(function (w) { return doc.indexOf(w) !== -1; });
        if (!hit) return false;
      }
      return true;
    });
  }

  function stats(store, opts) {
    opts = opts || {};
    var ms = nowMs(opts.now);
    var byType = {}, byStatus = {}, tagCounts = {};
    TYPES.forEach(function (t) { byType[t] = 0; });
    STATUSES.forEach(function (s) { byStatus[s] = 0; });
    var strengthSum = 0, activeCount = 0;
    store.memories.forEach(function (m) {
      if (byType[m.type] !== undefined) byType[m.type]++;
      if (byStatus[m.status] !== undefined) byStatus[m.status]++;
      m.tags.forEach(function (t) { tagCounts[t] = (tagCounts[t] || 0) + 1; });
      if (m.status === 'active') {
        strengthSum += strength(m, ms);
        activeCount++;
      }
    });
    var topTags = Object.keys(tagCounts)
      .map(function (t) { return { tag: t, count: tagCounts[t] }; })
      .sort(function (a, b) { return b.count - a.count || (a.tag < b.tag ? -1 : 1); })
      .slice(0, 10);
    return {
      total: store.memories.length,
      active: activeCount,
      byType: byType,
      byStatus: byStatus,
      avgStrength: activeCount ? strengthSum / activeCount : 0,
      topTags: topTags
    };
  }

  // --------------------------------------------------------- import/export

  function exportJSON(store) {
    return JSON.stringify(store, null, 2);
  }

  function importJSON(json) {
    var data;
    try {
      data = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) {
      throw new Error('importJSON: invalid JSON (' + e.message + ')');
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.memories)) {
      throw new Error('importJSON: expected an object with a memories array');
    }
    var store = createStore();
    store.createdAt = data.createdAt || store.createdAt;
    store.seq = Number(data.seq) || 0;
    data.memories.forEach(function (m, idx) {
      if (!m || typeof m.text !== 'string' || !m.text.trim()) {
        throw new Error('importJSON: memory at index ' + idx + ' has no text');
      }
      if (TYPES.indexOf(m.type) === -1) {
        throw new Error('importJSON: memory at index ' + idx +
          ' has unknown type "' + m.type + '"');
      }
      store.memories.push({
        id: m.id ? String(m.id) : nextId(store, m.text, Date.now()),
        text: m.text,
        type: m.type,
        tags: normalizeTags(m.tags),
        subject: m.subject ? String(m.subject) : null,
        importance: m.importance === undefined ? 0.6 : clamp01(m.importance),
        confidence: m.confidence === undefined ? 0.8 : clamp01(m.confidence),
        source: m.source ? String(m.source) : 'import',
        createdAt: m.createdAt || iso(Date.now()),
        updatedAt: m.updatedAt || m.createdAt || iso(Date.now()),
        lastRecalledAt: m.lastRecalledAt || null,
        recallCount: Number(m.recallCount) || 0,
        usefulCount: Number(m.usefulCount) || 0,
        wrongCount: Number(m.wrongCount) || 0,
        status: STATUSES.indexOf(m.status) !== -1 ? m.status : 'active',
        supersedes: m.supersedes || null,
        supersededBy: m.supersededBy || null,
        redacted: !!m.redacted
      });
    });
    return store;
  }

  function exportMarkdown(store, opts) {
    opts = opts || {};
    var ms = nowMs(opts.now);
    var out = ['# RM6 memories', ''];
    TYPES.forEach(function (type) {
      var group = store.memories.filter(function (m) { return m.type === type; });
      out.push('## ' + type + ' (' + group.length + ')', '');
      if (!group.length) {
        out.push('_none_', '');
        return;
      }
      group
        .slice()
        .sort(function (a, b) { return strength(b, ms) - strength(a, ms); })
        .forEach(function (m) {
          var pct = Math.round(strength(m, ms) * 100);
          var line = '- ' + m.text + ' _(strength ' + pct + '%';
          if (m.status !== 'active') line += ', ' + m.status;
          if (m.tags.length) line += ', tags: ' + m.tags.join(', ');
          line += ')_';
          out.push(line);
        });
      out.push('');
    });
    return out.join('\n');
  }

  return {
    VERSION: VERSION,
    TYPES: TYPES,
    STATUSES: STATUSES,
    HALF_LIFE_DAYS: HALF_LIFE_DAYS,
    createStore: createStore,
    remember: remember,
    strength: strength,
    recall: recall,
    learn: learn,
    feedback: feedback,
    consolidate: consolidate,
    forget: forget,
    list: list,
    search: list,
    stats: stats,
    exportJSON: exportJSON,
    importJSON: importJSON,
    exportMarkdown: exportMarkdown,
    estimateTokens: estimateTokens,
    tokenize: tokenize,
    redact: redact,
    containsSecret: containsSecret,
    findById: findById
  };
});
