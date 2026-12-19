# pavua for Delta and Zed

## Start

Extract the Node ZIP outside the checkout and open the **delta** folder. The examples assume you put that folder at **D:\Tools\pavua**. Install [Node.js](https://nodejs.org/) 22.19 or later on Windows. With the standard Node installation, double-click **pavua.cmd**, select your checkout and click **Start recording**. The controls open in a local browser tab. Keep the terminal open. If your device has less than 2 GiB free, select a history folder on another drive when prompted.

[Delta uses an isolated checkout by default](https://delta.dev/docs/concepts/core-concepts). Open a terminal in the thread with **!**, select the right project and run the following from its local checkout. Replace the installation path with your own.

```powershell
node "D:\Tools\pavua\pavua.cjs" .
```

Use this same command in Zed. For an optional shortcut, add the object in `zed-task.json` to your [Zed tasks](https://zed.dev/docs/tasks) and adjust the installation path. Choose **task: spawn → pavua**. There is no VS Code dependency. Delta currently [limits extension features](https://delta.dev/docs/agents/language-support), so the controls run alongside the editor.

## Control

- **Start recording** captures an initial inventory and follows local saves, renames and deletions. Any program can make these changes. Ignored files, credentials, binary files and deleted content may be recorded. Use a trusted, local checkout. Avoid remote and cloud-runner terminals.
- **Pause** stops watching. **Resume** marks a gap and captures the current files. Rapid writes can collapse into one saved state. Unsaved drafts, terminal output and typing events are unavailable.
- Pick a file and drag the slider to replay saved text. **Latest** follows changes again. Text previews are limited to 1 MiB. **Verify** checks the journal locally.
- **Check Delta** uses the installed Windows Delta CLI on demand for a current file under the checkout root. It compares line text before displaying counts by reported origin. Delta can consult its own data. A line may have multiple sources. These labels are informational and stay out of proofs. They cannot establish who typed a change.
- **Stop** finishes recording and enables **Share** for one selected path through the chosen revision. Optionally add a note or hide earlier records. A share can expose secrets from any disclosed version. It is readable without a password. Save it outside the checkout. Check it with the [viewer](https://danieldliang.github.io/pavua/). The companion signs locally. Use the VS Code extension for GitHub and FreeTSA witnessing.
- **Close** ends the session. If the tab disappears without notifying the recorder, it stops after about 2½ minutes without a heartbeat. Ctrl+C in the terminal also stops it. Reopen the launcher and select the same checkout to continue. Background tabs put to sleep may disconnect.

## Privacy and recovery

The controls use a temporary local address with a random per-session token. Keep the private link to yourself. Your browser, its extensions and other programs running as you are part of the trust boundary. The companion has a separate recording identity for each checkout. History and local checkpoints are under `%LOCALAPPDATA%\pavua\companion` by default. The history path appears in **Storage and privacy**. To choose a different folder at first setup, add `--storage D:\History`. Keep the folder and drive available.

Windows protects the local key for your account. Save an offline copy before relying on a history. Use a new path outside the checkout and history folder. This private file lets anyone decrypt and sign under that identity. Never share it.

```powershell
node "D:\Tools\pavua\pavua.cjs" . --backup "E:\offline\project.pavua-key"
```

If the protected key is missing, supply `--restore "E:\offline\project.pavua-key"` instead. Preserve the original history, checkout path, storage mapping and checkpoints. Recovery does not overwrite a protected key. Keep backups of both history and profile data. A key alone cannot reconstruct lost records.
