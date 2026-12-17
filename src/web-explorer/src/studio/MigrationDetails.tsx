import './migration.css';

type ArchiveItem = {
  file: string;
  line: number;
  id: string | null;
  path: string;
  detail: string;
};

type Replacement = { id: string; file: string } & (
  | { kind: 'modeling_stage'; value: string }
  | {
      kind: 'io_allocation';
      from_id: string;
      port_ref: string;
      ecu_ref: string;
      channel: string;
      channel_type: string;
    }
);

type Plan = {
  from_version: string;
  to_version: string;
  changed_files: string[];
  archive_groups: { field: string; items: ArchiveItem[] }[];
  replacements: Replacement[];
  warnings: string[];
  blockers: string[];
};

const labels: Record<string, string> = {
  'ecus.connectors': 'ECU connectors and pins',
  'ecus.ethernet_ports.connector_id': 'Ethernet connector references',
  'ecus.ethernet_ports.pins': 'Ethernet pins',
  'ecus.power_in.connector_id': 'Power input connectors',
  'ecus.power_in.pin': 'Power input pins',
  'ecus.power_in_redundant.connector_id': 'Backup power connectors',
  'ecus.power_in_redundant.pin': 'Backup power pins',
  'ethernet_links.harness_ref': 'Ethernet harness references',
  'power_domains.channels.output_terminal': 'Power output terminals',
  'power_domains.channels.wire_gauge_mm2': 'Wire gauges',
  harnesses: 'Harnesses and wiring',
  pinout_mappings: 'Pin assignments',
};

export function MigrationDetails({ plan }: { plan: Plan }) {
  const repair = plan.from_version === plan.to_version;
  const count = plan.archive_groups.reduce((sum, group) => sum + group.items.length, 0);
  return (
    <div className="migrationDetails">
      {plan.blockers.length > 0 && (
        <div role="alert">
          <strong>Resolve these schema errors before applying changes.</strong>
          <ul>{plan.blockers.map((error, i) => <li key={i}>{error}</li>)}</ul>
        </div>
      )}
      {!plan.changed_files.length ? (
        <p>No legacy wiring fields found. No files will change.</p>
      ) : (
        <>
          <p>
            {repair
              ? 'Keep Schema 1.2 and all network modeling stages.'
              : <>Upgrade from schema {plan.from_version} to {plan.to_version}.</>}{' '}
            Studio will verify a backup of the original project before writing changes.
          </p>
          <details>
            <summary>Files to update · {plan.changed_files.length}</summary>
            <ul>{plan.changed_files.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
          </details>
        </>
      )}
      {count > 0 && (
        <div>
          <h3>Fields moving to the archive · {count}</h3>
          <p>These details will leave the active model. The archive keeps the original files.</p>
          {plan.archive_groups.map(({ field, items }) => (
            <details key={field}>
              <summary>{labels[field] ?? field} · {items.length}</summary>
              <ul>
                {items.map((item) => (
                  <li key={item.file + ':' + item.path}>
                    <code>{item.file}:{item.line} · {item.path}</code>
                    <div>{item.id && <strong>{item.id} · </strong>}{item.detail}</div>
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </div>
      )}
      {plan.replacements.length > 0 && (
        <details>
          <summary>Proposed model updates · {plan.replacements.length}</summary>
          <ul>{plan.replacements.map((row, i) => (
            <li key={i}>
              <code>{row.file}</code>
              {row.kind === 'modeling_stage' ? (
                <div>{row.id} · Set modeling stage to {row.value}</div>
              ) : (
                <div>
                  {row.from_id} → {row.id} · {row.port_ref} → {row.ecu_ref}.{row.channel} ({row.channel_type})
                </div>
              )}
            </li>
          ))}</ul>
        </details>
      )}
      {plan.warnings.length > 0 && (
        <details className="migrationWarnings">
          <summary>Pin assignments without an I/O allocation · {plan.warnings.length}</summary>
          <ul>{plan.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
        </details>
      )}
    </div>
  );
}
