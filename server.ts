// Buzzer: answers the building intercom on a Twilio number and opens the door by playing a keypad tone.
// While an unlock window is open every buzz opens the door; otherwise the caller is asked who it is, and saying one
// of the keywords opens it. Two listeners: the public one serves only Twilio's signed webhooks, the UI one is
// reachable only through the tailnet (a tailscale sidecar runs `tailscale serve` in front of it).
import { Database } from 'bun:sqlite'
import { createHmac, timingSafeEqual } from 'node:crypto'

const env = process.env
const TOKEN = env.TWILIO_AUTH_TOKEN ?? '' // empty = every webhook is refused
const PUBLIC_URL = (env.PUBLIC_URL ?? 'http://localhost:8080').replace(/\/$/, '') // the URL Twilio calls, which signatures cover
// Hardware knobs. OPEN_DIGITS is Twilio <Play digits>: each "w" waits half a second, since intercoms often miss a
// tone sent the instant the call connects; the digit plays twice in case the first one is missed.
const OPEN_DIGITS = env.OPEN_DIGITS ?? 'ww9ww9'
const GREETING = env.GREETING ?? 'Hello! Who is it?'
const VOICE = env.VOICE ?? 'Polly.Joanna'
const LANGUAGE = env.LANGUAGE ?? 'en-US'
const TRIES = Number(env.TRIES ?? 2) // how many times a caller may answer before we hang up

export const db = new Database(`${env.DATA_DIR ?? '.'}/buzzer.db`, { create: true, strict: true })
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS keywords (word TEXT PRIMARY KEY);
-- outcome: window (opened, unlock window), keyword (opened, said a keyword), denied, silent,
-- asking (still talking, or hung up before answering: the UI tells them apart by age)
CREATE TABLE IF NOT EXISTS calls (sid TEXT PRIMARY KEY, at INTEGER NOT NULL, caller TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL, heard TEXT NOT NULL DEFAULT '', keyword TEXT);
`)

const until = () => Number(db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'until'").get()?.value ?? 0)
const setUntil = (t: number) => db.query("INSERT INTO settings (key, value) VALUES ('until', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").run(String(t))
const keywords = () => db.query<{ word: string }, []>('SELECT word FROM keywords ORDER BY word').all().map((r) => r.word)
const outcome = (sid: string, outcome: string, keyword: string | null = null) =>
  db.query('UPDATE calls SET outcome = ?2, keyword = ?3 WHERE sid = ?1').run(sid, outcome, keyword)

// Lowercase words with accents and punctuation gone, padded so includes() only matches whole words.
export const norm = (s: string) => ` ${s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
export const match = (heard: string, words: string[]) => words.find((w) => norm(w).trim() && norm(heard).includes(norm(w)))

// https://www.twilio.com/docs/usage/security#validating-requests
export const sign = (url: string, params: Record<string, string>, token = TOKEN) =>
  createHmac('sha1', token).update(url + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64')
const valid = (sig: string, url: string, params: Record<string, string>) => {
  if (!TOKEN) return false
  const a = Buffer.from(sig), b = Buffer.from(sign(url, params))
  return a.length === b.length && timingSafeEqual(a, b)
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`)
const twiml = (body: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { 'content-type': 'text/xml' } })
const say = (text: string) => `<Say voice="${xml(VOICE)}" language="${xml(LANGUAGE)}">${xml(text)}</Say>`
// The tones go out twice: as telephone-event digits (what intercoms detect best), then as plain audio of the same
// tones, which the caller can actually hear (phones rarely play received digits aloud) and which is a second chance.
const open = `<Play digits="${xml(OPEN_DIGITS)}"/><Play>${xml(PUBLIC_URL)}/tones.wav</Play><Pause length="1"/><Hangup/>`

// OPEN_DIGITS as audio: 16-bit 8 kHz mono WAV, each digit a 250 ms DTMF tone, each "w" half a second of silence.
const DTMF: Record<string, [number, number]> = {
  1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477],
  7: [852, 1209], 8: [852, 1336], 9: [852, 1477], '*': [941, 1209], 0: [941, 1336], '#': [941, 1477],
}
export const tones = (digits: string) => {
  const rate = 8000, samples: number[] = []
  for (const d of digits.toLowerCase()) {
    if (d === 'w') samples.push(...new Array(rate / 2).fill(0))
    const f = DTMF[d]
    if (!f) continue
    for (let i = 0; i < rate / 4; i++) samples.push(Math.round(12000 * (Math.sin((2 * Math.PI * f[0] * i) / rate) + Math.sin((2 * Math.PI * f[1] * i) / rate))))
    samples.push(...new Array(rate / 20).fill(0))
  }
  const b = Buffer.alloc(44 + samples.length * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((s, i) => b.writeInt16LE(s, 44 + i * 2))
  return b
}
const wav = tones(OPEN_DIGITS)
const ask = (n: number) =>
  `<Gather input="speech" action="${xml(`${PUBLIC_URL}/twilio/speech?try=${n}`)}" method="POST" actionOnEmptyResult="true" speechTimeout="auto" timeout="6" language="${xml(LANGUAGE)}" hints="${xml(keywords().join(', '))}">${say(n === 1 ? GREETING : "Sorry, I didn't catch that. Who is it?")}</Gather>`

export const voice = (path: string, n: number, p: Record<string, string>) => {
  const sid = p.CallSid ?? ''
  if (path === '/twilio/voice') {
    const unlocked = Date.now() < until()
    db.query('INSERT OR IGNORE INTO calls (sid, at, caller, outcome) VALUES (?1, ?2, ?3, ?4)').run(sid, Date.now(), p.From ?? '', unlocked ? 'window' : 'asking')
    return twiml(unlocked ? open : ask(1))
  }
  if (path === '/twilio/speech') {
    const heard = (p.SpeechResult ?? '').trim()
    if (heard) db.query("UPDATE calls SET heard = CASE heard WHEN '' THEN ?2 ELSE heard || ' / ' || ?2 END WHERE sid = ?1").run(sid, heard)
    const word = match(heard, keywords())
    if (word) return outcome(sid, 'keyword', word), twiml(open)
    if (Date.now() < until()) return outcome(sid, 'window'), twiml(open) // unlocked from the UI while they were talking
    if (n < TRIES) return twiml(ask(n + 1))
    outcome(sid, heard ? 'denied' : 'silent')
    return twiml(`${say('Sorry, I can not let you in.')}<Hangup/>`)
  }
  return new Response('Not found', { status: 404 })
}

export const publicApp = async (req: Request) => {
  const url = new URL(req.url)
  if (url.pathname === '/health') return new Response('ok')
  if (url.pathname === '/tones.wav') return new Response(wav, { headers: { 'content-type': 'audio/wav' } }) // Twilio fetches it unsigned
  if (req.method !== 'POST' || !url.pathname.startsWith('/twilio/')) return new Response('Not found', { status: 404 })
  const params = Object.fromEntries(new URLSearchParams(await req.text()))
  if (!valid(req.headers.get('x-twilio-signature') ?? '', PUBLIC_URL + url.pathname + url.search, params)) return new Response('Forbidden', { status: 403 })
  return voice(url.pathname, Number(url.searchParams.get('try') ?? 1), params)
}

const state = () => ({
  now: Date.now(),
  until: until(),
  number: env.BUZZER_NUMBER ?? '',
  keywords: keywords(),
  calls: db.query('SELECT at, caller, outcome, heard, keyword FROM calls ORDER BY at DESC, rowid DESC LIMIT 200').all(),
})
const page = await Bun.file(new URL('./index.html', import.meta.url)).text()

// Only reachable over the tailnet. JSON bodies and DELETE need a CORS preflight, so other sites can't post here.
export const uiApp = async (req: Request) => {
  const { pathname, searchParams } = new URL(req.url)
  if (req.method === 'GET' && pathname === '/') return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } })
  if (req.method === 'GET' && pathname === '/api/state') return Response.json(state())
  if (req.method === 'DELETE' && pathname === '/api/keywords') {
    db.query('DELETE FROM keywords WHERE word = ?1').run(searchParams.get('word') ?? '')
    return Response.json(state())
  }
  if (req.method === 'POST' && req.headers.get('content-type')?.startsWith('application/json')) {
    const body = await req.json().catch(() => ({}))
    if (pathname === '/api/unlock') {
      const minutes = Number(body.minutes)
      if (!(minutes >= 0 && minutes <= 7 * 24 * 60)) return Response.json({ error: 'minutes must be 0 to 10080' }, { status: 400 })
      setUntil(minutes ? Date.now() + minutes * 60_000 : 0)
      return Response.json(state())
    }
    if (pathname === '/api/keywords') {
      const word = norm(String(body.word ?? '')).trim().slice(0, 60)
      if (!word) return Response.json({ error: 'empty keyword' }, { status: 400 })
      db.query('INSERT OR IGNORE INTO keywords (word) VALUES (?1)').run(word)
      return Response.json(state())
    }
  }
  return new Response('Not found', { status: 404 })
}

if (import.meta.main) {
  if (!TOKEN) console.warn('TWILIO_AUTH_TOKEN is not set: every Twilio webhook will be refused')
  Bun.serve({ port: Number(env.PUBLIC_PORT ?? 8080), fetch: publicApp })
  Bun.serve({ port: Number(env.UI_PORT ?? 8081), fetch: uiApp })
  console.log('buzzer: public webhooks on', env.PUBLIC_PORT ?? 8080, '| tailnet UI on', env.UI_PORT ?? 8081)
}
