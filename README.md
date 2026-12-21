# pavua · 2.2.2

pavua is a flight-recorder for you and your coding agents. Capture individual edits in VS Code, or record saved changes from Delta and Zed on Windows. Replay a draft, compare revisions, add notes and share a signed history through a point you choose. A reviewer can check the file and replay the disclosed edits without a GitHub account or access to your repository.

**[Open the viewer](https://danieldliang.github.io/pavua/)** · **[Download v2.2.2](https://github.com/danieldliang/pavua/releases/tag/v2.2.2)** · [Source](https://github.com/danieldliang/pavua/tree/v2.2.2) · [Verification specification](https://github.com/danieldliang/pavua/blob/v2.2.2/PORTABLE.md)

## Review a shared history

1. Open the [official viewer](https://danieldliang.github.io/pavua/) or use a trusted [offline HTML download](https://github.com/danieldliang/pavua/releases/download/v2.2.2/pavua-verify-2.2.2.html). To explore without a file, try the built-in demo. Scrub through synthetic edits to `sky.js`, jump to a signed note and inspect a redaction. This example uses local signatures and has no independent timestamps.
2. Select one `.pavua-share` or drop it onto the page. Verification starts automatically. Review the signed cutoff, witness times, gaps and hidden records. No passwords or verification codes are required.
3. Filter by file, scrub through edits, jump to notes or choose **Compare revisions**. Choose **Compare folder** or **Compare ZIP** to check the submitted project in one pass. Use **Compare file** for a single path.

**Viewer privacy.** The viewer processes shares and comparison files in your browser without uploading them. Opening the hosted page contacts GitHub Pages, which [logs visitor IP addresses](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection). You trust the code delivered by the site on that visit. For sensitive work, [verify a downloaded copy or rebuild it yourself](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/README.md#getting-a-trusted-copy), disconnect and open the local HTML file before selecting a share.

pavua stands for **Provenance And Versioning Using Attestations**. The recorder signs events locally. Optional GitHub and FreeTSA evidence shows that commitments existed by particular times. A valid history can be an earlier prefix. It cannot identify who typed the edits, prove human authorship or rule out other histories. The public software is available under the [Apache License 2.0](https://github.com/danieldliang/pavua/blob/v2.2.2/LICENSE).

## Before recording

The extension for Windows includes the editor recorder, filesystem watcher, replay browser and storage controls. Local recording works offline. No companion extension or service is required.

**New recordings are encrypted on disk.** History can include unsaved drafts, deleted text, ignored files, credentials, binary files, paths, extension inventories and activity metadata. Backups and sync software can copy it. Choose the project folder carefully and keep histories, safety snapshots and exports private.

**Save a recovery key** from **pavua → Settings → Encryption and recovery keys**. Keep the unencrypted `.pavua-key` file offline, outside every workspace and separate from the history. Anyone with this key can decrypt and sign as this profile. Never send the recovery key.

## Delta and Zed on Windows

1. Extract the [Node ZIP](https://github.com/danieldliang/pavua/releases/download/v2.2.2/pavua-2.2.2-library.zip) outside the project. Install Node.js 22.19 or later.
2. Open **delta**, double-click **pavua.cmd** and choose the actual checkout. In an isolated Delta thread, run the launcher with a dot from that thread’s local terminal to select its checkout automatically.
3. Click **Start recording**. Choose a file and drag the slider. **Stop** unlocks **Share** for the selected file. A recipient can use the same viewer as for VS Code.

The [companion guide](https://github.com/danieldliang/pavua/blob/v2.2.2/companion/README.md) covers the optional Zed task, storage, signing keys and Delta attribution. This companion captures saved files, including changes made by agents. Its local signatures have no GitHub or FreeTSA timestamps. VS Code also records unsaved edits and supports continuous witnessing.

## VS Code on Windows

1. Download [pavua-2.2.2.vsix](https://github.com/danieldliang/pavua/releases/download/v2.2.2/pavua-2.2.2.vsix) or build `pavua.vsix` locally. In desktop VS Code 1.120 or later on Windows with native Node zstd support, choose **Extensions → … → Install from VSIX** and select the file. Open a trusted local project folder. Remote, WSL, container, virtual and web workspaces are unsupported.
2. To collect GitHub and FreeTSA evidence from the start, [authorize witnessing](#github-checkpoints) before recording. You can authorize once for this VS Code profile or choose one project at a time. Otherwise recording stays local. Select **pavua** in the Activity Bar and click **Start recording** for the folder. The default is **Editor + filesystem**. Alternatively, open **History** and click **Record**.
3. Create `hello.txt`, type two lines, save, then type a third line without saving. Open **History**, select the file and drag the timeline back and forth. To test filesystem capture, change a different file in the same folder with another program. Look under **Entire project** or **External**.
4. Choose **Live** to follow new events again. Scrubbing pauses the view while recording continues. **Pause** and **Stop recording** in the sidebar control capture itself. You can browse existing history while recording is off.

Closing VS Code ends capture for that window. After you start recording, pavua remembers the choice for the same trusted folder in that VS Code profile. Reopening it starts a new session. A replacement folder at the same path needs a fresh start. **Stop recording** and **Pause** both disable automatic startup. **Resume** re-enables it and records the net changes it can still see, including text left in open buffers. Edits made and reversed during a gap cannot be recovered.

Use **Settings → Recording sources** while stopped to switch to **Editor only** or **Filesystem only**. The optional `pavua.openHistoryOnStartup` setting opens the browser for a single trusted local folder. This is separate from the recording preference.

Press **Ctrl+Shift+P** and type **pavua**. The Command Palette offers three actions in an unlocked window.

- **Start Recording** switches to **Stop Recording** while any session is open, including when paused. With no folder open, Start asks before recording loose and untitled files. Use the sidebar to record another folder or the status bar to pause and resume.
- **Open History** lets you replay edits, add notes and share a history.
- **Settings** includes witnessing, storage and recovery. Choose **More actions** for diagnostics, analytics, reconstruction and terminal capture.

To check a received share, right-click a local `.pavua-share` file in the Explorer of a trusted workspace and choose **pavua: Verify Shared History**. You can also open **pavua: Settings → Verify a shared history…** and choose a file. Both routes let you compare files, a folder or a ZIP.

## Upgrading from earlier versions

pavua 2.2.2 opens earlier 1.x and 2.x portable shares and checks the embedded evidence automatically. Keep the original export. The upgrade cannot fill gaps in its historical evidence.

**Upgrading from 2.x** keeps your existing project choices. Installing the update alone never authorizes profile-wide publication. After you authorize it, existing local projects join when recording next starts or resumes, unless you explicitly disabled witnessing for them. To keep a project local, [opt it out](#project-exceptions-and-turning-off-the-default) before its next recording session.

**Before disabling version 1.x**, stop recording and save the recovery key somewhere offline. Keep the previous extension installed but disabled and preserve its profile, notes, settings, external drives and checkpoints. Install version 2, reload VS Code and choose **Restore key**. Select the original recovery file and reload when prompted. Both recovery file extensions are accepted. Do not run both extensions at once.

The new ID is `pavua.pavua-vscode`. VS Code isolates the old profile secrets and preferences. The previous recording locations are available to the history browser with the matching key. For external histories, add the original parent folder. Version 2 starts new journals in its own storage namespace. Existing notes, preferences and witness configuration stay in the previous profile. Enable witnessing again for the new journal if required. Keep the old profile for access to its original tools and state.

## Replay and compare

- **History** follows the active editor unless pinned. Select **All paths** for files first seen later. Crossed-out entries were deleted or moved. Filter the tree to find paths beyond the 1,800 displayed entries.
- Matching saves and disk observations appear once by default. **Tracks** separates Editor and Filesystem observations. Choose **Merge** to return to the combined view. **Details** shows the supporting records, confidence and checkpoint status. Matching uses paths, content hashes and timing. A disk scan can corroborate an earlier save in the same journal up to 16 seconds later. Different encodings or delayed notifications can leave separate observations.
- **Automatic** compares editor changes with the last recorded save and disk changes with the previous filesystem version. If disk content diverged from an unsaved draft, the browser flags it and shows both versions. You can also compare A with the current file or buffer, a previous edit or a second point B. Shift-click the timeline to move B. Open a read-only document or native diff from the toolbar.
- Focus the timeline. **Space** toggles playback, **J / K / L** reverse, pause and play, **← / →** step and **Home / End** jump. Choose 0.1×–100× playback, real time, capped idle gaps or equal spacing. **Typing bursts** groups edits up to 1.5 seconds apart. **Saves** includes disk observations and file lifecycle events. **I / O** mark a range for looping or bookmarking. Bookmarks and notes stay in the VS Code profile.
- **Filters** selects sources, event types and intents. Choose **Entire project** and **All events** for activity without paths. **Ctrl+F** searches paths, revisions and inserted or deleted text. Clear a slow regular expression and refresh if the search times out. **Analytics** covers the selected sources across all files and dates. Active time sums gaps up to five minutes and is an estimate.

### External changes and recovery

**External** lists disk changes without a corresponding editor write. Expand a group to inspect individual files. Grouping uses scanner batches or nearby times and paths in older histories. An automation label is an estimate. File notifications cannot identify the responsible process.

**Preview undo for entire group** shows how to return affected paths to their earlier state, including creates, deletes and renames. Reconnect missing histories first. pavua verifies the group again and refuses undo if later changes or current file contents conflict with it. Wait for a checkpoint or stop recording if the latest records are still unverified.

**Restore** can recover a file, a range of UTF-8 lines, checked paths or the recorded project state at A. At a deletion, file recovery uses the preceding version. Multi-file restores follow source filters and can delete files. Paths with no record at that point stay untouched. Empty directories, permissions and timestamps cannot be reconstructed.

Review the paths, sizes, hashes and read-only diffs. Choose **Continue to confirmation** and confirm separately. Unsaved targets, changed contents, unsafe links and unverified sources block writes. pavua saves the existing bytes before applying changes. **Undo from a safety snapshot** previews recovery. Stop competing writers first. Rollback after an error is best effort, especially during power loss. Active recording can capture restore writes.

**Export** writes verified data to a new file or an empty directory outside the workspace and history stores. Select the filesystem observation for original disk bytes, including binary data. Inline comparisons support 1 MiB per side. Reconstructed versions and restore previews have a 256 MiB limit per side. Very large chunked files may support verification only.

## Annotate the timeline

1. Scrub to point **A**, choose **Add note**, enter a title and write your comment. Use **Ctrl+Enter** or **Save note**. Each point can have several notes. Titles allow 120 characters and notes allow 3,000 characters, including line breaks.
2. The purple markers show annotated points. Replay displays the notes with the relevant edit. Click a note under **Notes & bookmarks** to jump to its specific record. If needed, the browser switches to separate tracks and clears filters to show it. Use the pencil or trash icon to edit or delete.
3. Notes are encrypted in this VS Code profile, separate from the recorded edits. They follow a verified history move within this profile. They do not travel with a copy of the journal, and restoring the recovery key alone cannot recreate them. Ordinary bookmarks and their private descriptions stay private.
4. **Share / Redact** offers a separate checklist after file selection and redaction. Choose only the notes you want people to read. You can include up to 256 notes on disclosed revisions in the selected journal through A. Notes on hidden or excluded revisions, gaps, non-file events and later edits are omitted. Review the text for references to other private material. Nothing is selected by default.

Choose **pavua → Verify share** in the sidebar or **pavua: Settings → Verify a shared history…**. Use the notes list or **Previous note** and **Next note** to jump to the relevant records. Viewers see read-only author commentary. Each export is a snapshot. Editing a local note later does not update copies already shared.

## Share an earlier version

1. In **History**, scrub to point **A**. Choose **Share / Redact** and confirm the journal and raw record number. A timeline point can combine several records. For the strongest time evidence, pick a record that has its own checkpoint. With filters on, a marker can appear on the preceding visible edit. Check the record number in its label.
2. Select files and notes. Everything starts hidden. Enter record numbers or inclusive ranges such as `9, 14-17` to hide individual revisions. A rename can require both exact path spellings. **Disclosed snapshots and notes are plaintext.** A secret hidden in one edit may remain in another file or later snapshot. Exclude the whole file when in doubt.
3. For a journal with portable witnessing, choose **Include portable proofs** or **Local signature only**. The first includes available checkpoint evidence. When witnessing is enabled and the journal has no conflict, pavua requests timestamps for this exact disclosure after you choose the destination. Publication can complete even if saving is interrupted. When disabled, only cached evidence is used. The local option skips provider requests for this export.
4. Save a new `.pavua-share` outside your workspace and history stores. Check the coverage result. If proofs were pending, export again once they arrive. Existing files never update themselves.
5. Give the `.pavua-share` only to your intended reviewer. The saved-share dialog offers two clipboard actions. Choose **Copy Sharing Instructions** for a short message with the web viewer and offline release links. It contains no project data, file paths, credentials or verification values. Paste it into your message and attach the share separately.

   Alternatively, choose **Copy verification details** if the reviewer needs to check a specific signer, cutoff or disclosure. Communicate those public values through a separate trusted channel. Neither action sends a message or attaches a file.

An export through record 8,000 can still verify after the project reaches 10,000. The exported record chain ends at 8,000. If that record falls between checkpoints, the earlier checkpoints and a fresh export timestamp cannot establish continuous evidence through 8,000. A portable share identifies the witness repository and account, their numeric IDs, keys, sequence numbers and times. Even hidden records retain signed categories, sources, commitments and pseudonymous file relationships.

A share covers one journal, up to 100,000 signed records, 512 disclosed paths and 16 MiB per snapshot. The history portion is limited to 96 MiB. Portable exports allow up to 16,384 checkpoints, 64 MiB of checkpoint evidence and 160 MiB overall. Ordinary **Export** and **Restore** use original uncensored bytes and have no share proof.

## Verify offline

**Choose the share file to verify it.** No codes, GitHub account, repository invitation, recovery key or live service are required. The extension, offline HTML page and open-source library use the same verification policy described in `PORTABLE.md`. They check history signatures, disclosed content, the signed selection, checkpoint links and available timestamps. A complete portable share can verify automatically.

Choose the verifier independently of the submission. For a fixed copy, download the artifact, SHA-256 manifest, detached signature and public key from the [v2.2.2 release](https://github.com/danieldliang/pavua/releases/tag/v2.2.2). Confirm the release key fingerprint through a source you trust and follow the [signature and hash checks](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/README.md#getting-a-trusted-copy) before opening the artifact. Alternatively, audit and build from source.

| Interface | How to check a `.pavua-share` |
| --- | --- |
| VS Code on Windows | Choose **pavua: Settings → Verify a shared history…**, select the file and inspect the results. Scrub through changes and jump to shared notes. |
| Browser | Open `pavua-verify-2.2.2.html` locally in Chrome or Edge. Select a share or drop it onto the page. The page includes replay and file comparison. |
| Node.js | Extract [pavua-2.2.2-library.zip](https://github.com/danieldliang/pavua/releases/download/v2.2.2/pavua-2.2.2-library.zip). From the extracted project, run `node dist/pavua-verify.cjs review.pavua-share` with Node.js 22.15.0+ and the path to your file. The compiled CLI needs no package installation. |

### Review and export a report

A saved report is editable. Verify the original share yourself. The [library guide](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/README.md) covers release checks, the API and building without VS Code or a recording profile.

In VS Code, you can also right-click a local share in Explorer. Select a disclosed revision and choose **Compare revisions**, then scrub to another record. **Swap sides** exchanges the reference and current snapshot. Use **Save report…** to write a new JSON file. In the browser, open or drop one share, select **Compare revisions**, move either slider and use **Download report**. Large previews can omit line highlighting. The viewer marks hidden, deleted and binary revisions explicitly.

For automation, run `node dist/pavua-verify.cjs --json --require-verified review.pavua-share` from the extracted project. The output includes `verificationReport` on successful validation. Check the exit code and inspect the report. File comparisons use only bytes selected by the recipient. A mismatch means the submitted bytes differ from the recorded endpoint even when its history is authentic.

The report records the SHA-256 of the exact input, trust snapshot, policy, signer, cutoff, disclosure counts, gaps, checkpoint events, provider results, optional comparisons and scope limits. It excludes source bodies, note text, private keys and local candidate locations. A comparison can include a disclosed relative path. Review the report before sharing it.

### Optional comparisons

An otherwise valid file from a different key or an earlier revision can pass a check of its own evidence. To confirm a particular identity or submission, supply whichever values you already trust. Each comparison works independently. Leaving a field blank has no effect on time coverage. **Any supplied mismatch fails the check**, even if the other fields match.

| Expected value | What a match confirms |
| --- | --- |
| Signer fingerprint | The history uses the expected signing key. Different exports by that key can all match. |
| Endpoint receipt | The selected history point and any signed notes match. Two disclosures can share this receipt while hiding different revisions. |
| Manifest digest | The exact portable disclosure matches, including its redactions, signed notes and checkpoint evidence. |
| GitHub owner ID | The signed GitHub evidence identifies the expected numeric owner. |
| GitHub repository ID | The signed GitHub evidence identifies the expected numeric repository. |

Obtain expected values separately, for example from a previously registered signing key or a trusted message identifying a submission. Values copied from the file being checked provide no independent comparison. The first three values are each 64 hexadecimal characters. The GitHub IDs are positive decimal numbers. Older nonportable shares support only the fingerprint and endpoint receipt. A GitHub ID check requires signed GitHub evidence.

- **VS Code** offers **Verification details → Check expected values** in the results. Enter any combination of the fingerprint, receipt and manifest digest. Older shares offer the first two fields.
- **Browser** readers can expand **Compare expected values** and select **Verify again** after editing a value. The browser and command line also support each GitHub ID separately.
- **Node.js** accepts `--key`, `--receipt`, `--manifest`, `--owner-id` and `--repo-id` independently. Place the options before the share path.

**Check the submitted project.** In VS Code, choose **pavua: Settings → Verify a shared history…** or open the share in the browser viewer. Choose **Compare folder** and select the project root, or **Compare ZIP** and select an archive. The results show exact matches, differences, missing files and unexpected files at deleted paths. Filter the list to inspect any issues. Extra files have no corresponding disclosed path. Their names stay out of the report. Hidden final edits and recording gaps can leave a path unverified. A match applies to the disclosed paths at the cutoff. It cannot establish that the author shared the entire project.

Use **Compare file** for one path. An unsaved editor buffer may differ from disk. The Node.js CLI accepts `--file <recorded/path> <local-file>` once per path. The [verifier guide](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/README.md#compare-a-submitted-project) lists archive formats and limits.

### Read the result

| Result | Meaning |
| --- | --- |
| **Coverage verified** | At least two linked checkpoints cover the history from its start to the selected record. Both providers attest every checkpoint and the export, with no coverage warnings. |
| **Partial coverage** | The signatures verified and some external time evidence is present. Check for missing timestamps or links, delays, gaps, retrospective recording, recovery or an unwitnessed cutoff. |
| **Local signatures only** | The signed history verified without external time evidence. Older shares can be checked this way. |
| **Conflict** | The signed history discloses competing branches or a reconciliation. Review those histories separately. |
| **Verification failed** | Evidence, input or an expected value did not validate. Check the original file and independently supplied details before relying on it. |

The portable policy flags active intervals over six minutes, a provider's timestamps moving backward by more than two seconds, marked delays and provider or local checkpoint clock differences over one minute. It allows an idle, paused or stopped boundary followed by a start or resume. Recording gaps and pauses remain visible. Hidden snapshots are distinct from recording gaps. Missing provider evidence can yield partial coverage. Invalid evidence fails verification.

The readers use trust anchors distributed with the verifier. An unfamiliar provider certificate can require a trusted reader update. Offline checks cannot query later revocations. Keep the share and a trusted reader for future checks. Preserve any independent expectations separately.

A verified result applies to the signing key and history in the file through the selected record. Linking a key or account to a particular person requires separate evidence. Time evidence shows a commitment existed by the reported time. It cannot date every keystroke, prove when commentary was written, establish human authorship or rule out withheld branches. A person with the signing key can sign simulated activity. Review the sequence of edits, reversals, external changes, notes and gaps together. pavua assigns no human or AI score.

## GitHub checkpoints

### Enable portable witnessing

1. Open a trusted local Windows project. If needed, open **pavua: Settings → Set up GitHub witness repository** and choose **Private witness repository**. pavua creates a dedicated personal `pavua-witness` repository with an initial commit and [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases). If one already exists, check those settings and skip creation.
2. Press **Ctrl+Shift+P** and choose **pavua: Settings → Authorize default witnessing** to authorize GitHub and FreeTSA once for this VS Code profile. For a single project, choose **Settings → GitHub and timestamps → Enable for this project** instead. Sign in as the repository owner, verify the private repository name and ID, review [what both providers receive](#publication-and-privacy) and confirm your choice. Creating the repository alone leaves automatic publication off.
3. Start or resume recording. The profile default applies to trusted local project folders when recording begins, including automatic starts when you reopen a recorded project. Simply browsing history or verifying a share never enrolls a project. Each folder keeps its own history and witness queue.
4. Open **pavua: Settings → GitHub and timestamps** to check the profile and project separately. **Approval needed** means projects that follow the default still record locally. **On · Inherited** means the project uses your profile authorization. **On · Project setting** means you enabled it individually.

The dashboard shows the queue, pending proofs for each provider, the last milestone and fingerprints. An existing history gets a retrospective baseline. The first timestamp applies to that baseline. It cannot establish when earlier edits occurred.

### Project exceptions and turning off the default

- **Settings → GitHub and timestamps → Opt out for this project** keeps the selected project local, even if it has never recorded. The choice survives future starts and resumes. If the project normally starts recording automatically, opt out before authorizing the profile default.
- **Settings → GitHub and timestamps → Enable for this project** lets a project rejoin after an opt-out. You can also enable a project individually while the profile default is off.
- **Settings → Turn off default witnessing** stops witnessing for projects that inherited the default. Projects you enabled individually continue. To stop one of those, disable witnessing for that project.

These actions leave local recording settings unchanged. An in-flight request may finish. Published records remain on GitHub, and pending work can retry when you re-enable witnessing. Revoke credentials separately on GitHub if needed.

### GitHub permissions

| Operation | Fine-grained GitHub token permissions |
| --- | --- |
| One-time creation | Repository creation write and Administration write |
| Continuous witnessing | Restrict the owner's token to `pavua-witness`. Grant Contents write, Attestations read and Administration read. |
| Verify a portable share | None |

VS Code sign-in requests the broader [GitHub OAuth `repo` scope](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps). pavua encrypts the profile and project witnessing preferences. If you use a fine-grained token for continuous witnessing, pavua saves it in VS Code SecretStorage. One-time repository setup tokens are not saved. Never give reviewers your credentials. Adding a collaborator to a [private personal repository](https://docs.github.com/en/account-and-profile/reference/permission-levels-for-a-personal-account-repository) grants write access and exposes metadata across projects.

### Publication and privacy

pavua requests both witnesses after about **five minutes of pending activity or 500 recorded mutations**, whichever comes first. It also checkpoints session boundaries, note changes, idle after about two minutes, and return to activity. A manual sync can add a checkpoint. Network delays and service limits can affect both providers. Check **Pending proofs** even after a GitHub commit appears. The editor and disk recorder can each observe the same change, so the mutation count can differ from visible timeline entries.

- **GitHub** receives signed checkpoint documents and an immutable release tag for each digest. These reveal activity, public keys, device signatures, opaque record and note commitments, sequence numbers, timing and session boundaries. A portable export requests another release for the signed manifest.
- **FreeTSA** receives SHA-256 digests and random nonces for timestamps. The service can see your IP address and request times. Both providers can observe the same digest.
- **Local storage** retains the encrypted queue and proof archive. Neither provider receives project files, paths, notes, keystrokes or private keys. Preserve your backups. Providers cannot reconstruct a lost project.

### Outages and conflicts

Local recording can continue offline. **Sync now** retries queued work. **Check latest** audits published records against the saved history. A late timestamp cannot fill a past coverage gap. **Settings** lets you reconnect or update token permissions.

A conflict stops automatic publication for that history. Preserve both copies, stop recording and inspect the divergence. **Reconcile** checks the matching stopped journal against remote and queued receipts. Incompatible edits and missing confirmed records block continuation. Reconciliation records the divergence and leaves a coverage warning.

### Older shares and GitHub-only projects

Existing GitHub-only projects continue using commits with signed checkpoints and immutable milestones at about 30 active minutes and session boundaries. Saving a share for such a monitored journal queues its digest on GitHub. **Settings → Witness a shared history** can also publish a single nonportable export digest to a public or private personal repository with immutable releases. Publication needs Contents write and Administration read. A public tag reveals the account, time and digest to everyone.

For nonportable files, **Check export** queries GitHub for the exact file and **Check continuity** queries the private checkpoint history. Private checks require an account with access and Contents read. A trusted GitHub receipt pins the numeric account, repository and release IDs. The older online **Strict** review defaults to 35 minutes between active milestones and zero minutes offline. These online checks use separate rules from portable verification. To give a reviewer offline evidence, enable both witnesses and export a new portable file. Old checkpoints may still have limited coverage.

## Keys and encrypted storage

VS Code SecretStorage unlocks the profile credential. pavua uses HKDF-SHA-256 to separate encryption, object naming and Ed25519 signing keys. New journal records, content objects, registry entries, diagnostics, bookmark updates, browser indexes, migration receipts and restore snapshots use authenticated AES-256-GCM encryption. Each encrypted object uses fresh randomness for its subkey and IV. Compressed blobs have opaque keyed names. Filenames for journal days, sizes, timing, deduplication patterns, location preferences, owner IDs, sequence watermarks and device checkpoint hashes can remain visible. Running VS Code and the extension process have access to content in memory. Other copies, editor backups and exported files have separate protection.

Use **Settings → Encryption and recovery keys → Save offline recovery key** to create a new file. Back up your history, original location information, independent checkpoints and VS Code profile data, including the encrypted witness archive, separately. The key alone cannot recreate lost data. Back up the current key and stop all recordings before switching. Use **Settings → Encryption and recovery keys → Restore recovery key** in a trusted local window and reload all windows. If the profile is locked, **Settings** opens the recovery menu directly. Existing records stay bound to their original key and locations. A lost key with no surviving SecretStorage entry or offline copy cannot be recovered.

Earlier recordings stay as they were until you request conversion. With all recorders stopped, choose **Storage → Encrypt earlier history…** for an original editor or unified project history. Save a separate backup and recovery key first. The operation validates the stopped journal and checkpoints, prepares a replacement, confirms the original record hashes and verifies replay before cleaning up the previous copy. It never backdates signatures. A power interruption can leave sibling directories named `vscode.earlier-…` or `vscode.encrypted-…`. Preserve them and restore from a verified backup if needed. An earlier copy may contain plaintext. Separate Watch recordings, loose-file archives, previous migration copies, earlier bookmarks, previous restore snapshots and backups are outside this conversion.

## Storage and drive outages

Open **pavua → Settings → Storage and verification** to see how much space histories, the browser index and migration copies use. The totals cover accessible files and exclude device checkpoints and restore snapshots. The dashboard also shows compression and deduplication savings. Check **Known histories** for locations and checkpoint status. **Verify all** checks accessible histories.

Under **Recording destination** you can change where recordings go, manage encryption or clear the browser index. Stop recording before changing locations, migrating, converting earlier history or clearing the index. **Clear derived index…** preserves recordings, notes, bookmarks and safety snapshots. pavua rebuilds the index as needed.

- When the default drive has less than 2 GiB free, the first explicit recording start for a new project offers another location. Cancel to keep recording off. New project histories default to `%LOCALAPPDATA%\pavua\<project-id>\vscode`. The ID uses the first 24 hexadecimal digits of BLAKE3 over the normalized absolute project path.
- **Choose location** directs future recording to device storage or `<parent>\pavua\<project-id>\vscode` on another local drive outside the workspace. The preference stays in the VS Code profile. **Migrate history…** verifies a copy of the chosen history, keeps the original and directs future recording to the destination. A matching verified copy can be used when the original is unavailable.
- With **Use local storage until the drive returns**, an unavailable preferred drive triggers a warning and device storage fallback. pavua checks for reconnection and attempts verified migration before switching back. **Stop if this location is unavailable** disables fallback. Paused sessions stay paused. Check the status bar after an interruption. A disconnected drive or crash can lose unflushed events.
- pavua checks the chosen folder identity when reconnecting. A replacement at the same drive letter requires you to select the new location explicitly. During an active switch, pavua buffers up to 10,000 editor events or 32 MiB, logs the gap and scans the project again. A full buffer triggers a warning and a fresh baseline. Disk changes that disappear during the switch and buffered events lost to a crash cannot be recovered.
- Earlier editor and Watch histories remain readable. Open the original project and choose **History → Sources** (the shield) to inspect stores, verify contents or **Add existing history directory**. Select the original registered `vscode` or `watch` directory. Keep the original paths, profile and independent checkpoints. A manual copy alone does not transfer checkpoint identity.

Device checkpoints live under `%LOCALAPPDATA%\pavua\checkpoints`. The browser index and restore safety copies live under `%LOCALAPPDATA%\pavua\browser`. Recording warns below 5 GiB free and stops below 2 GiB. Free space and restart recording. History is never automatically pruned.

## What gets captured

**Filesystem** scans the project at startup and resume, watches recursively, schedules inventory checks every 15 seconds and revisits content hourly. Rapid notifications are grouped. Large scans, locked files and unstable writes can delay capture. The scanner retries inaccessible paths and reports degraded coverage. Only observed versions can be replayed. Files that change repeatedly between reads may have missing intermediate versions.

The scanner includes ordinary files even when never opened or ignored by Git. It skips links, multiply linked files, unsafe Windows names, pavua storage and repository metadata directories such as `.git`. It records baselines, edits, creates, deletes, metadata and identifiable renames. Files above 2 MiB use 1 MiB chunks. Matching content objects share storage.

**Editor** records document changes, save reasons, versions, selections, visible ranges, tabs, focus, notebook activity, diagnostic locations and severity, configuration changes, extension inventories, task events and debug operation names. Debug payloads, expression values and console text are omitted. Individual `pavua.shortcuts.*` settings control intent labels. Typing forwards the original arguments to VS Code. Paste and copy labels do not require reading the clipboard. Menu actions, input methods and asynchronous refactors can leave incomplete evidence. Inline acceptance does not establish who generated a suggestion.

**Settings → More actions → Start loose file history** separately enables all local files outside the workspace and untitled documents in that window after confirmation. It writes to `%LOCALAPPDATA%\pavua\vscode` and ends when the window closes.

**Settings → More actions → Record next project terminal command** requires a shell-integrated project terminal and separate confirmation. Arming expires after 60 seconds and covers one execution. Ordinary terminal activity can include lifecycle and execution metadata. Output can contain credentials. **Cancel terminal recording**, pause or stop to end capture. Set `pavua.terminalOutput` to false to disable arming.

## Check integrity and reconstruct text

Under **Settings → More actions**, **Verify** checks the journal chain, commitments, sequence watermark and checkpoints. **Verify and replay** also validates content objects and reconstructs edits. **Reconstruct a file** writes UTF-8 text to a new file outside the workspace. Use the path as it existed at the selected sequence or timestamp. An active recorded editor buffer takes precedence. Disk text is available as a fallback for UTF-8 and BOM-marked UTF-16. Use browser export for original bytes.

After building, use the CLI on a stopped project history. Replace the sample ID with the directory shown in **Storage**. The destination must be new. Pass the path of your private recovery file only for local encrypted operations.

```powershell
$history = Join-Path $env:LOCALAPPDATA 'pavua\0123456789abcdef01234567\vscode'
$recovery = Read-Host 'Path to your offline recovery key'
node dist/cli.js verify $history --full --recovery-key $recovery
$output = Read-Host 'New file outside the workspace'
node dist/cli.js replay $history 'src/main.ts' 250 $output --recovery-key $recovery
```

### Automate offline verification

For the public CLI, use `node pavua-verify.cjs [options] <file.pavua-share>` from `dist` inside the extracted library ZIP or a local build. Keep `pavua-verify.cjs` beside `pavua-verifier.cjs`. This command works offline and takes a single share. It never opens a private journal.

```powershell
node pavua-verify.cjs review.pavua-share
$fingerprint = Read-Host 'Expected signer fingerprint'
node pavua-verify.cjs --json --require-verified --key $fingerprint --file 'src/main.ts' './submission/main.ts' review.pavua-share
```

A successful check exits 0. Invalid evidence, an unmet expectation or a file mismatch exits 1. A signed conflict exits 2. With `--require-verified`, partial and local results also exit 2. Without that flag, those two states return 0. See **Read the result** for the meaning of each state.

### Local history integrity

Each location has a daily line-oriented journal with separate editor and disk file identities. New record links use SHA-256. Older BLAKE3 links remain verifiable. The signed disclosure uses SHA-256 for salted commitments and receipts, and BLAKE3 for file digests. Completed days and content objects use zstd. Editor changes preserve UTF-16 ranges and UTF-8 byte offsets. Disk edits use offsets in the recorded encoding.

pavua writes independent **local** checkpoints at startup, roughly every minute or 1,000 new records, on rotation and at orderly shutdown. This schedule is separate from GitHub and FreeTSA witnessing. Damaged histories may expose only a readable prefix. Preserve the journal and checkpoints for diagnosis. Replacing both can conceal a rollback from local verification. Forging a different signed sequence under a pinned key also requires control of that key. Verification cannot establish authorship.

## Build and test

### Reproduce the viewer and verifier

Review the [v2.2.2 source](https://github.com/danieldliang/pavua/tree/v2.2.2), lockfile, `scripts/offline.mjs`, `web/offline.*` and `src/attestRoots.ts`. Start in a clean checkout of the public repository at the release commit. Use Node.js 22.15.0+ and npm. These PowerShell commands set the 40-character source revision used by the build.

```powershell
$env:PAVUA_SOURCE_COMMIT = (git rev-parse HEAD).Trim()
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run build:readers
Get-FileHash -Algorithm SHA256 -LiteralPath .\dist\pavua-verify.html
```

Compare the hash with the entry for `pavua-verify-2.2.2.html` in the independently authenticated manifest. Check that the source revision matches the one you reviewed. A revision label alone cannot authenticate code.

The same build produces `dist/pavua-verify.cjs`, `dist/pavua-verifier.cjs` and `dist/pavua-verifier.mjs`. Compare those files byte for byte with their counterparts in the checked library ZIP. To assemble the independent project, run `npm.cmd run build:verifier` with an empty `dist/verifier-source` or `PAVUA_SOURCE_DIR`. The [independent build guide](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/README.md#build-from-source) covers rebuilding and testing the library and viewer on Windows, macOS or Linux.

### Build the Windows extension

From the public repository root, use desktop VS Code and Node.js with native zstd support. Run the following in PowerShell.

```powershell
$env:PAVUA_SOURCE_COMMIT = (git rev-parse HEAD).Trim()
npm.cmd ci
npm.cmd test
npm.cmd run test:integration
npm.cmd run package
.\scripts\Test-Vsix.ps1
```

The package command writes `pavua.vsix`. Integration tests use synthetic projects, a disposable profile and separate extensions and AppData directories. Set `PAVUA_CODE_EXE` for a custom VS Code location or `PAVUA_SOAK_SECONDS` for a longer packaged test. Optional `npm.cmd run benchmark` and `npm.cmd run benchmark:prefix` measure synthetic workloads.

See the [security policy](https://github.com/danieldliang/pavua/blob/v2.2.2/SECURITY.md) to report a problem privately. Third-party license terms are listed in [THIRD_PARTY_NOTICES.txt](https://github.com/danieldliang/pavua/blob/v2.2.2/THIRD_PARTY_NOTICES.txt).
