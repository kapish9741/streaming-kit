// Live graphic: mounts compositions/<id>.html, fills it from /api/<id>, and replays its
// animation. Data is re-read before every play, so edits made in /admin show up on the
// next loop. With ?embed it waits for cctPlay(done) instead of looping (used by the reel).
(async function () {
  const id = document.body.dataset.composition;
  const length = Number(document.body.dataset.length);
  const html = await (await fetch("compositions/" + id + ".html")).text();
  const frag = new DOMParser().parseFromString(html, "text/html").querySelector("template").content;
  const script = frag.querySelector("script");
  script.remove();
  document.body.appendChild(document.importNode(frag, true));
  new Function(script.textContent)();
  const tl = window.__timelines[id];

  function set(key, v) {
    const el = document.querySelector('[data-var-text="' + key + '"]');
    if (el) el.textContent = v;
  }

  const apply = {
    standings(data) {
      if (!data.teams || !data.teams.length) return;
      const rows = data.teams
        .filter(t => t.name)
        .map(t => ({ ...t, total: t.place + t.fin }))
        .sort((a, b) => b.total - a.total || b.wwcd - a.wwcd || b.place - a.place || b.fin - a.fin ||
          (a.last || 99) - (b.last || 99));
      for (let i = 0; i < 16; i++) {
        const p = "t" + String(i + 1).padStart(2, "0"), t = rows[i];
        document.getElementById("std-row-" + (i + 1)).style.visibility = t ? "" : "hidden";
        if (!t) continue;
        set(p + "_team", t.name); set(p + "_wwcd", t.wwcd); set(p + "_place", t.place);
        set(p + "_fin", t.fin); set(p + "_total", t.total);
      }
    },
    async winner(data) {
      if (!data.team) return;
      set("tag", data.tag); set("team", data.team);
      set("finishes", data.finishes); set("place", data.place); set("total", data.total);
      // long names: shrink the 190px title until it fits its 1100px slot (measure in the real font)
      await document.fonts.load('190px "Anton CCT"');
      const el = document.getElementById("win-team");
      for (let size = 190; size >= 60; size -= 10) {
        el.style.fontSize = size + "px";
        if (el.scrollWidth <= 1050) break;
      }
    },
  };

  async function load() {
    try {
      const r = await fetch("/api/" + id, { cache: "no-store" });
      const data = r.ok ? await r.json() : null;
      if (data) await apply[id](data);
    } catch (e) { /* keep what is on screen */ }
  }

  function play(done) {
    load().then(() => {
      tl.seek(0).play();
      gsap.delayedCall(length, () => { tl.pause(); done(); });
    });
  }

  tl.seek(0);
  if (new URLSearchParams(location.search).has("embed")) {
    window.cctPlay = play;
  } else {
    (function loop() { play(loop); })();
  }
})();
