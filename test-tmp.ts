// `bun test` runs this first (bunfig.toml): the tests' temp files go in a dir of the run's own, deleted when it ends, also
// when a test fails or the run is stopped.
import { afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const dir = mkdtempSync(`${tmpdir()}/bun-test-`)
process.env.TMPDIR = dir
const clean = () => rmSync(dir, { recursive: true, force: true })
afterAll(clean)
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => (clean(), process.exit(1)))
