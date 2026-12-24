import assert from 'node:assert/strict'
import test from 'node:test'
import { Cancelado, elegirSeason, elegirUpgrade, importableFrom, simcFileName, sleep } from './lib.mjs'

// Textos reales de Raidbots (dic 2026): el innerText trae saltos de linea.
const MITICO = ['Base level, no upgrades', 'Apply gold-only upgrades', '341\n\nVenomforged', '334\n\nMyth 6/6', '331\n\nMyth 5/6']

test('max es el 6/6 del track, no la opcion de oro ni Venomforged', () => {
  assert.equal(elegirUpgrade(MITICO, 'max'), 3)
  assert.equal(elegirUpgrade(MITICO, undefined), 3)
})

test('un nivel fijado a mano se busca por texto y falla si no esta', () => {
  assert.equal(elegirUpgrade(MITICO, '331'), 4)
  assert.equal(elegirUpgrade(MITICO, '341 Venomforged'), 2)
  assert.throws(() => elegirUpgrade(MITICO, '999'), /no esta entre las opciones/)
})

test('sin ningun tope N/N falla en vez de simular otra cosa', () => {
  assert.throws(() => elegirUpgrade(MITICO.slice(0, 3), 'max'), /nivel maximo/)
})

test('la raid es la season mas alta que ofrezca Raidbots', () => {
  assert.equal(elegirSeason(['Season 2 Raids'], 'Season Raids'), 'Season 2 Raids')
  assert.equal(elegirSeason(['Season 2 Raids', 'Season 3 Raids'], 'Season Raids'), 'Season 3 Raids')
  assert.equal(elegirSeason(['Season 3 Raids'], 'Season 2 Raids'), 'Season 3 Raids')
  assert.equal(elegirSeason(['Season 3 Raids', 'Season 2 Raids'], 'Season 2 Raids'), 'Season 2 Raids')
})

test('los nombres con acentos distintos no comparten fichero', () => {
  const nombres = ['Námi', 'Namì', 'Zês', 'Zës'].map((name) => simcFileName({ name, spec: 'holy' }))
  assert.equal(new Set(nombres).size, 4)
})

test('lo ya subido a WoWUtils no se vuelve a subir', () => {
  const r = { url: 'u', state: 'complete' }
  assert.equal(importableFrom([r, { ...r, subido: true }, { ...r, state: 'cancelled' }]).length, 1)
})

test('cancelar corta las esperas al momento', async () => {
  const corte = new AbortController()
  const espera = sleep(60_000, corte.signal)
  corte.abort()
  await assert.rejects(espera, Cancelado)
})

test('al subir, un corte de red no frena al resto y un 429 se reintenta', async (t) => {
  const { importDroptimizers, setLogger } = await import('./lib.mjs')
  setLogger(() => {})
  t.after(() => setLogger(null))
  const respuesta = (status, extra = {}) => new Response('{}', { status, headers: { 'x-ratelimit-remaining': '50', ...extra } })
  const guion = [new Error('sin red'), respuesta(429, { 'x-ratelimit-reset': '0' }), respuesta(200)]
  t.mock.method(globalThis, 'fetch', async () => {
    const r = guion.shift()
    if (r instanceof Error) throw r
    return r
  })
  const { done, failed } = await importDroptimizers([{ url: 'a' }, { url: 'b' }], { apiKey: 'k', groupId: 'g' })
  assert.deepEqual([failed.map((f) => f.url), done.map((d) => d.url)], [['a'], ['b']])
})
