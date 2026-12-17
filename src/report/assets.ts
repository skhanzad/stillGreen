/** Inline CSS and JS for the offline report. No remote fonts, scripts or images. */
export const STYLES = `
:root{--paper:#f3efe6;--paper-2:#ebe5d8;--ink:#17140f;--muted:#6d6555;--rule:#cfc6b3;--red:#b3261e;--red-soft:#f6dcd6;
--green:#1f6b45;--green-soft:#d8eadd;--amber:#a15c00;--amber-soft:#f8e7c4;--blue:#24477a;
--serif:"Iowan Old Style","Charter","Palatino Linotype",Palatino,"Book Antiqua",Georgia,serif;
--mono:ui-monospace,"SF Mono","JetBrains Mono","Cascadia Code",Menlo,Consolas,monospace}
*{box-sizing:border-box}
html{background:var(--paper);color:var(--ink)}
body{margin:0;font:15px/1.55 var(--serif);background:
 radial-gradient(1200px 600px at 85% -10%,rgba(179,38,30,.06),transparent 60%),
 repeating-linear-gradient(0deg,transparent 0 31px,rgba(23,20,15,.035) 31px 32px),var(--paper)}
a{color:var(--blue)}
code,pre,.mono{font-family:var(--mono);font-size:12.5px}
.sheet{max-width:1240px;margin:0 auto;padding:36px 40px 80px}
.masthead{display:grid;grid-template-columns:1fr auto;gap:24px;align-items:end;border-bottom:3px double var(--ink);padding-bottom:18px}
.kicker{font:600 11px/1 var(--mono);letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
h1{font-size:40px;line-height:1.08;margin:10px 0 0;font-weight:700;letter-spacing:-.01em;max-width:860px}
h2{font-size:26px;margin:0;line-height:1.15}
h3{font:600 11px/1 var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--muted);margin:26px 0 10px}
.case{font:12px/1.7 var(--mono);text-align:right;color:var(--muted)}
.case b{color:var(--ink)}
.stamp{display:inline-block;font:800 15px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;padding:9px 14px;border:3px solid currentColor;
 border-radius:4px;transform:rotate(-3deg);box-shadow:inset 0 0 0 2px var(--paper),inset 0 0 0 3px currentColor;opacity:.92;white-space:nowrap}
.stamp.confirmed_dependency,.stamp.error{color:var(--red)}
.stamp.no_dependency_observed,.stamp.clean{color:var(--green)}
.stamp.inconclusive,.stamp.incomplete,.stamp.not_evaluated{color:var(--amber)}
.stamp.approved{color:var(--blue)}
.summary-strip{display:grid;grid-template-columns:repeat(6,1fr);border:1px solid var(--ink);margin:22px 0 8px;background:rgba(255,255,255,.35)}
.summary-strip div{padding:10px 14px;border-right:1px solid var(--rule)}
.summary-strip div:last-child{border-right:0}
.summary-strip .n{font:700 26px/1.1 var(--serif)}
.summary-strip .l{font:600 10px/1.2 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.finding{margin-top:40px;padding-top:26px;border-top:1px solid var(--ink);animation:rise .5s ease both}
.finding-head{display:grid;grid-template-columns:auto 1fr;gap:22px;align-items:center}
.finding-head .meta{font:12px/1.6 var(--mono);color:var(--muted)}
.finding-head .meta b{color:var(--ink)}
.reason{margin:14px 0 0;font-size:17px;max-width:900px}
.reason strong{background:linear-gradient(transparent 60%,var(--red-soft) 60%)}
.exhibits{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:22px;margin-top:18px}
.exhibit{background:#fff;border:1px solid var(--ink);box-shadow:6px 6px 0 var(--paper-2);position:relative}
.exhibit header{display:flex;justify-content:space-between;align-items:baseline;padding:9px 12px;border-bottom:1px solid var(--ink);font:12px/1.3 var(--mono)}
.exhibit header .tag{font-weight:800;letter-spacing:.12em}
.exhibit.a header .tag{color:var(--green)}
.exhibit.b header .tag{color:var(--red)}
.exhibit video,.exhibit img{display:block;width:100%;aspect-ratio:16/9;object-fit:contain;background:#111}
.missing{display:grid;place-items:center;aspect-ratio:16/9;background:repeating-linear-gradient(45deg,var(--amber-soft) 0 12px,#fff 12px 24px);font:13px var(--mono);color:var(--amber);text-align:center;padding:20px}
.exhibit figcaption{padding:8px 12px;font:12px/1.45 var(--mono);color:var(--muted);border-top:1px dashed var(--rule)}
.status{font:700 11px/1 var(--mono);padding:3px 7px;border-radius:3px;letter-spacing:.06em;white-space:nowrap}
.status.passed{background:var(--green-soft);color:var(--green)}
.status.failed,.status.timedOut{background:var(--red-soft);color:var(--red)}
.status.other{background:var(--amber-soft);color:var(--amber)}
.deck{border:1px solid var(--ink);border-top:0;background:var(--ink);color:var(--paper);padding:12px 14px;display:grid;gap:10px}
.controls{display:flex;gap:10px;align-items:center;font:12px var(--mono)}
.controls button{font:700 12px var(--mono);background:var(--paper);color:var(--ink);border:0;padding:7px 12px;border-radius:3px;cursor:pointer}
.controls button:hover{background:#fff}
.controls button.active{background:var(--red);color:#fff}
.controls input[type=range]{flex:1;accent-color:var(--red)}
.controls .clock{min-width:110px;text-align:right}
.lanes{display:grid;gap:6px}
.lane{display:grid;grid-template-columns:96px 1fr;align-items:center;gap:10px}
.lane .label{font:10px var(--mono);letter-spacing:.1em;opacity:.75;text-transform:uppercase}
.lane .track{position:relative;height:18px;background:rgba(243,239,230,.1);border-radius:2px}
.lane button.mark{position:absolute;top:2px;height:14px;width:4px;border:0;border-radius:1px;padding:0;cursor:pointer;background:rgba(243,239,230,.8);transform:translateX(-2px)}
.lane button.mark.patch{background:#e9b949;width:6px}
.lane button.mark.fail{background:#ff5a4f;width:6px}
.lane .playhead{position:absolute;top:-3px;bottom:-3px;width:2px;background:#ff5a4f;pointer-events:none;left:0}
.sync{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font:11px var(--mono)}
.sync .hint{opacity:.7;margin-right:4px;letter-spacing:.08em;text-transform:uppercase;font-size:10px}
.sync button{font:11px var(--mono);border:1px solid rgba(243,239,230,.35);background:transparent;color:var(--paper);padding:4px 8px;border-radius:3px;cursor:pointer}
.sync button:hover{background:rgba(243,239,230,.12)}
.sync button.patch{border-color:#e9b949;color:#f3d27a}
.sync button.fail{border-color:#ff5a4f;color:#ffb3ad}
.grid2{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:22px}
.grid2>*,.exhibits>*{min-width:0}
.source{background:#fff;border:1px solid var(--ink);overflow:auto;max-height:520px}
.source table{border-collapse:collapse;width:100%}
.source td{padding:0 12px;font:12.5px/1.65 var(--mono);white-space:pre;vertical-align:top}
.source td.n{color:var(--muted);text-align:right;user-select:none;border-right:1px solid var(--rule);width:1%}
.source tr.patch td{background:#fbeed0}
.source tr.patch td:last-child{text-decoration:line-through;text-decoration-color:rgba(179,38,30,.55)}
.source tr.fail td{background:var(--red-soft)}
.source tr.note td{background:var(--red);color:#fff;font-weight:700;white-space:normal}
.source tr.note .note-text{position:sticky;left:12px;max-width:calc((min(100vw,1160px) - 22px)/2 - 96px)}
pre.diff{background:#fff;border:1px solid var(--ink);padding:12px 14px;margin:0;overflow:auto;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
pre.diff .del{color:var(--red);display:block;background:var(--red-soft)}
pre.diff .add{color:var(--green);display:block;background:var(--green-soft)}
pre.diff .hunk{color:var(--blue);display:block}
table.attempts{width:100%;border-collapse:collapse;font:12px/1.5 var(--mono);background:#fff;border:1px solid var(--ink)}
table.attempts th{text-align:left;font-weight:700;letter-spacing:.08em;text-transform:uppercase;font-size:10px;color:var(--muted);border-bottom:1px solid var(--ink);padding:8px}
table.attempts td{border-bottom:1px solid var(--rule);padding:7px 8px;vertical-align:top}
.list{list-style:none;margin:0;padding:0;border-top:1px solid var(--ink)}
.list li{display:grid;grid-template-columns:140px 170px 1fr;gap:16px;padding:10px 0;border-bottom:1px solid var(--rule);font-size:14px}
.list .k{font:700 11px/1.5 var(--mono);text-transform:uppercase;letter-spacing:.08em}
.list .k.unsupported{color:var(--amber)} .list .k.review{color:var(--blue)}
.list code{display:block;margin-top:4px;color:var(--muted);white-space:pre-wrap}
.kv{display:grid;grid-template-columns:repeat(3,1fr);gap:0;border:1px solid var(--ink);background:rgba(255,255,255,.35)}
.kv div{padding:8px 12px;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);font:12px/1.5 var(--mono)}
.kv span{display:block;font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.notice{font-size:13px;color:var(--muted);margin:4px 0}
.callout{border-left:4px solid var(--blue);background:rgba(36,71,122,.06);padding:10px 14px;font-size:14px}
pre.approve{background:var(--ink);color:var(--paper);padding:12px 14px;overflow:auto;border-radius:3px}
footer{margin-top:60px;border-top:3px double var(--ink);padding-top:14px;font:12px/1.6 var(--mono);color:var(--muted)}
@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (max-width:900px){.source tr.note .note-text{max-width:calc(100vw - 150px)}.exhibits,.grid2{grid-template-columns:1fr}.summary-strip{grid-template-columns:repeat(3,1fr)}.list li{grid-template-columns:1fr}}
@media print{.deck{display:none}body{background:#fff}}
`;

/** Linked playback: one scrubber drives both recordings; step markers seek each video to its own matching step. */
export const SCRIPT = `
(function(){
  var data = JSON.parse(document.getElementById('pw-audit-data').textContent);
  function fmt(t){ if(!isFinite(t)) t = 0; return t.toFixed(2) + 's'; }
  document.querySelectorAll('[data-finding]').forEach(function(root){
    var info = data.findings[root.getAttribute('data-finding')];
    if(!info) return;
    var a = root.querySelector('video[data-run="a"]'), b = root.querySelector('video[data-run="b"]');
    var range = root.querySelector('input[type=range]'), clock = root.querySelector('.clock');
    var playBtn = root.querySelector('[data-act=play]');
    var heads = root.querySelectorAll('.playhead');
    var vids = [a,b].filter(Boolean);
    if(!vids.length) return;
    var span = Math.max(info.spanMs/1000, 0.5);
    function dur(v){ return v && isFinite(v.duration) && v.duration > 0 ? v.duration : span; }
    function total(){ return Math.max(span, vids.reduce(function(m,v){ return Math.max(m, dur(v)); }, 0)); }
    function seek(t){ vids.forEach(function(v){ v.currentTime = Math.min(t, Math.max(dur(v) - 0.05, 0)); }); paint(t); }
    function paint(t){ range.value = String(t / total() * 1000); clock.textContent = fmt(t) + ' / ' + fmt(total());
      heads.forEach(function(h){ h.style.left = (t / total() * 100) + '%'; }); }
    function now(){ return Math.max.apply(null, vids.map(function(v){ return v.currentTime; })); }
    playBtn.addEventListener('click', function(){
      var playing = vids.some(function(v){ return !v.paused && !v.ended; });
      if(playing){ vids.forEach(function(v){ v.pause(); }); playBtn.textContent = '▶ Play both'; playBtn.classList.remove('active'); return; }
      if(now() >= total() - 0.1) seek(0);
      vids.forEach(function(v){ if(v.currentTime < dur(v) - 0.05) v.play(); });
      playBtn.textContent = '❚❚ Pause'; playBtn.classList.add('active');
    });
    root.querySelector('[data-act=restart]').addEventListener('click', function(){ seek(0); });
    root.querySelectorAll('[data-rate]').forEach(function(btn){ btn.addEventListener('click', function(){
      vids.forEach(function(v){ v.playbackRate = Number(btn.getAttribute('data-rate')); });
      root.querySelectorAll('[data-rate]').forEach(function(o){ o.classList.toggle('active', o === btn); });
    }); });
    range.addEventListener('input', function(){ seek(Number(range.value) / 1000 * total()); });
    vids.forEach(function(v){
      v.addEventListener('timeupdate', function(){ paint(now()); });
      v.addEventListener('ended', function(){ if(vids.every(function(x){ return x.ended || x.currentTime >= dur(x) - 0.05; })){ playBtn.textContent = '▶ Play both'; playBtn.classList.remove('active'); } });
      v.addEventListener('loadedmetadata', function(){ root.querySelectorAll('.mark').forEach(place); paint(now()); });
    });
    if(a && b){ a.addEventListener('timeupdate', function(){
      if(!a.paused && !b.paused && !b.ended && Math.abs(b.currentTime - a.currentTime) > 0.25 && a.currentTime < dur(b)) b.currentTime = a.currentTime;
    }); }
    function place(m){ m.style.left = (Number(m.getAttribute('data-at')) / 1000 / total() * 100) + '%'; }
    function jump(line, occ){
      // Seek each recording to its own occurrence of the same source line; if a run never got there, show its end.
      var shown = 0;
      [['a', a], ['b', b]].forEach(function(pair){
        var v = pair[1]; if(!v) return;
        var match = root.querySelector('.lane[data-run="' + pair[0] + '"] .mark[data-line="' + line + '"][data-occ="' + occ + '"]');
        var target = match ? Number(match.getAttribute('data-at')) / 1000 + 0.05 : dur(v) - 0.05;
        v.pause(); v.currentTime = Math.min(Math.max(target, 0), Math.max(dur(v) - 0.05, 0)); shown = Math.max(shown, v.currentTime);
      });
      playBtn.textContent = '▶ Play both'; playBtn.classList.remove('active');
      paint(shown);
    }
    root.querySelectorAll('.mark').forEach(function(m){
      place(m);
      m.addEventListener('click', function(){ jump(m.getAttribute('data-line'), m.getAttribute('data-occ')); });
    });
    root.querySelectorAll('.sync button').forEach(function(btn){
      btn.addEventListener('click', function(){ jump(btn.getAttribute('data-line'), btn.getAttribute('data-occ')); });
    });
    paint(0);
  });
})();
`;
