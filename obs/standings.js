// Live standings: mounts compositions/standings.html, fills it from /api/standings,
// and replays its 12 s animation. Data is re-read before every play, so edits made
// in /admin show up on the next loop. With ?embed it waits for cctPlay() (used by the reel).
(async function () {
  const LEN = 12;
  const html = await (await fetch("compositions/standings.html")).text();
  const frag = new DOMParser().parseFromString(html, "text/html").querySelector("template").content;
  const script = frag.querySelector("script");
  script.remove();
  document.body.appendChild(document.importNode(frag, true));
  new Function(script.textContent)();
  const tl = window.__timelines.standings;

  function rank(teams) {
    return teams
      .filter(t => t.name)
      .map(t => ({ ...t, total: t.place + t.fin }))
      .sort((a, b) => b.total - a.total || b.wwcd - a.wwcd || b.place - a.place || b.fin - a.fin);
  }

  function set(id, v) {
    const el = document.querySelector('[data-var-text="' + id + '"]');
    if (el) el.textContent = v;
  }

  function apply(teams) {
    const rows = rank(teams);
    for (let i = 0; i < 16; i++) {
      const p = "t" + String(i + 1).padStart(2, "0"), t = rows[i];
      document.getElementById("std-row-" + (i + 1)).style.visibility = t ? "" : "hidden";
      if (!t) continue;
      set(p + "_team", t.name); set(p + "_wwcd", t.wwcd); set(p + "_place", t.place);
      set(p + "_fin", t.fin); set(p + "_total", t.total);
    }
  }

  async function load() {
    try {
      const r = await fetch("/api/standings", { cache: "no-store" });
      const data = r.ok ? await r.json() : null;
      if (data && data.teams && data.teams.length) apply(data.teams);
    } catch (e) { /* keep what is on screen */ }
  }

  function play(done) {
    load().then(() => {
      tl.seek(0).play();
      gsap.delayedCall(LEN, () => { tl.pause(); done(); });
    });
  }

  tl.seek(0);
  if (new URLSearchParams(location.search).has("embed")) {
    window.cctPlay = play;
  } else {
    (function loop() { play(loop); })();
  }
})();
