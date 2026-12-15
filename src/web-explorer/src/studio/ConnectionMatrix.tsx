import { label, type Row } from './model';

export function ConnectionMatrix({ rows }: { rows: Row[] }) {
  const ecus = rows.filter((row) => row.kind === 'ecus').sort((a, b) => a.id.localeCompare(b.id));
  const counts = new Map<string, number>();
  for (const link of rows.filter((row) => row.kind === 'ethernet_links')) {
    const a = link.data.a?.ecu_ref;
    const b = link.data.b?.ecu_ref;
    if (typeof a !== 'string' || typeof b !== 'string' || a === b) continue;
    const pair = JSON.stringify([a, b].sort());
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  if (ecus.length === 0) return <p>Add ECUs to see physical Ethernet connections.</p>;
  return (
    <div style={{ overflow: 'auto' }}>
      <table>
        <caption>Physical Ethernet connection matrix</caption>
        <thead>
          <tr>
            <th scope="col">ECU</th>
            {ecus.map((ecu) => <th key={ecu.id} scope="col">{label(String(ecu.data.name ?? ecu.id))}</th>)}
          </tr>
        </thead>
        <tbody>
          {ecus.map((a) => (
            <tr key={a.id}>
              <th scope="row">{label(String(a.data.name ?? a.id))}</th>
              {ecus.map((b) => (
                <td key={b.id}>
                  {a.id === b.id ? '—' : (counts.get(JSON.stringify([a.id, b.id].sort())) ?? 0)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
