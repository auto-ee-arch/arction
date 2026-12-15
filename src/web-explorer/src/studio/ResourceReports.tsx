import { useState } from 'react'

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

export function ResourceReports({ report }: { report: ArchitectureResourceReport }) {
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
    </section>
  </div>
}
