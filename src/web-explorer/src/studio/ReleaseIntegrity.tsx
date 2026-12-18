import { useState } from 'react';

type Artifact = {
  path: string;
  status: 'passed' | 'missing' | 'mismatched' | 'invalid';
  expected?: string;
  actual?: string;
  reason?: string;
};
type ReleaseMetadata = {
  arction_version?: string;
  schema_version?: string;
  policy_version?: string;
  maturity_stage?: string;
  variant?: string;
  parent_baseline?: string | null;
  managed_file_count?: number;
  manifest_sha256?: string;
  verification_boundaries?: {
    file_integrity?: string;
    authenticity?: string;
    engineering_validation?: string;
  };
};
type Outcome = {
  status: 'passed' | 'failed';
  variants: {
    name: string;
    status: 'passed' | 'failed';
    error?: string;
    files: Artifact[];
    unregistered_files?: string[];
    metadata?: ReleaseMetadata | null;
    verification_boundaries?: {
      file_integrity?: string;
      authenticity?: string;
      engineering_validation?: string;
    };
  }[];
};

export function ReleaseIntegrity({
  path,
  verify,
}: { path: string; verify: () => Promise<Outcome> }) {
  const [outcome, setOutcome] = useState<Outcome>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="releaseResult">
      <div role="status" className="integrityStatus" data-state={error ? 'failed' : outcome?.status}>
        {busy ? 'Checking release files…' :
          error ? 'Verification incomplete. Retry before delivery.' :
          outcome?.status === 'failed' ? 'Integrity check failed. Review modified, missing, or unregistered files below.' :
          outcome?.status === 'passed' ? 'Integrity verified. All managed files match their SHA-256 manifests and zero unregistered files were found.' :
          <><strong>Not verified</strong> · Check the saved files against their SHA-256 manifests before delivery.</>}
      </div>
      <p>Bundles saved in <code>{path}</code></p>
      <p>
        <strong>Verification boundary:</strong> SHA-256 verification covers file integrity only.
        Authenticity requires external cryptographic signing, and vehicle behavior / ISO 26262 FTTI
        require separate HIL and road testing.
      </p>
      <button
        className="primary"
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setOutcome(undefined);
          setError('');
          void Promise.resolve().then(verify).then(setOutcome).catch((err) => setError(String(err)))
            .finally(() => setBusy(false));
        }}
      >{busy ? 'Verifying…' : outcome || error ? 'Verify again' : 'Verify integrity'}</button>
      {error && <p role="alert">{error}</p>}
      {outcome?.variants.map((variant) => {
        const unregistered = variant.unregistered_files ?? [];
        const meta = variant.metadata;
        const boundaries = meta?.verification_boundaries ?? variant.verification_boundaries;
        return (
          <details key={variant.name} open={variant.status === 'failed' || undefined}>
            <summary>
              {variant.name || 'Full architecture'} · {variant.status} · {variant.files.length} managed
              {unregistered.length > 0 ? ` · ${unregistered.length} unregistered` : ''}
            </summary>
            {variant.error && <p role="alert">{variant.error}</p>}
            {meta && (
              <div className="metaBox">
                <strong>Release metadata:</strong> Arction {meta.arction_version ?? '—'} · Schema{' '}
                {meta.schema_version ?? '—'} · Stage {meta.maturity_stage ?? '—'} · Policy{' '}
                {meta.policy_version ?? '—'}
                {meta.parent_baseline ? ` · Parent baseline: ${meta.parent_baseline}` : ''}
              </div>
            )}
            {boundaries && (
              <ul className="boundaryList" aria-label="Verification boundaries">
                {boundaries.file_integrity && <li><b>File integrity:</b> {boundaries.file_integrity}</li>}
                {boundaries.authenticity && <li><b>Authenticity:</b> {boundaries.authenticity}</li>}
                {boundaries.engineering_validation && (
                  <li><b>Engineering validation:</b> {boundaries.engineering_validation}</li>
                )}
              </ul>
            )}
            {unregistered.length > 0 && (
              <div role="alert" className="unregisteredFiles">
                <strong>Unregistered files detected ({unregistered.length}):</strong>
                <ul>
                  {unregistered.map((f) => (
                    <li key={f}><code>{f}</code> — absent from manifest.sha256</li>
                  ))}
                </ul>
              </div>
            )}
            <table>
              <thead><tr><th>Artifact</th><th>Result</th></tr></thead>
              <tbody>{[...variant.files].sort((a, b) =>
                Number(a.status === 'passed') - Number(b.status === 'passed')
              ).map((file, i) => (
                <tr key={file.path + ':' + i} className={file.status === 'passed' ? '' : 'warning'}>
                  <td>{file.path}</td>
                  <td>
                    {file.status}{file.reason && ': ' + file.reason}
                    {file.status === 'mismatched' &&
                      <details>
                        <summary>Show digests</summary>
                        <p>Expected: <code>{file.expected}</code></p>
                        <p>Actual: <code>{file.actual}</code></p>
                      </details>}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </details>
        );
      })}
    </div>
  );
}
