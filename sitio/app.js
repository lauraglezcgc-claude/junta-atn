/* La primera junta de Tom con la redacción de ATN.
   Sin compilar. Solo llama a las funciones de la base (rpc) y escucha la tabla muro.
   Todo texto que escribió una persona se pinta con textContent, nunca con innerHTML. */
(function () {
  "use strict";

  // ---------- Todo se declara antes de usarse ----------
  var CFG = window.JUNTA_CONFIG || {};
  var BASE = String(CFG.supabaseUrl || "").replace(/\/+$/, "");
  var LLAVE_PUBLICA = String(CFG.supabaseKey || "");
  var ZONA = "America/New_York";
  var REDUCIR = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  var K_LLAVE = "junta.llave";
  var K_REGISTRO = "junta.registro";
  var K_VOTADAS = "junta.votadas";

  var memoria = {};
  var almacen = {
    leer: function (k) { try { return window.localStorage.getItem(k); } catch (e) { return memoria[k] === undefined ? null : memoria[k]; } },
    guardar: function (k, v) { try { window.localStorage.setItem(k, v); } catch (e) { memoria[k] = v; } }
  };

  function $(id) { return document.getElementById(id); }
  function dormir(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var estado = {
    llave: null,
    registro: null,          // { nombre, modalidad } si este dispositivo ya se registró
    votadas: {},             // { id: true }
    fecha: null,             // Date de la junta
    cierre: null,            // Date del cierre de registro
    preguntas: new Map(),    // id -> { id, nombre, texto, votos, creado }
    elementos: new Map(),    // id -> <li>
    muroCargado: false,
    modoMuro: "conectando",  // conectando | live | poll
    timerPoll: null,
    reintentoMuro: null,
    ultimoContador: null
  };

  // Cada parte arranca por separado: si una falla, las demás siguen.
  function arrancar(nombre, fn) {
    try {
      var r = fn();
      if (r && typeof r.catch === "function") { r.catch(function (e) { console.warn("[" + nombre + "]", e); }); }
    } catch (e) { console.warn("[" + nombre + "]", e); }
  }

  // ---------- Llamadas a la base (solo funciones rpc) ----------
  function rpc(nombre, args, ms) {
    var ctl = typeof AbortController === "function" ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, ms || 10000) : null;
    return fetch(BASE + "/rest/v1/rpc/" + nombre, {
      method: "POST",
      headers: { "apikey": LLAVE_PUBLICA, "Content-Type": "application/json" },
      body: JSON.stringify(args || {}),
      signal: ctl ? ctl.signal : undefined
    }).then(function (res) {
      if (t) clearTimeout(t);
      if (!res.ok) throw new Error("rpc " + nombre + " " + res.status);
      return res.text();
    }).then(function (txt) {
      return txt ? JSON.parse(txt) : null;
    }).catch(function (e) { if (t) clearTimeout(t); throw e; });
  }

  // ---------- Llave del dispositivo ----------
  function nuevaLlave() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    var b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }
  function cargarIdentidad() {
    var llave = almacen.leer(K_LLAVE);
    if (!llave) { llave = nuevaLlave(); almacen.guardar(K_LLAVE, llave); }
    estado.llave = llave;
    try { estado.registro = JSON.parse(almacen.leer(K_REGISTRO) || "null"); } catch (e) { estado.registro = null; }
    try { estado.votadas = JSON.parse(almacen.leer(K_VOTADAS) || "{}") || {}; } catch (e) { estado.votadas = {}; }
  }
  function marcarVotada(id) {
    estado.votadas[id] = true;
    almacen.guardar(K_VOTADAS, JSON.stringify(estado.votadas));
  }

  // ---------- Fechas (zona de Nueva York) ----------
  var fmtPartes = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONA, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric"
  });
  function partesNY(fecha) {
    var o = {};
    fmtPartes.formatToParts(fecha).forEach(function (p) { if (p.type !== "literal") o[p.type] = parseInt(p.value, 10); });
    return o;
  }
  // El instante exacto de y-m-d h:mi en hora de Nueva York.
  function instanteNY(y, m, d, h, mi) {
    var meta = Date.UTC(y, m - 1, d, h, mi), t = meta;
    for (var i = 0; i < 3; i++) {
      var p = partesNY(new Date(t));
      t += meta - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    }
    return new Date(t);
  }
  // Si la base no responde: tres días después de hoy (el lunes, si caen en fin de semana), 10:00 h de Nueva York.
  function fechaRespaldo() {
    var p = partesNY(new Date());
    var d = new Date(Date.UTC(p.year, p.month - 1, p.day + 3));
    var dow = d.getUTCDay();
    if (dow === 6) d = new Date(d.getTime() + 2 * 864e5);
    else if (dow === 0) d = new Date(d.getTime() + 864e5);
    var junta = instanteNY(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 10, 0);
    var v = new Date(d.getTime() - 864e5);
    var cierre = instanteNY(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate(), 18, 0);
    return { fecha: junta, cierre: cierre };
  }
  function esFechaValida(d) { return d instanceof Date && !isNaN(d.getTime()); }
  function mayus(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function fmtDia(d) {
    return new Intl.DateTimeFormat("es-MX", { timeZone: ZONA, weekday: "long", day: "numeric", month: "long" }).format(d).replace(",", "");
  }
  function fmtHora(d) {
    return new Intl.DateTimeFormat("es-MX", { timeZone: ZONA, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  }

  // ---------- Portada: fecha y cuenta regresiva ----------
  function pintarFechas() {
    if (!estado.fecha) return;
    $("fecha-txt").textContent = mayus(fmtDia(estado.fecha)) + ", " + fmtHora(estado.fecha) + " h, hora de Nueva York";
    if (estado.cierre) {
      $("cierre-txt").textContent = "El registro cierra el " + fmtDia(estado.cierre) + " a las " + fmtHora(estado.cierre) + " h, hora de Nueva York.";
    }
  }
  function cargarFecha() {
    return rpc("datos_junta", {}, 5000).then(function (r) {
      var f = new Date(r && r.fecha), c = new Date(r && r.cierre_registro);
      if (!esFechaValida(f)) throw new Error("fecha");
      estado.fecha = f;
      estado.cierre = esFechaValida(c) ? c : fechaRespaldo().cierre;
    }).catch(function () {
      var r = fechaRespaldo();
      estado.fecha = r.fecha; estado.cierre = r.cierre;
    }).then(function () { pintarFechas(); tictac(); });
  }
  function dos(n) { return (n < 10 ? "0" : "") + n; }
  function tictac() {
    if (!estado.fecha) return;
    var ms = estado.fecha.getTime() - Date.now();
    var el = { d: $("c-dias"), h: $("c-horas"), m: $("c-min"), s: $("c-seg") };
    if (ms <= 0) {
      el.d.textContent = el.h.textContent = el.m.textContent = el.s.textContent = "00";
      return;
    }
    var s = Math.floor(ms / 1000);
    el.d.textContent = dos(Math.floor(s / 86400));
    el.h.textContent = dos(Math.floor(s % 86400 / 3600));
    el.m.textContent = dos(Math.floor(s % 3600 / 60));
    el.s.textContent = dos(s % 60);
  }

  // ---------- Gafete 3D ----------
  function ponerGafete(modalidad) {
    var img = $("gafete-img");
    var enLinea = modalidad === "En línea";
    var src = enLinea ? "img/gafete-linea.webp" : "img/gafete-persona.webp";
    if (img.getAttribute("src") === src) return;
    img.alt = "Gafete de la junta con la redacción, modalidad " + (enLinea ? "en línea" : "en persona");
    if (REDUCIR) { img.src = src; return; }
    img.classList.add("cambia");
    setTimeout(function () { img.src = src; img.classList.remove("cambia"); }, 180);
  }
  function arrancarGafete() {
    var gafete = $("gafete");
    if (REDUCIR || !gafete) return;
    var pendiente = false, rx = 0, ry = 0;
    function aplicar() {
      if (pendiente) return;
      pendiente = true;
      requestAnimationFrame(function () {
        pendiente = false;
        gafete.style.transform = "rotateX(" + rx.toFixed(2) + "deg) rotateY(" + ry.toFixed(2) + "deg)";
      });
    }
    function limitar(v, a, b) { return Math.max(a, Math.min(b, v)); }
    window.addEventListener("pointermove", function (e) {
      if (e.pointerType === "touch") return;
      ry = (e.clientX / window.innerWidth - 0.5) * 22;
      rx = -(e.clientY / window.innerHeight - 0.5) * 16;
      aplicar();
    }, { passive: true });
    var orientando = false;
    function alOrientar(e) {
      if (e.gamma == null || e.beta == null) return;
      ry = limitar(e.gamma, -30, 30) / 30 * 14;
      rx = -limitar(e.beta - 45, -30, 30) / 30 * 10;
      aplicar();
    }
    function activarOrientacion() {
      if (orientando) return;
      orientando = true;
      window.addEventListener("deviceorientation", alOrientar, { passive: true });
    }
    if (typeof window.DeviceOrientationEvent === "undefined") return;
    if (typeof window.DeviceOrientationEvent.requestPermission === "function") {
      // iPhone: el permiso se pide en el primer toque.
      var pedido = false;
      var pedir = function () {
        if (pedido) return;
        pedido = true;
        document.removeEventListener("click", pedir);
        document.removeEventListener("touchend", pedir);
        try {
          window.DeviceOrientationEvent.requestPermission().then(function (r) {
            if (r === "granted") activarOrientacion();
          }).catch(function () {});
        } catch (e) { /* sin permiso: queda el efecto con el dedo o sin movimiento */ }
      };
      document.addEventListener("click", pedir);
      document.addEventListener("touchend", pedir);
    } else {
      activarOrientacion();
    }
  }

  // ---------- Contador de asistentes ----------
  function cargarContador() {
    return rpc("contar_asistentes", {}).then(function (n) {
      n = Number(n);
      if (!isFinite(n)) return;
      var el = $("n-asistentes");
      el.textContent = String(n);
      if (estado.ultimoContador !== null && n !== estado.ultimoContador && !REDUCIR) {
        el.classList.remove("sube"); void el.offsetWidth; el.classList.add("sube");
      }
      estado.ultimoContador = n;
    });
  }

  // ---------- Registro ----------
  function mostrarRegistrado(animar) {
    var r = estado.registro;
    if (!r) return;
    $("form-registro").hidden = true;
    var ok = $("reg-ok");
    $("ok-titulo").textContent = "Tu lugar quedó, " + r.nombre;
    ok.classList.toggle("quieto", !animar);
    ok.hidden = false;
    if (animar) { ok.classList.remove("entra"); void ok.offsetWidth; ok.classList.add("entra"); }
    ponerGafete(r.modalidad);
    var b = $("boton-registro");
    b.textContent = "Hacer una pregunta";
    b.setAttribute("href", "#muro");
  }
  function mensaje(el, texto, tipo) {
    el.textContent = texto || "";
    el.className = "aviso" + (tipo ? " " + tipo : "");
  }
  function modalidadElegida() {
    var r = document.querySelector('input[name="modalidad"]:checked');
    return r ? r.value : "En persona";
  }
  function arrancarRegistro() {
    var form = $("form-registro"), msg = $("reg-msg"), boton = $("boton-enviar");
    Array.prototype.forEach.call(document.querySelectorAll('input[name="modalidad"]'), function (r) {
      r.addEventListener("change", function () { ponerGafete(modalidadElegida()); });
    });
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var nombre = $("nombre").value.trim(), correo = $("correo").value.trim(), modalidad = modalidadElegida();
      if (nombre.length < 2) { mensaje(msg, "Escribe tu nombre.", "error"); $("nombre").focus(); return; }
      if (!/^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(correo)) { mensaje(msg, "Revisa tu correo.", "error"); $("correo").focus(); return; }
      boton.disabled = true;
      mensaje(msg, "Guardando tu lugar…");
      rpc("registrarse", { p_nombre: nombre, p_correo: correo, p_modalidad: modalidad, p_llave: estado.llave }).then(function (r) {
        if (r && r.ok) {
          estado.registro = { nombre: String(r.nombre || nombre.split(/\s+/)[0]), modalidad: modalidad };
          almacen.guardar(K_REGISTRO, JSON.stringify(estado.registro));
          mensaje(msg, "");
          mostrarRegistrado(true);
          arrancar("contador", cargarContador);
        } else if (r && r.motivo === "ya") {
          mensaje(msg, "Ya estás registrado con ese correo", "error");
        } else {
          mensaje(msg, "Revisa tu nombre y tu correo.", "error");
        }
      }).catch(function () {
        mensaje(msg, "No pudimos guardar tu registro. Intenta de nuevo.", "error");
      }).then(function () { boton.disabled = false; });
    });
  }

  // ---------- El muro ----------
  function etiquetaVotos(n) { return n === 1 ? "voto" : "votos"; }
  function reiniciarAnimacion(el, clase) {
    if (REDUCIR) return;
    el.classList.remove(clase); void el.offsetWidth; el.classList.add(clase);
    el.addEventListener("animationend", function fin(e) {
      if (e.target !== el) return;
      el.classList.remove(clase); el.removeEventListener("animationend", fin);
    });
  }
  function crearElemento(p) {
    var li = document.createElement("li");
    li.className = "pregunta";
    li.setAttribute("data-id", String(p.id));
    var nombre = document.createElement("span"); nombre.className = "nombre";
    var texto = document.createElement("p"); texto.className = "texto";
    var pie = document.createElement("div"); pie.className = "pie-p";
    var votos = document.createElement("span"); votos.className = "votos";
    var num = document.createElement("span"); num.className = "n";
    var lbl = document.createElement("span"); lbl.className = "lbl";
    votos.appendChild(num); votos.appendChild(lbl);
    var btn = document.createElement("button"); btn.type = "button"; btn.className = "btn-votar";
    pie.appendChild(votos); pie.appendChild(btn);
    li.appendChild(nombre); li.appendChild(texto); li.appendChild(pie);
    return li;
  }
  function pintarElemento(li, p) {
    li.querySelector(".nombre").textContent = p.nombre;
    li.querySelector(".texto").textContent = p.texto;
    li.querySelector(".n").textContent = String(p.votos);
    li.querySelector(".lbl").textContent = etiquetaVotos(p.votos);
    var btn = li.querySelector(".btn-votar");
    var ya = !!estado.votadas[p.id];
    btn.disabled = ya;
    btn.textContent = ya ? "Votada" : "Votar";
    btn.setAttribute("aria-label", (ya ? "Ya votaste: " : "Votar: ") + p.texto);
  }
  function ordenarMuro() {
    var lista = $("lista");
    var ids = Array.from(estado.preguntas.values()).sort(function (a, b) { return b.creado - a.creado || b.id - a.id; });
    ids.forEach(function (p, i) {
      var li = estado.elementos.get(p.id);
      if (lista.children[i] !== li) lista.insertBefore(li, lista.children[i] || null);
    });
    $("muro-vacio").hidden = ids.length > 0 || !estado.muroCargado;
    if (ids.length === 0 && estado.muroCargado) $("muro-vacio").textContent = "Todavía no hay preguntas. Manda la primera.";
  }
  function normalizar(p) {
    var id = Number(p && p.id);
    if (!isFinite(id)) return null;
    var creado = new Date(p.creado).getTime();
    return {
      id: id,
      nombre: String(p.nombre_pila == null ? "" : p.nombre_pila).slice(0, 30),
      texto: String(p.texto == null ? "" : p.texto).slice(0, 200),
      votos: Math.max(0, Number(p.votos) || 0),
      creado: isFinite(creado) ? creado : 0
    };
  }
  function ponerPregunta(crudo, animar) {
    var p = normalizar(crudo);
    if (!p) return;
    var previa = estado.preguntas.get(p.id);
    estado.preguntas.set(p.id, p);
    var li = estado.elementos.get(p.id);
    var nueva = !li;
    if (nueva) { li = crearElemento(p); estado.elementos.set(p.id, li); }
    pintarElemento(li, p);
    if (nueva) {
      $("lista").appendChild(li);
      if (animar) reiniciarAnimacion(li, "nueva");
    } else if (animar && previa && previa.votos !== p.votos) {
      reiniciarAnimacion(li, "cambio");
      reiniciarAnimacion(li.querySelector(".votos"), "bump");
    }
  }
  function quitarPregunta(id) {
    var li = estado.elementos.get(id);
    if (li && li.parentNode) li.parentNode.removeChild(li);
    estado.elementos.delete(id);
    estado.preguntas.delete(id);
  }
  function cargarMuro() {
    return rpc("ver_muro", {}).then(function (lista) {
      if (!Array.isArray(lista)) lista = [];
      var animar = estado.muroCargado;
      var vistos = {};
      lista.forEach(function (p) { var n = normalizar(p); if (n) { vistos[n.id] = true; ponerPregunta(p, animar); } });
      Array.from(estado.preguntas.keys()).forEach(function (id) { if (!vistos[id]) quitarPregunta(id); });
      estado.muroCargado = true;
      ordenarMuro();
    }).catch(function (e) {
      if (!estado.muroCargado) {
        $("muro-vacio").hidden = false;
        $("muro-vacio").textContent = "No pudimos cargar las preguntas. Seguimos intentando.";
        if (!estado.reintentoMuro) {
          estado.reintentoMuro = setTimeout(function () { estado.reintentoMuro = null; arrancar("muro", cargarMuro); }, 5000);
        }
      }
      throw e;
    });
  }
  function alCambiarMuro(carga) {
    var nuevo = carga && carga.new;
    if (!nuevo) return;
    if (nuevo.visible === false) { quitarPregunta(Number(nuevo.id)); ordenarMuro(); return; }
    ponerPregunta(nuevo, true);
    estado.muroCargado = true;
    ordenarMuro();
  }

  // Preguntar
  function arrancarPreguntar() {
    var form = $("form-pregunta"), campo = $("texto-pregunta"), letras = $("letras"), msg = $("muro-msg"), boton = $("boton-preguntar");
    function contar() {
      var n = campo.value.length;
      letras.textContent = n + "/200";
      letras.classList.toggle("lleno", n >= 200);
    }
    campo.addEventListener("input", contar);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!estado.registro) { mensaje(msg, "Regístrate para preguntar", "error"); return; }
      var texto = campo.value.trim();
      if (texto.length < 3) { mensaje(msg, "Escribe tu pregunta (de 3 a 200 caracteres).", "error"); campo.focus(); return; }
      boton.disabled = true;
      rpc("preguntar", { p_llave: estado.llave, p_texto: texto }).then(function (r) {
        if (r && r.ok) {
          campo.value = ""; contar();
          mensaje(msg, "Tu pregunta ya está en el muro.", "bien");
          arrancar("muro", cargarMuro);
        } else if (r && r.motivo === "registro") {
          mensaje(msg, "Regístrate para preguntar", "error");
        } else if (r && r.motivo === "limite") {
          mensaje(msg, "Ya mandaste tus tres preguntas.", "error");
        } else {
          mensaje(msg, "Escribe tu pregunta (de 3 a 200 caracteres).", "error");
        }
      }).catch(function () {
        mensaje(msg, "No pudimos mandar tu pregunta. Intenta de nuevo.", "error");
      }).then(function () { boton.disabled = false; });
    });
    contar();
  }

  // Votar (un voto por llave del dispositivo, siempre con la función votar)
  function arrancarVotos() {
    var msg = $("muro-msg");
    $("lista").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest(".btn-votar") : null;
      if (!btn || btn.disabled) return;
      var li = btn.closest(".pregunta");
      var id = Number(li && li.getAttribute("data-id"));
      if (!isFinite(id) || estado.votadas[id]) return;
      btn.disabled = true;
      rpc("votar", { p_pregunta: id, p_llave: estado.llave }).then(function (r) {
        var p = estado.preguntas.get(id);
        if (r && r.ok) {
          marcarVotada(id);
          mensaje(msg, "");
          if (p) ponerPregunta({ id: id, nombre_pila: p.nombre, texto: p.texto, votos: r.votos, creado: new Date(p.creado).toISOString() }, true);
        } else if (r && r.motivo === "ya") {
          marcarVotada(id);
          mensaje(msg, "Ya votaste esa pregunta.", "error");
          if (p) pintarElemento(li, p);
        } else {
          mensaje(msg, "Esa pregunta ya no está.", "error");
          quitarPregunta(id); ordenarMuro();
        }
      }).catch(function () {
        btn.disabled = false;
        mensaje(msg, "No pudimos registrar tu voto. Intenta de nuevo.", "error");
      });
    });
  }

  // ---------- En vivo: Realtime, y si no hay, consulta cada 5 segundos ----------
  function ponerMarca(modo) {
    estado.modoMuro = modo;
    var m = $("marca");
    m.setAttribute("data-modo", modo);
    $("marca-txt").textContent = modo === "live" ? "En vivo" : modo === "poll" ? "Actualizando cada 5 s" : "Conectando…";
  }
  function detenerConsulta() {
    if (estado.timerPoll) { clearInterval(estado.timerPoll); estado.timerPoll = null; }
  }
  function iniciarConsulta() {
    if (estado.timerPoll || document.hidden) return;
    estado.timerPoll = setInterval(function () { arrancar("muro", cargarMuro); }, 5000);
  }
  function usarConsulta() {
    if (estado.modoMuro === "live") return;
    ponerMarca("poll");
    iniciarConsulta();
    arrancar("muro", cargarMuro);
  }
  function arrancarEnVivo() {
    var aviso = setTimeout(usarConsulta, 8000);   // si en 8 s no queda SUBSCRIBED, consulta cada 5 s
    return import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm").then(function (mod) {
      var cliente = mod.createClient(BASE, LLAVE_PUBLICA, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
      cliente.channel("muro-en-vivo")
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "muro" }, alCambiarMuro)
        .on("postgres_changes", { event: "UPDATE", schema: "public", table: "muro" }, alCambiarMuro)
        .subscribe(function (st) {
          if (st === "SUBSCRIBED") {
            clearTimeout(aviso);
            detenerConsulta();
            ponerMarca("live");
            arrancar("muro", cargarMuro);
          } else if (st === "CHANNEL_ERROR" || st === "TIMED_OUT" || st === "CLOSED") {
            clearTimeout(aviso);
            estado.modoMuro = "conectando";
            usarConsulta();
          }
        });
    }).catch(function () {
      clearTimeout(aviso);
      usarConsulta();
    });
  }
  function arrancarVisibilidad() {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) { detenerConsulta(); return; }
      if (estado.modoMuro === "poll") iniciarConsulta();
      arrancar("muro", cargarMuro);
      arrancar("contador", cargarContador);
    });
  }

  // ---------- El resumen de hoy ----------
  function cargarResumen() {
    var caja = $("resumen-caja");
    return rpc("resumen_de_hoy", {}).then(function (r) {
      if (!r || !r.texto) return;      // sin resumen: se queda el aviso de mañana a las 7:00
      caja.textContent = "";
      var f = document.createElement("p"); f.className = "fecha-r";
      var d = new Date(String(r.fecha) + "T12:00:00Z");
      f.textContent = esFechaValida(d)
        ? mayus(new Intl.DateTimeFormat("es-MX", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(d).replace(",", ""))
        : String(r.fecha || "");
      var t = document.createElement("p"); t.className = "texto-r"; t.textContent = String(r.texto);
      caja.appendChild(f); caja.appendChild(t);
      var fuentes = Array.isArray(r.fuentes) ? r.fuentes : [];
      var ul = document.createElement("ul");
      fuentes.forEach(function (x) {
        var liga = x && typeof x.liga === "string" ? x.liga : "";
        var titulo = String((x && x.titulo) || "Fuente");
        var li = document.createElement("li");
        if (liga.indexOf("https://") === 0) {
          var a = document.createElement("a");
          a.href = liga; a.rel = "noopener"; a.target = "_blank"; a.textContent = titulo;
          li.appendChild(a);
        } else {
          li.textContent = titulo;
        }
        ul.appendChild(li);
      });
      if (ul.children.length) caja.appendChild(ul);
    });
  }

  // ---------- Vista para proyectar ----------
  function aplicarVista() {
    document.body.classList.toggle("pantalla", window.location.hash === "#pantalla");
  }

  // ---------- Arranque: cada parte por separado ----------
  function iniciar() {
    arrancar("vista", function () { aplicarVista(); window.addEventListener("hashchange", aplicarVista); });
    arrancar("identidad", cargarIdentidad);
    arrancar("registro-guardado", function () { if (estado.registro) mostrarRegistrado(false); });
    arrancar("registro", arrancarRegistro);
    arrancar("gafete", arrancarGafete);
    arrancar("fecha", cargarFecha);
    arrancar("cuenta", function () { setInterval(tictac, 1000); });
    arrancar("contador", function () { var p = cargarContador(); setInterval(function () { if (!document.hidden) arrancar("contador", cargarContador); }, 15000); return p; });
    arrancar("preguntar", arrancarPreguntar);
    arrancar("votos", arrancarVotos);
    arrancar("muro", cargarMuro);
    arrancar("en-vivo", arrancarEnVivo);
    arrancar("visibilidad", arrancarVisibilidad);
    arrancar("resumen", cargarResumen);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", iniciar);
  else iniciar();
})();
