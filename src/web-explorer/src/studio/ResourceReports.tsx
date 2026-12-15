import { useState } from 'react'

type Candidate = { ecu_ref: string; channel: string }
type Recommendation = {
  port_ref: string
  channel_type: string
  candidates: Candidate[]
}
export type HardwareAllocationRow = {
  kind: 'io_allocations'
  file: string
  create: true
  data: {
    id: string
    name: string
    port_ref: string
    ecu_ref: string
    channel: string
    channel_type: string
    variants: string[]
  }
}
type Findings = { code: string; object_id: string; message: string; mode?: string }
type Status = 'passed' | 'failed' | 'not_assessed' | 'not_applicable' | 'blocked'

export type ArchitectureResourceReport = {
  power: {
    status: Status
    findings: Findings[]
    modes: Record<string, {
      normal: {
        unknown: string[]
        resources: { id: string; kind: string; usage_w: number; capacity_w: number | null }[]
      }
      failures: { failed: [string, string]; unsupplied: string[] }[]
    }>
  }
  hardware_io: {
    status: Status
    findings: Findings[]
    unallocated_ports: string[]
    recommendations?: Recommendation[]
    channels: { ecu_ref: string; name: string; channel_type: string; used: number; capacity: number }[]
  }
}

const statuses: Record<Status, string> = {
  passed: 'Passed',
  failed: 'Failed',
  not_assessed: 'Not assessed',
  not_applicable: 'Not applicable',
  blocked: 'Blocked',
}

function Diagnostics({ findings }: { findings: Findings[] }) {
  return <ul>{findings.map((item, index) =>
    <li key={`${item.mode ?? ''}:${item.object_id}:${item.code}:${index}`}>
      {item.object_id}: {item.message}
    </li>)}</ul>
}

type Props = {
  report: ArchitectureResourceReport
  variant?: string
  existingIds?: string[]
  onApply?: (rows: HardwareAllocationRow[]) => Promise<void>
}

function channelKey(candidate: Candidate): string {
  return `${candidate.ecu_ref}/${candidate.channel}`
}

function AllocationPreview({ report, variant, existingIds, onApply }: Props) {
  const [selected, setSelected] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const recommendations = report.hardware_io.recommendations ?? []
  const selectedIds = new Set(existingIds ?? [])
  const proposed: HardwareAllocationRow[] = []
  const requested = new Map<string, number>()
  const issues: string[] = []

  for (const recommendation of recommendations) {
    const key = selected[recommendation.port_ref]
    if (!key) continue
    const candidate = recommendation.candidates.find(item => channelKey(item) === key)
    if (!candidate) {
      issues.push(`${recommendation.port_ref}: the selected channel is no longer available.`)
      continue
    }
    const baseId = `alloc:hw_${recommendation.port_ref.replace(/[^a-z0-9_]+/g, '_')}`
    let id = baseId
    for (let suffix = 2; selectedIds.has(id); suffix++) id = `${baseId}_${suffix}`
    selectedIds.add(id)
    requested.set(key, (requested.get(key) ?? 0) + 1)
    proposed.push({
      kind: 'io_allocations', file: 'deployment/io_allocations.yaml', create: true,
      data: {
        id, name: `Hardware I/O: ${recommendation.port_ref}`, port_ref: recommendation.port_ref,
        ...candidate, channel_type: recommendation.channel_type,
        variants: variant ? [variant] : ['all'],
      },
    })
  }
  for (const row of report.hardware_io.channels) {
    const key = channelKey({ ecu_ref: row.ecu_ref, channel: row.name })
    if (row.used + (requested.get(key) ?? 0) > row.capacity && requested.has(key)) {
      issues.push(`${key}: selected allocations exceed available capacity.`)
    }
  }

  return recommendations.length > 0 && <div>
    <h3>Suggest hardware allocations</h3>
    <p>Choose channels to preview. Existing allocations will not be changed.</p>
    <table>
      <thead><tr><th>Logical port</th><th>Type</th><th>Proposed channel</th></tr></thead>
      <tbody>{recommendations.map(row => <tr key={row.port_ref}>
        <th scope="row">{row.port_ref}</th><td>{row.channel_type}</td>
        <td>{row.candidates.length > 0 ?
          <select aria-label={`Channel for ${row.port_ref}`} value={selected[row.port_ref] ?? ''}
            disabled={!onApply || busy}
            onChange={event => {
              setSelected({ ...selected, [row.port_ref]: event.target.value })
              setError('')
            }}>
            <option value="">Exclude from batch</option>
            {row.candidates.map(item => <option key={channelKey(item)} value={channelKey(item)}>
              {channelKey(item)}
            </option>)}
          </select> : 'No compatible channel on a deployed ECU'}</td>
      </tr>)}</tbody>
    </table>
    <p>{proposed.length} selected · {recommendations.length - proposed.length} unresolved or excluded</p>
    {issues.map(issue => <p role="alert" key={issue}>{issue}</p>)}
    {error && <p role="alert">{error}</p>}
    {onApply && <button type="button" disabled={busy || issues.length > 0 || !proposed.length}
      onClick={async () => {
        setBusy(true)
        setError('')
        try {
          await onApply(proposed)
          setSelected({})
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason))
        } finally {
          setBusy(false)
        }
      }}>Apply selected allocations</button>}
  </div>
}

export function ResourceReports(props: Props) {
  const { report, variant } = props
  const [mode, setMode] = useState('typical')
  const modes = Object.keys(report.power.modes)
  const effectiveMode = modes.includes(mode) ? mode : modes[0]
  const power = effectiveMode ? report.power.modes[effectiveMode] : undefined
  return <div>
    <section aria-label="Power architecture">
      <h2>Power architecture</h2>
      <p>{statuses[report.power.status]}</p>
      {power && <><label>Operating mode <select value={effectiveMode}
        onChange={event => setMode(event.target.value)}>
        {modes.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <table>
        <caption>Normal supply budget (watts)</caption>
        <thead><tr><th>Resource</th><th>Demand</th><th>Capacity</th></tr></thead>
        <tbody>{power.normal.resources.map(row => <tr key={`${row.kind}:${row.id}`}>
          <th scope="row">{row.kind}: {row.id}</th><td>{row.usage_w.toLocaleString()}</td>
          <td>{row.capacity_w?.toLocaleString() ?? 'Not specified'}</td>
        </tr>)}</tbody>
      </table>
      {power.normal.unknown.length > 0 &&
        <p>Unknown demand: {power.normal.unknown.join(', ')}</p>}
      {power.failures.length > 0 && <ul aria-label="Single supply failures">
        {power.failures.map(row => <li key={row.failed.join(':')}>
          {row.failed.join(': ')}: {row.unsupplied.length
            ? `Not supplied: ${row.unsupplied.join(', ')}` : 'All modeled loads supplied'}
        </li>)}
      </ul>}</>}
      <Diagnostics findings={report.power.findings.filter(row => !row.mode || row.mode === effectiveMode)} />
    </section>
    <section aria-label="Hardware I/O">
      <h2>Hardware I/O</h2>
      <p>{statuses[report.hardware_io.status]}</p>
      {report.hardware_io.channels.length > 0 && <table>
        <caption>Hardware channel usage</caption>
        <thead><tr><th>ECU / channel</th><th>Type</th><th>Used / total</th></tr></thead>
        <tbody>{report.hardware_io.channels.map(row => <tr key={`${row.ecu_ref}:${row.name}`}>
          <th scope="row">{row.ecu_ref} / {row.name}</th><td>{row.channel_type}</td>
          <td>{row.used} / {row.capacity}</td>
        </tr>)}</tbody>
      </table>}
      {report.hardware_io.unallocated_ports.length > 0 &&
        <p>Unallocated ports: {report.hardware_io.unallocated_ports.join(', ')}</p>}
      <Diagnostics findings={report.hardware_io.findings} />
      <AllocationPreview {...props} key={variant ?? ''} />
    </section>
  </div>
}
