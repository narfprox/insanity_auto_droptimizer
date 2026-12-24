/**
 * Interfaz grafica: un servidor local + una ventana de aplicacion.
 *
 * No es una web: el servidor solo escucha en 127.0.0.1 y la ventana se abre con
 * el modo --app de Chrome, sin barra de direcciones ni pestañas, con su propio
 * icono en la barra de tareas. Se usa el navegador que ya esta instalado en vez
 * de arrastrar un motor grafico propio (Electron son +150 MB).
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  HERE, DATOS, MEDIA_DIR, UI_PROFILE_DIR, OUT_DIR, SIMC_DIR, log, setLogger, parseSimc, simcFileName, looksLikeSimc,
  loadConfig, saveConfig, loadProfiles,
  launchContext, describeSession, login, logout, ensureLogin,
  readWowutils, saveWowutils, checkWowutils, importDroptimizers, importableFrom,
  latestResultsFile, buildTasks, runTasks, writeResults, Cancelado,
} from './lib.mjs'
import { PAGINA } from './ui-page.mjs'

const MAX_WORKERS = 5

// ---------------------------------------------------------------- estado

const clientes = new Set()   // conexiones SSE abiertas

// La tanda en marcha, o null. Abortarla corta las esperas y cierra el navegador.
let tanda = null
const hayTanda = () => !!tanda

// Al abrir la ventana se recupera la ultima tanda de disco: asi los enlaces
// siguen ahi despues de cerrar el programa, y se pueden subir a WoWUtils.
let ficheroResultados = latestResultsFile(OUT_DIR)
let ultimosResultados = (() => {
  try {
    const fichero = ficheroResultados
    if (!fichero) return []
    // Si esa misma tanda ya se borro de la pantalla, no se vuelve a sacar.
    if (loadConfig().resultadosVistosHasta === path.basename(fichero)) return []
    return JSON.parse(fs.readFileSync(fichero, 'utf8'))
  } catch { return [] }
})()

const emitir = (tipo, datos) => {
  const mensaje = `data: ${JSON.stringify({ tipo, ...datos })}\n\n`
  for (const c of clientes) c.write(mensaje)
}

// ---------------------------------------------------------------- acciones

/*
 * Chrome no permite dos procesos con el mismo perfil: el segundo tumba al primero
 * o se queda sin arrancar. Por eso todo lo que abre navegador hace cola aqui.
 */
let turno = Promise.resolve()

function conNavegador(fn, signal) {
  const mio = turno.then(async () => {
    if (signal?.aborted) throw new Cancelado()
    const context = await launchContext({ headless: true })
    const cerrar = () => context.close().catch(() => {})
    signal?.addEventListener('abort', cerrar, { once: true })
    try {
      if (signal?.aborted) throw new Cancelado()
      context.setDefaultTimeout(60000)
      const page = context.pages()[0] || (await context.newPage())
      return await fn({ context, page })
    } finally {
      signal?.removeEventListener('abort', cerrar)
      await cerrar()
    }
  })
  turno = mio.catch(() => {})
  return mio
}

/*
 * La cuenta se comprueba abriendo el navegador, que tarda. Se mira una vez al
 * arrancar, en segundo plano, y la ventana se entera por el evento 'cuenta':
 * asi se pinta al momento en vez de esperar.
 */
let sesionConocida = { text: 'comprobando cuenta…', anonymous: true }

function anotarSesion(sesion) {
  sesionConocida = sesion
  emitir('cuenta', { texto: sesion.text })
}

async function comprobarSesion() {
  try {
    anotarSesion(await conNavegador(async ({ context }) => ensureLogin(context, await describeSession(context))))
  } catch (e) {
    anotarSesion({ anonymous: true, text: 'no se pudo comprobar la cuenta' })
    emitir('log', { texto: `No se pudo comprobar la cuenta: ${e.message}` })
  }
}

function exigirSinTanda() {
  if (hayTanda()) throw new Error('Hay una tanda en marcha: espera a que acabe o cancelala')
}

/** Los SimC guardados, con su fecha: uno viejo da resultados de un equipo viejo. */
function simcGuardados() {
  if (!fs.existsSync(SIMC_DIR)) return []
  return fs.readdirSync(SIMC_DIR).filter((f) => f.endsWith('.simc')).map((fichero) => {
    const ruta = path.join(SIMC_DIR, fichero)
    const { name, spec } = parseSimc(fs.readFileSync(ruta, 'utf8'))
    return { fichero, name, spec, dias: Math.floor((Date.now() - fs.statSync(ruta).mtimeMs) / 86400000) }
  }).filter((g) => g.name)
}

function estado() {
  const config = loadConfig()
  const perfiles = loadProfiles()
  // Sin nada guardado manda el perfil: los que traen "default": false salen sin marcar.
  const activos = config.profiles?.length
    ? config.profiles
    : perfiles.filter((p) => p.default !== false).map((p) => p.key)
  return {
    sesion: { texto: sesionConocida.text, anonima: sesionConocida.anonymous },
    perfiles: perfiles.map((p) => ({ ...p, activo: activos.includes(p.key) })),
    config: {
      concurrency: config.concurrency || 'auto',
      simcVersion: config.simcVersion || 'nightly',
    },
    wowutils: !!readWowutils(),
    corriendo: hayTanda(),
    resultados: ultimosResultados,
    simcGuardados: simcGuardados(),
  }
}

/** Lanza el SimC pegado (si lo hay) y los guardados que se hayan marcado. */
async function lanzar({ simc, guardados = [], perfiles = [] }) {
  if (hayTanda()) throw new Error('Ya hay una tanda en marcha')

  // Por fichero, para que pegar un personaje que ademas esta marcado no lo duplique.
  const personajes = new Map()
  for (const { fichero } of simcGuardados().filter((g) => guardados.includes(g.fichero))) {
    const texto = fs.readFileSync(path.join(SIMC_DIR, fichero), 'utf8')
    personajes.set(fichero, { simc: texto, character: parseSimc(texto) })
  }
  if (simc?.trim()) {
    if (!looksLikeSimc(simc)) throw new Error('Eso no parece un export del addon SimC')
    const character = parseSimc(simc)
    const fichero = simcFileName(character)
    fs.mkdirSync(SIMC_DIR, { recursive: true })
    fs.writeFileSync(path.join(SIMC_DIR, fichero), simc)
    personajes.set(fichero, { simc, character })
  }
  if (!personajes.size) throw new Error('Pega un SimC o marca algun personaje guardado')
  const lista = [...personajes.values()]

  const todos = loadProfiles()
  const elegidos = todos.filter((p) => perfiles.includes(p.key))
  if (!elegidos.length) throw new Error('No has elegido ningun perfil')

  const config = loadConfig()
  const bruto = config.concurrency || 'auto'
  const workers = bruto === 'auto' ? MAX_WORKERS : Math.max(1, Number(bruto) || 1)

  const corte = new AbortController()
  tanda = corte
  emitir('estado', {
    corriendo: true,
    personaje: lista.map(({ character }) => `${character.name} · ${character.spec}`).join(', '),
  })

  // El progreso de la libreria se manda al panel de la ventana.
  setLogger((...m) => {
    const texto = m.join(' ')
    console.log(texto)
    emitir('log', { texto })
  })

  try {
    const resultados = await conNavegador(async ({ context, page }) => {
      const tareas = buildTasks(lista, elegidos)
      return runTasks(context, page, tareas, {
        workers: Math.min(workers, tareas.length),
        timeoutMin: 25,
        simcVersion: config.simcVersion || 'nightly',
        signal: corte.signal,
      })
    }, corte.signal)
    ultimosResultados = resultados
    ficheroResultados = writeResults(OUT_DIR, resultados).outJson
    emitir('resultados', { resultados })
    return resultados
  } catch (e) {
    // Cancelar antes de que arranque el navegador no es un error que enseñar.
    if (!corte.signal.aborted) throw e
  } finally {
    tanda = null
    setLogger(null)
    emitir('estado', { corriendo: false })
  }
}

/** Donde buscar los didop: junto al .exe o en assets/ cuando se ejecuta el codigo. */
const carpetasDidop = () => [MEDIA_DIR, path.join(HERE, 'assets')].filter((d) => fs.existsSync(d))

/** Uno al azar entre todos los didop-* disponibles. */
function elegirDidop() {
  const vistos = new Map()
  for (const carpeta of carpetasDidop()) {
    for (const f of fs.readdirSync(carpeta)) {
      if (/^didop-[\w-]+\.(gif|mp4|webm)$/i.test(f) && !vistos.has(f)) vistos.set(f, carpeta)
    }
  }
  const nombres = [...vistos.keys()]
  if (!nombres.length) return null
  const nombre = nombres[Math.floor(Math.random() * nombres.length)]
  return { nombre, video: /\.(mp4|webm)$/i.test(nombre), url: `/didop/${nombre}` }
}

// ---------------------------------------------------------------- servidor

const rutas = {
  'GET /api/estado': () => estado(),

  'POST /api/lanzar': async (body) => {
    lanzar(body).catch((e) => emitir('error', { mensaje: e.message }))
    return { ok: true }
  },

  // Lo que ya se envio a Raidbots sigue alli y conserva su URL; lo demas no se lanza.
  'POST /api/cancelar': () => {
    if (tanda) { emitir('log', { texto: 'Cancelando…' }); tanda.abort() }
    return { ok: true }
  },

  // La ventana no parsea el SimC por su cuenta: pregunta aqui, para que no haya
  // dos versiones de la misma logica que se desincronizan (paso con las clases
  // sin guion bajo: deathknight, demonhunter).
  'POST /api/detectar': (body) => {
    const texto = body.simc || ''
    if (!texto.trim()) return { vacio: true }
    const personaje = parseSimc(texto)
    return { ...personaje, valido: looksLikeSimc(texto) }
  },

  /*
   * Borra los resultados de la pantalla. Los ficheros de out/ NO se tocan (ahi
   * estan las URLs por si alguien las necesita luego): solo se apunta hasta que
   * fecha estan vistos, para que no vuelvan a salir al reabrir la ventana.
   */
  'POST /api/limpiar': () => {
    ultimosResultados = []
    const fichero = latestResultsFile(OUT_DIR)
    saveConfig({ ...loadConfig(), resultadosVistosHasta: fichero ? path.basename(fichero) : '' })
    emitir('resultados', { resultados: [] })
    return { ok: true }
  },

  'POST /api/perfiles': (body) => {
    saveConfig({ ...loadConfig(), profiles: body.perfiles })
    return { ok: true }
  },

  'POST /api/opciones': (body) => {
    const config = loadConfig()
    if (body.concurrency) config.concurrency = body.concurrency
    if (body.simcVersion) config.simcVersion = body.simcVersion
    saveConfig(config)
    return { ok: true }
  },

  'POST /api/login': async (body) => {
    exigirSinTanda()
    const resultado = await conNavegador(({ context }) => login(context, body))
    if (!resultado.ok) throw new Error(resultado.message)
    if (body.guardar) {
      const { saveAccount } = await import('./lib.mjs')
      saveAccount({ email: body.email, password: body.password })
    }
    anotarSesion(resultado.session)
    return { texto: resultado.session.text }
  },

  'POST /api/logout': async () => {
    exigirSinTanda()
    await conNavegador(async ({ context }) => {
      await logout(context)
      anotarSesion(await describeSession(context))
    })
    return { ok: true }
  },

  'POST /api/wowutils': async (body) => {
    const comprobacion = await checkWowutils(body)
    if (!comprobacion.ok) throw new Error(comprobacion.message)
    saveWowutils(body)
    return { grupo: comprobacion.name, puntos: comprobacion.remaining }
  },

  'POST /api/subir': async () => {
    const credenciales = readWowutils()
    if (!credenciales) throw new Error('Falta configurar la API key de WoWUtils')
    const items = importableFrom(ultimosResultados)
    if (!items.length) throw new Error('No hay droptimizers terminados sin subir')
    setLogger((...m) => emitir('log', { texto: m.join(' ') }))
    try {
      const { done, failed } = await importDroptimizers(items, credenciales)
      // Se apunta en el fichero: volver a subir lo mismo gastaria puntos del grupo.
      const subidas = new Set(done.map((d) => d.url))
      for (const r of ultimosResultados) if (subidas.has(r.url)) r.subido = true
      if (ficheroResultados) fs.writeFileSync(ficheroResultados, JSON.stringify(ultimosResultados, null, 2))
      emitir('resultados', { resultados: ultimosResultados })
      return { subidos: done.length, fallidos: failed.length }
    } finally { setLogger(null) }
  },
}

function leerCuerpo(req) {
  return new Promise((resolve, reject) => {
    let datos = ''
    req.on('data', (c) => { datos += c; if (datos.length > 2e6) req.destroy() })
    req.on('end', () => { try { resolve(datos ? JSON.parse(datos) : {}) } catch (e) { reject(e) } })
  })
}

export async function arrancarUI({ puerto = 0, abrir = true } = {}) {
  const servidor = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')

    // El icono de la ventana y de la barra de tareas: el pulpo de la guild.
    if (url.pathname === '/icono.png') {
      const icono = [path.join(MEDIA_DIR, 'pulpo.png'), path.join(HERE, 'assets', 'pulpo.png')]
        .find((f) => fs.existsSync(f))
      if (!icono) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' })
      return res.end(fs.readFileSync(icono))
    }

    // Uno al azar de los didop-* que haya. Se pueden añadir o quitar ficheros
    // sin tocar el programa: se leen de la carpeta en cada lanzamiento.
    if (url.pathname === '/api/didop') {
      const cual = elegirDidop()
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify(cual || {}))
    }

    if (url.pathname.startsWith('/didop/')) {
      const nombre = path.basename(decodeURIComponent(url.pathname))
      const fichero = carpetasDidop().map((d) => path.join(d, nombre)).find((f) => fs.existsSync(f))
      if (!fichero || !/^didop-[\w-]+\.(gif|mp4|webm)$/i.test(nombre)) return res.writeHead(404).end()
      res.writeHead(200, {
        'Content-Type': nombre.endsWith('.mp4') ? 'video/mp4'
          : nombre.endsWith('.webm') ? 'video/webm' : 'image/gif',
        'Cache-Control': 'no-store',
      })
      return res.end(fs.readFileSync(fichero))
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(PAGINA)
    }

    if (url.pathname === '/api/eventos') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(': conectado\n\n')
      clientes.add(res)
      req.on('close', () => clientes.delete(res))
      return
    }

    const clave = `${req.method} ${url.pathname}`
    const manejador = rutas[clave]
    if (!manejador) {
      res.writeHead(404).end('no existe')
      return
    }
    try {
      const cuerpo = req.method === 'POST' ? await leerCuerpo(req) : {}
      const datos = await manejador(cuerpo)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(datos ?? {}))
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: e.message }))
    }
  })

  await new Promise((r) => servidor.listen(puerto, '127.0.0.1', r))
  const direccion = `http://127.0.0.1:${servidor.address().port}`
  log(`Interfaz en ${direccion}`)
  comprobarSesion()

  if (!abrir) return { direccion, servidor, abierta: true }

  const ventana = abrirVentana(direccion)
  if (!ventana) {
    servidor.close()
    return { direccion, servidor, abierta: false }
  }
  // Cuando el usuario cierra la ventana, se acaba el programa.
  await new Promise((resolve) => ventana.on('exit', resolve))
  // Sin esto el navegador de una tanda a medias se quedaria vivo.
  tanda?.abort()
  await turno
  servidor.close()
  return { direccion, servidor, abierta: true }
}

/** Ruta del navegador con el que abrir la ventana, o null si no hay ninguno. */
export function encontrarNavegador() {
  const candidatos = [
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ]
  return candidatos.find((f) => f && fs.existsSync(f)) || null
}

/** Abre la ventana de aplicacion: sin pestañas, sin barra de direcciones. */
function abrirVentana(direccion) {
  const exe = encontrarNavegador()
  if (!exe) return null

  return spawn(exe, [
    `--app=${direccion}`,
    `--user-data-dir=${UI_PROFILE_DIR}`, // perfil aparte: no toca tu navegador
    '--window-size=1180,860',
    '--no-first-run',
    '--no-default-browser-check',
    // La pagina esta en español: sin esto Chrome ofrece traducirla cada vez.
    '--disable-features=Translate,TranslateUI',
    '--disable-translate',
  ], { detached: false, stdio: 'ignore' })
}
