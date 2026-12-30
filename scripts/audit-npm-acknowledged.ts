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
 *   when every one of them is; a cycle, or a package npm does not describe, is not. Only a path at
 *   or above the run's level counts, since only such a path can put the package at that level: a
 *   moderate path under a high package is judged by a run at moderate, as a moderate package alone
 *   would be. Until 2026-12-13 every path counted, so at --level high app-builder-lib, high only
 *   through an acknowledged tar, failed on its five moderate paths (minimatch, @electron/asar and
 *   others), which no high run reports on their own. A path whose severity npm does not give counts.
 * - A row whose `reviewBy` has passed acknowledges nothing, so the gate refuses again that day.
 * - A package that carries an acknowledged advisory itself, and that npm says can be fixed within
 *   its range (`fixAvailable`), FAILS: the allowlist says such a package is fixed, not
 *   acknowledged. The one exception is a fix FORGE-121's wait still holds, which the row declares
 *   as `fixHeldUntil`, at most six days after it was written and no later than its reviewBy; it
 *   is reported as held through that day and fails the day after. A breaking fix is reported,
 *   never failed, since taking it is a decision. Ported 2026-12-01 from the template's and
 *   Weaver's audit-security.ts, where the same recheck and hold were built.
 * - A row names the manifests it applies to (`manifests`, relative to this package, `.` for it),
 *   and acknowledges nothing in any other. In each it names, every advisory it lists must still be
 *   reported by that manifest's audit, at any severity, or the run FAILS: a row excusing nothing is
 *   an excuse signed for the next advisory on the package. Found 2026-12-01, when a row in three
 *   sibling repositories outlived an advisory GitHub had withdrawn (GHSA-fc5q-39xc-vjpf, picomatch)
 *   by thirteen days with nothing saying so.
 * - A manifest npm audit could not scan is refused, never judged: what npm printed must carry a
 *   report (`auditReportOf`). Until 2026-12-30 an unreachable registry read as a clean manifest.
 * It refuses to judge any manifest until its corpus passes, and exits 2 on a refusal.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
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
/** npm audit's `fixAvailable`: false, true, or the upgrade that would fix it. */
type FixAvailable = boolean | { name?: string; version?: string; isSemVerMajor?: boolean }

interface Vulnerability {
  name: string
  severity: Severity
  via: (string | Advisory)[]
  fixAvailable?: FixAvailable
}
export interface Row {
  category: string
  reason: string
  advisories: string[]
  /** The manifests, relative to this package (`.` for it), where the row acknowledges. */
  manifests: string[]
  addedAt: string
  reviewBy: string
  /** The day the row was last re-measured, when later than addedAt. */
  reviewedAt?: string
  /** The last day FORGE-121's wait holds this package's own in-range fix. */
  fixHeldUntil?: string
}

/** FORGE-121's wait: a published version waits this many days before a WBD repo adopts it. */
const FORGE_121_WAIT_DAYS = 6
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** `iso` plus `days`, as an ISO date, in UTC so no local offset moves the day. */
function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/** The GHSA id an advisory's url ends with, or null. */
const ghsaOf = (a: Advisory): string | null =>
  /(GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})$/.exec(a.url ?? '')?.[1] ?? null

/**
 * Whether an advisory is acknowledged by an unexpired row naming its package, its id and the
 * manifest being judged.
 */
function advisoryAcknowledged(
  a: Advisory,
  rows: Record<string, Row>,
  today: string,
  manifest: string
): boolean {
  const row = rows[a.name]
  if (!row || row.reviewBy < today || !row.manifests.includes(manifest)) return false
  const id = ghsaOf(a)
  return id !== null && row.advisories.includes(id)
}

/**
 * Whether every path that makes `name` vulnerable at or above `floor` ends in an acknowledged
 * advisory. A path below `floor` cannot raise `name` to it; one whose severity npm does not give
 * is taken as critical, so it always counts.
 */
function acknowledged(
  name: string,
  vulns: Record<string, Vulnerability>,
  rows: Record<string, Row>,
  today: string,
  manifest: string,
  floor: number,
  seen: Set<string> = new Set()
): boolean {
  const v = vulns[name]
  if (!v || seen.has(name) || v.via.length === 0) return false
  const next = new Set(seen).add(name)
  const severityOf = (x: string | Advisory): number =>
    SEVERITY.indexOf((typeof x === 'string' ? vulns[x]?.severity : x.severity) ?? 'critical')
  const counted = v.via.filter(x => severityOf(x) >= floor)
  if (counted.length === 0) return false
  return counted.every(x =>
    typeof x === 'string'
      ? acknowledged(x, vulns, rows, today, manifest, floor, next)
      : advisoryAcknowledged(x, rows, today, manifest)
  )
}

/**
 * Pure: is what `npm audit --json` printed an audit REPORT, or npm saying it could not make one?
 *
 * A report carries `auditReportVersion`, or both `metadata` and `vulnerabilities`. A failure is
 * JSON too: with the registry unreachable npm prints `{"message": "request to … failed", "error":
 * {…}}` on stdout, which parses, has no `vulnerabilities`, and so read as a clean manifest. Measured
 * 2026-12-30: pointed at a dead registry, `--manifest src-electron --level critical` printed PASS,
 * and an ETIMEDOUT during a push read the root as reporting none of its 27 acknowledged advisories.
 * Positive evidence of a report is required, never the absence of an error key, the rule the
 * template's audit-security.ts (`classifyAuditPayload`) has held since 2026-08-24.
 */
export function auditReportOf(
  stdout: string
): { report: { vulnerabilities?: Record<string, Vulnerability> } } | { refused: string } {
  if (!stdout.trim()) return { refused: 'npm audit printed nothing' }
  let json: unknown
  try {
    json = JSON.parse(stdout)
  } catch {
    return { refused: 'npm audit printed no JSON' }
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { refused: 'npm audit printed JSON that is not an object' }
  }
  const o = json as {
    auditReportVersion?: unknown
    metadata?: unknown
    vulnerabilities?: Record<string, Vulnerability>
    message?: unknown
    error?: { code?: unknown; summary?: unknown; detail?: unknown }
  }
  if (
    o.auditReportVersion !== undefined ||
    (o.metadata !== undefined && o.vulnerabilities !== undefined)
  ) {
    return { report: o }
  }
  const why =
    [o.error?.summary, o.error?.detail, o.error?.code, o.message].find(
      (x): x is string => typeof x === 'string' && x.trim() !== ''
    ) ?? 'no audit report in what it printed'
  return { refused: `npm audit did not run: ${why.slice(0, 200)}` }
}

/**
 * The advisories rows acknowledge in `manifest` that its audit no longer reports at any severity,
 * as `<package> <GHSA id>`. Each is a row, or part of one, that excuses nothing here.
 */
export function deadAdvisories(
  audit: { vulnerabilities?: Record<string, Vulnerability> },
  rows: Record<string, Row>,
  manifest: string
): string[] {
  const reported = new Set<string>()
  for (const v of Object.values(audit.vulnerabilities ?? {})) {
    for (const x of v.via) {
      if (typeof x === 'string') continue
      const id = ghsaOf(x)
      if (id) reported.add(`${x.name} ${id}`)
    }
  }
  const dead: string[] = []
  for (const [pkg, r] of Object.entries(rows)) {
    if (!r.manifests.includes(manifest)) continue
    for (const id of r.advisories) {
      if (!reported.has(`${pkg} ${id}`)) dead.push(`${pkg} ${id}`)
    }
  }
  return dead.sort()
}

/**
 * What npm's fix verdict says of an acknowledged package that carries an advisory itself:
 * `fixable` (a fix in range: it should be taken, so it fails), `held` (that fix, held by its own
 * row's fixHeldUntil through that day), `major` (only a breaking fix: reported), or `none`.
 * A package marked vulnerable only through others is judged through them, never here.
 */
export function recheck(
  v: Vulnerability,
  rows: Record<string, Row>,
  today: string
): 'none' | 'fixable' | 'held' | 'major' {
  if (!v.via.some(x => typeof x !== 'string')) return 'none'
  const fix = v.fixAvailable ?? false
  if (fix === false) return 'none'
  if (typeof fix === 'object' && fix.isSemVerMajor === true) return 'major'
  const until = rows[v.name]?.fixHeldUntil
  return until !== undefined && today <= until ? 'held' : 'fixable'
}

/** The packages at or above `level` that no unexpired row acknowledges, and those it does. */
export function judge(
  audit: { vulnerabilities?: Record<string, Vulnerability> },
  rows: Record<string, Row>,
  level: Severity,
  today: string,
  manifest: string
): {
  unacknowledged: Vulnerability[]
  acknowledged: Vulnerability[]
  fixable: Vulnerability[]
  held: Vulnerability[]
  major: Vulnerability[]
} {
  const vulns = audit.vulnerabilities ?? {}
  const floor = SEVERITY.indexOf(level)
  const out = {
    unacknowledged: [] as Vulnerability[],
    acknowledged: [] as Vulnerability[],
    fixable: [] as Vulnerability[],
    held: [] as Vulnerability[],
    major: [] as Vulnerability[]
  }
  for (const v of Object.values(vulns)) {
    if (SEVERITY.indexOf(v.severity) < floor) continue
    if (!acknowledged(v.name, vulns, rows, today, manifest, floor)) {
      out.unacknowledged.push(v)
      continue
    }
    out.acknowledged.push(v)
    const r = recheck(v, rows, today)
    if (r !== 'none') out[r].push(v)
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
      manifests: ['.', 'src-electron'],
      addedAt: '2026-12-01',
      reviewBy: '2026-12-04'
    }
  }
  const audit = (vulns: Vulnerability[]) => ({
    vulnerabilities: Object.fromEntries(vulns.map(v => [v.name, v]))
  })
  const crossSpawn: Vulnerability = {
    name: 'cross-spawn',
    severity: 'critical',
    via: [adv('cross-spawn', GHSA)]
  }
  const cases: {
    label: string
    vulns: Vulnerability[]
    level: Severity
    today: string
    open: string[]
  }[] = [
    {
      label: 'CATCH an unacknowledged critical',
      vulns: [{ name: 'tar', severity: 'critical', via: [adv('tar', 'GHSA-aaaa-bbbb-cccc')] }],
      level: 'critical',
      today: '2026-12-02',
      open: ['tar']
    },
    {
      label: 'IGNORE an acknowledged advisory',
      vulns: [crossSpawn],
      level: 'critical',
      today: '2026-12-02',
      open: []
    },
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
      // app-builder-lib on 2026-12-13: high only through tar, acknowledged, and moderate through
      // minimatch and four others, which no run at high reports on their own.
      label: 'IGNORE a path below the level, beside an acknowledged one at it',
      vulns: [
        crossSpawn,
        {
          name: 'glob',
          severity: 'moderate',
          via: [adv('glob', 'GHSA-aaaa-bbbb-cccc', 'moderate')]
        },
        { name: 'builder', severity: 'critical', via: ['cross-spawn', 'glob'] }
      ],
      level: 'high',
      today: '2026-12-02',
      open: []
    },
    {
      label: 'CATCH the same path at its own level',
      vulns: [
        crossSpawn,
        {
          name: 'glob',
          severity: 'moderate',
          via: [adv('glob', 'GHSA-aaaa-bbbb-cccc', 'moderate')]
        },
        { name: 'builder', severity: 'critical', via: ['cross-spawn', 'glob'] }
      ],
      level: 'moderate',
      today: '2026-12-02',
      open: ['glob', 'builder']
    },
    {
      label: 'CATCH a path whose severity npm does not give, which counts at every level',
      vulns: [
        crossSpawn,
        { name: 'builder', severity: 'critical', via: ['cross-spawn', 'undescribed'] }
      ],
      level: 'critical',
      today: '2026-12-02',
      open: ['builder']
    },
    {
      label: 'CATCH a package at the level with no path at it, which npm should not report',
      vulns: [
        { name: 'odd', severity: 'high', via: [adv('odd', 'GHSA-aaaa-bbbb-cccc', 'moderate')] }
      ],
      level: 'high',
      today: '2026-12-02',
      open: ['odd']
    },
    {
      label: 'CATCH a new advisory on an acknowledged package',
      vulns: [
        {
          name: 'cross-spawn',
          severity: 'critical',
          via: [adv('cross-spawn', 'GHSA-zzzz-yyyy-xxxx')]
        }
      ],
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
      vulns: [
        { name: 'x', severity: 'moderate', via: [adv('x', 'GHSA-aaaa-bbbb-cccc', 'moderate')] }
      ],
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
    const got = judge(audit(c.vulns), rows, c.level, c.today, '.')
      .unacknowledged.map(v => v.name)
      .sort()
    const want = [...c.open].sort()
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures.push(`${c.label}: open ${JSON.stringify(got)}, not ${JSON.stringify(want)}`)
    }
  }
  const elsewhere = judge(audit([crossSpawn]), rows, 'critical', '2026-12-02', 'src-capacitor')
  if (elsewhere.unacknowledged.map(v => v.name).join() !== 'cross-spawn') {
    failures.push(
      'CATCH an acknowledged advisory in a manifest its row does not name: acknowledged'
    )
  }

  // Rows that excuse nothing. A row's advisory counts as reported at any severity, whatever the
  // run's level, since the row is judged on whether npm still knows the advisory here at all.
  const second = 'GHSA-aaaa-bbbb-cccc'
  const twoIds: Record<string, Row> = {
    'cross-spawn': { ...rows['cross-spawn'], advisories: [GHSA, second] }
  }
  const deadCases: {
    label: string
    vulns: Vulnerability[]
    rows: Record<string, Row>
    manifest: string
    dead: string[]
  }[] = [
    {
      label: 'CATCH an acknowledged advisory this manifest no longer reports, the picomatch shape',
      vulns: [],
      rows,
      manifest: '.',
      dead: [`cross-spawn ${GHSA}`]
    },
    {
      label: "CATCH one of a row's two advisories no longer reported",
      vulns: [crossSpawn],
      rows: twoIds,
      manifest: '.',
      dead: [`cross-spawn ${second}`]
    },
    {
      label: 'CATCH the same advisory reported on another package does not keep the row',
      vulns: [{ name: 'tar', severity: 'critical', via: [adv('tar', GHSA)] }],
      rows,
      manifest: '.',
      dead: [`cross-spawn ${GHSA}`]
    },
    {
      label: 'IGNORE an acknowledged advisory this manifest reports',
      vulns: [crossSpawn],
      rows,
      manifest: 'src-electron',
      dead: []
    },
    {
      label: 'IGNORE a reported advisory below the run level: still reported',
      vulns: [{ ...crossSpawn, severity: 'moderate', via: [adv('cross-spawn', GHSA, 'moderate')] }],
      rows,
      manifest: '.',
      dead: []
    },
    {
      label: 'IGNORE a manifest the row does not name',
      vulns: [],
      rows,
      manifest: 'src-capacitor',
      dead: []
    }
  ]
  for (const c of deadCases) {
    const got = deadAdvisories(audit(c.vulns), c.rows, c.manifest)
    if (JSON.stringify(got) !== JSON.stringify(c.dead)) {
      failures.push(`${c.label}: dead ${JSON.stringify(got)}, not ${JSON.stringify(c.dead)}`)
    }
  }

  // The fix recheck and FORGE-121's hold. Each case names the class it expects exactly.
  const held: Record<string, Row> = {
    'cross-spawn': { ...rows['cross-spawn'], fixHeldUntil: '2026-12-04' }
  }
  const fixed = (fixAvailable: FixAvailable): Vulnerability => ({ ...crossSpawn, fixAvailable })
  const recheckCases: {
    label: string
    v: Vulnerability
    rows: Record<string, Row>
    today: string
    want: string
  }[] = [
    {
      label: 'CATCH a fix in range on an acknowledged package',
      v: fixed(true),
      rows,
      today: '2026-12-02',
      want: 'fixable'
    },
    {
      label: 'CATCH a targeted non-breaking fix too',
      v: fixed({ name: 'cross-spawn', version: '7.1.2', isSemVerMajor: false }),
      rows,
      today: '2026-12-02',
      want: 'fixable'
    },
    {
      label: 'CATCH the day after fixHeldUntil, the held fix fails again',
      v: fixed(true),
      rows: held,
      today: '2026-12-05',
      want: 'fixable'
    },
    {
      label: 'IGNORE a fix FORGE-121 holds, through its last day',
      v: fixed(true),
      rows: held,
      today: '2026-12-04',
      want: 'held'
    },
    {
      label: 'IGNORE a breaking fix: reported, not failed',
      v: fixed({ name: 'cross-spawn', version: '8.0.0', isSemVerMajor: true }),
      rows,
      today: '2026-12-02',
      want: 'major'
    },
    { label: 'IGNORE no fix published', v: fixed(false), rows, today: '2026-12-02', want: 'none' },
    {
      label: 'IGNORE a package vulnerable only through others: judged through them',
      v: { name: 'eslint', severity: 'critical', via: ['cross-spawn'], fixAvailable: true },
      rows,
      today: '2026-12-02',
      want: 'none'
    },
    {
      label: "CATCH a hold on another package's row does not hold this one",
      v: {
        name: 'tar',
        severity: 'critical',
        via: [adv('tar', 'GHSA-aaaa-bbbb-cccc')],
        fixAvailable: true
      },
      rows: { ...held, tar: { ...rows['cross-spawn'], advisories: ['GHSA-aaaa-bbbb-cccc'] } },
      today: '2026-12-02',
      want: 'fixable'
    }
  ]
  for (const c of recheckCases) {
    const got = recheck(c.v, c.rows, c.today)
    if (got !== c.want) failures.push(`${c.label}: ${got}, not ${c.want}`)
  }
  if (judge(audit([fixed(true)]), rows, 'critical', '2026-12-02', '.').fixable.length !== 1) {
    failures.push('CATCH judge reports a fix in range as fixable: it did not')
  }

  // The row checks. The two non-dates are chosen so ONLY the format check refuses them: 'soon'
  // would also be refused by the six-day bound, so a case built on it passes with that check gone.
  const row = (extra: Partial<Row>): Record<string, Row> => ({
    'cross-spawn': { ...rows['cross-spawn'], reason: 'r'.repeat(80), ...extra }
  })
  const rowCases: { label: string; rows: Record<string, Row>; refused: boolean }[] = [
    { label: 'IGNORE a complete row', rows: row({}), refused: false },
    {
      label: 'IGNORE a hold of exactly six days',
      rows: row({ reviewBy: '2026-12-07', fixHeldUntil: '2026-12-07' }),
      refused: false
    },
    {
      label: 'IGNORE a hold within six days of a later reviewedAt',
      rows: row({ reviewedAt: '2026-12-03', reviewBy: '2026-12-09', fixHeldUntil: '2026-12-09' }),
      refused: false
    },
    {
      label: 'CATCH a hold past six days',
      rows: row({ reviewBy: '2026-12-08', fixHeldUntil: '2026-12-08' }),
      refused: true
    },
    {
      label: 'CATCH a hold past reviewBy',
      rows: row({ fixHeldUntil: '2026-12-05' }),
      refused: true
    },
    {
      label: 'CATCH a non-date fixHeldUntil inside the bounds',
      rows: row({ fixHeldUntil: '2026-12-0' }),
      refused: true
    },
    {
      label: 'CATCH a non-date reviewedAt that would stretch a hold',
      rows: row({ reviewedAt: '2026-12-1', reviewBy: '2026-12-09', fixHeldUntil: '2026-12-09' }),
      refused: true
    },
    { label: 'CATCH a row naming no advisories', rows: row({ advisories: [] }), refused: true },
    { label: 'CATCH a row naming no manifests', rows: row({ manifests: [] }), refused: true },
    {
      label: 'CATCH a row naming a manifest outside this package',
      rows: row({ manifests: ['../Qepton'] }),
      refused: true
    },
    { label: 'CATCH a row with no reason', rows: row({ reason: 'short' }), refused: true }
  ]
  for (const c of rowCases) {
    if ((rowsProblem(c.rows) !== null) !== c.refused) {
      failures.push(`${c.label}: ${c.refused ? 'not refused' : `refused: ${rowsProblem(c.rows)}`}`)
    }
  }

  // What npm printed: a report, or a refusal. The first case is the envelope npm printed on
  // 2026-12-30 with the registry unreachable, verbatim; the run read it as a clean manifest.
  const payloadCases: { label: string; stdout: string; refused: boolean }[] = [
    {
      label: "CATCH npm's envelope for a registry it could not reach",
      stdout: JSON.stringify({
        message:
          'request to http://127.0.0.1:9/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED 127.0.0.1:9',
        error: { summary: '', detail: '' }
      }),
      refused: true
    },
    {
      label: "CATCH a missing lockfile, npm's own refusal",
      stdout: JSON.stringify({
        error: { code: 'ENOLOCK', summary: 'This command requires an existing lockfile.', detail: '' }
      }),
      refused: true
    },
    {
      label: 'CATCH metadata with no vulnerabilities',
      stdout: JSON.stringify({ metadata: {} }),
      refused: true
    },
    { label: 'CATCH no output at all', stdout: '', refused: true },
    { label: 'CATCH output that is not JSON', stdout: 'npm error code ETIMEDOUT', refused: true },
    {
      label: 'IGNORE a clean report',
      stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }),
      refused: false
    },
    {
      label: 'IGNORE a report with both parts and no auditReportVersion',
      stdout: JSON.stringify({ vulnerabilities: {}, metadata: {} }),
      refused: false
    }
  ]
  for (const c of payloadCases) {
    if ('refused' in auditReportOf(c.stdout) !== c.refused) {
      failures.push(`${c.label}: ${c.refused ? 'read as a report' : 'refused'}`)
    }
  }
  corpusSize =
    cases.length +
    1 +
    deadCases.length +
    recheckCases.length +
    1 +
    rowCases.length +
    payloadCases.length
  return failures
}

/** How many cases the corpus ran, counted where they are, never written down beside them. */
let corpusSize = 0

export function rowsProblem(rows: Record<string, Row>): string | null {
  for (const [pkg, r] of Object.entries(rows)) {
    if (!Array.isArray(r.advisories) || r.advisories.length === 0) {
      return `${pkg}'s row names no advisories, so it would acknowledge any advisory on the package`
    }
    if (
      !Array.isArray(r.manifests) ||
      r.manifests.length === 0 ||
      r.manifests.some(m => typeof m !== 'string' || isAbsolute(m) || m.split('/').includes('..'))
    ) {
      return `${pkg}'s row must name the manifests it applies to, relative to this package ('.' for it)`
    }
    if (!ISO_DATE.test(r.reviewBy ?? '')) return `${pkg}'s row has no reviewBy date`
    if (!ISO_DATE.test(r.addedAt ?? '')) return `${pkg}'s row has no addedAt date`
    if (typeof r.reason !== 'string' || r.reason.trim().length < 80) {
      return `${pkg}'s row says too little of why it is safe to acknowledge`
    }
    for (const field of ['reviewedAt', 'fixHeldUntil'] as const) {
      const v = r[field]
      if (v !== undefined && !ISO_DATE.test(v)) return `${pkg}'s ${field} "${v}" is not a date`
    }
    // A hold is FORGE-121's wait and nothing longer: the fix was published on or before the day
    // the hold was written, so its wait ends within six days of it, and never after the row does.
    if (r.fixHeldUntil !== undefined) {
      const written = r.reviewedAt && r.reviewedAt > r.addedAt ? r.reviewedAt : r.addedAt
      const latest = addDays(written, FORGE_121_WAIT_DAYS)
      if (r.fixHeldUntil > latest) {
        return `${pkg} holds its fix until ${r.fixHeldUntil}, past ${latest}, six days after ${written}`
      }
      if (r.fixHeldUntil > r.reviewBy) {
        return `${pkg} holds its fix until ${r.fixHeldUntil}, past its reviewBy ${r.reviewBy}`
      }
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
    console.log(`PASS: the corpus holds (${corpusSize} cases)`)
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
  const read = auditReportOf(ran.stdout ?? '')
  if ('refused' in read) {
    const stderr = (ran.stderr ?? '').trim().slice(0, 300)
    console.error(
      `REFUSED: ${manifest} was not audited, so nothing in it is judged. ${read.refused}` +
        (stderr ? ` (stderr: ${stderr})` : '')
    )
    return 2
  }
  const audit = read.report
  const today = new Date().toISOString().slice(0, 10)
  // The manifest as rows name it: relative to this package, '.' for the package itself.
  const named = relative(dirname(HERE), manifest) || '.'
  const verdict = judge(audit, doc.acknowledged, level, today, named)
  const dead = deadAdvisories(audit, doc.acknowledged, named)
  for (const v of verdict.acknowledged) {
    const own = doc.acknowledged[v.name]
    console.log(
      `  ○ ${v.name} (${v.severity}) ` +
        (own
          ? `acknowledged until ${own.reviewBy}`
          : 'vulnerable only through acknowledged packages')
    )
  }
  for (const v of verdict.held) {
    console.log(
      `  ! ${v.name}: a fix in range, held by FORGE-121's wait until ` +
        `${doc.acknowledged[v.name]?.fixHeldUntil}; adopt it then and delete the row`
    )
  }
  for (const v of verdict.major) {
    console.log(`  ! ${v.name}: only a breaking upgrade fixes it, which is a decision, not a sweep`)
  }
  let failed = false
  if (verdict.unacknowledged.length > 0) {
    failed = true
    console.error(
      `FAIL: ${verdict.unacknowledged.length} ${level}-or-above package(s) in ${manifest} that nothing acknowledges:`
    )
    for (const v of verdict.unacknowledged) {
      const ids = v.via
        .filter((x): x is Advisory => typeof x !== 'string')
        .map(a => ghsaOf(a) ?? a.title)
      console.error(`  ✗ ${v.name} (${v.severity})${ids.length ? `: ${ids.join(', ')}` : ''}`)
    }
  }
  if (verdict.fixable.length > 0) {
    failed = true
    console.error(
      `FAIL: ${verdict.fixable.length} acknowledged package(s) in ${manifest} that npm can fix within range. ` +
        `A package fixable in range is fixed, not acknowledged: take the fix and delete the row.`
    )
    for (const v of verdict.fixable) console.error(`  ✗ ${v.name} (${v.severity})`)
  }
  if (dead.length > 0) {
    failed = true
    console.error(
      `FAIL: ${dead.length} acknowledged advisory(s) for ${named} that its npm audit no longer reports. ` +
        `Delete each from its row, or the row: it was fixed, or withdrawn ` +
        `(gh api /advisories/<GHSA id> shows withdrawn_at).`
    )
    for (const d of dead) console.error(`  ✗ ${d}`)
  }
  if (failed) return 1
  console.log(`PASS: no ${level}-or-above advisory in ${manifest} that is not acknowledged`)
  return 0
}

process.exitCode = main()
