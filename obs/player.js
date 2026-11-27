// Plays a list of clips forever with no gap. Two <video> layers take turns:
// the next clip is loaded and paused on frame 0 while the current one plays.
// A "live:<name>" entry is the page in the #live-<name> iframe, which exposes cctPlay(done).
(function () {
  const list = (document.body.dataset.playlist || "").split(",").map(s => s.trim()).filter(Boolean);
  const layers = [document.getElementById("a"), document.getElementById("b")];
  const frames = [...document.querySelectorAll("iframe")];
  const isLive = s => s.startsWith("live:");
  function load(v, src) { v.dataset.src = src; v.src = "media/" + src + ".webm"; v.load(); }
  function show(el) { layers.concat(frames).forEach(x => { x.style.opacity = x === el ? "1" : "0"; }); }
  if (list.length === 1) {
    const v = layers[0]; v.loop = true; load(v, list[0]); show(v);
    v.play().catch(() => {}); return;
  }
  function preload(src, busy) {
    if (isLive(src) || layers.some(v => v.dataset.src === src)) return;
    load(layers.find(v => v !== busy), src);
  }
  function play(i) {
    const src = list[i], next = (i + 1) % list.length;
    if (isLive(src)) {
      const frame = document.getElementById("live-" + src.slice(5)), w = frame.contentWindow;
      if (!w.cctPlay) return setTimeout(() => play(i), 100);
      preload(list[next], null);
      show(frame);
      w.cctPlay(() => play(next));
      return;
    }
    let v = layers.find(l => l.dataset.src === src);
    if (!v) { v = layers[0]; load(v, src); }
    v.currentTime = 0;
    v.onended = () => play(next);
    v.play().catch(() => {});
    show(v);
    preload(list[next], v);
  }
  play(0);
})();
