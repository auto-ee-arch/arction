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
    <div>
      <p>Bundles saved in <code>{path}</code></p>
      <p role="status">Integrity: {outcome ? outcome.status : 'Not verified'}</p>
      <p>Verification checks the files against the release manifest, not vehicle behavior.</p>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError('');
          void verify().then(setOutcome).catch((err) => setError(String(err)))
            .finally(() => setBusy(false));
        }}
      >{busy ? 'Verifying…' : 'Verify integrity'}</button>
      {error && <p role="alert">{error}</p>}
      {outcome?.variants.map((variant) => (
        <details key={variant.name} open={variant.status === 'failed' || undefined}>
          <summary>{variant.name || 'Full architecture'}: {variant.status}</summary>
          {variant.error && <p role="alert">{variant.error}</p>}
          <table>
            <thead><tr><th>Artifact</th><th>Result</th></tr></thead>
            <tbody>{variant.files.map((file, i) => (
              <tr key={file.path + ':' + i}>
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
