import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

process.env.TWILIO_AUTH_TOKEN = 'test-token'
process.env.PUBLIC_URL = 'https://buzzer.test'
process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/buzzer-`)
process.env.ELEVENLABS_API_KEY = 'test-key'
const { amplify, db, match, publicApp, sign, stream, tones, uiApp } = await import('./server')

const twilio = (path: string, params: Record<string, string>, sig = sign(`https://buzzer.test${path}`, params)) =>
  publicApp(new Request(`http://internal:8080${path}`, { method: 'POST', headers: { 'x-twilio-signature': sig }, body: new URLSearchParams(params) })) as Promise<Response>
const ui = (method: string, path: string, body?: object) =>
  uiApp(new Request(`http://internal:8081${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }))
const call = (sid: string) => db.query<any, [string]>('SELECT * FROM calls WHERE sid = ?1').get(sid)

test("signature matches Twilio's documented example", () => {
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+14158675310', Digits: '1234', From: '+14158675310', To: '+18005551212' }
  expect(sign('https://mycompany.com/myapp.php?foo=1&bar=2', params, '12345')).toBe('GvWf1cFY/Q7PnoempGyD5oXAezc=')
})

test('the public port serves only signed webhooks', async () => {
  expect((await twilio('/twilio/voice', { CallSid: 'CA0' }, 'forged')).status).toBe(403)
  expect((await publicApp(new Request('http://internal:8080/'))).status).toBe(404)
  expect((await publicApp(new Request('http://internal:8080/api/state'))).status).toBe(404)
  expect((await publicApp(new Request('http://internal:8080/api/unlock', { method: 'POST', body: '{"minutes":60}' }))).status).toBe(404)
})

test('the audible tones are a valid WAV of the digits and pauses', async () => {
  const w = tones('ww9ww9')
  expect(w.toString('ascii', 0, 4)).toBe('RIFF')
  expect(w.readUInt32LE(40)).toBe(2 * 2 * (8000 + 2000 + 400)) // twice (1 s gap + 250 ms tone + 50 ms), 2 bytes a sample
  const r = await publicApp(new Request('http://internal:8080/tones.wav'))
  expect(r.headers.get('content-type')).toBe('audio/wav')
  expect(await (await twilio('/twilio/voice', { CallSid: 'CA9' })).text()).not.toContain('tones.wav') // locked: asks first
})

test('keywords match whole words, any case and accent', () => {
  expect(match("Hi, it's a PARCEL delivery", ['zebra', 'parcel'])).toBe('parcel')
  expect(match('Zébra.', ['zebra'])).toBe('zebra')
  expect(match('zebras running', ['zebra'])).toBeUndefined()
  expect(match('', ['zebra'])).toBeUndefined()
})

test('a keyword opens the door, anything else is asked again then refused', async () => {
  await ui('POST', '/api/keywords', { word: ' Parcel ' })
  const asked = await (await twilio('/twilio/voice', { CallSid: 'CA1', From: '+16045550100' })).text()
  expect(asked).toContain('<Gather input="speech"')
  expect(asked).toContain('hints="parcel"')
  const opened = await (await twilio('/twilio/speech?try=1', { CallSid: 'CA1', SpeechResult: 'Parcel delivery.' })).text()
  expect(opened).toContain('<Play digits="ww9ww9"/><Play>https://buzzer.test/tones.wav</Play>')
  expect(call('CA1')).toMatchObject({ caller: '+16045550100', outcome: 'keyword', keyword: 'parcel', heard: 'Parcel delivery.' })

  await twilio('/twilio/voice', { CallSid: 'CA2' })
  expect(await (await twilio('/twilio/speech?try=1', { CallSid: 'CA2', SpeechResult: 'pizza' })).text()).toContain('try=2')
  const refused = await (await twilio('/twilio/speech?try=2', { CallSid: 'CA2', SpeechResult: 'pizza please' })).text()
  expect(refused).not.toContain('<Play')
  expect(call('CA2')).toMatchObject({ outcome: 'denied', heard: 'pizza / pizza please' })

  await twilio('/twilio/voice', { CallSid: 'CA3' })
  await twilio('/twilio/speech?try=1', { CallSid: 'CA3' })
  await twilio('/twilio/speech?try=2', { CallSid: 'CA3' })
  expect(call('CA3').outcome).toBe('silent')
})

test('an unlock window opens every buzz until it is locked', async () => {
  const s = await (await ui('POST', '/api/unlock', { minutes: 15 })).json()
  expect(Math.abs(s.until - s.now - 15 * 60_000)).toBeLessThan(1000)
  expect(await (await twilio('/twilio/voice', { CallSid: 'CA4' })).text()).toContain('<Play digits=')
  expect(call('CA4').outcome).toBe('window')
  await ui('POST', '/api/unlock', { minutes: 0 })
  expect(await (await twilio('/twilio/voice', { CallSid: 'CA5' })).text()).toContain('<Gather')
  expect((await ui('POST', '/api/unlock', { minutes: -1 })).status).toBe(400)
})

test('the UI lists keywords and history, and removes keywords', async () => {
  await ui('POST', '/api/keywords', { word: 'zebra' })
  let s = await (await ui('GET', '/api/state')).json()
  expect(s.keywords).toEqual(['parcel', 'zebra'])
  expect(s.calls[0]).toMatchObject({ outcome: 'asking' })
  s = await (await ui('DELETE', '/api/keywords?word=zebra')).json()
  expect(s.keywords).toEqual(['parcel'])
  expect((await uiApp(new Request('http://internal:8081/'))).headers.get('content-type')).toContain('text/html')
})

test('when Twilio hears nothing, the amplified stream is transcribed and can open the door', async () => {
  await ui('POST', '/api/keywords', { word: 'tango' })
  const quiet = Buffer.alloc(1600, 0xf0) // a level of 120 of 32767
  const loud = amplify(quiet)
  expect(loud.readInt16LE(44)).toBe(120 * 40)
  expect(amplify(Buffer.alloc(1600, 0x80)).readInt16LE(44)).toBe(24000) // already loud: never clips

  expect((await publicApp(new Request('http://internal:8080/twilio/stream', { headers: { 'x-twilio-signature': 'forged' } })))!.status).toBe(403)
  expect(await (await twilio('/twilio/voice', { CallSid: 'CA6' })).text()).toContain('<Start><Stream url="wss://buzzer.test/twilio/stream"/></Start><Gather')
  const ws = { data: { sid: '' } }
  stream.message(ws, JSON.stringify({ event: 'start', start: { callSid: 'CA6' } }))
  stream.message(ws, JSON.stringify({ event: 'media', media: { payload: quiet.toString('base64') } }))
  const realFetch = globalThis.fetch
  let sent: FormData | undefined
  globalThis.fetch = (async (_: string, init: RequestInit) => ((sent = init.body as FormData), Response.json({ text: 'Tango.' }))) as any
  try {
    expect(await (await twilio('/twilio/speech?try=1', { CallSid: 'CA6' })).text()).toContain('<Play digits=')
  } finally {
    globalThis.fetch = realFetch
  }
  expect(sent!.getAll('keyterms')).toContain('tango')
  expect(call('CA6')).toMatchObject({ outcome: 'keyword', keyword: 'tango', heard: 'Tango.' })
  stream.close(ws)
  expect(db.query<any, []>("SELECT length(ulaw) AS n FROM audio WHERE sid = 'CA6'").get().n).toBe(1600)
})
