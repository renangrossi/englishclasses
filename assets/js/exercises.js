/*!
 * Renan the Teacher — Interactive Exercise Engine
 * ------------------------------------------------------------------
 * A small, dependency-free, data-driven engine for classroom-style
 * exercises. New exercises are added by editing a JSON block, not by
 * writing JavaScript — see any lesson page's
 * <script type="application/json" class="exercise-data"> block for
 * a live example of the format.
 *
 * Supported "type" values:
 *   multiple-choice, true-false, fill-blank, matching, ordering,
 *   correction, typing, reading-comprehension, vocabulary, writing
 *   ("writing" is self-check only, handled separately -- see the
 *   dedicated `data.type === "writing"` branches below rather than
 *   the `renderers` table used by every other type.)
 *
 * Contract
 * --------
 * Each `.exercise-block` element carries a child
 * <script type="application/json" class="exercise-data"> with a
 * single exercise definition (see SCHEMA below). On DOMContentLoaded
 * the engine finds every such pair, renders the questions, and wires
 * up Submit / Retry-incorrect behaviour. Nothing here talks to a
 * server — everything is graded in the browser, which is what keeps
 * this deployable as a static GitHub Pages site.
 *
 * SCHEMA (informal):
 * {
 *   "id": "unique-id",
 *   "type": "multiple-choice" | "true-false" | "fill-blank" | "matching"
 *         | "ordering" | "correction" | "typing" | "reading-comprehension"
 *         | "vocabulary",
 *   "title": "Exercise title",
 *   "instructions": "One line of instructions shown under the title.",
 *   "passage": "Optional HTML passage, used by reading-comprehension.",
 *   "items": [ ...type-specific items, see renderers below... ]
 * }
 *
 * Every item's "explanation" is shown after grading regardless of whether
 * the answer was correct — write it as a short rule/reason a student can
 * learn from, not just "Correct answer." (Like the correct answer itself,
 * it's withheld when the item was left unfilled — see setFeedback below.)
 *
 * fill-blank items render a <select> dropdown per blank when "options" is
 * given (see renderFillBlank below for the exact shape), and fall back to
 * a free-text <input> for any blank without options.
 *
 * ordering items grade against "words"; an optional "accept" list holds
 * other orders of the same chips that are equally correct, so a movable
 * adverb ("I see him often" / "I often see him") is not marked wrong.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------- *
   * Utilities
   * ------------------------------------------------------------- */
  // Typographic variants of the same character. Phone keyboards type
  // curly quotes and apostrophes by default ("don’t"), which a plain
  // string comparison treats as a different answer from "don't".
  function unifyTypography(s) {
    return String(s == null ? "" : s)
      .replace(/[‘’‛ʼ`´]/g, "'")
      .replace(/[“”„«»]/g, '"')
      .replace(/[‐-―−]/g, "-")
      .replace(/…/g, "...")
      .replace(/[  -  ]/g, " ")
      .replace(/[​-‍﻿]/g, "");
  }

  // Strict comparison key: case, spacing, typography and the final
  // full stop are ignored; nothing else is.
  function norm(s) {
    return unifyTypography(s)
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/[.!?]+$/g, "");
  }

  /* ------------------------------------------------------------- *
   * Tolerant grading for typed answers
   *
   * A typed answer is right when it is the same sentence as an
   * accepted one, not only when it is the same string. Three kinds of
   * difference are forgiven, in this order:
   *
   *   1. punctuation and spelling -- quotation marks, commas, hyphens,
 *      and British spellings of American words ("travelled")
   *   2. contractions -- "do not" for "don't", "I am" for "I'm"
   *   3. an optional "that" -- "the person (that) I know",
   *      "she said (that) she was tired"
   *
   * The one thing leniency must never do is accept the sentence the
   * exercise asked the student to change. An item that teaches the
   * contraction itself ("Write the short form: do not") or a comma
   * rule would be answered by its own prompt if those differences
   * were ignored, so each item is graded at the most forgiving level
   * that still rejects its own prompt -- see toleranceFor().
   * ------------------------------------------------------------- */
  var NEGATIVE_CONTRACTIONS = {
    "don't": "do not", "doesn't": "does not", "didn't": "did not",
    "isn't": "is not", "aren't": "are not", "wasn't": "was not", "weren't": "were not",
    "haven't": "have not", "hasn't": "has not", "hadn't": "had not",
    "won't": "will not", "wouldn't": "would not", "can't": "can not", "cannot": "can not",
    "couldn't": "could not", "shouldn't": "should not", "mustn't": "must not",
    "needn't": "need not", "mightn't": "might not", "shan't": "shall not",
    "let's": "let us"
  };
  var SIMPLE_SUFFIXES = { "'m": " am", "'re": " are", "'ve": " have", "'ll": " will" };
  // Past participles that do not end in -ed/-en, for telling "he's
  // gone" (has) from "he's happy" (is) and "I'd seen" (had) from
  // "I'd see" (would).
  var IRREGULAR_PARTICIPLES = (
    "been begun bought brought built caught done drunk felt found fought flown " +
    "gone got had heard held kept known laid led left lent lost made meant met " +
    "paid said seen sent shown slept sold spent stood sung sunk sat swum taught " +
    "thought told understood won worn"
  ).split(" ");
  // Participles spelled like the base form: "I'd come" is either.
  var AMBIGUOUS_PARTICIPLES = "become come run put cut hit let read set shut hurt cost quit".split(" ");
  // -ed words that follow "is" far more often than "has": "he's tired"
  // is never "he has tired".
  var ED_ADJECTIVES = (
    "tired bored interested excited married worried scared surprised pleased retired " +
    "confused embarrassed annoyed exhausted relaxed stressed frightened disappointed " +
    "satisfied delighted amazed shocked depressed engaged divorced called named " +
    "supposed allowed located used closed crowded talented experienced"
  ).split(" ");
  var SKIPPABLE_ADVERBS = "not never just already always ever also only still really probably".split(" ");

  function nextSignificantWord(tokens, i) {
    for (var j = i + 1; j < tokens.length; j++) {
      if (SKIPPABLE_ADVERBS.indexOf(tokens[j]) === -1) return tokens[j];
    }
    return "";
  }
  function looksLikeParticiple(w) {
    return /(ed|en|wn)$/.test(w) || IRREGULAR_PARTICIPLES.indexOf(w) !== -1;
  }

  // Every reading of one token once its contraction is written out.
  // "'s" and "'d" each stand for two different words, and the token
  // may also be a possessive, so they return several readings; which
  // ones depends on the word that follows.
  function expansionsOf(token, tokens, i) {
    if (NEGATIVE_CONTRACTIONS.hasOwnProperty(token)) return [NEGATIVE_CONTRACTIONS[token]];
    var m = token.match(/^(.+)('m|'re|'ve|'ll)$/);
    if (m) return [m[1] + SIMPLE_SUFFIXES[m[2]]];
    var next;
    m = token.match(/^(.+)'s$/);
    if (m) {
      next = nextSignificantWord(tokens, i);
      if (/^(been|got|gotten|had)$/.test(next)) return [m[1] + " has"];
      if (looksLikeParticiple(next) && ED_ADJECTIVES.indexOf(next) === -1) {
        return [token, m[1] + " is", m[1] + " has"];
      }
      return [token, m[1] + " is"];
    }
    m = token.match(/^(.+)'d$/);
    if (m) {
      next = nextSignificantWord(tokens, i);
      if (next === "better" || next === "been") return [m[1] + " had"];
      if (AMBIGUOUS_PARTICIPLES.indexOf(next) !== -1) return [m[1] + " had", m[1] + " would"];
      return [m[1] + (looksLikeParticiple(next) ? " had" : " would")];
    }
    return [token];
  }

  // "that" can be left out when it only introduces a clause: before a
  // subject pronoun ("the film that I saw"), or after a reporting word
  // and before the start of a noun phrase ("she said that the bus was
  // late"). It cannot be left out when it is the subject of its clause
  // ("the man that lives here") or a demonstrative ("I like that
  // book"), and neither of those is ever followed by a subject pronoun.
  var SUBJECT_PRONOUNS = "i you he she we they it".split(" ");
  var CLAUSE_STARTERS = SUBJECT_PRONOUNS.concat(
    "the a an my your his her our their this these those there".split(" "));
  var REPORTING_WORDS = (
    "say says said saying think thinks thought know knows knew believe believes believed " +
    "hope hopes hoped feel feels felt suppose supposes supposed guess guessed mean means meant " +
    "wish wishes wished explain explains explained mention mentions mentioned promise promises " +
    "promised realize realizes realized realise realises realised notice notices noticed " +
    "understand understands understood agree agrees agreed admit admits admitted claim claims " +
    "claimed told tell tells me him her us them sure glad sorry afraid happy certain"
  ).split(" ");
  // Words after which "that" is doing some other job: "now that",
  // "so that", "the fact that", "is that you?".
  var THAT_KEPT_AFTER = (
    "is was isn't wasn't be now so such fact idea news except given provided in of for " +
    "with at on about than and but or if like do does did"
  ).split(" ");

  function dropOptionalThat(tokens) {
    return tokens.filter(function (t, i) {
      if (t !== "that" || i === 0 || i === tokens.length - 1) return true;
      var prev = tokens[i - 1], next = tokens[i + 1];
      if (THAT_KEPT_AFTER.indexOf(prev) !== -1) return true;
      if (SUBJECT_PRONOUNS.indexOf(next) !== -1) return false;
      return !(REPORTING_WORDS.indexOf(prev) !== -1 && CLAUSE_STARTERS.indexOf(next) !== -1);
    });
  }

  // British and American spellings of the same word. The site teaches
  // American English, but a student who writes "travelled" or "colour"
  // has not made a mistake. Each rule rewrites the British form to the
  // American one; both sides of a comparison go through it.
  var SPELLING_RULES = [
    [/^(colo|favo|flavo|hono|humo|labo|neighbo|behavio|harbo|rumo|armo|vapo)u(r\w*)$/, "$1$2"],
    [/^(organ|real|recogn|apolog|critic|emphas|memor|minim|maxim|optim|author|special|character|final|general|social|stabil|summar|modern|priorit|categor|symbol|util|civil|normal)is(e|ed|es|ing|ation|ations|er|ers)$/, "$1iz$2"],
    [/^(analy|paraly)s(e|ed|es|ing)$/, "$1z$2"],
    [/^(travel|cancel|model|label|level|signal|fuel|quarrel|marvel|counsel)l(ed|ing|er|ers|ous)$/, "$1$2"],
    [/^(cent|met|lit|fib|theat|kilomet|centimet|millimet)re(s?)$/, "$1er$2"],
    [/^(defen|offen|licen|preten)ce(s?)$/, "$1se$2"],
    [/^practis(e|ed|es|ing)$/, "practic$1"],
    [/^programme(s?)$/, "program$1"],
    [/^grey(s?)$/, "gray$1"],
    [/^tyre(s?)$/, "tire$1"],
    [/^judgement(s?)$/, "judgment$1"],
    [/^ageing$/, "aging"],
    [/^jewellery$/, "jewelry"],
    [/^sceptic(\w*)$/, "skeptic$1"],
    [/^(learn|dream|burn|spell|spoil|smell)t$/, "$1ed"],
    [/^mum(s?)$/, "mom$1"]
  ];
  function americanSpelling(token) {
    for (var i = 0; i < SPELLING_RULES.length; i++) {
      if (SPELLING_RULES[i][0].test(token)) return token.replace(SPELLING_RULES[i][0], SPELLING_RULES[i][1]);
    }
    return token;
  }

  var TOLERANCE_STRICT = 0, TOLERANCE_PUNCTUATION = 1, TOLERANCE_CONTRACTIONS = 2, TOLERANCE_FULL = 3;
  var MAX_READINGS = 16;

  // The comparison keys for one string at one tolerance level. More
  // than one key only when a contraction has more than one reading.
  function answerKeys(s, level) {
    if (level === TOLERANCE_STRICT) return [norm(s)];
    var tokens = unifyTypography(s)
      .toLowerCase()
      .replace(/["()\[\]]/g, " ")
      .replace(/(^|\s)'+|'+(?=\s|$)/g, " ")   // quote marks, not apostrophes
      .replace(/[.,;:!?]+(?=\s|$)/g, " ")
      .replace(/-/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(americanSpelling);
    if (!tokens.length) return [""];
    if (level < TOLERANCE_CONTRACTIONS) return [tokens.join(" ")];

    var readings = [[]];
    tokens.forEach(function (t, i) {
      var options = expansionsOf(t, tokens, i);
      if (readings.length * options.length > MAX_READINGS) options = options.slice(0, 1);
      var grown = [];
      readings.forEach(function (r) {
        options.forEach(function (o) { grown.push(r.concat(o.split(" "))); });
      });
      readings = grown;
    });
    return readings.map(function (r) {
      return (level >= TOLERANCE_FULL ? dropOptionalThat(r) : r).join(" ");
    });
  }

  function asList(accepted) {
    if (accepted === undefined || accepted === null) return [];
    return Array.isArray(accepted) ? accepted : [accepted];
  }

  function matchesAt(value, accepted, level) {
    var mine = answerKeys(value, level);
    return asList(accepted).some(function (a) {
      return answerKeys(a, level).some(function (k) { return mine.indexOf(k) !== -1; });
    });
  }

  // Does `text` (an item's prompt) already contain an accepted answer
  // at this level? Whole-word containment, so "am" is not found in
  // "example".
  function containsAnswerAt(text, accepted, level) {
    var haystacks = answerKeys(text, level).map(function (k) { return " " + k + " "; });
    return asList(accepted).some(function (a) {
      return answerKeys(a, level).some(function (k) {
        return k !== "" && haystacks.some(function (h) { return h.indexOf(" " + k + " ") !== -1; });
      });
    });
  }

  // The most forgiving level at which the item's own prompt is still a
  // wrong answer. A prompt that already contains the answer strictly
  // (a fill-blank whose answer word also appears elsewhere in the
  // sentence) says nothing about leniency and is ignored.
  function toleranceFor(promptText, accepted) {
    if (!promptText || containsAnswerAt(promptText, accepted, TOLERANCE_STRICT)) return TOLERANCE_FULL;
    var level = TOLERANCE_FULL;
    while (level > TOLERANCE_STRICT && containsAnswerAt(promptText, accepted, level)) level--;
    return level;
  }

  // `promptText` is whatever the student was shown and asked to change
  // or complete; omit it for answers with nothing to guard against.
  function matchesAny(value, accepted, promptText) {
    return matchesAt(value, accepted, toleranceFor(promptText, accepted));
  }

  // Some fill-blank items accept an empty blank as a correct answer -- a
  // zero relative pronoun ("the book [that] I read"), an elided verb -- by
  // listing "" among that blank's accepted answers. Leaving such a blank
  // empty is answering it, so it must not count towards the "Not filled
  // in." notice, which otherwise told a student who was entirely right
  // that they hadn't answered, and hid the explanation from them.
  // `undefined` is a malformed item, not a deliberately empty answer.
  function acceptsEmpty(accepted) {
    if (accepted === undefined || accepted === null) return false;
    var list = Array.isArray(accepted) ? accepted : [accepted];
    return list.some(function (a) {
      return norm(a) === "";
    });
  }

  // A fill-blank blank counts as answered when it has text, or when it is
  // one of those blanks whose answer is to leave it empty.
  function blankAnswered(value, accepted) {
    return String(value || "").trim().length > 0 || acceptsEmpty(accepted);
  }

  // Author-supplied item ids (e.g. "n5") are only meant to be unique
  // within one exercise block's JSON, and in practice repeat across
  // topics on the same page (Test Yourself pages concatenate many
  // blocks). Building radio "name"/element "id" attributes straight
  // from item.id therefore produced duplicate DOM ids: a <label for>
  // resolves to the *first* element in the document with that id, so
  // clicking an option could silently check/focus a same-id control
  // in a completely different, earlier exercise instead of the one
  // clicked. A monotonically increasing counter guarantees every
  // generated id is unique for the life of the page, regardless of
  // what item ids the JSON reuses.
  var uidCounter = 0;
  function uniqueId(base) {
    return "q_" + base + "_" + (uidCounter++);
  }

  function shuffled(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = a[i]; a[i] = a[j]; a[j] = tmp;
    }
    return a;
  }

  // A leading form of "to be" doesn't change what the option is
  // fundamentally about -- "am playing", "is playing" and "are playing"
  // are the same verb in its three present-tense "to be" forms, so a
  // plain alphabetical sort would scatter them (the "is" one lands under
  // I, far from "am"/"are" under A) instead of keeping them together as
  // the set of options a student is actually choosing between. Sorting
  // by whatever follows "to be" first (falling back to the whole string
  // for options that don't start with one) groups those variants
  // adjacently, with the "to be" form itself only breaking ties within a
  // group.
  //
  // Deliberately narrow to just am/is/are/was/were/negatives, NOT every
  // auxiliary verb (do/does/did/have/will/can/...): those start plenty
  // of ordinary, unrelated sentences in this course's matching exercises
  // (e.g. a negative-imperative option like "Do not touch.") that must
  // sort on their own first letter, not get regrouped under whatever
  // follows "Do" -- confirmed against levels/a1/imperatives.html's
  // "Match the Situation to the Instruction", which mixes exactly that
  // kind of sentence with nothing resembling a to-be-form set.
  var LEADING_TOBE_RE = /^(am not|isn't|aren't|wasn't|weren't|am|is|are|was|were)\s+(.+)$/i;
  function matchOptionSortKey(text) {
    var s = String(text == null ? "" : text);
    var m = s.match(LEADING_TOBE_RE);
    return m ? [m[2].toLowerCase(), m[1].toLowerCase()] : [s.toLowerCase(), ""];
  }
  function alphabetizeGrouped(options) {
    return options.slice().sort(function (a, b) {
      var ka = matchOptionSortKey(a), kb = matchOptionSortKey(b);
      if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
      if (ka[1] !== kb[1]) return ka[1] < kb[1] ? -1 : 1;
      return 0;
    });
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      if (k === "class") node.className = attrs[k];
      else if (k === "html") node.innerHTML = attrs[k];
      else if (k === "text") node.textContent = attrs[k];
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) {
      if (c) node.appendChild(c);
    });
    return node;
  }

  // A sentence-length answer in a single-line <input> scrolls sideways
  // on a phone: the student types "this task is more difficult than
  // the la" and can no longer see the start of what they wrote. A
  // one-row <textarea> that grows with its content shows the whole
  // sentence at any width. Enter never adds a line -- an answer is one
  // sentence -- it just leaves the field, as it would in an <input>.
  // Autocorrect is off because it silently repairs the very mistakes
  // the exercise is checking for.
  function answerField(attrs) {
    var base = { class: "answer-input", rows: "1", autocomplete: "off", autocorrect: "off", spellcheck: "false" };
    Object.keys(attrs || {}).forEach(function (k) { base[k] = attrs[k]; });
    var field = el("textarea", base);
    function fit() {
      field.style.height = "auto";
      if (field.scrollHeight) field.style.height = (field.scrollHeight + 2) + "px";
    }
    field.addEventListener("input", fit);
    field.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); field.blur(); }
    });
    field.fit = fit;
    return field;
  }

  // Width of a typed blank, from the longest answer it accepts, in
  // three coarse steps -- wide enough to show the answer, narrow enough
  // that a one-word blank no longer takes a whole line on a phone and
  // pushes the rest of its sentence onto the next.
  function blankWidth(accepted) {
    var longest = asList(accepted).reduce(function (n, a) { return Math.max(n, String(a).length); }, 0);
    return longest <= 7 ? "6em" : longest <= 12 ? "9em" : "12em";
  }

  function iconSpan(kind) {
    var d = kind === "check" ? '<path d="m5 12 5 5L20 7"/>' : '<path d="M18 6 6 18M6 6l12 12"/>';
    var wrap = el("span");
    wrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + "</svg>";
    return wrap.firstChild;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  /* ------------------------------------------------------------- *
   * syncLiveFormState — the actual fix for the "Save my answers"
   * PDF/print bug.
   *
   * `container.cloneNode(true)` is used to build the printable
   * overlay (see performSaveAnswers below). Per the HTML Living
   * Standard, <input> and <textarea> have defined "cloning steps"
   * that copy their *current* value onto the clone, but <select>/
   * <option> have no such cloning steps at all — cloneNode() only
   * reproduces a <select>'s parsed/initial state, never whichever
   * <option> the user (or script) currently has selected. Since the
   * "matching" exercise type — and every "fill-blank" item that
   * supplies dropdown options — renders its answer controls as
   * <select> elements, the cloned printable overlay silently lost
   * every one of those answers while the rest of the page looked
   * fine.
   *
   * Fix: after cloning, walk the live source container and the
   * clone's form controls in lockstep (querySelectorAll order is
   * identical for two structurally-identical trees) and copy the
   * live value/checkedness across explicitly. This is done for
   * every control type, not just <select>, both as cheap insurance
   * against the exact same spec gap on any future/edge-case browser
   * and to keep one code path responsible for "make the print
   * overlay match what's on screen" rather than relying on
   * per-element browser behaviour.
   * ------------------------------------------------------------- */
  function syncLiveFormState(source, clone) {
    var sourceControls = source.querySelectorAll("input, select, textarea");
    var cloneControls = clone.querySelectorAll("input, select, textarea");
    sourceControls.forEach(function (src, i) {
      var dst = cloneControls[i];
      if (!dst) return;
      if (src.type === "checkbox" || src.type === "radio") {
        dst.checked = src.checked;
      } else {
        dst.value = src.value;
      }
    });
  }

  /* ------------------------------------------------------------- *
   * Shared save/print system — used by every "Save my answers" /
   * "Print / save my answers" button on the site (both graded
   * exercise blocks and free-text writing blocks), so a fix here
   * applies everywhere at once rather than per exercise type.
   *
   * Responsibilities:
   *   1. Preserve the learner's scroll position across the print
   *      dialog (hiding the rest of the page for printing changes
   *      document height, which otherwise resets scroll to 0).
   *   2. Give the generated PDF a meaningful, deterministic filename
   *      built from the page's level/section context plus the
   *      exercise's own type/title — never a generic "answers.pdf".
   * ------------------------------------------------------------- */
  var SECTION_LABELS = {
    exercises: "Exercises",
    vocabulary: "Vocabulary",
    reading: "Reading",
    listening: "Listening",
    writing: "Writing",
    speaking: "Speaking",
    revision: "Revision",
    "mock-tests": "Mock Tests",
  };
  var TYPE_LABELS = {
    "fill-blank": "fill in the blanks",
    "multiple-choice": "multiple choice",
    vocabulary: "vocabulary",
    "true-false": "true or false",
    matching: "matching",
    ordering: "ordering",
    correction: "correction",
    typing: "typing",
    "reading-comprehension": "reading comprehension",
  };
  // Same labels as TYPE_LABELS, title-cased, for the printed/PDF
  // document header (buildExercisePrintHeaderText below) — kept as a
  // sibling lookup rather than title-casing TYPE_LABELS on the fly so
  // small words ("in", "the", "or") stay lowercase the way a real
  // document heading would write them ("Fill in the Blanks", not
  // "Fill In The Blanks").
  var TYPE_LABELS_TITLE = {
    "fill-blank": "Fill in the Blanks",
    "multiple-choice": "Multiple Choice",
    vocabulary: "Vocabulary",
    "true-false": "True or False",
    matching: "Matching",
    ordering: "Ordering",
    correction: "Correction",
    typing: "Typing",
    "reading-comprehension": "Reading Comprehension",
    writing: "Writing",
  };

  function sanitizeFilename(name) {
    return name
      .replace(/[\\/:*?"<>|]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  // The level/section/topic portion shared by the saved filename
  // (buildSaveFilename) and the printed document header
  // (buildExercisePrintHeaderText) — one place deriving "where this
  // exercise lives" so the two never disagree.
  function buildSavePathParts(container) {
    var levelCode = (document.body.getAttribute("data-level-code") || "").trim();
    var parts = [];
    if (levelCode) parts.push(levelCode);

    var sectionEl = container.closest("section[id]");
    if (sectionEl) {
      var id = sectionEl.id;
      if (SECTION_LABELS[id]) {
        parts.push(SECTION_LABELS[id]);
      } else {
        // On Test Yourself pages each grammar topic is its own
        // <section id="topic-slug">, so identify it by its own
        // heading text under the overarching "Test Yourself" label.
        var heading = sectionEl.querySelector("h2, h3");
        var topicTitle = heading ? heading.textContent.trim() : "";
        parts.push("Test Yourself");
        if (topicTitle) parts.push(topicTitle);
      }
    }
    return parts;
  }

  function buildSaveFilename(container, data) {
    var parts = buildSavePathParts(container);
    var last = "";
    if (data.type && data.type !== "writing" && TYPE_LABELS[data.type]) {
      last += TYPE_LABELS[data.type] + " ";
    }
    last += data.title || "Exercise";
    parts.push(last.trim());

    return sanitizeFilename(parts.join(" - "));
  }

  /* ------------------------------------------------------------- *
   * Printed document header — a visible heading inserted at the top
   * of every printable overlay (single exercise / topic / full test)
   * so the PDF itself states exactly what it contains, e.g.
   * "A2 - Test Yourself - Prepositions of Place and Movement -
   * Matching - Match the Preposition to Its Meaning". Reuses the same
   * level/topic detection as the filename above rather than deriving
   * it a second way, so the header and the saved filename always
   * describe the same document.
   * ------------------------------------------------------------- */
  function buildExercisePrintHeaderText(container, data) {
    var parts = buildSavePathParts(container);
    var typeLabel = TYPE_LABELS_TITLE[data.type];
    if (typeLabel) parts.push(typeLabel);
    parts.push(data.title || "Exercise");
    return parts.join(" - ");
  }

  function buildTopicPrintHeaderText(topicSection) {
    var levelCode = (document.body.getAttribute("data-level-code") || "").trim();
    var heading = topicSection.querySelector("h2, h3");
    var topicTitle = heading ? heading.textContent.trim() : (topicSection.id || "Topic");
    var parts = [];
    if (levelCode) parts.push(levelCode);
    parts.push("Test Yourself");
    parts.push(topicTitle + " Topic");
    return parts.join(" - ");
  }

  function buildTestPrintHeaderText() {
    var levelCode = (document.body.getAttribute("data-level-code") || "").trim();
    var parts = [];
    if (levelCode) parts.push(levelCode);
    parts.push("Test Yourself Full");
    return parts.join(" - ");
  }

  function buildPrintHeaderNode(text) {
    return el("div", { class: "print-doc-header" }, [
      el("p", { class: "print-doc-header__path", text: text }),
    ]);
  }

  // Wraps `contentNode` with the print-only header above it — the one
  // insertion point every "Save…" flow below funnels through, so the
  // header can never be added on the interactive page by mistake.
  function wrapWithPrintHeader(headerText, contentNode) {
    var wrap = el("div", { class: "print-doc" });
    wrap.appendChild(buildPrintHeaderNode(headerText));
    wrap.appendChild(contentNode);
    return wrap;
  }

  function performSaveAnswers(container, data, buildOverlayContent) {
    var scrollX = window.scrollX;
    var scrollY = window.scrollY;
    var originalTitle = document.title;
    var restored = false;

    var overlay = document.getElementById("print-overlay");
    if (!overlay) {
      overlay = el("div", { id: "print-overlay" });
      document.body.appendChild(overlay);
    }
    overlay.innerHTML = "";
    overlay.appendChild(buildOverlayContent());

    document.title = buildSaveFilename(container, data) || originalTitle;
    document.body.classList.add("is-printing-block");

    function restore() {
      if (restored) return;
      restored = true;
      document.body.classList.remove("is-printing-block");
      overlay.innerHTML = "";
      document.title = originalTitle;
      // Something on the page (focus handling, the toc scrollspy, or
      // the browser's own scroll-position clamping while most of the
      // page was hidden for printing) can re-adjust the scroll
      // position slightly after we restore it once. Re-assert the
      // saved position a few times over a short window so the final,
      // settled state is reliably correct rather than a race.
      var root = document.documentElement;
      var prevBehavior = root.style.scrollBehavior;
      function jump() {
        root.style.scrollBehavior = "auto";
        window.scrollTo(scrollX, scrollY);
      }
      [0, 30, 80, 150, 300, 500].forEach(function (delay) {
        setTimeout(jump, delay);
      });
      setTimeout(function () {
        root.style.scrollBehavior = prevBehavior;
      }, 520);
      window.removeEventListener("afterprint", restore);
    }

    window.addEventListener("afterprint", restore);
    window.print();
    // Fallback in case `afterprint` doesn't fire (seen in some
    // browsers' print-to-PDF flows) — doesn't fire early because
    // `restored` guards against a double-restore.
    setTimeout(restore, 1000);
  }

  /* ------------------------------------------------------------- *
   * Item renderers — one per exercise type.
   * Each renderer returns { node, reset(), grade() }. grade() locks
   * the item, reveals correct/incorrect state + explanation, and
   * returns { correct, attempted }. An item (or, for fill-blank/
   * matching/ordering, a whole item left only partially filled)
   * that the student never completed is graded as incorrect as
   * usual, but its feedback reads "Not filled in." and never
   * reveals the correct answer — see setFeedback()'s `filled`
   * parameter, which every renderer's grade() computes and passes
   * through for this.
   * ------------------------------------------------------------- */
  var renderers = {};

  function itemShell(index, promptHtml) {
    var wrap = el("div", { class: "exercise-item", "data-item-index": index });
    var num = el("span", { class: "exercise-item__number", "aria-hidden": "true", text: String(index + 1) });
    if (promptHtml !== null) {
      var p = el("p", { class: "exercise-item__prompt" });
      p.appendChild(num);
      var span = el("span");
      span.innerHTML = promptHtml;
      p.appendChild(span);
      wrap.appendChild(p);
    }
    return wrap;
  }

  function feedbackNode(explanation) {
    var fb = el("div", { class: "item-feedback", role: "status" });
    var body = el("div", { class: "item-feedback__body" });
    var strong = el("strong");
    body.appendChild(strong);
    var explanationEl = null;
    if (explanation) {
      explanationEl = el("span", { text: explanation });
      body.appendChild(explanationEl);
    }
    fb.appendChild(body);
    // explanationEl is kept so setFeedback() can insert "Correct answer: …"
    // right before it — the answer should always lead, then the reason why.
    return { node: fb, strongEl: strong, body: body, explanationEl: explanationEl };
  }

  // `filled` distinguishes "the student answered this, right or wrong"
  // from "the student left it blank/unselected" (omit it, or pass true,
  // for a fully-answered item — every existing call site before this
  // parameter was added behaves exactly as before). An unfilled item is
  // never told what the correct answer was: revealing it would let a
  // student who submits a blank item over and over read off every
  // answer for free, so it gets its own neutral "Not filled in." message
  // instead of the normal correct/incorrect reveal.
  function setFeedback(fbRef, correct, correctAnswerText, iconWrap, filled) {
    var isUnfilled = filled === false;
    fbRef.node.classList.add("is-visible");
    fbRef.node.classList.toggle("is-correct", correct);
    fbRef.node.classList.toggle("is-incorrect", !correct && !isUnfilled);
    fbRef.node.classList.toggle("is-unanswered", isUnfilled);
    iconWrap.innerHTML = "";
    iconWrap.appendChild(iconSpan(correct ? "check" : "cross"));
    fbRef.strongEl.textContent = isUnfilled ? "Not filled in." : correct ? "Correct." : "Not quite.";
    // An unfilled item's explanation almost always restates or implies the
    // correct answer (e.g. "'Substantial loss' nominalizes..." for a blank
    // whose answer is "loss"), so it has to stay hidden under the same
    // "don't hand over the answer for free" rule that already withholds
    // the "Correct answer:" line just below -- only the neutral "Not
    // filled in." notice is shown until the student actually answers.
    if (fbRef.explanationEl) fbRef.explanationEl.hidden = isUnfilled;
    if (!correct && correctAnswerText && !isUnfilled) {
      var existing = fbRef.body.querySelector(".correct-answer");
      if (!existing) {
        var correctAnswerEl = el("div", { class: "correct-answer", html: "<em>Correct answer:</em> " + correctAnswerText });
        // The correct form must come before the explanation of why, not
        // after it — insert ahead of the (already-appended) explanation
        // span rather than appending, which used to put it last.
        if (fbRef.explanationEl) fbRef.body.insertBefore(correctAnswerEl, fbRef.explanationEl);
        else fbRef.body.appendChild(correctAnswerEl);
      }
    }
  }

  // ---- multiple-choice / vocabulary / reading-comprehension question ----
  //
  // item.options is authored as a plain array with the correct entry at
  // item.answerIndex. Left as-is, every question would always render its
  // options in that exact authored order -- across this site's real
  // exercise data that means the correct answer sits in the same option
  // slot (option B) roughly three-quarters of the time, letting a student
  // learn "pick B" instead of the material. Options are therefore
  // shuffled once per render using the same Fisher-Yates `shuffled()`
  // helper used elsewhere in this file (fill-blank dropdowns, matching).
  //
  // The shuffle only changes *display* order: each rendered option keeps
  // its `originalIndex` into item.options, the radio's `value` is that
  // original index (not its screen position), and grade() compares the
  // checked control's original index against item.answerIndex -- so
  // correctness is decided by answer identity, never by position, and
  // extractChoice() (used by the save/print flow) keeps working unchanged
  // since it already reads `Number(checked.value)` as an index into
  // item.options. Shuffling happens once when the item is built, not
  // inside reset(), so retrying a question never reshuffles its options
  // out from under the student.
  function renderChoice(item, index) {
    var wrap = itemShell(index, item.prompt);
    var fieldset = el("fieldset");
    fieldset.appendChild(el("legend", { class: "visually-hidden", text: "Choose one answer" }));
    var list = el("div", { class: "option-list" });
    var name = uniqueId(item.id);
    var optionEls = [];

    var order = shuffled((item.options || []).map(function (_, i) { return i; }));
    order.forEach(function (originalIndex) {
      var opt = item.options[originalIndex];
      var inputId = name + "_" + originalIndex;
      var input = el("input", { type: "radio", name: name, id: inputId, value: String(originalIndex) });
      var label = el("label", { class: "option", for: inputId }, [
        input,
        el("span", { class: "option__label", text: opt }),
      ]);
      optionEls.push({ input: input, label: label, originalIndex: originalIndex });
      list.appendChild(label);
    });

    fieldset.appendChild(list);
    wrap.appendChild(fieldset);

    var iconWrap = el("span");
    var fb = feedbackNode(item.explanation || "");
    fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        optionEls.forEach(function (o) {
          o.input.checked = false;
          o.input.disabled = false;
          o.label.classList.remove("is-correct", "is-incorrect");
          var tag = o.label.querySelector(".option__tag");
          if (tag) tag.remove();
        });
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        var ca = fb.body.querySelector(".correct-answer");
        if (ca) ca.remove();
        wrap.classList.remove("is-locked");
      },
      grade: function () {
        var checkedOpt = optionEls.filter(function (o) { return o.input.checked; })[0];
        var chosen = checkedOpt ? checkedOpt.originalIndex : -1;
        var attempted = chosen !== -1;
        var correct = chosen === item.answerIndex;
        optionEls.forEach(function (o) {
          o.input.disabled = true;
          // Nothing selected -- never mark which option was correct;
          // that would hand the student the answer for free just for
          // submitting blank.
          if (!attempted) return;
          if (o.originalIndex === item.answerIndex) {
            o.label.classList.add("is-correct");
            o.label.appendChild(el("span", { class: "option__tag", "aria-hidden": "true", text: "\u2713 correct" }));
          } else if (o.originalIndex === chosen) {
            o.label.classList.add("is-incorrect");
            o.label.appendChild(el("span", { class: "option__tag", "aria-hidden": "true", text: "\u2717 your answer" }));
          }
        });
        wrap.classList.add("is-locked");
        setFeedback(fb, correct, null, iconWrap, attempted);
        return { correct: correct, attempted: attempted, response: attempted ? String((item.options || [])[chosen]) : "" };
      },
    };
  }
  renderers["multiple-choice"] = renderChoice;
  renderers["vocabulary"] = renderChoice;
  renderers["reading-comprehension"] = renderChoice;

  // ---- true-false ----
  function renderTrueFalse(item, index) {
    var wrap = itemShell(index, item.statement);
    var fieldset = el("fieldset");
    fieldset.appendChild(el("legend", { class: "visually-hidden", text: "True or false" }));
    var list = el("div", { class: "option-list tf-options" });
    var name = uniqueId(item.id);
    var trueId = name + "_t", falseId = name + "_f";
    var trueInput = el("input", { type: "radio", name: name, id: trueId, value: "true" });
    var falseInput = el("input", { type: "radio", name: name, id: falseId, value: "false" });
    var trueLabel = el("label", { class: "option", for: trueId }, [trueInput, el("span", { class: "option__label", text: "True" })]);
    var falseLabel = el("label", { class: "option", for: falseId }, [falseInput, el("span", { class: "option__label", text: "False" })]);
    list.appendChild(trueLabel);
    list.appendChild(falseLabel);
    fieldset.appendChild(list);
    wrap.appendChild(fieldset);

    var iconWrap = el("span");
    var fb = feedbackNode(item.explanation || "");
    fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        trueInput.checked = false; falseInput.checked = false;
        trueInput.disabled = false; falseInput.disabled = false;
        trueLabel.classList.remove("is-correct", "is-incorrect");
        falseLabel.classList.remove("is-correct", "is-incorrect");
        var t1 = trueLabel.querySelector(".option__tag"); if (t1) t1.remove();
        var t2 = falseLabel.querySelector(".option__tag"); if (t2) t2.remove();
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        wrap.classList.remove("is-locked");
      },
      grade: function () {
        var chosen = trueInput.checked ? true : falseInput.checked ? false : null;
        var attempted = chosen !== null;
        var correct = chosen === item.answer;
        trueInput.disabled = true; falseInput.disabled = true;
        // Nothing selected -- never mark which option was correct; that
        // would hand the student the answer for free just for
        // submitting blank.
        if (attempted) {
          var correctLabel = item.answer ? trueLabel : falseLabel;
          correctLabel.classList.add("is-correct");
          correctLabel.appendChild(el("span", { class: "option__tag", "aria-hidden": "true", text: "\u2713 correct" }));
          if (chosen !== item.answer) {
            var wrongLabel = chosen ? trueLabel : falseLabel;
            wrongLabel.classList.add("is-incorrect");
            wrongLabel.appendChild(el("span", { class: "option__tag", "aria-hidden": "true", text: "\u2717 your answer" }));
          }
        }
        wrap.classList.add("is-locked");
        setFeedback(fb, correct, null, iconWrap, attempted);
        return { correct: correct, attempted: attempted, response: attempted ? (chosen ? "True" : "False") : "" };
      },
    };
  }
  renderers["true-false"] = renderTrueFalse;

  // ---- fill-blank ----
  // item.prompt uses "___" to mark each blank. item.answers is an array
  // (one entry per blank), each entry a string or array of accepted strings.
  //
  // Each blank renders as a <select> when the item supplies options for it,
  // and falls back to a free-text <input> otherwise (kept for any item that
  // hasn't been migrated to a dropdown yet). Options can be given two ways:
  //   - "options": ["friend", "friends", "friendly"]   (single blank)
  //   - "options": [["is","are"], ["have","has"]]       (one array per blank)
  // The correct answer's position is shuffled per render so it isn't always
  // first. Grading is unchanged — it still matches the control's value
  // against item.answers[i], which works identically for <input> and
  // <select> since both expose a plain .value.
  function renderFillBlank(item, index) {
    var wrap = itemShell(index, null);
    var sentence = el("p", { class: "blank-sentence exercise-item__prompt" });
    var num = el("span", { class: "exercise-item__number", "aria-hidden": "true", text: String(index + 1) });
    sentence.appendChild(num);

    var parts = String(item.prompt).split("___");
    var numBlanks = parts.length - 1;

    function optionsForBlank(i) {
      if (!item.options || !item.options.length) return null;
      // Per-blank arrays: "options": [["a","b"], ["c","d"]]
      if (Array.isArray(item.options[0])) return item.options[i] || null;
      // Flat array applies to a single-blank item: "options": ["a","b","c"]
      return numBlanks === 1 ? item.options : null;
    }

    var inputs = [];
    parts.forEach(function (part, i) {
      sentence.appendChild(document.createTextNode(part));
      if (i < numBlanks) {
        var blankOptions = optionsForBlank(i);
        var control;
        if (blankOptions && blankOptions.length) {
          control = el("select", {
            class: "blank-input",
            "aria-label": "Blank " + (i + 1) + " of " + numBlanks,
          });
          control.appendChild(el("option", { value: "", text: "Choose…" }));
          shuffled(blankOptions).forEach(function (opt) {
            control.appendChild(el("option", { value: opt, text: opt }));
          });
        } else {
          control = el("input", {
            type: "text",
            class: "blank-input",
            "aria-label": "Blank " + (i + 1) + " of " + numBlanks,
            autocomplete: "off",
            autocapitalize: "off",
            autocorrect: "off",
            spellcheck: "false",
          });
          control.style.width = blankWidth((item.answers || [])[i]);
        }
        inputs.push(control);
        sentence.appendChild(control);
      }
    });
    wrap.appendChild(sentence);

    var fb = feedbackNode(item.explanation || "");
    var iconWrap = el("span");
    fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        inputs.forEach(function (inp) {
          inp.value = "";
          inp.disabled = false;
          inp.classList.remove("is-correct", "is-incorrect");
        });
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        var ca = fb.body.querySelector(".correct-answer");
        if (ca) ca.remove();
        wrap.classList.remove("is-locked");
      },
      grade: function () {
        var allCorrect = true;
        var attempted = false;
        var allFilled = true;
        var answers = item.answers || [];
        inputs.forEach(function (inp, i) {
          if (inp.value.trim()) attempted = true;
          if (!blankAnswered(inp.value, answers[i])) allFilled = false;
          var ok = matchesAny(inp.value, answers[i], item.prompt);
          inp.classList.add(ok ? "is-correct" : "is-incorrect");
          inp.disabled = true;
          if (!ok) allCorrect = false;
        });
        wrap.classList.add("is-locked");
        var correctText = (item.answers || []).map(function (a) { return Array.isArray(a) ? a[0] : a; }).join(" &middot; ");
        // A partially-filled item (some blanks answered, others left
        // empty) is still incomplete overall -- it gets the same "Not
        // filled in." treatment as a fully blank one, rather than
        // revealing every blank's answer just because one of several was
        // attempted.
        setFeedback(fb, allCorrect, allCorrect ? null : correctText, iconWrap, allFilled);
        return { correct: allCorrect, attempted: attempted, response: inputs.map(function (inp) { return inp.value.trim() || "—"; }).join(" · ") };
      },
    };
  }
  renderers["fill-blank"] = renderFillBlank;

  // ---- correction (grammar correction) ----
  function renderCorrection(item, index) {
    var wrap = itemShell(index, null);
    wrap.appendChild(el("p", { class: "exercise-item__source", html: "&ldquo;" + item.incorrect + "&rdquo;" }));
    var qid = uniqueId(item.id);
    var label = el("label", { class: "exercise-item__prompt", for: qid });
    label.appendChild(el("span", { class: "exercise-item__number", "aria-hidden": "true", text: String(index + 1) }));
    label.appendChild(document.createTextNode("Write the correct sentence:"));
    wrap.appendChild(label);
    var input = answerField({ id: qid });
    wrap.appendChild(input);

    var fb = feedbackNode(item.explanation || "");
    var iconWrap = el("span");
    fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        input.value = ""; input.disabled = false; input.fit();
        input.classList.remove("is-correct", "is-incorrect");
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        var ca = fb.body.querySelector(".correct-answer");
        if (ca) ca.remove();
        wrap.classList.remove("is-locked");
      },
      grade: function () {
        var attempted = input.value.trim().length > 0;
        var ok = matchesAny(input.value, item.answer, item.incorrect);
        input.classList.add(ok ? "is-correct" : "is-incorrect");
        input.disabled = true;
        wrap.classList.add("is-locked");
        var correctText = Array.isArray(item.answer) ? item.answer[0] : item.answer;
        setFeedback(fb, ok, ok ? null : correctText, iconWrap, attempted);
        return { correct: ok, attempted: attempted, response: input.value.trim() };
      },
    };
  }
  renderers["correction"] = renderCorrection;

  // ---- typing (short-answer; graded if item.answer given, else self-check) ----
  function renderTyping(item, index) {
    var wrap = itemShell(index, item.prompt);
    var input = answerField({ "aria-label": item.prompt || "Your answer" });
    wrap.appendChild(input);

    var selfCheck = !item.answer;
    var fb = feedbackNode(selfCheck ? "" : item.explanation || "");
    var iconWrap = el("span");
    if (!selfCheck) fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        input.value = ""; input.disabled = false; input.fit();
        input.classList.remove("is-correct", "is-incorrect");
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        var ma = fb.body.querySelector(".model-answer");
        if (ma) ma.remove();
        var ca = fb.body.querySelector(".correct-answer");
        if (ca) ca.remove();
        wrap.classList.remove("is-locked");
      },
      grade: function () {
        var attempted = input.value.trim().length > 0;
        input.disabled = true;
        wrap.classList.add("is-locked");
        if (selfCheck) {
          fb.node.classList.add("is-visible");
          fb.node.classList.toggle("is-unanswered", !attempted);
          if (!attempted) {
            // Nothing was written -- show the same neutral "not filled
            // in" notice as every graded type, instead of handing over
            // the model answer for free.
            fb.strongEl.textContent = "Not filled in.";
          } else {
            fb.strongEl.textContent = item.modelAnswer ? "Model answer:" : "Saved for your own review.";
            if (item.modelAnswer && !fb.body.querySelector(".model-answer")) {
              fb.body.appendChild(el("div", { class: "model-answer", text: item.modelAnswer }));
            }
          }
          return { correct: true, attempted: attempted, selfCheck: true };
        }
        var ok = matchesAny(input.value, item.answer, item.prompt);
        input.classList.add(ok ? "is-correct" : "is-incorrect");
        var correctText = Array.isArray(item.answer) ? item.answer[0] : item.answer;
        setFeedback(fb, ok, ok ? null : correctText, iconWrap, attempted);
        return { correct: ok, attempted: attempted, response: input.value.trim() };
      },
    };
  }
  renderers["typing"] = renderTyping;

  // ---- matching (dropdown-based: accessible & mobile-friendly) ----
  function renderMatching(item, index) {
    var wrap = itemShell(index, null);
    var table = el("div", { class: "match-table" });
    // Alphabetical (with same-verb auxiliary forms grouped together, see
    // alphabetizeGrouped above) rather than shuffled -- unlike
    // multiple-choice/fill-blank, where randomizing option order stops a
    // student from just memorizing "the answer is always B", a matching
    // dropdown's whole point is letting the student scan and find the
    // right meaning, which a predictable, sorted list makes easier
    // without giving away any answer (the pairing itself is still
    // exactly as hard to know as before).
    // Each distinct answer appears once. Several rows can share an answer
    // by design -- twelve nouns sorted into "a" or "an", twelve subjects
    // into "have" or "has" -- and listing every row's copy gave a
    // dropdown reading a, a, a, a, a, a, an, an, ... for a two-way choice.
    // Grading below compares values, so any row whose answer is "a" is
    // satisfied by the one "a" left in the list.
    var rightOptions = alphabetizeGrouped(item.pairs.map(function (p) { return p.right; })
      .filter(function (r, i, all) { return all.indexOf(r) === i; }));
    var selects = [];
    var rowWraps = [];

    item.pairs.forEach(function (pair, i) {
      var rowWrap = el("div", { class: "match-row-wrap" });
      var row = el("div", { class: "match-row" });
      row.appendChild(el("span", { class: "match-row__left" }, [
        el("span", { class: "exercise-item__number", "aria-hidden": "true", text: String(i + 1) }),
        el("span", { text: pair.left }),
      ]));
      row.appendChild(el("span", { class: "match-row__arrow", "aria-hidden": "true", text: "\u2192" }));
      var select = el("select", { class: "answer-input", "aria-label": "Match for " + pair.left });
      select.appendChild(el("option", { value: "", text: "Choose\u2026" }));
      rightOptions.forEach(function (opt) {
        select.appendChild(el("option", { value: opt, text: opt }));
      });
      selects.push(select);
      row.appendChild(select);
      rowWrap.appendChild(row);
      table.appendChild(rowWrap);
      rowWraps.push(rowWrap);
    });
    wrap.appendChild(table);

    var fb = feedbackNode(item.explanation || "");
    var iconWrap = el("span");
    fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        selects.forEach(function (s) { s.value = ""; s.disabled = false; s.classList.remove("is-correct", "is-incorrect"); });
        rowWraps.forEach(function (rw) {
          var hint = rw.querySelector(".match-row__correct");
          if (hint) hint.remove();
        });
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        wrap.classList.remove("is-locked");
      },
      grade: function () {
        var allCorrect = true, attempted = false, allFilled = true;
        selects.forEach(function (s, i) {
          var rowAttempted = !!s.value;
          if (rowAttempted) attempted = true;
          else allFilled = false;
          var ok = rowAttempted && norm(s.value) === norm(item.pairs[i].right);
          s.classList.add(ok ? "is-correct" : "is-incorrect");
          s.disabled = true;
          if (!ok) {
            allCorrect = false;
            if (rowAttempted) {
              // Unlike fill-blank/correction, a wrong matching pick has no
              // separate place to reveal what the right pairing actually
              // was \u2014 the select just turns red. Add it explicitly so
              // the right answer is visible on screen (and therefore also
              // in the printed/PDF copy once its value is captured).
              rowWraps[i].appendChild(el("p", {
                class: "match-row__correct",
                html: "<em>Correct:</em> " + escapeHtml(item.pairs[i].right),
              }));
            } else {
              // A row left blank never reveals its pairing this way --
              // only rows the student actually picked (and got wrong) do.
              rowWraps[i].appendChild(el("p", {
                class: "match-row__correct is-unanswered",
                text: "Not filled in.",
              }));
            }
          }
        });
        wrap.classList.add("is-locked");
        setFeedback(fb, allCorrect, null, iconWrap, allFilled);
        var wrongPairs = [];
        selects.forEach(function (s, i) { if (s.value && norm(s.value) !== norm(item.pairs[i].right)) wrongPairs.push(item.pairs[i].left + " → " + s.value); });
        return { correct: allCorrect, attempted: attempted, response: wrongPairs.join("; ") };
      },
    };
  }
  renderers["matching"] = renderMatching;

  // ---- ordering (sentence ordering via word chips) ----
  function renderOrdering(item, index) {
    var wrap = itemShell(index, item.prompt || "Put the words in the correct order.");
    var buildArea = el("div", { class: "order-build", role: "list", "aria-label": "Your sentence" });
    var pool = el("div", { class: "order-pool", role: "list", "aria-label": "Available words" });
    var words = item.words;
    var chips = shuffled(words.map(function (w, i) { return { word: w, key: i, placed: false }; }));
    var built = [];

    function renderPool() {
      pool.innerHTML = "";
      chips.forEach(function (c) {
        var chip = el("button", { type: "button", class: "word-chip" + (c.placed ? " is-placed" : ""), text: c.word });
        chip.disabled = !!c.placed;
        chip.addEventListener("click", function () {
          c.placed = true;
          built.push(c);
          renderPool();
          renderBuild();
        });
        pool.appendChild(chip);
      });
    }
    function renderBuild() {
      buildArea.innerHTML = "";
      built.forEach(function (c) {
        var chip = el("button", { type: "button", class: "word-chip", text: c.word, "aria-label": "Remove " + c.word });
        chip.addEventListener("click", function () {
          c.placed = false;
          built = built.filter(function (b) { return b !== c; });
          renderPool();
          renderBuild();
        });
        buildArea.appendChild(chip);
      });
    }
    renderPool();
    renderBuild();

    var resetBtn = el("button", { type: "button", class: "btn btn--ghost btn--small order-reset", text: "Clear" });
    resetBtn.addEventListener("click", function () {
      built.forEach(function (c) { c.placed = false; });
      built = [];
      renderPool();
      renderBuild();
    });

    wrap.appendChild(buildArea);
    wrap.appendChild(pool);
    wrap.appendChild(resetBtn);

    var fb = feedbackNode(item.explanation || "");
    var iconWrap = el("span");
    fb.node.insertBefore(iconWrap, fb.node.firstChild);
    wrap.appendChild(fb.node);

    return {
      node: wrap,
      reset: function () {
        chips.forEach(function (c) { c.placed = false; });
        built = [];
        renderPool();
        renderBuild();
        fb.node.classList.remove("is-visible", "is-correct", "is-incorrect", "is-unanswered");
        var ca = fb.body.querySelector(".correct-answer");
        if (ca) ca.remove();
        wrap.classList.remove("is-locked");
        resetBtn.disabled = false;
      },
      grade: function () {
        var userOrder = built.map(function (c) { return c.word; });
        var attempted = userOrder.length > 0;
        var allPlaced = userOrder.length === words.length;
        // "accept" lists other orders of the same words that are just as
        // correct ("I often see him" beside "I see him often"). Feedback still
        // shows "words", the order the lesson teaches.
        var orders = [words].concat(Array.isArray(item.accept) ? item.accept : []);
        var correct = allPlaced && orders.some(function (order) {
          return order.length === userOrder.length &&
            userOrder.every(function (w, i) { return w === order[i]; });
        });
        buildArea.querySelectorAll(".word-chip").forEach(function (b) { b.disabled = true; });
        pool.querySelectorAll(".word-chip").forEach(function (b) { b.disabled = true; });
        resetBtn.disabled = true;
        wrap.classList.add("is-locked");
        var correctText = words.join(" ");
        // Some words placed but not all is still an incomplete attempt --
        // it gets "Not filled in." rather than revealing the full correct
        // order for a sentence the student never finished building.
        setFeedback(fb, correct, correct ? null : correctText, iconWrap, allPlaced);
        return { correct: correct, attempted: attempted, response: userOrder.join(" ") };
      },
    };
  }
  renderers["ordering"] = renderOrdering;

  /* ------------------------------------------------------------- *
   * Block controller — wires items + submit/retry/score for one
   * .exercise-block
   * ------------------------------------------------------------- */
  function scorePanelNode() {
    var panel = el("div", { class: "score-panel", role: "status", "aria-live": "polite" });
    var ring = el("div", { class: "score-panel__ring", text: "" });
    var textWrap = el("div", { class: "score-panel__text" });
    panel.appendChild(ring);
    panel.appendChild(textWrap);
    return { node: panel, ring: ring, textWrap: textWrap };
  }

  // Lesson and Test Yourself pages number their exercises in page order
  // ("Exercise VI"), so Today's Review can name one the student can find.
  // The same numbers come from scripts/build_lesson_order.py (block ids
  // in page order), so both always agree.
  function toRoman(n) {
    var map = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
    var out = "";
    map.forEach(function (p) { while (n >= p[0]) { out += p[1]; n -= p[0]; } });
    return out;
  }
  window.RomanNumeral = toRoman;

  // On numbered pages the number replaces the type label ("fill blank"):
  // the title already says what kind of exercise it is.
  function numberLabel(head, container) {
    var n = container.getAttribute("data-exercise-number");
    if (!n) return false;
    head.appendChild(el("span", { class: "exercise-block__type exercise-block__num", text: "Exercise " + toRoman(+n) }));
    return true;
  }

  // On numbered pages the instruction is what the student needs, so it
  // is the heading; the title ("Fill in the Blanks (Part 3 of 3)") sits
  // small above it. Elsewhere, or with no instruction, the title stays
  // the heading as before.
  function headTitles(head, container, data, fallback) {
    var title = data.title || fallback;
    if (container.hasAttribute("data-exercise-number") && data.instructions) {
      head.appendChild(el("p", { class: "exercise-block__subtitle", text: title }));
      head.appendChild(el("h3", { class: "exercise-block__title exercise-block__title--instruction", text: data.instructions }));
      return;
    }
    head.appendChild(el("h3", { class: "exercise-block__title", text: title }));
    if (data.instructions) head.appendChild(el("p", { class: "exercise-block__instructions", text: data.instructions }));
  }

  function buildBlock(container, data) {
    var head = el("div", { class: "exercise-block__head" });
    if (!numberLabel(head, container)) head.appendChild(el("span", { class: "exercise-block__type", text: data.type.replace(/-/g, " ") }));
    headTitles(head, container, data, "Exercise");
    container.appendChild(head);

    if (data.passage) {
      container.appendChild(el("div", { class: "reading-passage", html: data.passage }));
    }

    var scoreTop = scorePanelNode();
    container.appendChild(scoreTop.node);

    var itemsWrap = el("div", { class: "exercise-block__items" });
    container.appendChild(itemsWrap);

    var renderFn = renderers[data.type];
    if (!renderFn) {
      itemsWrap.appendChild(el("p", { text: "Unsupported exercise type: " + data.type }));
      return;
    }

    var built = (data.items || []).map(function (item, i) {
      var r = renderFn(item, i);
      itemsWrap.appendChild(r.node);
      return r;
    });

    var scoreBottom = scorePanelNode();
    container.appendChild(scoreBottom.node);
    var scorePanels = [scoreTop, scoreBottom];

    var actions = el("div", { class: "exercise-actions" });
    var submitBtn = el("button", { type: "button", class: "btn btn--accent", text: "Submit" });
    var retryBtn = el("button", { type: "button", class: "btn btn--ghost", text: "Retry incorrect only" });
    var retryAllBtn = el("button", { type: "button", class: "btn btn--ghost", text: "Retry all" });
    var printBtn = el("button", { type: "button", class: "btn btn--ghost print-hidden", text: "Save my answers" });
    retryBtn.style.display = "none";
    retryAllBtn.style.display = "none";
    printBtn.style.display = "none";
    actions.appendChild(submitBtn);
    actions.appendChild(retryBtn);
    actions.appendChild(retryAllBtn);
    actions.appendChild(printBtn);
    container.appendChild(actions);

    var lastResults = null;

    // A self-check item -- a "typing" item with no answer key, see
    // renderTyping -- has nothing to be right or wrong about, so its
    // grade() returns correct:true unconditionally. Counting those
    // towards a percentage made a block of them report "Excellent --
    // perfect score! 15 of 15 correct (100%)" over fifteen items the
    // engine had, on the very same submission, labelled "Not filled
    // in.". Split the two here: score the graded items, and report the
    // self-check ones by how many were written -- the same distinction
    // collectExerciseAnswers already draws when it marks them
    // "self-check" rather than "correct".
    function gradedOnly(results) {
      return results.filter(function (r) { return !r.selfCheck; });
    }

    function showScore(results) {
      var graded = gradedOnly(results);
      var selfCheck = results.filter(function (r) { return r.selfCheck; });
      var written = selfCheck.filter(function (r) { return r.attempted; }).length;
      var correctCount = graded.filter(function (r) { return r.correct; }).length;
      var total = graded.length;
      var pct = total ? Math.round((correctCount / total) * 100) : 0;
      var ringClass, ringText, headingText, subText;
      if (!total && selfCheck.length) {
        // Nothing here is gradeable: report completion, not correctness.
        ringText = written + "/" + selfCheck.length;
        ringClass = written === selfCheck.length ? "" : "is-mid";
        headingText = written === selfCheck.length ? "All written." : "Keep writing.";
        subText = written + " of " + selfCheck.length +
          " written. Compare each with the model answer.";
      } else {
        ringText = correctCount + "/" + total;
        ringClass = pct < 50 ? "is-low" : pct < 80 ? "is-mid" : "";
        headingText = pct === 100 ? "Excellent — perfect score!" : pct >= 80 ? "Well done." : pct >= 50 ? "Good progress." : "Keep practicing.";
        subText = correctCount + " of " + total + " correct (" + pct + "%)." +
          (selfCheck.length ? " " + written + " of " + selfCheck.length +
            " written answers to compare with the model." : "");
      }
      scorePanels.forEach(function (sp) {
        sp.ring.textContent = ringText;
        sp.ring.classList.remove("is-low", "is-mid");
        if (ringClass) sp.ring.classList.add(ringClass);
        sp.textWrap.innerHTML = "";
        sp.textWrap.appendChild(el("h4", { text: headingText }));
        sp.textWrap.appendChild(el("p", { text: subText }));
        sp.node.classList.add("is-visible");
      });
    }

    submitBtn.addEventListener("click", function () {
      lastResults = built.map(function (r) { return r.grade(); });
      showScore(lastResults);
      submitBtn.style.display = "none";
      var anyIncorrect = lastResults.some(function (r) { return !r.correct; });
      retryBtn.style.display = anyIncorrect ? "" : "none";
      retryAllBtn.style.display = "";
      printBtn.style.display = "";
      // Each result gets the id of the item it came from (built[i] and
      // data.items[i] are always positionally aligned -- see `built`
      // above). This is what lets assets/js/mastery.js track per-item
      // spaced-repetition history; nothing here changes grading, and
      // existing consumers of this event that only read r.correct are
      // unaffected by the extra field.
      var resultsWithItemIds = lastResults.map(function (r, i) {
        var withId = {};
        for (var k in r) { if (Object.prototype.hasOwnProperty.call(r, k)) withId[k] = r[k]; }
        withId.itemId = (data.items[i] || {}).id;
        return withId;
      });
      container.dispatchEvent(new CustomEvent("exercise:submitted", {
        bubbles: true,
        detail: { id: data.id, results: resultsWithItemIds },
      }));

      // Gamification (assets/js/progress.js) — optional by design: if
      // that script hasn't loaded on a given page, grading above still
      // works exactly the same, nothing here is required for it.
      // Self-check items are excluded here for the same reason they are
      // excluded from the score panel: counting them as correct handed
      // out the "Perfect score" XP bonus, and set the badge-feeding
      // `perfect` flag, for a block of writing prompts a student could
      // have submitted completely empty. With no graded item at all,
      // total is 0 -- recordExerciseResult still credits the submission
      // itself, it just can't call it perfect.
      if (window.ProgressTracker && typeof window.ProgressTracker.recordExerciseResult === "function") {
        var gradedResults = gradedOnly(lastResults);
        var correctCount = gradedResults.filter(function (r) { return r.correct; }).length;
        var total = gradedResults.length;
        window.ProgressTracker.recordExerciseResult({
          exerciseId: data.id,
          level: document.body.getAttribute("data-level-code") || "",
          correct: correctCount,
          total: total,
          perfect: total > 0 && correctCount === total,
        });
      }
    });

    printBtn.addEventListener("click", function () {
      performSaveAnswers(container, data, function () {
        var clone = container.cloneNode(true);
        syncLiveFormState(container, clone);
        return wrapWithPrintHeader(buildExercisePrintHeaderText(container, data), clone);
      });
    });

    retryBtn.addEventListener("click", function () {
      built.forEach(function (r, i) {
        if (!lastResults[i].correct) r.reset();
      });
      scorePanels.forEach(function (sp) { sp.node.classList.remove("is-visible"); });
      submitBtn.style.display = "";
      retryBtn.style.display = "none";
      retryAllBtn.style.display = "none";
      printBtn.style.display = "none";
      var firstOpen = itemsWrap.querySelector(".exercise-item:not(.is-locked)");
      if (firstOpen) firstOpen.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    retryAllBtn.addEventListener("click", function () {
      built.forEach(function (r) { r.reset(); });
      scorePanels.forEach(function (sp) { sp.node.classList.remove("is-visible"); });
      submitBtn.style.display = "";
      retryBtn.style.display = "none";
      retryAllBtn.style.display = "none";
      printBtn.style.display = "none";
    });
  }

  /* ---------------------------------------------------------------
     Writing prompts — free-text, ungraded. No submit/check button;
     the only action is saving/printing the prompt(s) together with
     whatever the student has written, exactly as-is.
     --------------------------------------------------------------- */
  function buildWritingBlock(container, data) {
    var head = el("div", { class: "exercise-block__head" });
    if (!numberLabel(head, container)) head.appendChild(el("span", { class: "exercise-block__type", text: "writing" }));
    headTitles(head, container, data, "Writing");
    container.appendChild(head);

    var itemsWrap = el("div", { class: "exercise-block__items" });
    container.appendChild(itemsWrap);

    var textareas = [];
    (data.items || []).forEach(function (item, i) {
      var wrap = el("div", { class: "exercise-item writing-item" });
      wrap.appendChild(el("span", { class: "exercise-item__number", "aria-hidden": "true", text: String(i + 1) }));
      var promptEl = el("p", { class: "exercise-item__prompt writing-item__prompt", text: item.prompt || "" });
      wrap.appendChild(promptEl);
      var textarea = el("textarea", {
        class: "writing-item__textarea",
        rows: "6",
        placeholder: "Write your answer here\u2026",
        "aria-label": item.prompt || "Your answer",
      });
      textarea.dataset.prompt = item.prompt || "";
      textareas.push(textarea);
      wrap.appendChild(textarea);
      itemsWrap.appendChild(wrap);
    });

    var actions = el("div", { class: "exercise-actions" });
    var saveBtn = el("button", { type: "button", class: "btn btn--ghost print-hidden", text: "Save my answers" });
    actions.appendChild(saveBtn);
    container.appendChild(actions);

    saveBtn.addEventListener("click", function () {
      performSaveAnswers(container, data, function () {
        var printWrap = el("div", { class: "exercise-block" });
        printWrap.appendChild(el("h3", { class: "exercise-block__title", text: data.title || "Writing" }));
        textareas.forEach(function (ta, i) {
          var block = el("div", { class: "writing-item" });
          block.appendChild(el("p", { class: "writing-item__prompt", text: "" + (i + 1) + ". " + (ta.dataset.prompt || "") }));
          var answerP = el("p", { class: "writing-item__saved-answer" });
          answerP.textContent = ta.value.trim() || "(No answer written yet.)";
          block.appendChild(answerP);
          printWrap.appendChild(block);
        });
        return wrapWithPrintHeader(buildExercisePrintHeaderText(container, data), printWrap);
      });
    });
  }

  /* ---------------------------------------------------------------
     Topic-level and full-test answer aggregation
     ------------------------------------------------------------------
     A shared pipeline — exercise state -> normalized answer data ->
     topic/test aggregation -> save/print — that the per-exercise
     "Save Topic Answers" button and the page-level "Save All Test
     Yourself Answers" button both build on, rather than each
     re-implementing its own way of reading answers out of the DOM.

     collectExerciseAnswers(container, data) reads ONE exercise
     block's current live state (never the original exercise-data
     answer key alone) into a normalized { question, userAnswer,
     correctAnswer, result, explanation } shape per item.
     collectTopicAnswers(topicSection) collects every exercise inside
     one "Test Yourself" topic <section>. collectTestYourselfAnswers()
     collects every topic on the page. Each level is a thin wrapper
     around the one below it.
     --------------------------------------------------------------- */

  function extractChoice(itemEl, item) {
    var checked = itemEl.querySelector('input[type="radio"]:checked');
    var options = item.options || [];
    var userIndex = checked ? Number(checked.value) : -1;
    var attempted = userIndex >= 0;
    return {
      question: item.prompt || "",
      userAnswer: attempted ? options[userIndex] : null,
      correctAnswer: options[item.answerIndex],
      result: !attempted ? "unanswered" : (userIndex === item.answerIndex ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  function extractTrueFalse(itemEl, item) {
    var checked = itemEl.querySelector('input[type="radio"]:checked');
    var userAnswer = checked ? checked.value === "true" : null;
    return {
      question: item.statement || "",
      userAnswer: checked ? (userAnswer ? "True" : "False") : null,
      correctAnswer: item.answer ? "True" : "False",
      result: !checked ? "unanswered" : (userAnswer === item.answer ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  function extractFillBlank(itemEl, item) {
    var blanks = itemEl.querySelectorAll(".blank-input");
    var values = Array.prototype.map.call(blanks, function (b) { return b.value; });
    var answers = item.answers || [];
    // Any typed blank counts as an attempt, exactly as before; the second
    // clause only adds the case this used to miss -- an item whose every
    // blank is one that is answered by leaving it empty, which was being
    // printed as "unanswered" even though it had been graded correct.
    var attempted = values.some(function (v) { return v && v.trim(); })
      || (values.length > 0 && values.every(function (v, i) {
        return blankAnswered(v, answers[i]);
      }));
    var allCorrect = values.length > 0 && values.every(function (v, i) { return matchesAny(v, answers[i], item.prompt); });
    var correctText = answers.map(function (a) { return Array.isArray(a) ? a[0] : a; }).join(" · ");
    var userText = values.map(function (v) { return v && v.trim() ? v : "(blank)"; }).join(" / ");
    return {
      question: String(item.prompt || "").replace(/___/g, "____"),
      userAnswer: attempted ? userText : null,
      correctAnswer: correctText,
      result: !attempted ? "unanswered" : (allCorrect ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  function extractCorrection(itemEl, item) {
    var input = itemEl.querySelector(".answer-input");
    var val = input ? input.value : "";
    var attempted = val.trim().length > 0;
    var ok = attempted && matchesAny(val, item.answer, item.incorrect);
    var correctText = Array.isArray(item.answer) ? item.answer[0] : item.answer;
    return {
      question: "“" + item.incorrect + "”",
      userAnswer: attempted ? val : null,
      correctAnswer: correctText,
      result: !attempted ? "unanswered" : (ok ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  function extractTyping(itemEl, item) {
    var input = itemEl.querySelector(".answer-input");
    var val = input ? input.value : "";
    var attempted = val.trim().length > 0;
    if (!item.answer) {
      return {
        question: item.prompt || "",
        userAnswer: attempted ? val : null,
        correctAnswer: item.modelAnswer || null,
        result: attempted ? "self-check" : "unanswered",
        explanation: item.explanation || "",
      };
    }
    var ok = attempted && matchesAny(val, item.answer, item.prompt);
    var correctText = Array.isArray(item.answer) ? item.answer[0] : item.answer;
    return {
      question: item.prompt || "",
      userAnswer: attempted ? val : null,
      correctAnswer: correctText,
      result: !attempted ? "unanswered" : (ok ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  function extractMatching(itemEl, item) {
    var selects = itemEl.querySelectorAll(".match-table select");
    var rows = item.pairs.map(function (pair, i) {
      var sel = selects[i];
      var chosen = sel ? sel.value : "";
      var attempted = !!chosen;
      var ok = attempted && norm(chosen) === norm(pair.right);
      return { left: pair.left, userRight: attempted ? chosen : null, correctRight: pair.right, ok: ok, attempted: attempted };
    });
    var anyAttempted = rows.some(function (r) { return r.attempted; });
    var allCorrect = rows.length > 0 && rows.every(function (r) { return r.ok; });
    return {
      question: rows.map(function (r) { return r.left; }).join(", "),
      userAnswer: anyAttempted ? rows.map(function (r) { return r.left + " → " + (r.userRight || "(no answer)"); }).join("; ") : null,
      correctAnswer: rows.map(function (r) { return r.left + " → " + r.correctRight; }).join("; "),
      result: !anyAttempted ? "unanswered" : (allCorrect ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  function extractOrdering(itemEl, item) {
    var chips = itemEl.querySelectorAll(".order-build .word-chip");
    var userWords = Array.prototype.map.call(chips, function (c) { return c.textContent; });
    var attempted = userWords.length > 0;
    var correct = attempted && userWords.length === item.words.length && userWords.every(function (w, i) { return w === item.words[i]; });
    return {
      question: item.prompt || "",
      userAnswer: attempted ? userWords.join(" ") : null,
      correctAnswer: item.words.join(" "),
      result: !attempted ? "unanswered" : (correct ? "correct" : "incorrect"),
      explanation: item.explanation || "",
    };
  }

  var EXTRACTORS = {
    "multiple-choice": extractChoice,
    vocabulary: extractChoice,
    "reading-comprehension": extractChoice,
    "true-false": extractTrueFalse,
    "fill-blank": extractFillBlank,
    correction: extractCorrection,
    typing: extractTyping,
    matching: extractMatching,
    ordering: extractOrdering,
  };

  function collectExerciseAnswers(container, data) {
    if (data.type === "writing") {
      var textareas = container.querySelectorAll(".writing-item__textarea");
      var writingItems = (data.items || []).map(function (item, i) {
        var ta = textareas[i];
        var val = ta ? ta.value : "";
        var attempted = val.trim().length > 0;
        return {
          question: item.prompt || "",
          userAnswer: attempted ? val : null,
          correctAnswer: null,
          result: attempted ? "self-check" : "unanswered",
          explanation: "",
        };
      });
      return { id: data.id, type: "writing", title: data.title || "Writing", instructions: data.instructions || "", items: writingItems };
    }

    var extractor = EXTRACTORS[data.type];
    var itemsWrap = container.querySelector(".exercise-block__items");
    var itemEls = itemsWrap ? itemsWrap.querySelectorAll(":scope > .exercise-item") : [];
    var items = (data.items || []).map(function (item, i) {
      var itemEl = itemEls[i];
      if (!extractor || !itemEl) {
        return { question: item.prompt || item.statement || "", userAnswer: null, correctAnswer: null, result: "unsupported", explanation: item.explanation || "" };
      }
      return extractor(itemEl, item);
    });
    return { id: data.id, type: data.type, title: data.title || "Exercise", instructions: data.instructions || "", items: items };
  }

  function collectTopicAnswers(topicSection) {
    var heading = topicSection.querySelector(".section__head h2, h2, h3");
    var topicTitle = heading ? heading.textContent.trim() : (topicSection.id || "Topic");
    var exercises = [];
    topicSection.querySelectorAll(".exercise-block").forEach(function (block) {
      var script = block.querySelector("script.exercise-data");
      if (!script) return;
      try {
        var data = JSON.parse(script.textContent);
        exercises.push(collectExerciseAnswers(block, data));
      } catch (e) {
        if (window.console) console.error("Could not collect answers for an exercise block", e);
      }
    });
    return { level: document.body.getAttribute("data-level-code") || "", topic: topicTitle, id: topicSection.id || "", exercises: exercises };
  }

  function collectTestYourselfAnswers() {
    var topics = [];
    document.querySelectorAll(".ty-topic[id]").forEach(function (section) {
      topics.push(collectTopicAnswers(section));
    });
    return { level: document.body.getAttribute("data-level-code") || "", topics: topics };
  }

  var RESULT_LABELS = {
    correct: "Correct",
    incorrect: "Not quite",
    unanswered: "Not answered",
    "self-check": "Written",
    unsupported: "Not available",
  };

  function buildResultItemNode(entry) {
    var resultClass = entry.result === "correct" || entry.result === "incorrect" || entry.result === "unanswered" ? entry.result : "unanswered";
    var wrap = el("div", { class: "saved-summary-item is-" + resultClass });
    wrap.appendChild(el("p", { class: "saved-summary-item__status", text: RESULT_LABELS[entry.result] || entry.result }));
    if (entry.question) wrap.appendChild(el("p", { class: "saved-summary-item__q", text: entry.question }));
    wrap.appendChild(el("p", {
      class: "saved-summary-item__a",
      html: "<strong>Your answer:</strong> " + (entry.userAnswer ? escapeHtml(entry.userAnswer) : "<em>(No answer given)</em>"),
    }));
    if (entry.correctAnswer) {
      wrap.appendChild(el("p", {
        class: "saved-summary-item__correct",
        html: "<strong>" + (entry.result === "self-check" ? "Model answer:" : "Correct answer:") + "</strong> " + escapeHtml(entry.correctAnswer),
      }));
    }
    if (entry.explanation) {
      wrap.appendChild(el("p", { class: "saved-summary-item__explanation", text: entry.explanation }));
    }
    return wrap;
  }

  function buildExerciseSummaryNode(ex) {
    var block = el("div", { class: "exercise-block saved-summary-block" });
    var typeLabel = TYPE_LABELS[ex.type] ? TYPE_LABELS[ex.type] + " — " : "";
    block.appendChild(el("h3", { class: "exercise-block__title", text: typeLabel + (ex.title || "Exercise") }));
    if (ex.instructions) block.appendChild(el("p", { class: "exercise-block__instructions", text: ex.instructions }));
    var list = el("div", { class: "saved-summary-list" });
    ex.items.forEach(function (entry) { list.appendChild(buildResultItemNode(entry)); });
    block.appendChild(list);
    return block;
  }

  function buildTopicSummaryNode(topic) {
    var wrap = el("div", { class: "saved-summary-topic" });
    wrap.appendChild(el("h2", { class: "saved-summary-topic__title", text: topic.topic }));
    topic.exercises.forEach(function (ex) { wrap.appendChild(buildExerciseSummaryNode(ex)); });
    return wrap;
  }

  function performTopicSave(topicSection) {
    var topic = collectTopicAnswers(topicSection);
    var fakeData = { type: null, title: "All Topic Exercises — Saved Answers" };
    performSaveAnswers(topicSection, fakeData, function () {
      return wrapWithPrintHeader(buildTopicPrintHeaderText(topicSection), buildTopicSummaryNode(topic));
    });
  }

  function performTestSave() {
    var testData = collectTestYourselfAnswers();
    var fakeData = { type: null, title: "Test Yourself — All Topics — Saved Answers" };
    performSaveAnswers(document.body, fakeData, function () {
      var wrap = el("div", { class: "exercise-block saved-summary-root" });
      testData.topics.forEach(function (topic) { wrap.appendChild(buildTopicSummaryNode(topic)); });
      return wrapWithPrintHeader(buildTestPrintHeaderText(), wrap);
    });
  }

  function init() {
    if (/\/levels\/[^/]+\/[^/]+\.html$/.test(window.location.pathname)) {
      var n = 0;
      document.querySelectorAll(".exercise-block").forEach(function (c) {
        if (c.querySelector("script.exercise-data") && !c.hasAttribute("data-exercise-number")) c.setAttribute("data-exercise-number", String(++n));
        else if (c.hasAttribute("data-exercise-number")) n = +c.getAttribute("data-exercise-number");
      });
    }
    document.querySelectorAll(".exercise-block").forEach(function (container) {
      var dataScript = container.querySelector("script.exercise-data");
      if (!dataScript || container.hasAttribute("data-exercise-built")) return;
      container.setAttribute("data-exercise-built", "");
      try {
        var data = JSON.parse(dataScript.textContent);
        // An anchor per block ("lesson.html#ex-tobe-fill-p1"), so Today's
        // Review can send a student straight to the exercise to improve.
        if (data.id && !container.id && !document.getElementById("ex-" + data.id)) container.id = "ex-" + data.id;
        if (data.type === "writing") {
          buildWritingBlock(container, data);
        } else {
          buildBlock(container, data);
        }
      } catch (e) {
        container.innerHTML = "<p>This exercise could not be loaded.</p>";
        if (window.console) console.error("Exercise parse error", e);
      }
    });
    addTestYourselfSaveButtons();
    addHubSectionSaveButtons();
    addPracticeSaveAllButton();
    // The block ids above are set by script, after the browser's own
    // jump to "#ex-..." already found nothing -- so jump now.
    var hash = window.location.hash;
    if (/^#ex-/.test(hash) && !scrolledToHash) {
      var target = document.getElementById(decodeURIComponent(hash.slice(1)));
      if (target) { scrolledToHash = true; target.scrollIntoView({ block: "start" }); }
    }
  }
  var scrolledToHash = false;

  // Injects the Test Yourself save buttons -- only on pages that
  // actually have the Test Yourself topic structure (one or more
  // <section class="ty-topic">), so this stays generic instead of
  // being wired per-level. Runs once; leaves the existing
  // "Back to <level>" / "Continue to <next level>" links untouched.
  //
  //  - Every topic (including the last) gets its own "Save All
  //    Answers" button beside its own last Submit button -- inserted
  //    straight into that exercise-block's .exercise-actions row via
  //    insertBesideSubmit, not as a separate row below the topic --
  //    so every topic ends up in the exact same relative layout:
  //    [Submit] [Save All Answers]. That button saves only the
  //    exercises inside its own topic (performTopicSave scoped to
  //    that one <section>), never another topic's answers.
  //  - A page-wide "Save All Answers" button remains at the bottom of
  //    the page (above the "You've reached the end…" sentence),
  //    unchanged, for saving every topic on the page in one go.
  function addTestYourselfSaveButtons() {
    var topics = document.querySelectorAll(".ty-topic[id]");
    if (!topics.length) return;
    var bottomSection = document.getElementById("bottom");
    var heading = bottomSection ? bottomSection.querySelector("h2") : null;
    if (!heading || document.getElementById("ty-save-all-btn")) return;

    topics.forEach(function (topicSection) {
      var actionsRow = findLastSubmitActionsRow(topicSection);
      if (!actionsRow) return;
      var topicHeading = topicSection.querySelector(".section__head h2, h2, h3");
      var topicTitle = topicHeading ? topicHeading.textContent.trim() : "this topic";
      var btn = buildSaveAllAnswersButton(
        "Save all answers for the topic: " + topicTitle,
        function () { performTopicSave(topicSection); },
        "Save All Answers"
      );
      insertBesideSubmit(actionsRow, btn);
    });

    var levelCode = document.body.getAttribute("data-level-code") || "";
    var pageBtn = el("button", {
      type: "button",
      id: "ty-save-all-btn",
      class: "btn btn--accent print-hidden",
      text: "Save All Answers",
      "aria-label": "Save all answers from every " + (levelCode ? levelCode + " " : "") + "Test Yourself topic",
    });
    pageBtn.addEventListener("click", function () {
      performTestSave();
    });

    var row = el("div", { class: "lesson-nav", style: "justify-content:center;border-top:none;padding-top:0;padding-bottom:var(--space-sm);" });
    row.appendChild(pageBtn);
    heading.parentNode.insertBefore(row, heading);
  }

  /* ---------------------------------------------------------------
     Generic "Save All Answers" -- used by level-hub section buttons
     (Vocabulary, Reading, Listening, Writing, Speaking, Revision, …)
     and by individual lesson-page buttons. Unlike the Test Yourself
     save flow above (which only reads whatever is already on screen),
     this one first submits any exercise block in scope that hasn't
     been graded yet -- by clicking that block's own real Submit
     button -- so grading, the score UI, and mastery/progress
     recording all happen through the exact same path a student
     triggers by hand. It then reuses the same save/print summary
     used everywhere else on the site.
     --------------------------------------------------------------- */

  function submitUnsubmittedBlocksIn(roots) {
    roots.forEach(function (root) {
      root.querySelectorAll(".exercise-block").forEach(function (block) {
        var submitBtn = block.querySelector(".exercise-actions > button.btn--accent");
        if (submitBtn && submitBtn.style.display !== "none") submitBtn.click();
      });
    });
  }

  function collectAnswersInRoots(roots) {
    var exercises = [];
    roots.forEach(function (root) {
      root.querySelectorAll(".exercise-block").forEach(function (block) {
        var script = block.querySelector("script.exercise-data");
        if (!script) return;
        try {
          var data = JSON.parse(script.textContent);
          exercises.push(collectExerciseAnswers(block, data));
        } catch (e) {
          if (window.console) console.error("Could not collect answers for an exercise block", e);
        }
      });
    });
    return exercises;
  }

  function buildGenericPrintHeaderText(label) {
    var levelCode = (document.body.getAttribute("data-level-code") || "").trim();
    var parts = [];
    if (levelCode) parts.push(levelCode);
    parts.push(label);
    return parts.join(" - ");
  }

  // `roots` is an array because one logical page section can be split
  // across several sibling <section> elements with no id of their own
  // (e.g. the Listening group: an id="listening" intro section
  // followed by "Guided/Core/Extra Listening Practice" sub-sections) --
  // see addHubSectionSaveButtons below for how that group is built.
  function performGenericSave(roots, label) {
    submitUnsubmittedBlocksIn(roots);
    var exercises = collectAnswersInRoots(roots);
    var fakeData = { type: null, title: label + " — Saved Answers" };
    performSaveAnswers(document.body, fakeData, function () {
      var wrap = el("div", { class: "exercise-block saved-summary-root" });
      exercises.forEach(function (ex) { wrap.appendChild(buildExerciseSummaryNode(ex)); });
      return wrapWithPrintHeader(buildGenericPrintHeaderText(label), wrap);
    });
  }

  // Shared button factory for every "save this whole scope's answers"
  // button on the site -- level-hub TOC sections, Practice sections,
  // and Test Yourself topics all build their button through this one
  // function, so a fix or a feedback-behavior change here applies
  // everywhere at once. `label` defaults to the hub-section wording
  // ("Save All Topic Answers") so existing call sites are unaffected;
  // Practice/Test-Yourself call sites below pass "Save All Answers"
  // explicitly. Grading + saving already has its own visible feedback
  // (each block's score panel, then the native print/save dialog);
  // this adds a brief "Saved ✓" flash on the button itself as a
  // lightweight extra confirmation that doesn't require a toast/alert
  // system the rest of the site doesn't otherwise use for this.
  function buildSaveAllAnswersButton(ariaLabel, onClick, label) {
    label = label || "Save All Topic Answers";
    var btn = el("button", {
      type: "button",
      class: "btn btn--accent print-hidden save-all-answers-btn",
      text: label,
      "aria-label": ariaLabel,
    });
    var revertTimer = null;
    btn.addEventListener("click", function () {
      onClick();
      if (revertTimer) clearTimeout(revertTimer);
      btn.textContent = "Saved ✓";
      revertTimer = setTimeout(function () {
        btn.textContent = label;
        revertTimer = null;
      }, 1500);
    });
    return btn;
  }

  // Finds the .exercise-actions row of the last exercise-block within
  // `root` that actually has a Submit button -- i.e. the last *graded*
  // block, searching backwards through document order. A "writing"
  // block's actions row only ever has a "Save my answers" button (no
  // grading, so no Submit), so this skips over one should a Practice
  // section or Test Yourself topic ever end with one, rather than
  // assuming the very last DOM block is always a graded question.
  // Returns null if the scope has no graded exercise blocks at all.
  function findLastSubmitActionsRow(root) {
    var blocks = root.querySelectorAll(".exercise-block");
    for (var i = blocks.length - 1; i >= 0; i--) {
      var actions = blocks[i].querySelector(".exercise-actions");
      var firstBtn = actions ? actions.querySelector("button") : null;
      if (firstBtn && firstBtn.textContent === "Submit") return actions;
    }
    return null;
  }

  // Inserts `btn` as the row's second control, immediately after
  // Submit -- [Submit] [Save All Answers] -- rather than at the end
  // of the row (after Retry/Retry all/Save my answers, which only
  // reveal themselves once that one exercise has been graded). Unlike
  // those, the new button stays visible before, during and after that
  // exercise's own Submit/Retry cycle, since what it saves is the
  // whole section/topic, not just this one exercise.
  function insertBesideSubmit(actionsRow, btn) {
    var submitBtn = actionsRow.querySelector("button");
    if (submitBtn && submitBtn.nextSibling) {
      actionsRow.insertBefore(btn, submitBtn.nextSibling);
    } else {
      actionsRow.appendChild(btn);
    }
  }

  // Level-hub pages (levels/<level>.html, exactly one path segment) lay
  // out their TOC sections (#vocabulary, #reading, #listening, …) as
  // direct children of <main>. This must only run on those hub pages --
  // individual lesson pages (levels/<level>/<slug>.html) and Test
  // Yourself pages (…/test-yourself.html) also have id'd <section>s as
  // direct children of <main> (#practice; each .ty-topic), and those
  // are handled by addPracticeSaveAllButton / addTestYourselfSaveButtons
  // respectively -- running this here too would add a second,
  // differently-placed save button on top of theirs.
  //
  // On an actual hub page: #exercises (the Lessons card grid) and
  // #test-yourself (a card linking to the dedicated page) are skipped
  // by name; every other TOC section gets a button at its end, but
  // only if it actually contains at least one .exercise-block. The
  // Listening TOC section is special: on every level it's really an
  // id="listening" intro section followed by several un-id'd
  // "…Listening Practice" sub-sections that share its "section--listen"
  // class -- those are folded into the same group so the button (i)
  // saves every block in the whole Listening group and (ii) lands
  // after the group's last sub-section, not merely after the intro.
  var HUB_SECTION_SKIP_IDS = { exercises: true, "test-yourself": true };

  function isLevelHubPageUrl() {
    return /\/levels\/[^/]+\.html$/i.test(window.location.pathname);
  }

  function addHubSectionSaveButtons() {
    if (!isLevelHubPageUrl()) return;
    document.querySelectorAll("main > section[id]").forEach(function (anchorSection) {
      var id = anchorSection.id;
      if (HUB_SECTION_SKIP_IDS[id]) return;

      var group = [anchorSection];
      if (anchorSection.classList.contains("section--listen")) {
        var next = anchorSection.nextElementSibling;
        while (next && next.tagName === "SECTION" && !next.id && next.classList.contains("section--listen")) {
          group.push(next);
          next = next.nextElementSibling;
        }
      }

      var hasBlocks = group.some(function (s) { return s.querySelector(".exercise-block"); });
      if (!hasBlocks) return;

      var lastSection = group[group.length - 1];
      if (lastSection.querySelector(".save-all-answers-btn")) return;

      var heading = anchorSection.querySelector(".section__head h2, h2");
      var label = heading ? heading.textContent.trim() : (SECTION_LABELS[id] || "Section");

      var btn = buildSaveAllAnswersButton("Save all answers in the " + label + " section", function () {
        performGenericSave(group, label);
      });
      var wrap = el("div", { class: "lesson-nav", style: "justify-content:flex-start;border-top:none;margin-top:var(--space-md);" });
      wrap.appendChild(btn);
      var inner = lastSection.querySelector(":scope > .section__inner") || lastSection;
      inner.appendChild(wrap);
    });
  }

  // Individual lesson pages -- levels/<level>/<lesson-slug>.html, e.g.
  // levels/a1/simple-present-i.html -- have exactly one exercise-
  // bearing section, id="practice" (verified across every current
  // lesson page; a page with no such section, or none containing a
  // graded exercise, is simply left alone). Detecting it by that id
  // rather than by URL shape means this needs no per-page wiring and
  // keeps working for any lesson page added later, without also
  // matching a level-hub page's #exercises (a card grid, not graded
  // exercises) or a Test Yourself page's .ty-topic sections (handled
  // separately by addTestYourselfSaveButtons).
  //
  // The button is inserted beside the Practice section's own last
  // Submit button (via insertBesideSubmit) rather than appended after
  // the section, and saves every exercise block inside that section --
  // reusing the same performGenericSave used by the hub-section
  // buttons above, so grading any not-yet-submitted block, the score
  // UI, and mastery/progress recording all happen exactly as they
  // would if the student clicked each block's own Submit by hand.
  function addPracticeSaveAllButton() {
    var practice = document.getElementById("practice");
    if (!practice) return;
    if (practice.querySelector(".save-all-answers-btn")) return;
    var actionsRow = findLastSubmitActionsRow(practice);
    if (!actionsRow) return;

    var heading = practice.querySelector(".section__head h2, h2, h3");
    var label = heading ? heading.textContent.trim() : "Practice";

    var btn = buildSaveAllAnswersButton(
      "Save all answers in the " + label + " section",
      function () { performGenericSave([practice], label); },
      "Save All Answers"
    );
    insertBesideSubmit(actionsRow, btn);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // Minimal public API -- lets a page (today-review.html) build fresh
  // .exercise-block markup at runtime (e.g. for spaced-repetition due
  // items assembled from assets/data/exercise-items-index.json) and
  // have it graded by the exact same engine as every hand-authored
  // lesson page, instead of a second rendering implementation. Calling
  // init() again only re-scans .exercise-block elements currently in
  // the DOM and skips blocks it has already built
  // ([data-exercise-built]), so it is safe to call again after adding
  // new blocks.
  window.ExerciseEngine = { init: init, matchesAny: matchesAny, toleranceFor: toleranceFor };
})();
