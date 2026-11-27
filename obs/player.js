// Plays a list of clips forever with no gap. Two <video> layers take turns:
// the next clip is loaded and paused on frame 0 while the current one plays.
(function () {
  const list = (document.body.dataset.playlist || "").split(",").map(s => s.trim()).filter(Boolean);
  const layers = [document.getElementById("a"), document.getElementById("b")];
  let i = 0, cur = 0;
  function load(v, src) { v.src = "media/" + src + ".webm"; v.load(); }
  function show(v, on) { v.style.opacity = on ? "1" : "0"; }
  if (list.length === 1) {
    const v = layers[0]; v.loop = true; load(v, list[0]); show(v, true);
    v.play().catch(() => {}); return;
  }
  load(layers[0], list[0]); load(layers[1], list[1 % list.length]);
  show(layers[0], true); show(layers[1], false);
  layers.forEach(v => v.addEventListener("ended", () => {
    if (v !== layers[cur]) return;
    const next = layers[1 - cur];
    next.currentTime = 0;
    next.play().catch(() => {});
    show(next, true); show(v, false);
    cur = 1 - cur; i = (i + 1) % list.length;
    load(v, list[(i + 1) % list.length]);
  }));
  layers[0].play().catch(() => {});
})();
