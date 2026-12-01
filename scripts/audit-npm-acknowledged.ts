// Copyright (c) 2026 whizBANG Developers LLC. All rights reserved.
// Proprietary and confidential. Do not distribute.

/**
 * `npm audit` with acknowledgements: a manifest's advisories at or above a level, less those a
 * dated row in `scripts/baselines/security-allowlist.json` acknowledges until its `reviewBy`.
 *
 *   npx tsx scripts/audit-npm-acknowledged.ts --manifest <dir> --level critical|high
 *   npx tsx scripts/audit-npm-acknowledged.ts --self-test
 *
 * Why it exists (2026-12-01): the pre-push gate and `test:security` read `npm audit`'s raw counts,
 * which cannot acknowledge anything. GHSA-ghv9-86vm-4v8m (cross-spawn, critical, Windows-only) was
 * published that day while its fix, 7.1.0, waits the six days FORGE-121 (Every dependency version
 * waits 6 days before a WBD repo or the sealed mirror adopts it; security updates get no automatic
 * bypass, only an approved and recorded exception) sets, so every push would have been refused for
 * days with nothing to do. Mark chose to acknowledge it until 2026-12-04, as in Gantry and the
 * template, whose allowlist shape this file reads.
 *
 * Fail-closed, as the template's auditor is:
 * - A row names the advisories it acknowledges (`advisories`, GHSA ids). A new advisory on the same
 *   package is not acknowledged by it.
 * - A package npm marks vulnerable only through others (`via` names packages) is acknowledged only
 *   when every one of them is; a cycle, or a package npm does not describe, is not.
 * - A row whose `reviewBy` has passed acknowledges nothing, so the gate refuses again that day.
 * It refuses to judge any manifest until its corpus passes, and exits 2 on a refusal.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ALLOWLIST = join(HERE, 'baselines', 'security-allowlist.json')

const SEVERITY = ['info', 'low', 'moderate', 'high', 'critical'] as const
type Severity = (typeof SEVERITY)[number]

interface Advisory {
  name: string
  url?: string
  title?: string
  severity?: Severity
}
interface Vulnerability {
  name: string
  severity: Severity
  via: (string | Advisory)[]
}
export interface Row {
  category: string
  reason: string
  advisories: string[]
  addedAt: string
  reviewBy: string
}

/** The GHSA id an advisory's url ends with, or null. */
const ghsaOf = (a: Advisory): string | null => /(GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})$/.exec(a.url ?? '')?.[1] ?? null

/** Whether an advisory is acknowledged by an unexpired row naming its package and its id. */
function advisoryAcknowledged(a: Advisory, rows: Record<string, Row>, today: string): boolean {
  const row = rows[a.name]
  if (!row || row.reviewBy < today) return false
  const id = ghsaOf(a)
  return id !== null && row.advisories.includes(id)
}

/** Whether every path that makes `name` vulnerable ends in an acknowledged advisory. */
function acknowledged(
  name: string,
  vulns: Record<string, Vulnerability>,
  rows: Record<string, Row>,
  today: string,
  seen: Set<string> = new Set()
): boolean {
  const v = vulns[name]
  if (!v || seen.has(name) || v.via.length === 0) return false
  const next = new Set(seen).add(name)
  return v.via.every(x =>
    typeof x === 'string'
      ? acknowledged(x, vulns, rows, today, next)
      : advisoryAcknowledged(x, rows, today)
  )
}

/** The packages at or above `level` that no unexpired row acknowledges, and those it does. */
export function judge(
  audit: { vulnerabilities?: Record<string, Vulnerability> },
  rows: Record<string, Row>,
  level: Severity,
  today: string
): { unacknowledged: Vulnerability[]; acknowledged: Vulnerability[] } {
  const vulns = audit.vulnerabilities ?? {}
  const floor = SEVERITY.indexOf(level)
  const out = { unacknowledged: [] as Vulnerability[], acknowledged: [] as Vulnerability[] }
  for (const v of Object.values(vulns)) {
    if (SEVERITY.indexOf(v.severity) < floor) continue
    if (acknowledged(v.name, vulns, rows, today)) out.acknowledged.push(v)
    else out.unacknowledged.push(v)
  }
  return out
}

function selfTest(): string[] {
  const failures: string[] = []
  const GHSA = 'GHSA-ghv9-86vm-4v8m'
  const adv = (name: string, id: string, severity: Severity = 'critical'): Advisory => ({
    name,
    url: `https://github.com/advisories/${id}`,
    severity
  })
  const rows: Record<string, Row> = {
    'cross-spawn': {
      category: 'build-time-only',
      reason: 'corpus',
      advisories: [GHSA],
      addedAt: '2026-12-01',
      reviewBy: '2026-12-04'
    }
  }
  const audit = (vulns: Vulnerability[]) => ({
    vulnerabilities: Object.fromEntries(vulns.map(v => [v.name, v]))
  })
  const crossSpawn: Vulnerability = { name: 'cross-spawn', severity: 'critical', via: [adv('cross-spawn', GHSA)] }
  const cases: { label: string; vulns: Vulnerability[]; level: Severity; today: string; open: string[] }[] = [
    {
      label: 'CATCH an unacknowledged critical',
      vulns: [{ name: 'tar', severity: 'critical', via: [adv('tar', 'GHSA-aaaa-bbbb-cccc')] }],
      level: 'critical',
      today: '2026-12-02',
      open: ['tar']
    },
    { label: 'IGNORE an acknowledged advisory', vulns: [crossSpawn], level: 'critical', today: '2026-12-02', open: [] },
    {
      label: 'IGNORE a package vulnerable only through an acknowledged one',
      vulns: [crossSpawn, { name: 'eslint', severity: 'critical', via: ['cross-spawn'] }],
      level: 'critical',
      today: '2026-12-02',
      open: []
    },
    {
      label: 'CATCH a package vulnerable through an acknowledged one and another',
      vulns: [
        crossSpawn,
        { name: 'tar', severity: 'high', via: [adv('tar', 'GHSA-aaaa-bbbb-cccc', 'high')] },
        { name: 'builder', severity: 'critical', via: ['cross-spawn', 'tar'] }
      ],
      level: 'high',
      today: '2026-12-02',
      open: ['tar', 'builder']
    },
    {
      label: 'CATCH a new advisory on an acknowledged package',
      vulns: [{ name: 'cross-spawn', severity: 'critical', via: [adv('cross-spawn', 'GHSA-zzzz-yyyy-xxxx')] }],
      level: 'critical',
      today: '2026-12-02',
      open: ['cross-spawn']
    },
    {
      label: 'CATCH an acknowledgement past its reviewBy',
      vulns: [crossSpawn],
      level: 'critical',
      today: '2026-12-05',
      open: ['cross-spawn']
    },
    {
      label: 'IGNORE an acknowledgement on its reviewBy day',
      vulns: [crossSpawn],
      level: 'critical',
      today: '2026-12-04',
      open: []
    },
    {
      label: 'IGNORE a moderate at level high',
      vulns: [{ name: 'x', severity: 'moderate', via: [adv('x', 'GHSA-aaaa-bbbb-cccc', 'moderate')] }],
      level: 'high',
      today: '2026-12-02',
      open: []
    },
    {
      label: 'IGNORE a high at level critical',
      vulns: [{ name: 'x', severity: 'high', via: [adv('x', 'GHSA-aaaa-bbbb-cccc', 'high')] }],
      level: 'critical',
      today: '2026-12-02',
      open: []
    },
    {
      label: 'CATCH a high at level high',
      vulns: [{ name: 'x', severity: 'high', via: [adv('x', 'GHSA-aaaa-bbbb-cccc', 'high')] }],
      level: 'high',
      today: '2026-12-02',
      open: ['x']
    },
    {
      label: 'CATCH a cycle with no advisory behind it',
      vulns: [
        { name: 'a', severity: 'critical', via: ['b'] },
        { name: 'b', severity: 'critical', via: ['a'] }
      ],
      level: 'critical',
      today: '2026-12-02',
      open: ['a', 'b']
    },
    {
      label: 'CATCH a package through one npm does not describe',
      vulns: [{ name: 'a', severity: 'critical', via: ['missing'] }],
      level: 'critical',
      today: '2026-12-02',
      open: ['a']
    }
  ]
  for (const c of cases) {
    const got = judge(audit(c.vulns), rows, c.level, c.today).unacknowledged.map(v => v.name).sort()
    const want = [...c.open].sort()
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures.push(`${c.label}: open ${JSON.stringify(got)}, not ${JSON.stringify(want)}`)
    }
  }
  return failures
}

function rowsProblem(rows: Record<string, Row>): string | null {
  for (const [pkg, r] of Object.entries(rows)) {
    if (!Array.isArray(r.advisories) || r.advisories.length === 0) {
      return `${pkg}'s row names no advisories, so it would acknowledge any advisory on the package`
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.reviewBy ?? '')) return `${pkg}'s row has no reviewBy date`
    if (typeof r.reason !== 'string' || r.reason.trim().length < 80) {
      return `${pkg}'s row says too little of why it is safe to acknowledge`
    }
  }
  return null
}

function main(): number {
  const failures = selfTest()
  if (failures.length > 0) {
    console.error('REFUSED: the corpus failed, so no manifest is judged:')
    for (const f of failures) console.error(`  ✗ ${f}`)
    return 2
  }
  if (process.argv.includes('--self-test')) {
    console.log('PASS: the corpus holds (12 cases)')
    return 0
  }
  const arg = (name: string) => {
    const i = process.argv.indexOf(name)
    return i >= 0 ? process.argv[i + 1] : undefined
  }
  const manifest = resolve(arg('--manifest') ?? '.')
  const level = (arg('--level') ?? 'critical') as Severity
  if (!SEVERITY.includes(level)) {
    console.error(`REFUSED: --level must be one of ${SEVERITY.join(', ')}`)
    return 2
  }
  const doc = JSON.parse(readFileSync(ALLOWLIST, 'utf8')) as { acknowledged: Record<string, Row> }
  const problem = rowsProblem(doc.acknowledged)
  if (problem) {
    console.error(`REFUSED: ${problem}`)
    return 2
  }
  const ran = spawnSync('npm', ['--prefix', manifest, 'audit', '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  let audit: { vulnerabilities?: Record<string, Vulnerability> }
  try {
    audit = JSON.parse(ran.stdout)
  } catch {
    console.error(`REFUSED: npm audit in ${manifest} answered no JSON: ${ran.stderr.trim().slice(0, 300)}`)
    return 2
  }
  const today = new Date().toISOString().slice(0, 10)
  const { unacknowledged, acknowledged: held } = judge(audit, doc.acknowledged, level, today)
  for (const v of held) {
    const own = doc.acknowledged[v.name]
    console.log(
      `  ○ ${v.name} (${v.severity}) ` +
        (own ? `acknowledged until ${own.reviewBy}` : 'vulnerable only through acknowledged packages')
    )
  }
  if (unacknowledged.length > 0) {
    console.error(`FAIL: ${unacknowledged.length} ${level}-or-above package(s) in ${manifest} that nothing acknowledges:`)
    for (const v of unacknowledged) {
      const ids = v.via.filter((x): x is Advisory => typeof x !== 'string').map(a => ghsaOf(a) ?? a.title)
      console.error(`  ✗ ${v.name} (${v.severity})${ids.length ? `: ${ids.join(', ')}` : ''}`)
    }
    return 1
  }
  console.log(`PASS: no ${level}-or-above advisory in ${manifest} that is not acknowledged`)
  return 0
}

process.exitCode = main()
