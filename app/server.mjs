import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { appendFileSync, existsSync, mkdirSync as mkdirpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, extname, isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.COLAB_PANEL_PORT || 8787);
const HOST = process.env.COLAB_PANEL_HOST || '127.0.0.1';
const IS_WIN = process.platform === 'win32';
const HOME = process.env.HOME || process.env.USERPROFILE || ROOT;
const APPDATA = process.env.APPDATA || '';
const LOCALAPPDATA = process.env.LOCALAPPDATA || '';
// Carpetas donde suelen vivir los ejecutables: npm global (colab.cmd en Windows),
// pip --user y el store de Windows. Se anteponen al PATH del proceso.
const BIN_DIRS = [
  join(HOME, '.local', 'bin'),
  APPDATA ? join(APPDATA, 'npm') : '',
  LOCALAPPDATA ? join(LOCALAPPDATA, 'Microsoft', 'WindowsApps') : '',
].filter(Boolean);
const EXTRA_PATH = BIN_DIRS.filter((d) => { try { return existsSync(d); } catch { return false; } });
const ENV = { ...process.env, PATH: [...EXTRA_PATH, process.env.PATH ?? ''].filter(Boolean).join(delimiter) };
const COMSPEC = process.env.ComSpec || 'cmd.exe';
const GPU = new Set(['CPU', 'T4', 'L4', 'A100', 'H100']);
const authRuns = new Map();
const send = (res, status, value, type = 'application/json; charset=utf-8') => { res.writeHead(status, {'content-type': type, 'cache-control': 'no-store'}); res.end(type.startsWith('application/json') ? JSON.stringify(value) : value); };
const fail = (res, message, status = 400) => send(res, status, {ok: false, error: message});
const CLI_NOISE = /A new version of Colab CLI is available|Run 'colab update' to update|To silence this check|enable_update_check/;
const stripNoise = (t) => String(t == null ? '' : t).split('\n').filter((l) => !CLI_NOISE.test(l)).join('\n');
// --- ejecutables: en Windows los .cmd/.bat de npm (colab.cmd) no se pueden lanzar
// con shell:false desde Node, hay que pasar por cmd.exe con los argumentos bien citados.
const quoteWin = (a) => '"' + String(a).replace(/"/g, '""') + '"';
function winSpawn(file, args, opts = {}) {
  const {shell, ...rest} = opts; // el shell lo pone cmd.exe; no hay que anidarlo
  const line = [quoteWin(file), ...args.map(quoteWin)].join(' ');
  return spawn(COMSPEC, ['/d', '/s', '/c', `"${line}"`], {...rest, windowsVerbatimArguments: false});
}
function resolveColab() {
  if (process.env.COLAB_BIN) return process.env.COLAB_BIN;
  const names = IS_WIN ? ['colab.cmd', 'colab.exe', 'colab.bat', 'colab'] : ['colab'];
  for (const dir of String(ENV.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = join(dir, n);
      try { if (existsSync(p)) return p; } catch {}
    }
  }
  return 'colab';
}
const COLAB_BIN = resolveColab();
function spawnSmart(file, args, opts = {}) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(file)) return winSpawn(file, args, opts);
  return spawn(file, args, opts);
}
let currentProc=null;
function runProcess(argv, {timeout = 600000, onData = null, shell = false, cwd = undefined, env = ENV} = {}) {
  return new Promise((done) => {
    const p = spawnSmart(argv[0], argv.slice(1), {stdio: ['pipe', 'pipe', 'pipe'], shell: !!shell, cwd, env}); currentProc=p; p.on('close',()=>{if(currentProc===p)currentProc=null});
    let out = '', err = '', ended = false;
    const finish = (v) => { if (!ended) { ended = true; clearTimeout(timer); done(v); } };
    const timer = setTimeout(() => { try { p.kill('SIGTERM'); } catch {} finish({ok: false, code: null, stdout: stripNoise(out), stderr: stripNoise(err) + '\nTiempo agotado'}); }, timeout);
    const outFeed = lineFilter((s) => { out += s; if (onData) try { onData(s); } catch {} });
    const errFeed = lineFilter((s) => { err += s; if (onData) try { onData(s); } catch {} });
    p.stdout.on('data', outFeed); p.stderr.on('data', errFeed);
    p.on('error', (e) => finish({ok: false, code: null, stdout: stripNoise(out), stderr: stripNoise(e.message)}));
    p.on('close', (code) => finish({ok: code === 0, code, stdout: stripNoise(out), stderr: stripNoise(err)}));
    p.stdin.end();
  });
}
function lineFilter(emit) { let buf = ''; return (chunk) => { buf += String(chunk); const parts = buf.split('\n'); buf = parts.pop(); const clean = parts.map((l) => (l.includes('\r') ? l.slice(l.lastIndexOf('\r') + 1) : l)).filter((l) => !CLI_NOISE.test(l)); if (clean.length) emit(clean.join('\n') + '\n'); }; }
function runColab(args, {input = '', timeout = 120000, onData = null, onProc = null} = {}) { return new Promise((done) => { const p = spawnSmart(COLAB_BIN, args, {stdio: ['pipe', 'pipe', 'pipe'], env: {...ENV, PYTHONUNBUFFERED:'1'}}); if(onProc) try{onProc(p)}catch{} if(args[0]==='exec'){currentProc=p; p.on('close',()=>{if(currentProc===p)currentProc=null});} let out = '', err = '', ended = false; const finish = (v) => { if (!ended) { ended = true; clearTimeout(timer); done(v); } }; const timer = setTimeout(() => { p.kill('SIGTERM'); finish({ok: false, code: null, stdout: stripNoise(out), stderr: stripNoise(err) + '\nTiempo agotado'}); }, timeout); const outFeed = lineFilter((s) => { out += s; if (onData) try { onData(s); } catch {} }); const errFeed = lineFilter((s) => { err += s; if (onData) try { onData(s); } catch {} }); p.stdout.on('data', outFeed); p.stderr.on('data', errFeed); p.on('error', (e) => finish({ok: false, code: null, stdout: stripNoise(out), stderr: stripNoise(e.message), hint: e.code === 'ENOENT' ? 'Instala google-colab-cli (npm i -g google-colab-cli) o define COLAB_BIN con la ruta al ejecutable.' : undefined})); p.on('close', (code) => finish({ok: code === 0, code, stdout: stripNoise(out), stderr: stripNoise(err)})); if (input) p.stdin.write(input); p.stdin.end(); }); }
function session(v) { if (typeof v !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(v)) throw Error('Nombre de sesión inválido'); return v; }
function notebookPath(v) { if (typeof v !== 'string' || v.includes('\0') || !v.toLowerCase().endsWith('.ipynb')) throw Error('Ruta .ipynb inválida'); return resolve(v); }
function scriptPath(v) { if (typeof v !== 'string' || v.includes('\0') || !/\.(py|txt|md|sh|json|yaml|yml)$/i.test(v)) throw Error('Ruta de script inválida'); return resolve(v); }
async function body(req) { let s = ''; for await (const c of req) { s += c; if (s.length > 35e6) throw Error('Petición demasiado grande'); } return s ? JSON.parse(s) : {}; }
async function readNotebook(file) { const info = await stat(file); if (info.size > 25e6) throw Error('Notebook mayor de 25 MB'); return JSON.parse(await readFile(file, 'utf8')); }
function sourceHash(source) { return createHash('sha256').update(String(source || '')).digest('hex'); }
function startAuth() { const id = randomUUID(); const child = spawnSmart(COLAB_BIN, ['sessions'], {stdio: ['pipe', 'pipe', 'pipe'], env: ENV}); const r = {id, child, stdout: '', stderr: '', done: false, code: null}; authRuns.set(id, r); child.stdout.on('data', (x) => r.stdout += x); child.stderr.on('data', (x) => r.stderr += x); child.on('error', (e) => { r.stderr += e.message; r.done = true; }); child.on('close', (c) => { r.code = c; r.done = true; }); setTimeout(() => authRuns.delete(id), 600000); return r; }
const authView = (r) => ({ok: r.done && r.code === 0, done: r.done, requestId: r.id, code: r.code, stdout: r.stdout, stderr: r.stderr});
async function waitAuth(r) { const start = Date.now(); while (!r.done && Date.now() - start < 180000) await new Promise((x) => setTimeout(x, 100)); if (!r.done) { r.child.kill('SIGTERM'); r.done = true; r.stderr += '\nTiempo agotado.'; } return authView(r); }
// --- registro de ejecuciones: la vista «Ejecución» es persistente y solo muestra la celda en curso ---
const EXEC_FILE = join(ROOT, 'prueba', 'last_exec.json');
let execRec = null;
// Registro de actividad en servidor: todo (celdas, comandos, log Studio) con seq,
// el navegador lo sigue solo por /api/activity sin recargar ni perder al recargar.
const activity=[]; let activitySeq=0;
function actPush(text){ for(const line of String(text||'').split('\n')){ if(!line.trim()) continue; activity.push({seq:++activitySeq,at:new Date().toISOString(),line:line.slice(0,2000)}); } while(activity.length>3000) activity.shift(); }
function actStamp(label,mark){ actPush('['+new Date().toLocaleTimeString('es-ES')+'] '+mark+' '+label); }
try { execRec = JSON.parse(readFileSync(EXEC_FILE, 'utf8')); } catch {}
let execSaveT = null;
function execSaveRec(rec) { if (execRec !== rec) return; clearTimeout(execSaveT); execSaveT = setTimeout(() => { try { writeFileSync(EXEC_FILE, JSON.stringify(execRec)); } catch {} }, 300); }
function execStart(d, label) { execRec = {id: randomUUID().slice(0, 8), label: String((d && d.label) || label || 'Ejecución').slice(0, 140), session: String((d && d.session) || ''), source: String((d && d.source) || '').slice(0, 12000), status: 'running', startedAt: new Date().toISOString(), endedAt: null, exitCode: null, output: '', quiet: Boolean(d && d.quiet)}; execSaveRec(execRec); actStamp(execRec.label,'▶'); const _src1=String(execRec.source||'').split('\n').map(x=>x.trim()).filter(Boolean)[0]||''; actPush('[Muse] Ejecutando: '+execRec.label+(_src1&&_src1!==execRec.label?' — '+_src1.slice(0,180):'')); if(execRec.source) actPush(execRec.source.split('\n').slice(0,5).join('\n')); return execRec; }

// --- celdas notebook: transformar magics y no encolar tras kernel ocupado ---
// OJO probado 2026-12-28: el kernel de Colab solo publica por IOPub lo que sale
// por print(); un subproceso que hereda el fd stdout del kernel pierde TODA su
// salida (ni en vivo ni al final). Por eso !cmd va con PIPE y print linea a linea.
const CELL_HEADER=[
"import os as _os0,sys as _sys0,subprocess as _sp0; _os0.environ['PYTHONUNBUFFERED']='1'",
"def _panel_sh(_cmd):",
"    _p=_sp0.Popen(_cmd,shell=True,stdout=_sp0.PIPE,stderr=_sp0.STDOUT,text=True,bufsize=1,env={**_os0.environ,'PYTHONUNBUFFERED':'1'})",
"    for _l in _p.stdout: print(_l,end='',flush=True)",
"    _p.wait(); return _p.returncode",
"print('[panel] celda iniciada', flush=True)",
];
// Studio es un servidor: en primer plano ocupa el kernel para siempre y la
// siguiente celda se encola muda. Se lanza en segundo plano con log y la celda
// espera leyendo el log hasta ver el enlace del tunel, y termina liberando el kernel.
const STUDIO_CELL=[
"import os as _os,subprocess as _sp,time as _t,re as _re",
"print('[panel] lanzando Studio en segundo plano...',flush=True)",
"_sp.run('fuser -k 7860/tcp 2>/dev/null; sleep 1; true',shell=True)",
"if not _os.path.isdir('/content/Studio-ai/.git'):",
"    _panel_sh('cd /content && git clone https://github.com/zurdonman/Studio-ai.git')",
"_sp.run(': > /content/studio.log',shell=True)",
"_sp.Popen('cd /content/Studio-ai && nohup python3 -u launch_colab.py >> /content/studio.log 2>&1 &',shell=True)",
"print('[panel] log completo de Studio en vivo (/content/studio.log):',flush=True)",
"_seen=0; _link=''; _t0=_t.time(); _link_at=0",
"while _t.time()-_t0<300:",
"    _t.sleep(1)",
"    try: _txt=open('/content/studio.log',errors='ignore').read()",
"    except Exception: _txt=''",
"    if len(_txt)<_seen: _seen=0",
"    if len(_txt)>_seen:",
"        print(_txt[_seen:],end='',flush=True); _seen=len(_txt)",
"    _m=_re.findall(r'https://[a-z0-9.-]+trycloudflare\\.com/mcp/guia\\?token=[A-Za-z0-9_]+',_txt)",
"    if _m and not _link: _link=_m[-1]; _link_at=_t.time()",
"    if _link and _t.time()-_link_at>=10: break",
"try: _txt=open('/content/studio.log',errors='ignore').read()",
"except Exception: _txt=''",
"if len(_txt)>_seen: print(_txt[_seen:],end='',flush=True)",
"print('[panel] STUDIO_ENLACE: '+_link if _link else '[panel] Studio sin enlace tras 300 s; mira /content/studio.log',flush=True)",
"print('[panel] el log sigue EN VIVO en Ejecucion, sin pulsar nada',flush=True)",
].join('\n');
function transformCellSource(src){
  const out=[...CELL_HEADER];
  for(const line of String(src||'').split('\n')){
    const bang=line.match(/^(\s*)!(.+)$/);
    const cd=line.match(/^(\s*)%cd\s+(.+)$/);
    const pip=line.match(/^(\s*)%pip\s+(.+)$/);
    if(bang && /launch_colab\.py/.test(bang[2]) && !/nohup|&\s*$/.test(bang[2])) out.push(STUDIO_CELL);
    else if(bang) out.push(bang[1]+'_ = _panel_sh('+JSON.stringify(bang[2])+')');
    else if(cd) out.push(cd[1]+'import os as _os; _os.chdir('+JSON.stringify(cd[2].trim())+')');
    else if(pip) out.push(pip[1]+'_panel_sh(_sys0.executable+" -m pip "+'+JSON.stringify(pip[2])+')');
    else out.push(line);
  }
  return out.join('\n');
}
function busyCellError(d){
  // El seguidor del log en vivo cede el kernel solo (execRun lo para y lo reanuda).
  if(execRec && execRec.status==='running' && (execRec===studioFollow.rec || execRec.label==='Log de Studio en vivo')) return null; // seguidor huerfano tras reinicio panel: execRun reinicia kernel
  if(execRec && execRec.status==='running' && !(d&&d.force)){
    const mins=Math.round((Date.now()-new Date(execRec.startedAt).getTime())/60000);
    return {ok:false,code:null,busy:true,stdout:'',stderr:'[panel] Ya hay una celda en ejecucion en esta sesion ('+execRec.label+', desde hace '+mins+' min). El kernel de Colab esta ocupado (p.ej. Studio lanzado con launch_colab.py nunca termina) y esta celda se quedaria en cola sin salida. Para la celda anterior o usa una sesion nueva; no se ha encolado nada.'};
  }
  return null;
}

// --- Log de Studio EN VIVO (tiempo real, sin boton de traer) ---
// Una celda seguidora en Colab hace tail -f de /content/studio.log e imprime
// cada linea nueva con flush (el kernel solo publica print(), probado
// 2026-12-28). El panel empuja cada trozo al navegador por SSE al instante.
// Muse escribe lineas "[Muse] descripcion" en studio.log en cada paso y el
// panel las destaca en el stream (ver live-exec.js).
// El seguidor ocupa el kernel: si llega otra celda, execRun lo para, reinicia
// el kernel para liberarlo de verdad y lo reanuda solo al terminar la celda.
// Studio corre en segundo plano (nohup), sobrevive al reinicio del kernel.
const sseClients = new Set();
function sseSend(obj) { const s = 'data: ' + JSON.stringify(obj) + '\n\n'; for (const res of sseClients) { try { res.write(s); } catch {} } }
const studioFollow = {desired: false, session: '', rec: null, proc: null, yielding: false, retries: 0};
function followCellSource(tail) {
  return [...CELL_HEADER,
    "import os as _os,time as _t",
    "print('[panel] Log de Studio EN VIVO siguiendo /content/studio.log (boton Parar log para detener)',flush=True)",
    "_p='/content/studio.log'; _pos=0; _tail=" + Math.max(0, Math.min(500, Number(tail) || 0)) + "; _avisado=False",
    "while True:",
    "    try: _size=_os.path.getsize(_p)",
    "    except Exception:",
    "        if not _avisado: print('[panel] esperando a que exista /content/studio.log...',flush=True); _avisado=True",
    "        _t.sleep(0.5); continue",
    "    if _size<_pos: _pos=0; print('[panel] log reiniciado, sigo desde el principio',flush=True)",
    "    if _size>_pos:",
    "        with open(_p,errors='ignore') as _f:",
    "            if _pos==0 and _tail>0:",
    "                _lines=_f.read().splitlines(True); _show=''.join(_lines[-_tail:]); _tail=0",
    "                if _show: print(_show,end='',flush=True)",
    "                _pos=_size",
    "            else:",
    "                _f.seek(_pos); _chunk=_f.read(); _pos=_f.tell()",
    "                if _chunk: print(_chunk,end='',flush=True)",
    "    _t.sleep(0.2)",
  ].join('\n');
}
async function startStudioFollow(ses, {tail = 120} = {}) {
  ses = session(ses);
  studioFollow.desired = true; studioFollow.session = ses;
  if (studioFollow.rec && studioFollow.rec.status === 'running') return {ok: true, following: true, already: true};
  if (execRec && execRec.status === 'running') { setTimeout(()=>{ if(studioFollow.desired && !(studioFollow.rec&&studioFollow.rec.status==='running')) startStudioFollow(ses,{tail:60}).catch(()=>{}); },3000).unref(); return {ok: false, busy: true, following: false, stderr: '[panel] Kernel ocupado por ' + execRec.label + '; el log en vivo arrancara solo al terminar.'}; }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-studiolive-')), f = join(dir, 'cell.py');
  await writeFile(f, followCellSource(tail));
  const rec = execStart({session: ses, label: 'Log de Studio en vivo', source: 'tail -f /content/studio.log'}, 'Log de Studio en vivo');
  studioFollow.rec = rec;
  sseSend({type: 'status', following: true});
  runColab(['exec', '--timeout', '21600', '-s', ses, '-f', f], {timeout: 21660000, onProc: (p) => { studioFollow.proc = p; }, onData: (t) => { studioFollow.retries = 0; rec.output = (rec.output + String(t)); if (rec.output.length > 200000) rec.output = rec.output.slice(-150000); execSaveRec(rec); sseSend({type: 'chunk', text: String(t)}); actPush(String(t)); }})
    .then((r) => {
      const ranMs = Date.now() - new Date(rec.startedAt).getTime();
      if (studioFollow.rec === rec) {
        if (rec.status === 'running') { rec.status = r.ok ? 'done' : 'error'; rec.exitCode = r.code; rec.endedAt = new Date().toISOString(); execSaveRec(rec); }
        studioFollow.rec = null; studioFollow.proc = null;
        sseSend({type: 'status', following: false});
        // Si murio solo (timeout de celda, kernel reiniciando tras ceder: 503),
        // reanudar con espera creciente sin duplicar cola; rendirse a los 6 intentos.
        if (studioFollow.desired && !studioFollow.yielding) {
          const wait = Math.min(30000, 2000 * Math.pow(2, Math.min(4, studioFollow.retries))); studioFollow.retries++;
          actPush('[panel] seguidor log caido, reintento en '+Math.round(wait/1000)+' s');
          setTimeout(() => startStudioFollow(ses, {tail: 0}).catch(() => {}), wait).unref();
        }
      }
      setTimeout(() => rm(dir, {recursive: true, force: true}), 30000).unref();
    })
    .catch(() => {});
  return {ok: true, following: true};
}
async function stopStudioFollow({restartKernel = true, keepDesired = false} = {}) {
  if (!keepDesired) studioFollow.desired = false;
  const rec = studioFollow.rec, ses = studioFollow.session, proc = studioFollow.proc;
  studioFollow.rec = null; studioFollow.proc = null;
  if (proc) { try { proc.kill('SIGTERM'); } catch {} setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 3000).unref(); }
  if (rec && rec.status === 'running') { rec.status = 'done'; rec.exitCode = -15; rec.endedAt = new Date().toISOString(); rec.output = (rec.output || '') + '\n[panel] Log en vivo parado; kernel liberado.\n'; execSaveRec(rec); }
  sseSend({type: 'status', following: false});
  // Matar el colab exec local NO libera el kernel (probado): hay que reiniciarlo.
  if (restartKernel && ses) await runColab(['restart-kernel', '-s', ses], {timeout: 120000});
  return {ok: true, following: false};
}

// Watchdog: si el log debe seguir y no sigue (caida, cesion, busy), reanudar solo.
setInterval(()=>{ try{ if(studioFollow.desired && !studioFollow.yielding && !(studioFollow.rec&&studioFollow.rec.status==='running') && !(execRec&&execRec.status==='running') && studioFollow.session) startStudioFollow(studioFollow.session,{tail:60}).catch(()=>{}); }catch{} },5000).unref();
async function execRun(d, label, make) {
  // Auto-cesion: el log en vivo suelta el kernel para esta celda y vuelve solo.
  let resume = false;
  if (!(d && d.local) && execRec && execRec.status==='running' && execRec.label==='Log de Studio en vivo' && studioFollow.rec!==execRec) {
    actPush('[panel] seguidor huerfano tras reinicio, reiniciando kernel para liberar');
    try { await runColab(['restart-kernel','-s',session((d&&d.session)||execRec.session||studioFollow.session||'dsh-colab')],{timeout:120000}); } catch {}
    if (studioFollow.desired) resume = true;
  }
  if (!(d && d.local) && studioFollow.rec && studioFollow.rec.status === 'running') {
    resume = studioFollow.desired; studioFollow.yielding = true;
    try { await stopStudioFollow({restartKernel: true, keepDesired: true}); } catch {}
  }
  try {
    const rec = execStart(d, label); let r;
    try { r = await make((t) => { rec.output = (rec.output + String(t)); actPush(String(t)); execSaveRec(rec); }); }
    catch (e) { rec.output = (rec.output + `\n[panel] Error: ${e.message}\n`); if (rec.status === 'running') { rec.status = 'error'; rec.exitCode = -1; rec.endedAt = new Date().toISOString(); } execSaveRec(rec); return {ok: false, error: e.message, stdout: '', stderr: e.message}; }
    if (!rec.output && !rec.quiet && (r.stdout || r.stderr)) rec.output = (String(r.stdout || '') + String(r.stderr || ''));
    if (rec.status === 'running') { rec.status = r.ok ? 'done' : 'error'; rec.exitCode = r.code == null ? null : r.code; rec.endedAt = new Date().toISOString(); }
    execSaveRec(rec); actStamp(rec.label, rec.status==='done'?'✔':'✖'); return r;
  } finally {
    studioFollow.yielding = false;
    if (resume && studioFollow.desired) { const ses = studioFollow.session; setTimeout(() => startStudioFollow(ses, {tail: 60}).catch(() => {}), 500).unref(); }
  }
}
async function localFiles(dir) { const es = await readdir(dir, {withFileTypes: true}); return {ok: true, path: dir, items: es.map((e) => ({name: e.name, type: e.isDirectory() ? 'directory' : 'file', notebook: e.isFile() && e.name.endsWith('.ipynb'), script: e.isFile() && /\.(py|txt|md|sh)$/i.test(e.name)})).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))}; }
// --- auto-descarga: si la salida trae un bloque base64 (B64CHUNK/B64_END), se guarda en el telefono ---
const DEFAULT_DL_DIR = IS_WIN ? join(HOME, 'Downloads', 'pruebas generated') : '/storage/emulated/0/Download/pruebas generated';
const DL_DIR = process.env.COLAB_PANEL_DLDIR || DEFAULT_DL_DIR;
// Carpeta de trabajo donde el agente guarda los .py/.ipynb que se ven en «Celdas DSH».
const DEFAULT_WORK_DIR = IS_WIN ? join(HOME, 'Documents', 'DSH Colab Studio') : '/storage/emulated/0/Download/rensi colabdsh';
const WORK_DIR = process.env.COLAB_PANEL_WORKDIR || DEFAULT_WORK_DIR;
for (const d of [join(ROOT, 'prueba'), DL_DIR, WORK_DIR]) { try { mkdirpSync(d, {recursive: true}); } catch {} }
const dlState = {buf: [], meta: null, active: false};
function dlFeed(text) {
  const s = String(text == null ? '' : text);
  const lines = s.split('\n');
  for (const raw of lines) {
    const l = raw.trim();
    if (l.startsWith('B64_META ')) { dlState.meta = l.slice(9).trim(); dlState.active = true; continue; }
    if (l.startsWith('B64CHUNK ')) { const p = l.indexOf(' ', 9); if (p > 0) dlState.buf.push(l.slice(p + 1).trim()); dlState.active = true; continue; }
    if (l === 'B64_END') { dlFinalize(); continue; }
  }
}
function dlFinalize() {
  if (!dlState.buf.length) return;
  const meta = dlState.meta || '';
  const b64 = dlState.buf.join('');
  dlState.buf = [];
  try {
    const data = Buffer.from(b64, 'base64');
    const m = meta.match(/bytes=(\d+)/);
    const exp = m ? Number(m[1]) : null;
    const nameM = meta.match(/^(\S+)/);
    let name = nameM ? nameM[1].split('/').pop() : 'video_descargado.mp4';
    if (!/\.mp4$/i.test(name)) name = name.replace(/\.[^.]*$/, '') + '.mp4';
    try { mkdirpSync(DL_DIR, {recursive: true}); } catch {}
    const dest = join(DL_DIR, name);
    writeFileSync(dest, data);
    const ok = exp ? (data.length === exp) : true;
    const msg = `[panel] DESCARGA AUTOMATICA ${ok ? 'OK' : 'TAMANO INESPERADO'}: ${dest} (${(data.length/1e6).toFixed(1)} MB)`;
    console.log(msg);
    try { appendFileSync(join(ROOT, 'prueba', 'live.log'), `[${new Date().toISOString().slice(11,19)}] ${msg}\n`); } catch {}
    dlState.meta = null; dlState.active = false;
  } catch (e) { console.log('[panel] error en auto-descarga:', e.message); }
}
// --- keepalive: evita que Colab libere el runtime por inactividad ---
const keepalive = {session: '', timer: null, last: 0, ok: null, pings: 0, errors: 0, enabled: false};
async function keepalivePing() {
  if (!keepalive.session) return;
  const ses = keepalive.session;
  // Si hay una EJECUCION en curso NO se lanza un 'colab exec' encima: se queda
  // encolado detras del kernel ocupado, agota su timeout y el CLI cancela la
  // ejecucion (asi se perdio la sesion ltx-ad). Durante una generacion se usa un
  // ping barato por la API de Drive (upload), que no toca el kernel.
  const busy = true; // nunca exec: si Studio corre por MCP el panel no lo ve, el exec se encola y al agotar timeout el CLI cancela la celda en curso
  if (busy) {
    try {
      const dir = await mkdtemp(join(tmpdir(), 'dsh-ka-'));
      const f = join(dir, 'ka.txt');
      await writeFile(f, 'keepalive ' + Date.now() + '\n');
      const r = await runColab(['upload', f, '/dsh_keepalive.txt', '-s', ses], {timeout: 60000});
      keepalive.last = Date.now(); keepalive.pings++; keepalive.ok = r.ok;
      if (!r.ok) keepalive.errors++;
      setTimeout(() => rm(dir, {recursive: true, force: true}), 30000).unref();
    } catch (e) { keepalive.ok = false; keepalive.errors++; }
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ka-'));
  const f = join(dir, 'ka.py');
  try {
    await writeFile(f, "import time\nprint('KEEPALIVE', time.strftime('%H:%M:%S'), flush=True)\ntry:\n import torch\n torch.zeros(8, device='cuda').sum().item()\n print('KA_GPU_OK', flush=True)\nexcept Exception as e:\n print('KA_GPU_SKIP', flush=True)\n");
    const r = await runColab(['exec', '--timeout', '120', '-s', ses, '-f', f], {timeout: 150000});
    keepalive.last = Date.now(); keepalive.pings++; keepalive.ok = r.ok;
    if (!r.ok) keepalive.errors++;
  } catch (e) { keepalive.ok = false; keepalive.errors++; }
  finally { setTimeout(() => rm(dir, {recursive: true, force: true}), 30000).unref(); }
}
function setKeepalive(ses, on) {
  if (keepalive.timer) { clearInterval(keepalive.timer); keepalive.timer = null; }
  keepalive.enabled = !!on;
  keepalive.session = on ? ses : '';
  if (on) { keepalivePing(); keepalive.timer = setInterval(keepalivePing, 4 * 60 * 1000); if (keepalive.timer.unref) keepalive.timer.unref(); }
  return {ok: true, session: keepalive.session, enabled: keepalive.enabled, last: keepalive.last, pings: keepalive.pings, errors: keepalive.errors, okPing: keepalive.ok};
}
// El CLI de Colab guarda el token en ~/.config/colab-cli/token.json (Termux/Linux).
// En Windows puede vivir en %APPDATA% o %LOCALAPPDATA%: se buscan todas las ubicaciones.
function cliTokenDir() {
  const candidates = [
    process.env.COLAB_CLI_DIR,
    join(HOME, '.config', 'colab-cli'),
    APPDATA ? join(APPDATA, 'colab-cli') : '',
    LOCALAPPDATA ? join(LOCALAPPDATA, 'colab-cli') : '',
  ].filter(Boolean);
  for (const d of candidates) { try { if (existsSync(d)) return d; } catch {} }
  return candidates[0];
}
async function api(path, d) {
  if (path === '/api/health') return runColab(['version'], {timeout: 10000});
  if (path === '/api/config') return {ok: true, home: HOME, workDir: WORK_DIR, dlDir: DL_DIR, root: ROOT, platform: process.platform, isWin: IS_WIN, port: PORT, host: HOST, cli: COLAB_BIN, node: process.version};
  if (path === '/api/auth/status') { const r = await runColab(['sessions'], {timeout: 10000}); return {authorized: r.ok, cli: r.code !== null, output: r.ok ? r.stdout : r.stderr}; }
  if (path === '/api/auth/start') { const r = startAuth(); const t0 = Date.now(); while (!r.done && Date.now() - t0 < 8000) { if (/https:\/\/accounts\.google\.com\//.test(r.stderr + r.stdout)) break; await new Promise((x) => setTimeout(x, 150)); } return authView(r); }
  if (path === '/api/auth/submit') { const r = authRuns.get(String(d.requestId)); if (!r || r.done) throw Error('OAuth inexistente o terminado'); if (typeof d.code !== 'string' || d.code.length < 4 || d.code.length > 4096) throw Error('Código OAuth inválido'); r.child.stdin.write(`${d.code.trim()}\n`); r.child.stdin.end(); return waitAuth(r); }
  if (path === '/api/auth/logout') { const tok = join(cliTokenDir(), 'token.json'); try { await stat(tok); } catch { return {ok: true, already: true, message: 'No había token que cerrar'}; } const bak = `${tok}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`; await rename(tok, bak); return {ok: true, backup: bak.slice(bak.lastIndexOf('/') + 1), message: 'Cuenta cerrada. La próxima autenticación entrará con la cuenta que elijas.'}; }
  if (path === '/api/auth/restore') { const dir = cliTokenDir(); let names = []; try { names = await readdir(dir); } catch {} const baks = names.filter((x) => x.startsWith('token.json.bak-')).sort(); if (!baks.length) return {ok: false, error: 'No hay ninguna copia de la cuenta anterior'}; const newest = baks[baks.length - 1]; await rename(join(dir, newest), join(dir, 'token.json')); return {ok: true, restored: newest, message: 'Cuenta anterior restaurada.'}; }
  if (path === '/api/sessions') return runColab(['sessions']);
  if (path === '/api/runtime/new') { const s = session(d.session || 'dsh-colab'), gpu = String(d.gpu || 'T4').toUpperCase(); if (!GPU.has(gpu)) throw Error('GPU no permitida'); const a = ['new', '-s', s]; if (gpu !== 'CPU') a.push('--gpu', gpu); if (d.highMem) a.push('--high-mem'); const result = await runColab(a, {timeout: 300000}); if (result.ok) setKeepalive(s, true); const highMemUnavailable = Boolean(d.highMem) && /shape=hm.*Service Unavailable|Service Unavailable.*shape=hm/i.test(result.stderr); return {...result, requestedSession: s, requestedGpu: gpu, highMemRequested: Boolean(d.highMem), errorCode: highMemUnavailable ? 'high_mem_unavailable' : undefined, userMessage: highMemUnavailable ? 'Colab no pudo asignar memoria alta para esta GPU o cuenta. Prueba sin memoria alta o usa Colab Pro/Pro+.' : undefined}; }
  if (path === '/api/runtime/status') return runColab(['status', '-s', session(d.session)]);
  if (path === '/api/runtime/keepalive') { const on = d.on !== false; const s = session(d.session || keepalive.session || 'dsh-colab'); return setKeepalive(s, on); }
  if (path === '/api/runtime/keepalive/status') return {ok: true, session: keepalive.session, enabled: keepalive.enabled, last: keepalive.last, pings: keepalive.pings, errors: keepalive.errors, okPing: keepalive.ok};
  if (path === '/api/runtime/resources') { if (execRec && execRec.status === 'running') return {ok:true, busy:true, resources:null, resourcesError:'sesion ocupada: no se ejecuta nada para no interferir con la generacion'}; const dir = await mkdtemp(join(tmpdir(), 'dsh-resources-')), file = join(dir, 'resources.py'); const code = `import json, shutil, os\nr={"ram_used":None,"ram_total":None,"storage_used":None,"storage_total":None,"vram_used":None,"vram_total":None}\ntry:\n import psutil\n m=psutil.virtual_memory(); r["ram_used"]=m.used; r["ram_total"]=m.total\nexcept Exception: pass\ntry:\n d=shutil.disk_usage('/content'); r["storage_used"]=d.used; r["storage_total"]=d.total\nexcept Exception: pass\ntry:\n import torch\n if torch.cuda.is_available():\n  r["vram_used"]=torch.cuda.memory_allocated(); r["vram_total"]=torch.cuda.get_device_properties(0).total_memory\nexcept Exception: pass\nprint(json.dumps(r))\n`; await writeFile(file, code); try { let result = {ok: false, code: null, stdout: '', stderr: ''}, line = null; for (let i = 0; i < 2 && !line; i++) { result = await runColab(['exec', '--timeout', '15', '-s', session(d.session), '-f', file], {timeout: 20000}); line = String(result.stdout || '').trim().split('\n').reverse().find((x) => x.trim().startsWith('{')); if (!line && i < 1) await new Promise((x) => setTimeout(x, 2000)); } let resources = null; if (line) { try { resources = JSON.parse(line); } catch {} } return {...result, resources, resourcesError: resources ? undefined : 'Sin datos de recursos (rc=' + result.code + ')'}; } finally { await rm(dir, {recursive: true, force: true}); } }
  if (path === '/api/runtime/stop') return runColab(['stop', '-s', session(d.session)]);
  if (path === '/api/runtime/stop-all') {
    const parse = (t) => String(t || '').split('\n').filter((l) => /^\[[A-Za-z0-9._-]{1,64}\]/.test(l) && l.includes('|')).map((l) => l.match(/^\[([A-Za-z0-9._-]{1,64})\]/)[1]);
    const before = await runColab(['sessions'], {timeout: 20000});
    if (!before.ok) return {ok: false, authorized: false, found: [], still: [], error: (before.stderr || before.stdout || 'Colab no responde').trim().slice(-300)};
    const found = parse(before.stdout);
    const results = [];
    for (const n of found) { const r = await runColab(['stop', '-s', session(n)], {timeout: 120000}); results.push({name: n, rc: r.code, out: String(r.stdout || r.stderr || '').trim().slice(-160)}); }
    let after = await runColab(['sessions'], {timeout: 20000});
    if (parse(after.stdout).length) { // por si el CLI devuelve rc raro y no paró todo
      for (const n of parse(after.stdout)) { await runColab(['stop', '-s', session(n)], {timeout: 120000}); await new Promise((x) => setTimeout(x, 3000)); }
      after = await runColab(['sessions'], {timeout: 20000});
    }
    const still = parse(after.stdout);
    const usage = await runColab(['usage'], {timeout: 15000});
    const ut = (usage.stdout || '') + (usage.stderr || '');
    const b = ut.match(/Current balance:\s*([\d.]+)\s*compute units/); const u = ut.match(/Usage rate:\s*([\d.]+)\/hr/); const a = ut.match(/Active assignments:\s*(\d+)/);
    return {ok: still.length === 0, found, results, still, verify: String(after.stdout || '').trim(), balance: b ? Number(b[1]) : null, rate: u ? Number(u[1]) : null, assignments: a ? Number(a[1]) : null, usageRaw: ut.trim()};
  }
  if (path === '/api/runtime/url') return runColab(['url', '-s', session(d.session)]);
  if (path === '/api/runtime/drive') return runColab(['drivemount', '-s', session(d.session)], {timeout: 600000});
  if (path === '/api/files/local') return localFiles(resolve(typeof d.path === 'string' && d.path ? d.path : HOME));
  if (path === '/api/file/raw') { const f = scriptPath(d.file); const info = await stat(f); if (info.size > 1e6) throw Error('Archivo mayor de 1 MB'); return {ok: true, file: f, source: await readFile(f, 'utf8')}; }
  if (path === '/api/file/save') { if (typeof d.source !== 'string') throw Error('source inválido'); const f = scriptPath(d.file); await writeFile(f, d.source, 'utf8'); return {ok: true, file: f, bytes: Buffer.byteLength(d.source)}; }
  if (path === '/api/files/remote') return runColab(['ls', '-s', session(d.session), d.path || '/content']);
  if (path === '/api/usage') { const r = await runColab(['usage'], {timeout: 15000}); const t = (r.stdout || '') + (r.stderr || ''); const b = t.match(/Current balance:\s*([\d.]+)\s*compute units/); const u = t.match(/Usage rate:\s*([\d.]+)\/hr/); const a = t.match(/Active assignments:\s*(\d+)/); return {ok: r.ok, balance: b ? Number(b[1]) : null, rate: u ? Number(u[1]) : null, assignments: a ? Number(a[1]) : null, raw: t.trim()}; }
  if (path === '/api/live') { try { const t = await readFile(join(ROOT, 'prueba', 'live.log'), 'utf8'); return {ok: true, tail: t.slice(-60000)}; } catch { return {ok: true, tail: '(aún sin eventos)'}; } }
  if (path === '/api/exec/current') return {ok: true, exec: execRec};
  if (path === '/api/activity') { const since=Number(d.since)||0; return {ok:true, seq:activitySeq, items:activity.filter(a=>a.seq>since).slice(-1000)}; }
  if (path === '/api/exec/stop') { if (studioFollow.rec && studioFollow.rec.status === 'running') { await stopStudioFollow({restartKernel: true}); return {ok: true, stopped: true, follower: true, note: 'log en vivo parado y kernel liberado'}; } const p=currentProc; const ses=(execRec&&execRec.session)||''; if(execRec&&execRec.status==='running'){execRec.status='error';execRec.exitCode=-15;execRec.endedAt=new Date().toISOString();execRec.output=(execRec.output||'')+'\n[panel] Celda parada por el usuario; reiniciando kernel para liberarlo de verdad.\n';execSaveRec(execRec);} if(p){try{p.kill('SIGTERM')}catch{} setTimeout(()=>{try{p.kill('SIGKILL')}catch{}},3000).unref(); if(ses) await runColab(['restart-kernel','-s',session(ses)],{timeout:120000}); return {ok:true,stopped:true,pid:p.pid||null};} return {ok:true,stopped:false,note:'no habia proceso vivo'}; }
  if (path === '/api/studio/launch') { const busy=busyCellError(d); if(busy) return busy; const dir = await mkdtemp(join(tmpdir(), 'dsh-studio-')), f = join(dir, 'cell.py'); await writeFile(f, [...CELL_HEADER, STUDIO_CELL].join('\n')); try { const r = await execRun({session:d.session,label:'Lanzar Studio',source:'Studio en segundo plano + log'}, 'Lanzar Studio', (onData) => runColab(['exec', '--timeout', '360', '-s', session(d.session), '-f', f], {timeout: 420000, onData})); const m = String(r.stdout||'').match(/STUDIO_ENLACE: (\S+)/); const fol = await startStudioFollow(d.session, {tail: 120}).catch((e) => ({ok: false, error: e.message})); return {...r, studioLink: m ? m[1] : null, following: !!fol.following}; } finally { setTimeout(() => rm(dir, {recursive: true, force: true}), 60000).unref(); } }
  if (path === '/api/studio/log') return startStudioFollow(d.session, {tail: Math.min(500, Math.max(0, Number(d.lines) || 120))});
  if (path === '/api/studio/log/stop') return stopStudioFollow({restartKernel: true});
  if (path === '/api/studio/log/status') return {ok: true, following: !!(studioFollow.rec && studioFollow.rec.status === 'running'), desired: studioFollow.desired, session: studioFollow.session};
  if (path === '/api/exec/run') { const argv = Array.isArray(d.argv) ? d.argv.map((x) => String(x)) : (typeof d.command === 'string' && d.command.trim() ? [d.command] : []); if (!argv.length) throw Error('Falta el comando'); const timeout = Math.min(Math.max(Number(d.timeout) || 900000, 1000), 7200000); const shell = !!d.shell || (argv.length === 1 && /[|;&><]/.test(argv[0])); const cwd = typeof d.cwd === 'string' && d.cwd ? d.cwd : undefined; const label = String(d.label || ('Cmd ' + argv.join(' '))).slice(0, 140); return await execRun({...d, local: true, source: argv.join(' ')}, label, (onData) => runProcess(argv, {timeout, onData, shell, cwd})); }
  if (path === '/api/exec/script') { const f = String(d.file || ''); if (!f) throw Error('Falta el fichero'); if (!isAbsolute(f)) throw Error('Ruta local inválida'); const ses = session(d.session); const timeout = Math.min(Math.max(Number(d.timeout) || 3600000, 1000), 7200000); const label = String(d.label || ('Script ' + f.split('/').pop())).slice(0, 140); return await execRun({...d, source: f, quiet: !!d.quiet}, label, (onData) => runColab(['exec', '--timeout', String(Math.ceil(timeout/1000)), '-s', ses, '-f', f], {timeout, onData: (t) => { dlFeed(t); const vis = String(t).split('\n').filter((l) => !/^\s*(B64CHUNK|B64_META|B64_END)\b/.test(l)).join('\n'); if (vis.trim()) onData(vis); }})); }
  if (path === '/api/exec/clear') { execRec = null; try { await rm(join(ROOT, 'prueba', 'last_exec.json'), {force: true}); } catch {} try { await writeFile(join(ROOT, 'prueba', 'last_exec.json'), JSON.stringify(null)); } catch {} return {ok: true}; }
  if (path === '/api/notebook/read') return {ok: true, file: d.file, notebook: await readNotebook(notebookPath(d.file))};
  if (path === '/api/notebook/remote-read') { const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-notebook-')), local = join(dir, 'remote.ipynb'); try { const r = await runColab(['download', '-s', session(d.session), d.remote, local], {timeout: 180000}); if (!r.ok) return r; return {ok: true, remote: d.remote, notebook: await readNotebook(local)}; } finally { await rm(dir, {recursive: true, force: true}); } }
  if (path === '/api/notebook/remote-save') { const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-save-')), local = join(dir, 'remote.ipynb'); try { if (!d.notebook || !Array.isArray(d.notebook.cells)) throw Error('Notebook inválido'); await writeFile(local, JSON.stringify(d.notebook, null, 1) + '\n'); return runColab(['upload', '-s', session(d.session), local, d.remote], {timeout: 180000}); } finally { await rm(dir, {recursive: true, force: true}); } }
  if (path === '/api/notebook/source-exec') { const dir = await mkdtemp(join(tmpdir(), 'dsh-source-exec-')), local = join(dir, 'cell.py'); try { if (typeof d.source !== 'string' || d.source.length > 2e6) throw Error('Código inválido'); const busy=busyCellError(d); if(busy) return busy; await writeFile(local, transformCellSource(d.source)); return await execRun(d, d.label || (d.file ? String(d.file).split('/').pop() : 'Script'), (onData) => runColab(['exec', '--timeout', '3600', '-s', session(d.session), '-f', local], {timeout: 3660000, onData})); } finally { setTimeout(() => rm(dir, {recursive: true, force: true}), 120000).unref(); } }
  if (path === '/api/notebook/remote-exec') { const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-cell-')), local = join(dir, 'cell.py'); try { if (typeof d.source !== 'string' || d.source.length > 2e6) throw Error('Código inválido'); const busy=busyCellError(d); if(busy) return busy; await writeFile(local, transformCellSource(d.source)); return await execRun(d, d.label || 'Celda remota', (onData) => runColab(['exec', '--timeout', '3600', '-s', session(d.session), '-f', local], {timeout: 3660000, onData})); } finally { setTimeout(() => rm(dir, {recursive: true, force: true}), 120000).unref(); } }
  if (path === '/api/notebook/context') { const n = await readNotebook(notebookPath(d.file)); const i = Number.isInteger(d.cell) ? d.cell : 0; if (!n.cells?.[i]) throw Error('Celda no encontrada'); const c = n.cells[i]; const source = Array.isArray(c.source) ? c.source.join('') : String(c.source || ''); return {ok: true, file: d.file, cell: i, cell_type: c.cell_type || 'code', source, outputs: c.outputs || [], sourceHash: sourceHash(source)}; }
  if (path === '/api/notebook/patch') { const f = notebookPath(d.file); const n = await readNotebook(f); const i = Number.isInteger(d.cell) ? d.cell : 0; if (!n.cells?.[i]) throw Error('Celda no encontrada'); const old = Array.isArray(n.cells[i].source) ? n.cells[i].source.join('') : String(n.cells[i].source || ''); if (d.expectedHash && d.expectedHash !== sourceHash(old)) throw Error('El notebook cambió; vuelve a leer la celda antes de aplicar el parche'); if (typeof d.source !== 'string' || d.source.length > 2e6) throw Error('Código de celda inválido'); n.cells[i].source = d.source; await writeFile(f, JSON.stringify(n, null, 1) + '\n'); return {ok: true, file: f, cell: i, sourceHash: sourceHash(d.source)}; }
  if (path === '/api/notebook/save') { const f = notebookPath(d.file); if (!d.notebook || !Array.isArray(d.notebook.cells)) throw Error('Notebook inválido'); await writeFile(f, JSON.stringify(d.notebook, null, 1) + '\n'); return {ok: true, file: f}; }
  if (path === '/api/notebook/import') { const u = String(d.url || ''); if (!/^https?:\/\//i.test(u)) throw Error('URL http(s) inválida'); const f = notebookPath(d.file); const candidates = [u]; const match = u.match(/^https:\/\/colab\.research\.google\.com\/drive\/([^/?#]+)/i); if (match) candidates.unshift(`https://colab.research.google.com/drive/${match[1]}/export?format=ipynb`); let text = ''; let last = ''; for (const candidate of candidates) { const x = await fetch(candidate); if (!x.ok) { last = `HTTP ${x.status}`; continue; } text = await x.text(); if (!text.trim().startsWith('<')) break; last = 'La URL devuelve HTML'; } if (!text || text.trim().startsWith('<')) throw Error(`${last || 'No se pudo descargar'}; usa una URL raw o exporta el notebook`); const n = JSON.parse(text); if (!Array.isArray(n.cells)) throw Error('El recurso no es un notebook'); await writeFile(f, JSON.stringify(n, null, 1) + '\n'); return {ok: true, file: f, notebook: n}; }
  if (path === '/api/notebook/exec') return execRun(d, d.label || (d.file ? String(d.file).split('/').pop() : 'Notebook'), (onData) => runColab(['exec', '--timeout', '3600', '-s', session(d.session), '-f', notebookPath(d.file)], {timeout: 3660000, onData}));
  if (path === '/api/notebook/cell') { const dir = await mkdtemp(join(tmpdir(), 'dsh-cell-')), f = join(dir, 'cell.py'); const busy=busyCellError(d); if(busy) return busy; await writeFile(f, transformCellSource(d.source || '')); try { return await execRun(d, d.label || 'Celda', (onData) => runColab(['exec', '--timeout', '3600', '-s', session(d.session), '-f', f], {timeout: 3660000, onData})); } finally { setTimeout(() => rm(dir, {recursive: true, force: true}), 120000).unref(); } }
  if (path === '/api/install') { const p = Array.isArray(d.packages) ? d.packages.filter((x) => /^[A-Za-z0-9_.-]+(==[A-Za-z0-9.*+!-]+)?$/.test(x)).slice(0, 50) : []; if (!p.length) throw Error('Indica paquetes válidos'); return runColab(['install', '-s', session(d.session), ...p], {timeout: 600000}); }
  throw Error('Ruta API no encontrada');
}
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8'};
async function serve(req, res) { const u = new URL(req.url, `http://${req.headers.host}`); if (u.pathname === '/api/studio/log/stream') { res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive'}); sseClients.add(res); const rec = studioFollow.rec; res.write('data: ' + JSON.stringify({type: 'snapshot', following: !!(rec && rec.status === 'running'), output: rec ? (rec.output || '') : ''}) + '\n\n'); const hb = setInterval(() => { try { res.write(': latido\n\n'); } catch {} }, 15000); if (hb.unref) hb.unref(); req.on('close', () => { clearInterval(hb); sseClients.delete(res); }); return; } if (u.pathname.startsWith('/api/')) { if (req.method !== 'POST' && u.pathname !== '/api/health') return fail(res, 'Método no permitido', 405); try { return send(res, 200, await api(u.pathname, req.method === 'POST' ? await body(req) : {})); } catch (e) { return fail(res, e.message); } } const file = u.pathname === '/' ? join(ROOT, 'public/index.html') : normalize(join(ROOT, 'public', u.pathname.slice(1))); if (!file.startsWith(join(ROOT, 'public'))) return fail(res, 'Ruta no permitida', 403); try { return send(res, 200, await readFile(file), MIME[extname(file)] || 'application/octet-stream'); } catch { return fail(res, 'No encontrado', 404); } }
http.createServer(serve).listen(PORT, HOST, () => console.log(`DSH Colab Studio: http://${HOST}:${PORT}`));
