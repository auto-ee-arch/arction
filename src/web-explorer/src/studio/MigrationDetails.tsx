type Plan = {
  from_version: string;
  to_version: string;
  changed_files: string[];
  removed: Record<string, string[]>;
  warnings: string[];
};

export function MigrationDetails({ plan }: { plan: Plan }) {
  return (
    <div>
      <p>Upgrade from schema {plan.from_version} to {plan.to_version}.</p>
      <p>Studio will back up the original project and archive detailed electrical data before changing files.</p>
      <h3>Files to update</h3>
      <ul>{plan.changed_files.map((path) => <li key={path}>{path}</li>)}</ul>
      {Object.keys(plan.removed).length > 0 && <details>
        <summary>Fields moving to the archive</summary>
        <ul>{Object.entries(plan.removed).map(([path, fields]) => (
          <li key={path}>{path}<ul>{fields.map((field) => <li key={field}>{field}</li>)}</ul></li>
        ))}</ul>
      </details>}
      {plan.warnings.length > 0 && <>
        <h3>Review before upgrading</h3>
        <ul>{plan.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
      </>}
    </div>
  );
}
