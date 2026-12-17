import './overview.css';

type Scenario = {
  failed_link: string | null;
  disconnected_members: string[];
  activated_standby_links: string[];
};

export type NetworkResult = {
  network_id: string;
  assessed: boolean;
  scenarios: Scenario[];
  loop_links: string[];
  configuration_errors: string[];
};

export function NetworkAnalysis({
  report,
  onTopology,
  onEditStages,
  variant,
}: {
  report: Record<string, NetworkResult> | undefined;
  onTopology: (ref: string) => void;
  onEditStages?: () => void;
  variant?: string;
}) {
  const networks = Object.values(report ?? {});
  return (
    <section className="architectureOverview" aria-label="Ethernet network analysis">
      <div className="stageAction">
        <h2>Ethernet network analysis</h2>
        {onEditStages && <button type="button" onClick={onEditStages}>Edit network stages</button>}
      </div>
      {variant && <p>Variant · {variant}</p>}
      <p>Static reachability and single-link failure analysis. No timing or failover guarantee.</p>
      {!report ? <p>Network analysis is unavailable. Check validation results.</p>
        : !networks.length && <p>No Ethernet networks in this preview.</p>}
      {networks.map((network) => (
        <article key={network.network_id}>
          <h3>{network.network_id}</h3>
          {!network.assessed && (
            <>
              <p>Not assessed in the logical stage.</p>
              {onEditStages && <p>Review ports and links, then set the network stage to Physical.</p>}
            </>
          )}
          {network.configuration_errors.map((error, idx) =>
            <p key={idx} className="warning">{error}</p>)}
          {!!network.loop_links.length && <>
            <p className="warning">Uncontrolled forwarding loop</p>
            {network.loop_links.map((link) => (
              <button type="button" key={link} onClick={() => onTopology(link)}>{link}</button>
            ))}
          </>}
          {!!network.scenarios.length && (
            <table>
              <thead><tr><th>Scenario</th><th>Result</th><th>Activated standby links</th></tr></thead>
              <tbody>
                {network.scenarios.map((scenario) => (
                  <tr key={scenario.failed_link ?? 'normal'}>
                    <td>{scenario.failed_link ? (
                      <button type="button" onClick={() => onTopology(scenario.failed_link!)}>
                        {scenario.failed_link} unavailable
                      </button>
                    ) : 'Normal operation'}</td>
                    <td>{scenario.disconnected_members.length ? (
                      <>Disconnected: {scenario.disconnected_members.map((ref) => (
                        <button type="button" key={ref} onClick={() => onTopology(ref)}>{ref}</button>
                      ))}</>
                    ) : 'All modeled members reachable'}</td>
                    <td>{scenario.activated_standby_links.join(', ') || 'None'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </article>
      ))}
    </section>
  );
}
