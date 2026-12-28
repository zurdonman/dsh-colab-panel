/* ============================================================
   Ejecución EN VIVO: streaming de toda salida al panel.
   - Cualquier ejecución (celda, script DSH, comando del agente)
     aparece en la vista "Ejecución" y en el "Registro" mientras corre.
   - Barra de progreso 0-100 % + latido (nunca parece colgado).
   Se carga DESPUÉS de app.js y sobrescribe refreshExecView/logOutput.
   ============================================================ */

state.execSeen = state.execSeen || {id: null, len: 0, text: '', pending: '', done: false, lastAt: 0};
state.execLast = null;

function execPushLog(text) {
  const t = String(text == null ? '' : text).replace(NOISE_RE, '').replace(/\n{3,}/g, '\n\n');
  if (!t.trim()) return;
  state.logs.push(t);
  const el = document.getElementById('logs');
  if (el) el.textContent = state.logs.join('\n');
  const lview = document.getElementById('view-logs');
  if (lview && lview.classList.contains('active')) el.scrollTop = el.scrollHeight;
}

function execDetectProgress(text) {
  const t = String(text || '');
  let pct = null, step = '';
  const pm = [...t.matchAll(/(\d{1,3}(?:[.,]\d+)?)\s*%/g)];
  if (pm.length) pct = Math.max(0, Math.min(100, parseFloat(pm[pm.length - 1][1].replace(',', '.'))));
  const sms = [...t.matchAll(/(?:step|paso)\s*(\d+)\s*(?:\/\s*(\d+)|de\s+(\d+))/gi)];
  const sm = sms.length ? sms[sms.length - 1] : null;
  if (sm) {
    const cur = Number(sm[1]), tot = Number(sm[2] || sm[3] || 0);
    step = 'paso ' + cur + (tot ? '/' + tot : '');
    if (pct === null && tot) pct = Math.round(100 * cur / tot);
  }
  if (pct === null) {
    const rm = t.match(/(\d+)\s*\/\s*(\d+)/);
    if (rm) { const c = Number(rm[1]), tt = Number(rm[2]); if (tt > 0 && c <= tt) pct = Math.round(100 * c / tt); }
  }
  return {pct, step};
}

function execSetBar(pct) {
  const wrap = document.getElementById('execProgress');
  const bar = document.getElementById('execBar');
  const lab = document.getElementById('execPct');
  if (!wrap || !bar || !lab) return;
  if (pct === null || pct === undefined) { wrap.hidden = true; return; }
  wrap.hidden = false;
  bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
  lab.textContent = Math.round(pct) + ' %';
}

function execClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (h) return h + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  return m + ':' + String(s % 60).padStart(2, '0');
}

function execRenderMeta(e) {
  const meta = document.getElementById('execMeta');
  const tm = document.getElementById('execTime');
  if (!meta) return;
  if (!e) {
    meta.textContent = 'Aún sin ejecuciones';
    execSetBar(null);
    if (tm) tm.hidden = true;
    return;
  }
  const st = e.status === 'running' ? '● En ejecución'
    : (e.status === 'done' ? '✓ Completado' + (e.exitCode == null ? '' : ' · rc=' + e.exitCode)
      : '✖ Error · rc=' + e.exitCode);
  const t0 = new Date(e.startedAt);
  const dur = e.endedAt ? Math.max(0, new Date(e.endedAt) - t0) : Math.max(0, Date.now() - t0);
  const seen = state.execSeen;
  const idle = (e.status === 'running' && seen.lastAt) ? Math.round((Date.now() - seen.lastAt) / 1000) : 0;
  const p = execDetectProgress(e.output || '');
  const bits = ['<b>' + escapeHtml(e.label || 'Ejecución') + '</b>', escapeHtml(st), '⏱ ' + execClock(dur)];
  if (e.status === 'running') bits.push(idle ? ('GPU trabajando · última línea hace ' + idle + ' s') : 'recibiendo datos');
  if (p.step) bits.push(escapeHtml(p.step));
  meta.innerHTML = bits.join(' <span class="muted">·</span> ');
  execSetBar(p.pct);
  if (tm) { tm.hidden = false; tm.textContent = (e.status === 'running' ? '● ' : '') + execClock(dur); }
}

/* Lineas "[Muse] ..." = pensamiento/descripcion de Muse en el log: destacadas */
function logHtml(text) {
  return String(text || '').split('\n').map((l) => {
    const esc = escapeHtml(l);
    return /^\s*\[Muse\]/.test(l) ? '<span class="claude-line">' + esc + '</span>' : esc;
  }).join('\n');
}

function execRenderOut(e) {
  const out = document.getElementById('execOut');
  if (!out) return;
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  if (e.label === 'Log de Studio en vivo') out.innerHTML = logHtml(e.output || '(esperando log…)');
  else out.textContent = e.output || '(sin salida todavía)';
  if (atBottom) out.scrollTop = out.scrollHeight;
  const ci = window.__runningCell;
  if (ci != null && e.output) { const pre = document.querySelectorAll('.cell-output pre')[ci]; if (pre) { const b = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40; pre.textContent = e.output; if (b) pre.scrollTop = pre.scrollHeight; } const cell = state.notebook && state.notebook.cells && state.notebook.cells[ci]; if (cell) cell.outputs = [{output_type: e.status === 'error' ? 'error' : 'stream', text: e.output}]; }
}

function execRender(e) {
  const badge = document.getElementById('execBadge');
  if (badge) badge.hidden = !(e && e.status === 'running');
  execRenderMeta(e);
  execRenderOut(e);
}

async function refreshExecView() {
  let r;
  try {
    const x = await fetch('/api/exec/current', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    r = await x.json();
  } catch (e) { return; }
  let e = r && r.exec;
  if (e && state.execClearedAt && e.startedAt && new Date(e.startedAt).getTime() < state.execClearedAt) e = null;
  state.execLast = e;
  execRender(e);
}

function logOutput(label, out, isError) {
  const t = String(out || '').replace(NOISE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  const seen = state.execSeen;
  const streamed = !!(seen && seen.id && t && seen.text && seen.text.trim() === t);
  if (!t && !streamed) return;
  state.logs.push('[' + new Date().toLocaleTimeString() + '] ' + (isError ? '✖ ' : '✔ ') + label);
  if (streamed) { seen.text = ''; seen.pending = ''; }
  else state.logs.push(t);
  const el = document.getElementById('logs');
  if (el) el.textContent = state.logs.join('\n');
}

async function execPoll() {
  let r;
  try {
    const x = await fetch('/api/exec/current', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    r = await x.json();
  } catch (e) { return; }
  const e = r && r.exec;
  const seen = state.execSeen;
  if (!e) { if (seen.id) { seen.id = null; seen.len = 0; seen.text = ''; seen.pending = ''; } return; }
  if (state.execClearedAt && e.startedAt && new Date(e.startedAt).getTime() < state.execClearedAt) return;
  if (e.id !== seen.id) {
    seen.id = e.id; seen.len = 0; seen.text = ''; seen.pending = ''; seen.done = false; seen.lastAt = Date.now();
    
  }
  const out = String(e.output || '');
  if (out.length < seen.len) { seen.len = 0; seen.text = ''; seen.pending = ''; }
  if (out.length > seen.len) {
    const chunk = out.slice(seen.len);
    seen.len = out.length;
    seen.text = seen.text + chunk;
    seen.lastAt = Date.now();
    seen.pending = (seen.pending || '') + chunk;
    const parts = seen.pending.split('\n');
    seen.pending = parts.pop();
    // El log en vivo no se vuelca al Registro (creceria sin fin): vive en Ejecucion.
    /* Registro: fuente servidor /api/activity (todo, incluido log vivo) */
  }
  if (!seen.done && e.status !== 'running') {
    seen.done = true;
seen.pending='';
  }
  state.execLast = e;
  execRender(e);
}

/* Reloj de segundos: aunque el script no emita líneas, el panel sigue "vivo" */
function execTick() {
  if (!state.execLast) return;
  execRenderMeta(state.execLast);
}

async function runLocalCommand() {
  const inp = document.getElementById('execCmd');
  const cmd = String((inp && inp.value) || '').trim();
  if (!cmd) return toast('Escribe un comando');
  openView('exec');
  const meta = document.getElementById('execMeta');
  if (meta) meta.textContent = 'Ejecutando: ' + cmd;
  try {
    const x = await fetch('/api/exec/run', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({command: cmd, shell: true, label: 'Local: ' + cmd.slice(0, 90), timeout: 3600000})
    });
    const r = await x.json();
    if (r && r.ok === false) execPushLog('[' + new Date().toLocaleTimeString() + '] ✖ ' + cmd + ' → ' + (r.error || 'sin salida'));
    else toast('Comando terminado');
  } catch (e) {
    execPushLog('[' + new Date().toLocaleTimeString() + '] ✖ ' + cmd + ' → ' + e.message);
  }
}

setInterval(execPoll, 1500);
setInterval(execTick, 1000);
execPoll();


// ===== Keepalive: que Colab no libere el runtime por inactividad =====
async function keepaliveStatus() {
  try {
    const x = await fetch('/api/runtime/keepalive/status', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    const r = await x.json();
    const el = document.getElementById('keepState');
    if (el) {
      if (r && r.enabled) {
        const ago = r.last ? Math.round((Date.now() - r.last) / 1000) : null;
        el.textContent = 'Keepalive ACTIVO · sesión ' + r.session + ' · ping cada 4 min' + (ago !== null ? ' · último hace ' + ago + ' s' : '');
      } else el.textContent = 'Keepalive: desactivado (Colab puede liberar el runtime si no se usa)';
    }
    return r;
  } catch (e) { return null; }
}

async function toggleKeepalive() {
  const sel = document.getElementById('activeSession');
  const ses = state.session || (sel && sel.value) || '';
  if (!ses) return toast('No hay runtime activo');
  const st = await keepaliveStatus();
  const r = await api('/api/runtime/keepalive', {session: ses, on: !(st && st.enabled)});
  await keepaliveStatus();
  toast(r && r.enabled ? 'Keepalive activado: el runtime no se liberará por inactividad' : 'Keepalive desactivado');
}

setInterval(keepaliveStatus, 20000);
keepaliveStatus();

async function stopExec(){try{const x=await fetch('/api/exec/stop',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});const r=await x.json();toast(r.stopped?'Celda parada':'No habia celda viva');refreshExecView()}catch(e){toast('Error parando: '+e.message)}}

async function launchStudio(){const ses=(document.querySelector('#activeSession')||{}).value||localStorage.getItem('colab.session')||'dsh-colab';openView('exec');toast('Lanzando Studio en '+ses+'...');try{const x=await fetch('/api/studio/launch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({session:ses})});const r=await x.json();if(r.busy)toast('Kernel ocupado: para la celda anterior primero');else if(r.studioLink)toast('Studio listo: enlace y log en vivo en Ejecucion');else toast('Studio lanzado, sin enlace aun: mira Ejecucion');refreshExecView()}catch(e){toast('Error lanzando Studio: '+e.message)}}

/* ===== Log de Studio EN VIVO por SSE: fluye solo, sin traerlo a boton =====
   El servidor sigue /content/studio.log en Colab y empuja cada linea al
   instante. Al lanzar Studio arranca solo; el boton alterna seguir/parar.
   Las lineas "[Muse] ..." se destacan (pensamiento de Muse en el log). */
state.studioFollowing = false;
state.studioLogText = '';
function studioBtn() {
  const b = document.getElementById('studioLogBtn');
  if (b) b.textContent = state.studioFollowing ? '■ Parar log Studio' : '📄 Log Studio en vivo';
}
function studioRender() {
  const out = document.getElementById('execOut');
  if (!out) return;
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  out.innerHTML = logHtml(state.studioLogText || '(esperando log de Studio…)');
  if (atBottom) out.scrollTop = out.scrollHeight;
  const meta = document.getElementById('execMeta');
  if (meta && state.studioFollowing) meta.innerHTML = '<b>Log de Studio en vivo</b> <span class="muted">·</span> ● siguiendo /content/studio.log en tiempo real';
}
try {
  const studioES = new EventSource('/api/studio/log/stream');
  studioES.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.type === 'snapshot') {
      state.studioFollowing = !!m.following;
      state.studioLogText = m.output || '';
      studioBtn();
      if (m.following) studioRender();
    } else if (m.type === 'chunk') {
      state.studioLogText = (state.studioLogText + m.text).slice(-200000);
      studioRender();
    } else if (m.type === 'status') {
      state.studioFollowing = !!m.following;
      if (m.following) state.studioLogText = '';
      studioBtn();
      if (m.following) studioRender();
    }
  };
} catch (e) {}
async function studioLog() {
  const ses = (document.querySelector('#activeSession') || {}).value || localStorage.getItem('colab.session') || 'dsh-colab';
  openView('exec');
  try {
    if (state.studioFollowing) {
      toast('Parando log en vivo y liberando kernel…');
      await fetch('/api/studio/log/stop', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
      toast('Log parado, kernel libre');
    } else {
      const x = await fetch('/api/studio/log', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({session: ses, lines: 120})});
      const r = await x.json();
      if (r.busy) toast('Kernel ocupado por otra celda: el log arrancara al terminar');
      else toast('Log de Studio en vivo, fluyendo solo');
    }
  } catch (e) { toast('Error log Studio: ' + e.message); }
  studioBtn();
  refreshExecView();
}

/* Registro de actividad EN VIVO desde servidor: celdas, comandos y log Studio,
   automatico sin recargar, sobrevive a recargar la pagina. */
state.actSeq = 0; state.actLines = [];
async function activityPoll() {
  try {
    const x = await fetch('/api/activity', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({since: state.actSeq})});
    const r = await x.json();
    if (r && r.items && r.items.length) {
      for (const it of r.items) { state.actLines.push(it.line); state.actSeq = Math.max(state.actSeq, it.seq); }
      state.actLines = state.actLines.slice(-1500);
      const el = document.getElementById('logs');
      if (el) { const b = el.scrollHeight - el.scrollTop - el.clientHeight < 60; el.innerHTML = logHtml(state.actLines.join('\n')); if (b) el.scrollTop = el.scrollHeight; }
    }
  } catch (e) {}
}
setInterval(activityPoll, 1000); activityPoll();
/* Watchdog cliente: si SSE se corta, EventSource reconecta solo; ademas sondeo estado */
setInterval(async () => { try { const x = await fetch('/api/studio/log/status',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}); const r = await x.json(); if (r) { state.studioFollowing = !!r.following; studioBtn(); } } catch(e){} }, 5000);
