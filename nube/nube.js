/* ===========================================================
   Fassiara · Módulo de nube (opcional, apagado por defecto)
   -----------------------------------------------------------
   Solo se carga si el equipo tiene el modo nube encendido.
   - Ingreso con la cuenta de la clínica (Supabase Auth), y sin
     internet con una verificación guardada en este equipo.
   - Cada usuario tiene su propia copia local (IndexedDB) con lo
     que su rol puede ver. Se trabaja sobre esa copia, con o sin
     internet, y se sincroniza sola con la nube:
       · subir: una cola con lo que se cambió en este equipo;
       · bajar: cada tabla pide "lo que cambió desde la última vez"
         usando la hora del servidor (columna sincronizado_en).
   - Los archivos quedan en este equipo y se suben en segundo plano.
   Sin replicación ni servicios extra: funciona en el plan gratis.
   La seguridad real la ponen las reglas de la base de datos.
   =========================================================== */
(function () {
  'use strict';

  // Valores públicos (no son secretos): la protección está en las reglas de acceso de la nube.
  const CONFIG = {
    supabaseUrl: 'https://ewckzjtujvgoblacdsql.supabase.co',
    supabaseKey: 'sb_publishable_YINhPvDQetGleSIeAc8MMw_0-WfzmuH',
    bucket: 'documentos-clinicos',
    dominioUsuarios: 'fassiara.local',   // "maria" → maria@fassiara.local
    funcionUsuarios: 'usuarios-clinica',
  };
  const CLAVE_CUENTAS = 'fassiara-nube-cuentas';
  const CLAVE_RECHAZOS = 'fassiara-nube-rechazos';
  const ITERACIONES = 150000;
  const INTENTOS_MAXIMOS = 5;
  const CADA_MS = 45000;          // sincronización periódica
  const SOLAPE_MS = 60000;        // se vuelve a pedir el último minuto por si algo llegó tarde
  const POR_PAGINA = 500;
  const POR_LOTE = 200;

  if (!window.supabase || typeof window.supabase.createClient !== 'function') throw new Error('Falta la librería de Supabase');
  const supabase = window.supabase.createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'fassiara-nube-auth' },
  });

  // ------------------------------------------------------------ tablas (mismas columnas que la nube)
  const comunes = ['creado_en', 'creado_por', 'creado_por_nombre', 'actualizado_en', 'actualizado_por', 'version'];
  const COLUMNAS = {
    perfiles: ['usuario', 'nombre', 'rol', 'dni', 'telefono', 'cop', 'especialidad', 'activo', 'usuario_local_id', 'creado_en', 'actualizado_en'],
    aranceles: ['precio', 'actualizado_en', 'actualizado_por'],
    pacientes: ['nombres', 'apellidos', 'documento_tipo', 'documento_numero', 'fecha_nacimiento', 'sexo', 'telefono', 'correo', 'direccion', 'estado', 'proxima_cita', 'foto_documento_id', 'foto_miniatura', 'archivado_en', ...comunes],
    expedientes: ['paciente_id', 'antecedentes_medicos', 'alergias', 'medicamentos', 'enfermedades', 'antecedentes_odontologicos', 'observaciones', ...comunes],
    odontogramas: ['paciente_id', 'ficha', 'denticion', ...comunes],
    odontograma_versiones: ['paciente_id', 'ficha', 'consulta_id', 'origen', ...comunes],
    diagnosticos: ['paciente_id', 'fdi', 'superficies', 'codigo', 'descripcion', 'estado', 'fecha', 'odontologo_id', 'odontologo_nombre', 'observaciones', 'origen', ...comunes],
    tratamientos: ['paciente_id', 'fdi', 'superficies', 'especialidad', 'diagnostico_id', 'procedimiento', 'nombre', 'descripcion', 'costo', 'fecha_planificada', 'fecha_realizacion', 'odontologo_id', 'odontologo_nombre', 'observaciones', 'estado_actual', 'clave_odontograma', ...comunes],
    tratamiento_eventos: ['paciente_id', 'tratamiento_id', 'estado', 'confirmado', 'nota', 'usuario_id', 'usuario_nombre', 'en', 'consulta_id'],
    consultas: ['paciente_id', 'fecha_hora', 'odontologo_id', 'odontologo_nombre', 'motivo', 'diagnostico_texto', 'observaciones', 'indicaciones', 'estado', 'cerrada_en', 'version_odontograma_id', ...comunes],
    consulta_procedimientos: ['paciente_id', 'consulta_id', 'tratamiento_id', 'fdi', 'nombre', ...comunes],
    consulta_adendas: ['paciente_id', 'consulta_id', 'texto', ...comunes],
    documentos: ['paciente_id', 'tipo', 'nombre', 'mime', 'tamano', 'sha256', 'fdi', 'consulta_id', 'miniatura', 'tomado_en', 'archivado_en', 'ruta_storage', ...comunes],
    auditoria: ['tabla', 'registro_id', 'paciente_id', 'accion', 'antes', 'despues', 'usuario_id', 'usuario_nombre', 'en'],
    importaciones: ['origen', 'paciente_id', 'paciente_nombre', ...comunes],
  };
  // Índices locales (los mismos que usa datos.js)
  const INDICES = {
    perfiles: [], aranceles: [], importaciones: [],
    pacientes: ['estado', 'documento_numero'],
    expedientes: ['paciente_id'], odontogramas: ['paciente_id'], odontograma_versiones: ['paciente_id'],
    diagnosticos: ['paciente_id'], tratamientos: ['paciente_id'], tratamiento_eventos: ['paciente_id', 'tratamiento_id'],
    consultas: ['paciente_id'], consulta_procedimientos: ['paciente_id', 'consulta_id'], consulta_adendas: ['paciente_id', 'consulta_id'],
    documentos: ['paciente_id'], auditoria: ['paciente_id'],
  };
  // Estas filas nunca se modifican en la nube: solo se agregan
  const SOLO_AGREGAR = new Set(['tratamiento_eventos', 'consulta_procedimientos', 'consulta_adendas', 'auditoria']);
  const COLUMNAS_FECHA = new Set(['creado_en', 'actualizado_en', 'archivado_en', 'fecha_realizacion', 'fecha_hora', 'cerrada_en', 'tomado_en', 'en', 'registrado_en']);
  // Qué baja cada rol (lo demás la nube igual no lo entrega)
  const BAJA_TODOS = ['perfiles', 'aranceles', 'pacientes', 'documentos'];
  const BAJA_CLINICO = ['expedientes', 'odontogramas', 'odontograma_versiones', 'diagnosticos', 'tratamientos', 'tratamiento_eventos',
    'consultas', 'consulta_procedimientos', 'consulta_adendas', 'importaciones'];
  const tablasQueBaja = (rol) => rol === 'administrador' ? [...BAJA_TODOS, ...BAJA_CLINICO, 'auditoria']
    : rol === 'doctor' ? [...BAJA_TODOS, ...BAJA_CLINICO]
    : [...BAJA_TODOS, 'tratamientos:cobro'];

  let db = null;              // IndexedDB del usuario que tiene la sesión
  let usuarioAbierto = null;  // { id, usuario, nombre, rol }
  let archivosLocales = null; // { leer(id) → Blob|null } que entrega datos.js
  let personal = [];          // perfiles de la clínica (para elegir odontólogo)
  let reloj = null;
  let estado = { conectado: false, sincronizando: false, ultimaSync: null, primeraSync: false, error: null };
  let esperasPrimera = [];

  // ------------------------------------------------------------ utilidades
  const ahora = () => new Date().toISOString();
  const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  const nuevaSal = () => hex(crypto.getRandomValues(new Uint8Array(16)));
  async function derivar(clave, salHex, iteraciones = ITERACIONES) {
    const sal = new Uint8Array(salHex.match(/.{2}/g).map(h => parseInt(h, 16)));
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(clave), 'PBKDF2', false, ['deriveBits']);
    return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: sal, iterations: iteraciones, hash: 'SHA-256' }, base, 256));
  }
  const leerJSON = (clave, defecto) => { try { return JSON.parse(localStorage.getItem(clave) || 'null') || defecto; } catch (e) { return defecto; } };
  const guardarJSON = (clave, v) => { try { localStorage.setItem(clave, JSON.stringify(v)); } catch (e) { /* sin espacio */ } };
  const aISO = (v) => {
    if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(v)) return v;
    const d = new Date(v.replace(' ', 'T'));
    return isNaN(d) ? v : d.toISOString();
  };
  const esErrorDeRed = (e) => !navigator.onLine || !e || e.name === 'AuthRetryableFetchError' || e.status === 0 || /fetch|network|Failed|Load failed/i.test(e.message || '');
  function avisarCambio(tablas) { try { window.dispatchEvent(new CustomEvent('fassiara:nube', { detail: { tablas } })); } catch (e) {} }
  function tablaValida(tabla) {
    if (!COLUMNAS[tabla]) throw new Error('Tabla desconocida: ' + tabla);
    return tabla;
  }
  const rutaArchivo = (doc) => `${doc.paciente_id}/${doc.tipo === 'foto_paciente' ? 'foto' : 'clinico'}/${doc.id}`;
  let contador = 0;
  const nuevaSecuencia = () => Date.now() * 1000 + (contador++ % 1000);
  const marca = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

  // ------------------------------------------------------------ base local por usuario (IndexedDB)
  const pedir = (pet) => new Promise((ok, mal) => { pet.onsuccess = () => ok(pet.result); pet.onerror = () => mal(pet.error); });
  function abrirBase(uid) {
    return new Promise((ok, mal) => {
      const pet = indexedDB.open('fassiara-nube-' + uid, 1);
      pet.onupgradeneeded = () => {
        const bd = pet.result;
        for (const [t, indices] of Object.entries(INDICES)) {
          if (bd.objectStoreNames.contains(t)) continue;
          const a = bd.createObjectStore(t, { keyPath: 'id' });
          indices.forEach(i => a.createIndex(i, i, { unique: false }));
        }
        if (!bd.objectStoreNames.contains('_cola')) bd.createObjectStore('_cola', { keyPath: 'clave' }).createIndex('seq', 'seq', { unique: false });
        if (!bd.objectStoreNames.contains('_archivos')) bd.createObjectStore('_archivos', { keyPath: 'id' });
        if (!bd.objectStoreNames.contains('_estado')) bd.createObjectStore('_estado', { keyPath: 'clave' });
      };
      pet.onsuccess = () => { const bd = pet.result; bd.onversionchange = () => bd.close(); ok(bd); };
      pet.onerror = () => mal(new Error('No se pudo abrir la base de este equipo.'));
      pet.onblocked = () => mal(new Error('Cierra las otras pestañas de la aplicación y vuelve a intentar.'));
    });
  }
  function exigirBase() {
    if (!db) throw new Error('La conexión con la nube no está abierta. Vuelve a ingresar.');
    return db;
  }
  function terminar(tx) {
    return new Promise((ok, mal) => {
      tx.oncomplete = () => ok();
      tx.onerror = () => mal(tx.error || new Error('No se pudo guardar.'));
      tx.onabort = () => mal(tx.error || new Error('No se pudo guardar: falta espacio en el equipo.'));
    });
  }
  async function leerEstado(bd, clave) { const r = await pedir(bd.transaction('_estado').objectStore('_estado').get(clave)); return r ? r.valor : null; }
  async function guardarEstado(bd, clave, valor) { const tx = bd.transaction('_estado', 'readwrite'); tx.objectStore('_estado').put({ clave, valor }); await terminar(tx); }

  // ------------------------------------------------------------ cuentas guardadas en el equipo
  // Para entrar sin internet: una verificación PBKDF2 de la clave (nunca la clave) y el perfil.
  const cuentas = () => leerJSON(CLAVE_CUENTAS, {});
  function buscarCuenta(identificador) {
    const q = String(identificador || '').trim().toLowerCase();
    return Object.values(cuentas()).find(c => c.usuario.toLowerCase() === q || c.correo.toLowerCase() === q || c.id === identificador) || null;
  }
  async function recordarCuenta(correo, clave, perfil) {
    const todas = cuentas();
    const sal = nuevaSal();
    todas[perfil.id] = {
      id: perfil.id, usuario: perfil.usuario, correo, nombre: perfil.nombre, rol: perfil.rol,
      cop: perfil.cop || '', especialidad: perfil.especialidad || '', activo: !!perfil.activo,
      sal, iteraciones: ITERACIONES, hash: await derivar(clave, sal), intentos: 0, bloqueadoHasta: null, ultimoAcceso: ahora(),
    };
    guardarJSON(CLAVE_CUENTAS, todas);
  }
  function actualizarCuenta(id, cambios) {
    const todas = cuentas();
    if (!todas[id]) return;
    Object.assign(todas[id], cambios);
    guardarJSON(CLAVE_CUENTAS, todas);
  }
  const aSesion = (p) => ({ id: p.id, usuario: p.usuario, nombre: p.nombre, rol: p.rol });

  // ------------------------------------------------------------ ingreso
  async function ingresar(identificador, clave) {
    const ident = String(identificador || '').trim().toLowerCase();
    if (!ident || !clave) return { ok: false, mensaje: 'Escribe tu usuario y tu clave.' };
    const guardada = buscarCuenta(ident);
    const correo = ident.includes('@') ? ident : (guardada ? guardada.correo : `${ident}@${CONFIG.dominioUsuarios}`);
    if (!navigator.onLine) return ingresarSinConexion(ident, clave);

    let res;
    try { res = await supabase.auth.signInWithPassword({ email: correo, password: clave }); }
    catch (e) { res = { error: e }; }
    if (res.error) {
      if (esErrorDeRed(res.error)) return ingresarSinConexion(ident, clave);
      if (res.error.status === 400) return { ok: false, mensaje: 'Usuario o clave incorrectos.' };
      if (res.error.status === 429) return { ok: false, mensaje: 'Demasiados intentos. Espera unos minutos y vuelve a intentar.' };
      return { ok: false, mensaje: 'No se pudo entrar: ' + res.error.message };
    }
    const uid = res.data.user.id;
    const { data: perfil, error } = await supabase.from('perfiles').select('*').eq('id', uid).maybeSingle();
    if (error || !perfil) {
      await supabase.auth.signOut({ scope: 'local' });
      return { ok: false, mensaje: 'Tu cuenta no tiene perfil en la clínica. Pide al administrador que la revise.' };
    }
    if (!perfil.activo) {
      await supabase.auth.signOut({ scope: 'local' });
      actualizarCuenta(uid, { activo: false });
      return { ok: false, mensaje: 'Esta cuenta está desactivada. Pide al administrador que la active.' };
    }
    await recordarCuenta(correo, clave, perfil);
    return { ok: true, sesion: aSesion(perfil), sinConexion: false };
  }

  async function ingresarSinConexion(ident, clave) {
    const c = buscarCuenta(ident);
    if (!c) return { ok: false, mensaje: 'No hay internet. La primera vez en este equipo hay que entrar con internet.' };
    if (!c.activo) return { ok: false, mensaje: 'Esta cuenta está desactivada. Pide al administrador que la active.' };
    if (c.bloqueadoHasta && Date.now() < c.bloqueadoHasta) {
      const min = Math.ceil((c.bloqueadoHasta - Date.now()) / 60000);
      return { ok: false, mensaje: `Cuenta bloqueada por intentos fallidos. Vuelve a intentar en ${min} minuto${min === 1 ? '' : 's'}.` };
    }
    if (await derivar(clave, c.sal, c.iteraciones) !== c.hash) {
      const intentos = (c.intentos || 0) + 1;
      if (intentos >= INTENTOS_MAXIMOS) { actualizarCuenta(c.id, { intentos: 0, bloqueadoHasta: Date.now() + 5 * 60e3 }); return { ok: false, mensaje: 'Demasiados intentos fallidos. Cuenta bloqueada 5 minutos.' }; }
      actualizarCuenta(c.id, { intentos });
      return { ok: false, mensaje: 'Usuario o clave incorrectos.' };
    }
    actualizarCuenta(c.id, { intentos: 0, bloqueadoHasta: null, ultimoAcceso: ahora() });
    return { ok: true, sesion: aSesion(c), sinConexion: true };
  }

  // Sesión recordada en el equipo: se acepta si la cuenta sigue guardada y activa
  function recuperar(id) {
    const c = id && cuentas()[id];
    return c && c.activo ? aSesion(c) : null;
  }

  async function cambiarClave(actual, nueva) {
    if (!usuarioAbierto) throw new Error('No hay sesión abierta.');
    if (!navigator.onLine) throw new Error('Necesitas internet para cambiar la clave.');
    const c = cuentas()[usuarioAbierto.id];
    const { error: e1 } = await supabase.auth.signInWithPassword({ email: c.correo, password: actual });
    if (e1) throw new Error(e1.status === 400 ? 'La clave actual no es correcta.' : 'No se pudo comprobar la clave: ' + e1.message);
    const { error: e2 } = await supabase.auth.updateUser({ password: nueva });
    if (e2) throw new Error('No se pudo cambiar la clave: ' + e2.message);
    const sal = nuevaSal();
    actualizarCuenta(c.id, { sal, hash: await derivar(nueva, sal), iteraciones: ITERACIONES });
  }

  // La sesión de la nube debe ser de quien usa el equipo (si no, no se sincroniza)
  async function sesionNubeValida() {
    if (!usuarioAbierto || !navigator.onLine) return false;
    try {
      const { data } = await supabase.auth.getSession();
      return !!(data && data.session && data.session.user.id === usuarioAbierto.id);
    } catch (e) { return false; }
  }

  // ------------------------------------------------------------ abrir y cerrar
  async function abrir(sesion) {
    if (db && usuarioAbierto && usuarioAbierto.id === sesion.id) return;
    if (db) cerrarLocal();
    const bd = await abrirBase(sesion.id);
    db = bd;
    usuarioAbierto = { ...sesion };
    estado = { conectado: false, sincronizando: false, ultimaSync: await leerEstado(bd, 'ultimaSync'), primeraSync: !!(await leerEstado(bd, 'primeraSync')), error: null };
    await refrescarPersonal();
    reloj = setInterval(() => sincronizar(), CADA_MS);
    window.addEventListener('online', alVolver);
    document.addEventListener('visibilitychange', alVolver);
    pintarIndicador();
    sincronizar();
  }
  function alVolver() { if (document.visibilityState !== 'hidden') sincronizar(); pintarIndicador(); }

  // Al salir también se cierra la cuenta de la nube en este equipo (lo pendiente queda guardado y sube al volver a entrar)
  async function cerrar() {
    cerrarLocal();
    try { await supabase.auth.signOut({ scope: 'local' }); } catch (e) { /* sin internet: se cierra la próxima vez */ }
  }

  function cerrarLocal() {
    if (reloj) clearInterval(reloj);
    reloj = null;
    window.removeEventListener('online', alVolver);
    document.removeEventListener('visibilitychange', alVolver);
    if (db) { try { db.close(); } catch (e) {} }
    db = null; usuarioAbierto = null; personal = [];
    pintarIndicador();
  }

  async function refrescarPersonal() {
    if (!db) return;
    const bd = db;
    personal = await pedir(bd.transaction('perfiles').objectStore('perfiles').getAll());
    const yo = usuarioAbierto && personal.find(p => p.id === usuarioAbierto.id);
    if (!yo) return;
    actualizarCuenta(yo.id, { nombre: yo.nombre, rol: yo.rol, activo: yo.activo, cop: yo.cop || '', especialidad: yo.especialidad || '' });
    if (!yo.activo || yo.rol !== usuarioAbierto.rol || yo.nombre !== usuarioAbierto.nombre) {
      const cambioRol = yo.rol !== usuarioAbierto.rol;
      usuarioAbierto = { ...usuarioAbierto, rol: yo.rol, nombre: yo.nombre };
      // Con otro rol cambia lo que puede ver: se vacía la copia local y se vuelve a bajar
      if (cambioRol) await vaciarCopia(bd);
      try { window.dispatchEvent(new CustomEvent('fassiara:nube-perfil', { detail: { ...yo } })); } catch (e) {}
      if (cambioRol && db === bd) setTimeout(() => sincronizar(), 0);
    }
  }

  async function vaciarCopia(bd) {
    const tablas = Object.keys(INDICES).filter(t => t !== 'perfiles');
    const tx = bd.transaction([...tablas, '_estado'], 'readwrite');
    tablas.forEach(t => tx.objectStore(t).clear());
    tx.objectStore('_estado').clear();
    await terminar(tx);
    estado.primeraSync = false;
  }

  // ------------------------------------------------------------ lectura y escritura (las usa datos.js)
  async function leer(tabla, id) {
    if (id == null) return null;
    return (await pedir(exigirBase().transaction(tablaValida(tabla)).objectStore(tabla).get(id))) || null;
  }
  async function todos(tabla) {
    return pedir(exigirBase().transaction(tablaValida(tabla)).objectStore(tabla).getAll());
  }
  async function porIndice(tabla, indice, valor) {
    return pedir(exigirBase().transaction(tablaValida(tabla)).objectStore(tabla).index(indice).getAll(valor));
  }

  // Escribe varias filas en una sola transacción (como en IndexedDB) y las deja en la cola para subirlas.
  async function escribir(filas, auditorias) {
    const bd = exigirBase();
    const todas = [...filas, ...(auditorias || []).map(a => ({ tabla: 'auditoria', fila: a }))];
    todas.forEach(f => tablaValida(f.tabla));
    const tablas = [...new Set(todas.map(f => f.tabla))];
    const tx = bd.transaction([...tablas, '_cola', '_archivos'], 'readwrite');
    const fin = terminar(tx);
    let hayArchivos = false;
    for (const { tabla, fila } of todas) {
      const obj = { ...fila };
      if (tabla === 'documentos' && !obj.ruta_storage && obj.paciente_id) obj.ruta_storage = rutaArchivo(obj);
      const clave = tabla + ':' + obj.id;
      const previa = await pedir(tx.objectStore('_cola').get(clave));
      if (tabla === 'documentos' && !(await pedir(tx.objectStore('documentos').get(obj.id)))) {
        tx.objectStore('_archivos').put({ id: obj.id, ruta: obj.ruta_storage, intentos: 0, creado_en: ahora() });
        hayArchivos = true;
      }
      tx.objectStore(tabla).put(obj);
      // Se conserva el turno original: así una fila nueva siempre sube antes que las que dependen de ella
      tx.objectStore('_cola').put({ clave, tabla, id: obj.id, seq: previa ? previa.seq : nuevaSecuencia(), marca: marca(), intentos: 0 });
    }
    await fin;
    programarSubida(hayArchivos ? 300 : 800);
  }

  // ------------------------------------------------------------ sincronización
  let subidaProgramada = null;
  function programarSubida(ms) {
    if (subidaProgramada) return;
    subidaProgramada = setTimeout(() => { subidaProgramada = null; sincronizar({ soloSubir: true }); }, ms);
  }

  let enCurso = null, otraVez = false;
  function sincronizar(opciones = {}) {
    if (enCurso) { otraVez = true; return enCurso; }
    enCurso = (async () => {
      do {
        otraVez = false;
        const bd = db;
        if (!bd || !(await sesionNubeValida())) { estado.conectado = false; break; }
        estado.sincronizando = true; pintarIndicador();
        try {
          await subir(bd);
          await subirArchivos(bd);
          if (!opciones.soloSubir) await bajar(bd);
          estado.conectado = true; estado.error = null;
        } catch (e) {
          estado.conectado = !esErrorDeRed(e);
          estado.error = e && e.message;
          console.warn('[Fassiara nube] sincronización:', e);
        }
        estado.sincronizando = false;
        opciones = {};
      } while (otraVez && db);
    })().finally(() => { enCurso = null; pintarIndicador(); });
    return enCurso;
  }

  // Errores que no se arreglan reintentando (dato inválido, sin permiso). El token vencido sí se reintenta.
  const esPermanente = (error, status) => !!error && status !== 401 && !['PGRST301', 'PGRST302', 'PGRST303'].includes(error.code)
    && /^(22|23|42|P0001|PGRST)/.test(error.code || '');

  function aNube(tabla, obj) {
    const f = { id: obj.id };
    for (const c of COLUMNAS[tabla]) if (obj[c] !== undefined) f[c] = obj[c];
    return f;
  }

  function anotarRechazo(d) {
    const lista = leerJSON(CLAVE_RECHAZOS, []);
    lista.unshift({ ...d, en: ahora(), usuario: usuarioAbierto && usuarioAbierto.usuario });
    guardarJSON(CLAVE_RECHAZOS, lista.slice(0, 50));
    console.warn('[Fassiara nube] La nube rechazó un cambio:', d);
  }

  async function enviar(tabla, filas) {
    // Una fila que solo se agrega se inserta tal cual (si ya estaba, la nube responde "duplicada" y se da por subida).
    // No se usa "on conflict" porque Postgres exige además poder leerla, y la auditoría solo la lee el administrador.
    if (SOLO_AGREGAR.has(tabla)) return supabase.from(tabla).insert(filas, { defaultToNull: false });
    return supabase.from(tabla).upsert(filas, { onConflict: 'id', defaultToNull: false });
  }
  const yaEstabaEnNube = (tabla, error) => SOLO_AGREGAR.has(tabla) && error && error.code === '23505';

  async function quitarDeCola(bd, entradas) {
    const tx = bd.transaction('_cola', 'readwrite');
    const cola = tx.objectStore('_cola');
    for (const e of entradas) {
      const actual = await pedir(cola.get(e.clave));
      // Si se volvió a cambiar mientras subía, se queda para el próximo envío
      if (actual && actual.marca === e.marca) cola.delete(e.clave);
    }
    await terminar(tx);
  }

  async function subir(bd) {
    const cola = (await pedir(bd.transaction('_cola').objectStore('_cola').index('seq').getAll()));
    if (!cola.length) return;
    // Lotes de filas seguidas de la misma tabla, respetando el orden en que se escribieron
    const lotes = [];
    for (const e of cola) {
      const ultimo = lotes[lotes.length - 1];
      if (ultimo && ultimo.tabla === e.tabla && ultimo.entradas.length < POR_LOTE) ultimo.entradas.push(e);
      else lotes.push({ tabla: e.tabla, entradas: [e] });
    }
    for (const lote of lotes) {
      if (bd !== db) return;
      const tx = bd.transaction(lote.tabla);
      const filas = await Promise.all(lote.entradas.map(e => pedir(tx.objectStore(lote.tabla).get(e.id))));
      const validas = [], sinFila = [];
      lote.entradas.forEach((e, i) => (filas[i] ? validas.push({ e, fila: aNube(lote.tabla, filas[i]) }) : sinFila.push(e)));
      if (sinFila.length) await quitarDeCola(bd, sinFila);
      if (!validas.length) continue;
      const { error, status } = await enviar(lote.tabla, validas.map(v => v.fila));
      if (!error) { await quitarDeCola(bd, validas.map(v => v.e)); continue; }
      if (!esPermanente(error, status)) throw new Error(error.message || 'Sin conexión');
      // Algo del lote no fue aceptado: se envían una por una para saber cuál
      for (const v of validas) {
        const r = await enviar(lote.tabla, [v.fila]);
        if (!r.error || yaEstabaEnNube(lote.tabla, r.error)) { await quitarDeCola(bd, [v.e]); continue; }
        if (!esPermanente(r.error, r.status)) throw new Error(r.error.message || 'Sin conexión');
        // Falta la fila de la que depende (todavía no llega a la nube): se reintenta varias veces
        if (r.error.code === '23503' && (v.e.intentos || 0) < 20) {
          const t2 = bd.transaction('_cola', 'readwrite');
          t2.objectStore('_cola').put({ ...v.e, intentos: (v.e.intentos || 0) + 1 });
          await terminar(t2);
          continue;
        }
        anotarRechazo({ tabla: lote.tabla, id: v.e.id, codigo: r.error.code, mensaje: r.error.message });
        await quitarDeCola(bd, [v.e]);
        await restaurarDesdeNube(bd, lote.tabla, v.e.id);
      }
    }
  }

  // Después de un rechazo, este equipo vuelve a mostrar lo que de verdad quedó en la nube
  async function restaurarDesdeNube(bd, tabla, id) {
    try {
      const { data, error } = await supabase.from(tabla).select('*').eq('id', id).maybeSingle();
      if (error || !data) return;
      const tx = bd.transaction(tabla, 'readwrite');
      tx.objectStore(tabla).put(deNube(data));
      await terminar(tx);
      avisarCambio([tabla]);
    } catch (e) { /* se corrige en la próxima bajada */ }
  }

  function deNube(fila) {
    const o = { ...fila };
    delete o.sincronizado_en;
    for (const c of Object.keys(o)) if (COLUMNAS_FECHA.has(c)) o[c] = aISO(o[c]);
    if (o.costo != null) o.costo = Number(o.costo);
    if (o.precio != null) o.precio = Number(o.precio);
    return o;
  }

  async function bajar(bd) {
    const cambiadas = new Set();
    for (const entrada of tablasQueBaja(usuarioAbierto.rol)) {
      if (bd !== db) return;
      const [tabla, modo] = entrada.split(':');
      const claveCp = 'cp:' + entrada;
      const cp = await leerEstado(bd, claveCp);
      let desde = cp ? new Date(new Date(cp).getTime() - SOLAPE_MS).toISOString() : '1970-01-01T00:00:00Z';
      for (let vuelta = 0; vuelta < 200; vuelta++) {
        const { data, error } = modo === 'cobro'
          ? await supabase.rpc('tratamientos_cobro', { desde, limite: POR_PAGINA })
          : await supabase.from(tabla).select('*').gte('sincronizado_en', desde).order('sincronizado_en').order('id').limit(POR_PAGINA);
        if (error) throw new Error(error.message || 'No se pudo bajar ' + tabla);
        if (!data || !data.length) break;
        if (await guardarBajada(bd, tabla, data)) cambiadas.add(tabla);
        const ultimo = data[data.length - 1].sincronizado_en;
        await guardarEstado(bd, claveCp, ultimo);
        if (data.length < POR_PAGINA || ultimo === desde) break;
        desde = ultimo;
      }
    }
    estado.ultimaSync = ahora();
    await guardarEstado(bd, 'ultimaSync', estado.ultimaSync);
    if (!estado.primeraSync) { estado.primeraSync = true; await guardarEstado(bd, 'primeraSync', true); }
    esperasPrimera.splice(0).forEach(f => f());
    if (cambiadas.has('perfiles')) await refrescarPersonal();
    if (cambiadas.size) avisarCambio([...cambiadas]);
  }

  // Guarda lo que llegó; lo que este equipo todavía tiene por subir no se pisa (sube primero y la nube decide)
  async function guardarBajada(bd, tabla, filas) {
    const tx = bd.transaction([tabla, '_cola'], 'readwrite');
    const fin = terminar(tx);
    let hubo = false;
    for (const f of filas) {
      const o = deNube(f);
      if (await pedir(tx.objectStore('_cola').get(tabla + ':' + o.id))) continue;
      const actual = await pedir(tx.objectStore(tabla).get(o.id));
      if (actual && JSON.stringify(actual) === JSON.stringify({ ...actual, ...o })) continue;
      tx.objectStore(tabla).put(actual && tabla === 'tratamientos' && !o.creado_en ? { ...actual, ...o } : o);
      hubo = true;
    }
    await fin;
    return hubo;
  }

  // ------------------------------------------------------------ archivos
  async function subirArchivos(bd) {
    if (!archivosLocales) return;
    const lista = await pedir(bd.transaction('_archivos').objectStore('_archivos').getAll());
    for (const a of lista) {
      if (bd !== db) return;
      const blob = await archivosLocales.leer(a.id);
      let error = null;
      if (!blob) error = { message: 'El archivo no está en este equipo' };
      else {
        try { ({ error } = await supabase.storage.from(CONFIG.bucket).upload(a.ruta, blob, { contentType: blob.type || 'application/octet-stream', upsert: false })); }
        catch (e) { error = e; }
      }
      const yaEstaba = error && (String(error.statusCode) === '409' || /exists|Duplicate/i.test(error.message || ''));
      const tx = bd.transaction('_archivos', 'readwrite');
      if (!error || yaEstaba) tx.objectStore('_archivos').delete(a.id);
      else tx.objectStore('_archivos').put({ ...a, intentos: (a.intentos || 0) + 1, ultimo_error: String(error.message || error) });
      await terminar(tx);
      if (error && !yaEstaba && blob && esErrorDeRed(error)) throw error;
    }
  }

  // Archivo que se subió desde otro equipo: se descarga una vez y datos.js lo guarda en este
  async function descargarArchivo(doc) {
    const ruta = doc && (doc.ruta_storage || (doc.paciente_id && rutaArchivo(doc)));
    if (!ruta || !navigator.onLine) return null;
    const { data, error } = await supabase.storage.from(CONFIG.bucket).download(ruta);
    if (error || !data) return null;
    return data.type ? data : new Blob([data], { type: doc.mime || 'application/octet-stream' });
  }

  // ------------------------------------------------------------ personal de la clínica (solo administrador)
  async function llamarFuncion(cuerpo) {
    if (!navigator.onLine) throw new Error('Necesitas internet para administrar las cuentas.');
    if (!(await sesionNubeValida())) throw new Error('Vuelve a ingresar con internet para administrar las cuentas.');
    const { data, error } = await supabase.functions.invoke(CONFIG.funcionUsuarios, { body: cuerpo });
    if (error) {
      let mensaje = error.message;
      try { const j = await error.context.json(); if (j && j.error) mensaje = j.error; } catch (e) { /* sin detalle */ }
      throw new Error(mensaje || 'La nube no respondió.');
    }
    if (data && data.error) throw new Error(data.error);
    await sincronizar();
    return data;
  }
  const crearUsuario = (datos) => llamarFuncion({ accion: 'crear', ...datos });
  const reiniciarClave = (id, clave) => llamarFuncion({ accion: 'clave', id, clave });
  const actualizarUsuario = (id, cambios) => llamarFuncion({ accion: 'actualizar', id, ...cambios });

  // ------------------------------------------------------------ estado e indicador
  async function resumen() {
    if (!db) return { abierta: false };
    const tx = db.transaction(['_cola', '_archivos']);
    const [cambios, archivos] = await Promise.all([pedir(tx.objectStore('_cola').count()), pedir(tx.objectStore('_archivos').count())]);
    return {
      abierta: true, conectado: estado.conectado, sincronizando: estado.sincronizando,
      ultimaSync: estado.ultimaSync, primeraSync: estado.primeraSync,
      cambiosPorSubir: cambios, archivosPorSubir: archivos, enLinea: navigator.onLine,
      cuentaNube: await sesionNubeValida(), error: estado.error,
    };
  }

  function esperarPrimeraSync(ms = 60000) {
    if (estado.primeraSync) return Promise.resolve();
    return new Promise((ok, mal) => {
      const t = setTimeout(() => mal(new Error('La primera sincronización tardó demasiado.')), ms);
      esperasPrimera.push(() => { clearTimeout(t); ok(); });
    });
  }

  let pintando = false;
  async function pintarIndicador() {
    if (pintando) return;
    pintando = true;
    try {
      let el = document.getElementById('nube-estado');
      if (!db) { if (el) el.hidden = true; return; }
      if (!el) {
        el = document.createElement('div');
        el.id = 'nube-estado';
        el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:9000;font:12px/1.3 Inter,system-ui,sans-serif;padding:5px 10px;border-radius:14px;background:rgba(255,255,255,.94);border:1px solid #d9d2cc;color:#5b4d47;box-shadow:0 1px 4px rgba(0,0,0,.08);pointer-events:none;';
        document.body.appendChild(el);
      }
      const r = await resumen();
      const pendientes = r.cambiosPorSubir + r.archivosPorSubir;
      const s = (n) => (n === 1 ? '' : 's');
      let texto, color;
      if (!r.enLinea) { texto = pendientes ? `Sin internet · ${pendientes} cambio${s(pendientes)} guardado${s(pendientes)} en este equipo` : 'Sin internet · trabajando en este equipo'; color = '#b26a00'; }
      else if (!r.cuentaNube) { texto = 'Entra con internet para sincronizar'; color = '#b26a00'; }
      else if (r.sincronizando) { texto = `Sincronizando${pendientes ? ` · faltan ${pendientes}` : ''}…`; color = '#2d6fa3'; }
      else if (!r.conectado) { texto = r.ultimaSync ? 'No se pudo conectar con la nube · se reintentará' : 'Conectando con la nube…'; color = '#8a7a73'; }
      else if (pendientes) { texto = `Por subir: ${pendientes}`; color = '#2d6fa3'; }
      else { texto = 'Sincronizado con la nube'; color = '#2e7d4f'; }
      el.innerHTML = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px;vertical-align:0"></span>${texto}`;
      el.hidden = false;
    } catch (e) { /* el indicador nunca debe romper la aplicación */ }
    finally { pintando = false; }
  }
  window.addEventListener('online', pintarIndicador);
  window.addEventListener('offline', pintarIndicador);

  // ------------------------------------------------------------ interfaz pública
  window.FassiaraNube = Object.freeze({
    activa: true,
    lista: () => !!db,
    usuarioAbierto: () => (usuarioAbierto ? { ...usuarioAbierto } : null),
    ingresar, recuperar, abrir, cerrar, cambiarClave,
    leer, todos, porIndice, escribir,
    usarArchivosLocales(fn) { archivosLocales = fn; },
    descargarArchivo,
    sincronizar: () => sincronizar(),
    usuarios: () => personal.filter(p => p.activo).map(p => ({ id: p.id, nombre: p.nombre, rol: p.rol, cop: p.cop || '', especialidad: p.especialidad || '' })),
    personal: () => personal.map(p => ({ ...p })),
    crearUsuario, reiniciarClave, actualizarUsuario,
    resumen,
    rechazos: () => leerJSON(CLAVE_RECHAZOS, []),
    esperarPrimeraSync,
    aISO,
  });
})();
