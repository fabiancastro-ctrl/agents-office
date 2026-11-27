/* ---------- 6 · Legibilidad ---------- */
// Tamaño del texto (tarjetas, métricas, paneles y globos del mapa) y alto contraste. Son de este navegador: cada quien
// ve la oficina como le resulte cómoda, sin cambiarla para los demás. El mapa no se escala (sus medidas son el dibujo).
// FZ_BASE is the real size of «Aa 100 %»: the bare type scale read too small next to a terminal, so the default is bigger.
// The steps are relative to it (85 % is about the old default). Stored under a new key so old choices do not shrink it.
const FZ_BASE = 1.15;
const FZ_STEPS = [0.85, 1, 1.15, 1.3];
const legib = { fz: 1, hc: false };
try {
  const f = Number(localStorage.getItem('office.fz2'));
  if (FZ_STEPS.includes(f)) legib.fz = f;
  legib.hc = localStorage.getItem('office.hc') === '1';
} catch {
  /* sin almacenamiento: tamaño normal */
}
function applyLegib() {
  const root = document.documentElement;
  root.dataset.fz = '';
  root.style.setProperty('--fz', String(Math.round(FZ_BASE * legib.fz * 1000) / 1000));
  root.classList.toggle('hc', legib.hc);
  $('#btn-fz').textContent = `Aa ${Math.round(legib.fz * 100)} %`;
  $('#btn-hc').setAttribute('aria-pressed', String(legib.hc));
  $('#btn-hc').classList.toggle('on', legib.hc);
  if (typeof declutterBubbles === 'function') declutterBubbles(); // los globos cambian de tamaño: se reacomodan
}
$('#btn-fz').addEventListener('click', e => {
  const i = FZ_STEPS.indexOf(legib.fz),
    step = e.shiftKey ? -1 : 1; // Shift + click: smaller
  legib.fz = FZ_STEPS[(i + step + FZ_STEPS.length) % FZ_STEPS.length];
  try {
    localStorage.setItem('office.fz2', String(legib.fz));
  } catch {
    /* sin almacenamiento */
  }
  applyLegib();
});
$('#btn-hc').addEventListener('click', () => {
  legib.hc = !legib.hc;
  try {
    localStorage.setItem('office.hc', legib.hc ? '1' : '0');
  } catch {
    /* sin almacenamiento */
  }
  applyLegib();
});
applyLegib();

/* ---------- Modo ligero ---------- */
// Quiets the decorative gestures (CSS: html.light, same list as html.calm) so a busy office stays smooth. Three choices stored
// like the other appearance settings: auto (default: 6+ robots, or sustained long tasks seen by this page), on, off.
// html.calm is the same rest for «nobody is looking»: hidden tab, map off screen (IntersectionObserver on #map).
const LIGHT_ROBOTS = 6;
try {
  const m = localStorage.getItem('office.light');
  if (['auto', 'on', 'off'].includes(m)) calm.mode = m;
} catch {
  /* sin almacenamiento: automático */
}
function refreshCalm() {
  const light = calm.mode === 'on' || (calm.mode === 'auto' && (st.robots.size >= LIGHT_ROBOTS || calm.heavy)),
    paused = document.hidden || calm.paused;
  const root = document.documentElement;
  if (root.classList.contains('light') !== light) root.classList.toggle('light', light);
  if (root.classList.contains('calm') !== paused) root.classList.toggle('calm', paused);
  calm.light = light;
}
$('#sel-light').value = calm.mode;
$('#sel-light').addEventListener('change', e => {
  calm.mode = e.target.value;
  try {
    localStorage.setItem('office.light', calm.mode);
  } catch {
    /* sin almacenamiento */
  }
  refreshCalm();
});
document.addEventListener('visibilitychange', refreshCalm);
if ('IntersectionObserver' in window)
  new IntersectionObserver(es => {
    calm.paused = !es[es.length - 1].isIntersecting;
    refreshCalm();
  }).observe(MAP);
// Sustained long tasks (8+ of 50 ms or more in 10 s, after the first 10 s of load) turn the automatic mode on until reload.
try {
  const longs = [];
  new PerformanceObserver(list => {
    const now = performance.now();
    if (now < 10e3) return;
    for (const e of list.getEntries()) longs.push(e.startTime);
    while (longs.length && longs[0] < now - 10e3) longs.shift();
    if (longs.length >= 8 && !calm.heavy) {
      calm.heavy = true;
      refreshCalm();
    }
  }).observe({ type: 'longtask', buffered: false });
} catch {
  /* sin soporte de tareas largas */
}
setInterval(refreshCalm, 2000); // the robot count changes with events: cheap to look again
refreshCalm();
