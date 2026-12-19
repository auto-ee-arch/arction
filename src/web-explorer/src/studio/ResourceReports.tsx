import { useState } from 'react'
import type { BomAnalysisReport } from '../types/v09'

type Candidate = { ecu_ref: string; channel: string; reason?: string }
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

export type PowerContributor = {
  ecu_id: string
  usage_w: number
  control_w?: number
  actuation_w?: number
}

export type PowerDistributionNode = {
  id: string
  name?: string
  kind: string
  nominal_voltage_v?: number | null
  capacity_w?: number | null
  switchover_time_ms?: number | null
  backup_runtime_min?: number | null
  channels?: {
    id: string
    name?: string
    max_current_a?: number
    derating_factor?: number
    capacity_w?: number | null
    ecus?: string[]
  }[]
  direct_ecus?: string[]
}

export type BusInterfaceOccupancy = {
  ecu_ref: string
  status: 'assessed' | 'not_assessed'
  interfaces: {
    name: string
    bus_type: string
    can_fd_capable?: boolean
    shared_group?: string | null
    used_by: string[]
    capacity: number
    overloaded?: boolean
  }[]
}

export type ArchitectureResourceReport = {
  bom?: BomAnalysisReport
  power: {
    status: Status
    findings: Findings[]
    continuity_status?: 'verified' | 'unverified' | 'not_applicable'
    continuity_note?: string
    distribution_tree?: PowerDistributionNode[]
    modes: Record<string, {
      normal: {
        unknown: string[]
        overloaded?: string[]
        resources: {
          id: string
          kind: string
          usage_w: number
          capacity_w: number | null
          utilization?: number | null
          control_w?: number | null
          actuation_w?: number | null
        }[]
        contributors?: Record<string, PowerContributor[]>
      }
      failures: {
        failed: [string, string]
        unsupplied: string[]
        overloaded?: string[]
        contributors?: Record<string, PowerContributor[]>
      }[]
    }>
  }
  hardware_io: {
    status: Status
    findings: Findings[]
    unallocated_ports: string[]
    recommendations?: Recommendation[]
    inventory?: { ecu_ref: string; channel_type: string; used: number; total: number; available: number }[]
    bus_interfaces?: BusInterfaceOccupancy[]
    channels: {
      ecu_ref: string
      name: string
      channel_type: string
      used: number
      capacity: number
      available?: number
      voltage_v?: number | null
      max_current_a?: number | null
      pwm_freq_hz?: number | null
      shared_group?: string | null
      pin_label?: string | null
      harness_zone?: string | null
    }[]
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
  bomOverride?: BomAnalysisReport
  variant?: string
  existingIds?: string[]
  section?: 'all' | 'power' | 'hardware_io'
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
        ecu_ref: candidate.ecu_ref, channel: candidate.channel, channel_type: recommendation.channel_type,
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
      <thead><tr><th>Logical port</th><th>Type</th><th>Proposed channel</th><th>Compatibility</th></tr></thead>
      <tbody>{recommendations.map(row => {
        const chosen = row.candidates.find(item => channelKey(item) === selected[row.port_ref])
        return <tr key={row.port_ref}>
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
          <td>{chosen?.reason ?? (row.candidates[0]?.reason ?? 'Requires matching type, direction, and free slot on deployed ECU')}</td>
        </tr>
      })}</tbody>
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
  const { report, variant, section = 'all' } = props
  const [mode, setMode] = useState('typical')
  const [compareModes, setCompareModes] = useState(false)
  const [drillResourceKey, setDrillResourceKey] = useState<string | null>(null)
  const modes = Object.keys(report.power.modes)
  const effectiveMode = modes.includes(mode) ? mode : modes[0]
  const power = effectiveMode ? report.power.modes[effectiveMode] : undefined
  const showPower = section === 'all' || section === 'power'
  const showIo = section === 'all' || section === 'hardware_io'
  const hasControlSplit = Boolean(
    power?.normal.resources.some(r => r.control_w != null || r.actuation_w != null)
  )
  const tree = report.power.distribution_tree ?? []
  const busInterfaces = report.hardware_io.bus_interfaces ?? []
  const hasElectricalAttrs = report.hardware_io.channels.some(
    ch => ch.voltage_v != null || ch.max_current_a != null || ch.pwm_freq_hz != null || ch.shared_group || ch.pin_label
  )

  // Collect all unique resource keys across modes for side-by-side comparison
  const allResourceKeys = Array.from(
    new Set(
      modes.flatMap(m => (report.power.modes[m]?.normal.resources ?? []).map(r => `${r.kind}:${r.id}`))
    )
  )

  return <div>
    {showPower && <section aria-label="Power architecture">
      <h2>Power architecture</h2>
      <p>{statuses[report.power.status]}</p>
      {report.power.continuity_status === 'unverified' && (
        <p role="status" className="warning">
          Power continuity unverified: {report.power.continuity_note ??
            'Dual-feed power domains are missing switchover_time_ms or backup_runtime_min; uninterrupted supply is not claimed.'}
        </p>
      )}
      {power && <>
        <div className="inline">
          <label>Operating mode <select value={effectiveMode}
            onChange={event => setMode(event.target.value)}>
            {modes.map(name => <option key={name}>{name}</option>)}
          </select></label>
          {modes.length > 1 && (
            <button type="button" onClick={() => setCompareModes(prev => !prev)}>
              {compareModes ? 'Single mode view' : 'Compare modes side-by-side'}
            </button>
          )}
        </div>
        {compareModes && modes.length > 1 ? (
          <table>
            <caption>Power budget comparison across operating modes (watts)</caption>
            <thead>
              <tr>
                <th>Resource</th>
                {modes.map(m => <th key={m}>{m}</th>)}
                <th>Capacity</th>
              </tr>
            </thead>
            <tbody>
              {allResourceKeys.map(resKey => {
                const sample = modes
                  .map(m => report.power.modes[m]?.normal.resources.find(r => `${r.kind}:${r.id}` === resKey))
                  .find(Boolean)
                return (
                  <tr key={resKey}>
                    <th scope="row">{resKey.replace(':', ': ')}</th>
                    {modes.map(m => {
                      const entry = report.power.modes[m]?.normal.resources.find(r => `${r.kind}:${r.id}` === resKey)
                      return <td key={m}>{entry ? `${entry.usage_w.toLocaleString()} W` : '—'}</td>
                    })}
                    <td>{sample?.capacity_w != null ? `${sample.capacity_w.toLocaleString()} W` : 'Not specified'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        ) : (
          <table>
            <caption>Normal supply budget (watts)</caption>
            <thead>
              <tr>
                <th>Resource</th>
                <th>Demand</th>
                {hasControlSplit && <th>Control / Actuation</th>}
                <th>Capacity</th>
                <th>Utilization</th>
              </tr>
            </thead>
            <tbody>{power.normal.resources.map(row => {
              const resKey = `${row.kind}:${row.id}`
              const contribs = power.normal.contributors?.[resKey] ?? []
              const util = row.utilization != null
                ? `${(row.utilization * 100).toFixed(1)}%`
                : row.capacity_w && row.capacity_w > 0
                  ? `${((row.usage_w / row.capacity_w) * 100).toFixed(1)}%`
                  : 'N/A'
              const isDrilled = drillResourceKey === resKey
              return [
                <tr key={resKey}>
                  <th scope="row">
                    {contribs.length > 0 ? (
                      <button
                        type="button"
                        aria-label={`Inspect contributors for ${row.id}`}
                        onClick={() => setDrillResourceKey(isDrilled ? null : resKey)}
                      >
                        {isDrilled ? '▾' : '▸'} {row.kind}: {row.id}
                      </button>
                    ) : (
                      `${row.kind}: ${row.id}`
                    )}
                  </th>
                  <td>{row.usage_w.toLocaleString()}</td>
                  {hasControlSplit && (
                    <td>
                      {row.control_w != null || row.actuation_w != null
                        ? `${(row.control_w ?? 0).toLocaleString()} W / ${(row.actuation_w ?? 0).toLocaleString()} W`
                        : '—'}
                    </td>
                  )}
                  <td>{row.capacity_w?.toLocaleString() ?? 'Not specified'}</td>
                  <td>{util}</td>
                </tr>,
                isDrilled && contribs.length > 0 ? (
                  <tr key={`${resKey}:drill`}>
                    <td colSpan={hasControlSplit ? 5 : 4}>
                      <ul aria-label={`Contributors for ${row.id}`}>
                        {contribs.map(c => (
                          <li key={c.ecu_id}>
                            <code>{c.ecu_id}</code>: {c.usage_w.toLocaleString()} W
                            {(c.control_w != null || c.actuation_w != null) &&
                              ` (control ${c.control_w ?? 0} W, actuation ${c.actuation_w ?? 0} W)`}
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ) : null,
              ]
            })}</tbody>
          </table>
        )}
        {!!power.normal.overloaded?.length &&
          <p role="alert">Overloaded demand: {power.normal.overloaded.join(', ')}</p>}
        {power.normal.unknown.length > 0 &&
          <p>Unknown demand: {power.normal.unknown.join(', ')}</p>}
        {tree.length > 0 && (
          <details>
            <summary>Power distribution tree ({tree.length} domain(s))</summary>
            <ul aria-label="Power distribution tree">
              {tree.map(node => (
                <li key={node.id}>
                  <strong>{node.name ?? node.id}</strong> ({node.id})
                  {node.nominal_voltage_v != null ? ` · ${node.nominal_voltage_v} V` : ''}
                  {node.capacity_w != null ? ` · ${node.capacity_w} W` : ''}
                  {node.channels && node.channels.length > 0 && (
                    <ul>
                      {node.channels.map(ch => (
                        <li key={ch.id}>
                          <code>{ch.id}</code>
                          {ch.capacity_w != null ? ` (${ch.capacity_w} W)` : ''}
                          {ch.ecus?.length ? ` → ${ch.ecus.join(', ')}` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
        {power.failures.length > 0 && <ul aria-label="Single supply failures">
          {power.failures.map(row => <li key={row.failed.join(':')}>
            {row.failed.join(': ')}: {row.unsupplied.length || row.overloaded?.length
              ? `Impaired (${row.unsupplied.length} unsupplied${row.overloaded?.length ? `, ${row.overloaded.length} overloaded` : ''}): ${[...row.unsupplied, ...(row.overloaded ?? [])].join(', ')}`
              : 'All modeled loads supplied'}
          </li>)}
        </ul>}
      </>}
      <Diagnostics findings={report.power.findings.filter(row => !row.mode || row.mode === effectiveMode)} />
    </section>}
    {showIo && <section aria-label="Hardware I/O">
      <h2>Hardware I/O</h2>
      <p>{statuses[report.hardware_io.status]}</p>
      {busInterfaces.length > 0 && (
        <table>
          <caption>ECU bus interface port occupancy</caption>
          <thead><tr><th>ECU</th><th>Assessment</th><th>Interfaces / Occupancy</th></tr></thead>
          <tbody>{busInterfaces.map(item => (
            <tr key={item.ecu_ref}>
              <th scope="row">{item.ecu_ref}</th>
              <td>{item.status === 'not_assessed' ? 'Not assessed (no template)' : 'Assessed'}</td>
              <td>
                {item.interfaces.length > 0
                  ? item.interfaces.map(iface => (
                      <div key={iface.name}>
                        <code>{iface.name}</code> ({iface.bus_type}
                        {iface.can_fd_capable ? ', FD' : ''}): {iface.used_by.length}/{iface.capacity}
                        {iface.overloaded ? ' · OVERLOADED' : ''}
                      </div>
                    ))
                  : 'No bus_interfaces declared'}
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {!!report.hardware_io.inventory?.length && <table>
        <caption>Hardware I/O inventory by ECU and type</caption>
        <thead><tr><th>ECU</th><th>Type</th><th>Used / total / available</th></tr></thead>
        <tbody>{report.hardware_io.inventory.map(row => <tr key={`${row.ecu_ref}:${row.channel_type}`}>
          <th scope="row">{row.ecu_ref}</th><td>{row.channel_type}</td>
          <td>{row.used} / {row.total} / {row.available}</td>
        </tr>)}</tbody>
      </table>}
      {report.hardware_io.channels.length > 0 && <table>
        <caption>Hardware channel usage</caption>
        <thead>
          <tr>
            <th>ECU / channel</th>
            <th>Type</th>
            <th>Used / total</th>
            {hasElectricalAttrs && <th>Electrical / Location</th>}
          </tr>
        </thead>
        <tbody>{report.hardware_io.channels.map(row => <tr key={`${row.ecu_ref}:${row.name}`}>
          <th scope="row">{row.ecu_ref} / {row.name}</th><td>{row.channel_type}</td>
          <td>{row.used} / {row.capacity}</td>
          {hasElectricalAttrs && (
            <td>
              {[
                row.voltage_v != null ? `${row.voltage_v} V` : null,
                row.max_current_a != null ? `${row.max_current_a} A` : null,
                row.pwm_freq_hz != null ? `${row.pwm_freq_hz} Hz` : null,
                row.shared_group ? `grp:${row.shared_group}` : null,
                row.pin_label ? `pin:${row.pin_label}` : null,
                row.harness_zone ? `zone:${row.harness_zone}` : null,
              ].filter(Boolean).join(' · ') || '—'}
            </td>
          )}
        </tr>)}</tbody>
      </table>}
      {report.hardware_io.unallocated_ports.length > 0 &&
        <p>Unallocated ports: {report.hardware_io.unallocated_ports.join(', ')}</p>}
      <Diagnostics findings={report.hardware_io.findings} />
      <AllocationPreview {...props} key={variant ?? ''} />
    </section>}
    {(() => {
      const bom = props.bomOverride ?? report.bom
      if (!bom || (!bom.line_items.length && !bom.networks.some(n => n.bom_items.length > 0))) {
        return null
      }
      const currencies = Object.entries(bom.known_subtotal_by_currency)
      const dedupCount = bom.line_items.filter(item => item.deduplicated).length
      return (
        <section className="resourceSection" data-testid="bom-cost-panel">
          <h3>Hardware BOM &amp; Cost Summary (HW03)</h3>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
            <div>
              <strong>Known Subtotal:</strong>{' '}
              {currencies.length > 0
                ? currencies.map(([cur, total]) => `${total.toFixed(2)} ${cur}`).join(' · ')
                : 'None priced'}
            </div>
            <div>
              <strong>Unknown-Price Items:</strong>{' '}
              <span className={`v08-badge ${bom.unknown_items.length > 0 ? 'warn' : 'ok'}`}>
                {bom.unknown_items.length} (never treated as 0)
              </span>
            </div>
            <div>
              <strong>Total Wire:</strong> {bom.total_wire_length_m} m
            </div>
            <div>
              <strong>Total Weight:</strong> {bom.total_weight_g} g
            </div>
            <div>
              <strong>Shared Deduplicated:</strong> {dedupCount}
            </div>
          </div>

          {bom.line_items.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table>
              <caption>BOM Catalog Cost Breakdown (Shared Hardware Deduplicated)</caption>
              <thead>
                <tr>
                  <th>BOM ID / Part</th>
                  <th>Category</th>
                  <th>Qty</th>
                  <th>Unit Cost</th>
                  <th>Line Cost</th>
                  <th>Source</th>
                  <th>Referenced By</th>
                </tr>
              </thead>
              <tbody>
                {bom.line_items.map(item => (
                  <tr key={item.bom_id}>
                    <th scope="row">
                      <code>{item.bom_id}</code> ({item.part_number})
                    </th>
                    <td>{item.category}</td>
                    <td>
                      {item.counted_quantity}
                      {item.deduplicated ? ` (deduped from ${item.raw_reference_count})` : ''}
                    </td>
                    <td>
                      {item.unit_cost !== null ? `${item.unit_cost.toFixed(2)} ${item.currency}` : 'Unknown'}
                    </td>
                    <td>
                      {item.line_cost !== null ? `${item.line_cost.toFixed(2)} ${item.currency}` : 'Unknown'}
                    </td>
                    <td>{item.estimate_source}</td>
                    <td>{item.referencing_entities.join(', ')}</td>
                  </tr>
                ))}
              </tbody>
              </table>
            </div>
          )}

          {bom.unknown_items.length > 0 && (
            <p role="status">
              <strong>Unknown unit prices ({bom.unknown_items.length}):</strong>{' '}
              {bom.unknown_items.map(u => `${u.bom_id} (${u.part_number}, qty ${u.quantity})`).join(', ')}
            </p>
          )}

          {bom.networks.some(n => n.endpoint_count > 0 || n.bom_items.length > 0) && (
            <div style={{ overflowX: 'auto' }}>
              <table>
              <caption>Per-Network Endpoint &amp; Hardware Inventory</caption>
              <thead>
                <tr>
                  <th>Network</th>
                  <th>Endpoints</th>
                  <th>Wire</th>
                  <th>Hardware Components</th>
                  <th>Known Subtotal</th>
                </tr>
              </thead>
              <tbody>
                {bom.networks
                  .filter(n => n.endpoint_count > 0 || n.bom_items.length > 0)
                  .map(n => (
                    <tr key={n.bus_id}>
                      <th scope="row"><code>{n.bus_id}</code> ({n.bus_type})</th>
                      <td>{n.endpoint_count} ({n.endpoints.join(', ')})</td>
                      <td>
                        {n.wire_length_m !== null ? `${n.wire_length_m} m` : '—'}
                        {n.wire_cross_section_mm2 !== null ? ` · ${n.wire_cross_section_mm2} mm²` : ''}
                      </td>
                      <td>
                        {n.bom_items.length > 0
                          ? n.bom_items.map(b => `${b.part_number}×${b.quantity}`).join(', ')
                          : '—'}
                      </td>
                      <td>
                        {Object.entries(n.known_subtotal_by_currency)
                          .map(([c, v]) => `${v.toFixed(2)} ${c}`)
                          .join(' · ') || (n.unknown_items.length > 0 ? 'Unknown' : '—')}
                      </td>
                    </tr>
                  ))}
              </tbody>
              </table>
            </div>
          )}
        </section>
      )
    })()}
  </div>
}
