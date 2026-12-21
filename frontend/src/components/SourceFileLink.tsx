import { useState } from "react";
import { downloadErrorMessage, downloadFile } from "../api/client";
import { sourceFileName } from "../lib/sourceFileName";

// "Download source file" for a request that came from an uploaded template -
// the original Excel file, with the reason shown when it can't be downloaded.
export function SourceFileLink({ batch }: { batch: { id: string; sourceFileRef: string } }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = sourceFileName(batch.sourceFileRef);

  async function download() {
    setBusy(true);
    setError(null);
    try {
      await downloadFile(`/budget-requests/bulk-upload/${batch.id}/source-file`, name);
    } catch (err) {
      setError(downloadErrorMessage(err, "Could not download the file. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" onClick={download} disabled={busy} title={name} className="block text-xs text-emerald-700 hover:underline disabled:text-slate-400">
        {busy ? "Downloading…" : "Download source file"}
      </button>
      {error && (
        <span role="alert" className="block max-w-[14rem] whitespace-normal text-xs text-red-700">
          {error}
        </span>
      )}
    </>
  );
}
