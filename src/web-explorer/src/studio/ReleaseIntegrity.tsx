import { useState } from 'react';

type Artifact = {
  path: string;
  status: 'passed' | 'missing' | 'mismatched' | 'invalid';
  expected?: string;
  actual?: string;
  reason?: string;
};
type Outcome = {
  status: 'passed' | 'failed';
  variants: { name: string; status: 'passed' | 'failed'; error?: string; files: Artifact[] }[];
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
          outcome?.status === 'failed' ? 'Integrity check failed. Review the files below before delivery.' :
          outcome?.status === 'passed' ? 'Integrity verified. All listed files match their manifests.' :
          <><strong>Not verified</strong> · Check the saved files against their SHA-256 manifests before delivery.</>}
      </div>
      <p>Bundles saved in <code>{path}</code></p>
      <p>This check covers file integrity only. Vehicle behavior requires separate testing.</p>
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
      {outcome?.variants.map((variant) => (
        <details key={variant.name} open={variant.status === 'failed' || undefined}>
          <summary>{variant.name || 'Full architecture'} · {variant.status} · {variant.files.length} files</summary>
          {variant.error && <p role="alert">{variant.error}</p>}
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
      ))}
    </div>
  );
}
