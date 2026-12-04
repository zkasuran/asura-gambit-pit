"use strict";
(function () {
  var CFG = window.CHESS_CONFIG || {};
  var SNAP = Array.isArray(window.PUZZLES_SNAPSHOT) ? window.PUZZLES_SNAPSHOT : [];

  var SEL = {
    puzzleCount: "0x7194bb90",
    getPuzzle: "0x1f2d8b46",
    records: "0x469e9067"
  };
  var SOLVED_TOPIC = "0x3f2729211c486c724321849750239657244e304a4a782b022c378e9712515d49";

  var GLYPH = { 1: "\u265F", 2: "\u265E", 3: "\u265D", 4: "\u265C", 5: "\u265B", 6: "\u265A" };

  // ---------- theme ----------
  var root = document.documentElement;
  function paintTheme() {
    var dark = root.getAttribute("data-theme") === "dark";
    var icon = document.getElementById("themeIcon");
    var label = document.getElementById("themeLabel");
    var btn = document.getElementById("themeToggle");
    if (icon) icon.textContent = dark ? "\u2600" : "\u263D";
    if (label) label.textContent = dark ? "Light" : "Dark";
    if (btn) btn.setAttribute("aria-pressed", dark ? "true" : "false");
  }
  document.getElementById("themeToggle").addEventListener("click", function () {
    var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem("theme", next); } catch (e) {}
    paintTheme();
  });
  paintTheme();

  // ---------- nav: hover, focus, tap, escape ----------
  var cats = Array.prototype.slice.call(document.querySelectorAll(".cat[data-cat]"));
  function closeAll(except) {
    cats.forEach(function (c) {
      if (c === except) return;
      c.setAttribute("data-open", "false");
      var b = c.querySelector("button");
      if (b) b.setAttribute("aria-expanded", "false");
    });
  }
  cats.forEach(function (c) {
    var btn = c.querySelector("button");
    c.addEventListener("mouseenter", function () { open(c); });
    c.addEventListener("mouseleave", function () { setOpen(c, false); });
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      var isOpen = c.getAttribute("data-open") === "true";
      closeAll(c);
      setOpen(c, !isOpen);
    });
    btn.addEventListener("focus", function () { open(c); });
    c.querySelectorAll(".menu a").forEach(function (a) {
      a.addEventListener("click", function () { setOpen(c, false); });
    });
  });
  function open(c) { closeAll(c); setOpen(c, true); }
  function setOpen(c, v) {
    c.setAttribute("data-open", v ? "true" : "false");
    var b = c.querySelector("button");
    if (b) b.setAttribute("aria-expanded", v ? "true" : "false");
  }
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeAll(null); });
  document.addEventListener("click", function (e) {
    if (!e.target.closest(".cat[data-cat]")) closeAll(null);
  });

  var ham = document.getElementById("hamburger");
  var mm = document.getElementById("mobileMenu");
  ham.addEventListener("click", function () {
    var open = mm.classList.toggle("open");
    ham.setAttribute("aria-expanded", open ? "true" : "false");
  });
  mm.querySelectorAll("a").forEach(function (a) {
    a.addEventListener("click", function () { mm.classList.remove("open"); ham.setAttribute("aria-expanded", "false"); });
  });

  // ---------- board ----------
  function decode(b0, b1) {
    var hex = (b0 || "").replace(/^0x/, "") + (b1 || "").replace(/^0x/, "");
    var sq = new Array(64).fill(0);
    for (var i = 0; i < 64 && (i * 2 + 1) < hex.length; i++) {
      sq[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
    }
    return sq;
  }
  function renderBoard(sq) {
    var el = document.getElementById("board");
    el.textContent = "";
    for (var dr = 7; dr >= 0; dr--) {
      for (var f = 0; f < 8; f++) {
        var idx = dr * 8 + f;
        var cell = document.createElement("div");
        cell.className = "sq " + (((f + dr) % 2 === 0) ? "d" : "l");
        var code = sq[idx] || 0;
        if (code) {
          var span = document.createElement("span");
          span.className = "pc " + (code <= 6 ? "w" : "b");
          span.textContent = GLYPH[code <= 6 ? code : code - 8] || "";
          cell.appendChild(span);
        }
        el.appendChild(cell);
      }
    }
  }

  var current = 0;
  function showPuzzle(i) {
    if (i < 0 || i >= SNAP.length) return;
    current = i;
    var p = SNAP[i];
    renderBoard(decode(p.b0, p.b1));
    document.getElementById("board").setAttribute("aria-label", "Chess position: " + p.name);
    document.getElementById("puzzleName").textContent = "Puzzle " + (i + 1);
    document.getElementById("puzzleWho").textContent = (p.whiteToMove ? "White" : "Black") + " to move, mate in one";
    Array.prototype.forEach.call(document.querySelectorAll("#puzzlebar .chip"), function (c, idx) {
      c.setAttribute("aria-pressed", idx === i ? "true" : "false");
    });
  }

  function buildChips() {
    var bar = document.getElementById("puzzlebar");
    var grid = document.getElementById("puzzleGrid");
    bar.textContent = ""; grid.textContent = "";
    SNAP.forEach(function (p, i) {
      var chip = document.createElement("button");
      chip.className = "chip"; chip.setAttribute("role", "tab");
      chip.setAttribute("aria-pressed", i === 0 ? "true" : "false");
      chip.textContent = "#" + (i + 1);
      chip.addEventListener("click", function () { showPuzzle(i); });
      bar.appendChild(chip);

      var card = document.createElement("div");
      card.className = "card";
      var h = document.createElement("h3"); h.textContent = "Puzzle " + (i + 1);
      var who = document.createElement("p"); who.textContent = (p.whiteToMove ? "White" : "Black") + " to move, mate in one.";
      var solvers = document.createElement("p"); solvers.className = "muted"; solvers.id = "solvers-" + (i + 1);
      solvers.style.marginTop = "6px"; solvers.textContent = "";
      var btn = document.createElement("button"); btn.className = "btn ghost"; btn.style.marginTop = "12px";
      btn.textContent = "Show on board";
      btn.addEventListener("click", function () { showPuzzle(i); document.getElementById("top").scrollIntoView(); });
      card.appendChild(h); card.appendChild(who); card.appendChild(solvers); card.appendChild(btn);
      grid.appendChild(card);
    });
  }

  // ---------- live reads (BNB Chain), gated on a deployed ladder ----------
  function rpc(method, params) {
    var ctrl = new AbortController();
    var t = setTimeout(function () { ctrl.abort(); }, 6000);
    return fetch(CFG.rpc, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params }),
      signal: ctrl.signal
    }).then(function (r) { return r.json(); }).then(function (j) {
      clearTimeout(t);
      if (!j || typeof j.result === "undefined") throw new Error("bad rpc");
      return j.result;
    });
  }
  function isAddr(a) { return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a); }
  function pad(hex) { hex = hex.replace(/^0x/, ""); return "0".repeat(64 - hex.length) + hex; }
  function callLadder(data) { return rpc("eth_call", [{ to: CFG.ladder, data: data }, "latest"]); }
  function hexToInt(h) { return parseInt(h, 16) || 0; }

  function augmentSolvers() {
    SNAP.forEach(function (p, i) {
      var id = i + 1;
      callLadder(SEL.getPuzzle + pad(id.toString(16))).then(function (res) {
        var raw = (res || "").replace(/^0x/, "");
        if (raw.length < 256) return;
        var solvers = hexToInt(raw.substr(192, 64)); // 4th word
        var el = document.getElementById("solvers-" + id);
        if (el) el.textContent = solvers + (solvers === 1 ? " solver" : " solvers");
      }).catch(function () {});
    });
  }

  function loadLadder() {
    var body = document.getElementById("ladderBody");
    var note = document.getElementById("ladderNote");
    rpc("eth_getLogs", [{ address: CFG.ladder, fromBlock: "0x0", toBlock: "latest", topics: [SOLVED_TOPIC] }])
      .then(function (logs) {
        if (!Array.isArray(logs)) throw new Error("bad logs");
        var seen = {};
        logs.forEach(function (l) {
          if (l && l.topics && l.topics[1]) {
            var a = "0x" + l.topics[1].slice(-40);
            if (isAddr(a)) seen[a.toLowerCase()] = a;
          }
        });
        var addrs = Object.keys(seen).slice(0, 50).map(function (k) { return seen[k]; });
        if (!addrs.length) { note.textContent = "No solves yet. Be the first."; return; }
        return Promise.all(addrs.map(function (a) {
          return callLadder(SEL.records + pad(a.replace(/^0x/, ""))).then(function (res) {
            var raw = (res || "").replace(/^0x/, "");
            return {
              a: a,
              solved: hexToInt(raw.substr(0, 64)),
              streak: hexToInt(raw.substr(64, 64)),
              best: hexToInt(raw.substr(128, 64))
            };
          });
        })).then(function (rows) {
          rows.sort(function (x, y) { return y.solved - x.solved || y.best - x.best; });
          body.textContent = "";
          rows.forEach(function (r) {
            var tr = document.createElement("tr");
            tr.appendChild(td(r.a.slice(0, 6) + "\u2026" + r.a.slice(-4), "Player"));
            tr.appendChild(td(String(r.solved), "Solved", true));
            tr.appendChild(td(String(r.streak), "Streak", true));
            tr.appendChild(td(String(r.best), "Best", true));
            body.appendChild(tr);
          });
        });
      })
      .catch(function () { note.textContent = "Could not reach BNB Chain. Try again shortly."; });
  }
  function td(text, label, num) {
    var c = document.createElement("td");
    c.textContent = text; if (label) c.setAttribute("data-label", label);
    if (num) c.className = "num"; return c;
  }

  // ---------- boot ----------
  buildChips();
  showPuzzle(0);

  if (isAddr(CFG.ladder)) {
    document.getElementById("addrLadder").textContent = CFG.ladder;
    if (isAddr(CFG.agentId)) document.getElementById("addrAgent").textContent = CFG.agentId;
    augmentSolvers();
    loadLadder();
  } else {
    var b = document.getElementById("liveBanner");
    b.hidden = false;
    b.textContent = "Launching on BNB Chain. The board below is the real puzzle set. The live ladder opens the moment the contract is deployed.";
    document.getElementById("ladderNote").textContent = "The ladder opens when the contract goes live on BNB Chain.";
  }
})();
