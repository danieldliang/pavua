# pavua security and privacy

## Report a security concern

If available, use **Report a vulnerability** in the [repository security area](https://github.com/danieldliang/pavua/security) to contact the maintainers privately. If that option is missing, ask for a private contact method without posting technical details. See [GitHub's private reporting guide](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately).

Include the affected version or source commit, the interface you used, what you expected, what happened and the impact. Use a small synthetic example where possible. Omit real histories, source files, private repository details, credentials, recovery keys and identifying screenshots. Even a verification report can reveal relative paths, account identifiers and timestamps.

## Handling evidence

- **Recording.** An encrypted journal may contain unsaved code, deleted text, credentials or ignored files. Software running under the recording profile can access unlocked data. Keep offline recovery keys separate from recordings and workspaces. A recovery key can authorize new signatures as well as decrypt history.
- **Sharing.** An exported `.pavua-share` is plaintext. Check every disclosed snapshot and note, including later revisions that could repeat material you meant to hide. A hidden row still reveals its sequence, category, source and opaque identifiers. Send only the intended share. Reviewers never need a GitHub token or a recovery key.
- **Witnessing.** The optional GitHub and FreeTSA services receive commitments and network metadata. GitHub also receives signed checkpoints, public keys, activity times and release information. A portable export can reveal the witness account and repository. Keep project files outside the witness repository.
- **Scope of authorization.** Authorizing the [profile default](https://github.com/danieldliang/pavua/blob/v2.2.2/README.md#github-checkpoints) covers new and existing trusted local projects when recording starts or resumes, including automatic starts. Use **Settings → GitHub and timestamps → Opt out for this project** before recording a project that must stay local. Browsing alone never enrolls a project. **Settings → Turn off default witnessing** stops inherited witnessing. Projects enabled individually keep their own settings. Turning witnessing off cannot withdraw published evidence.
- **Viewing.** The viewer processes the share and any submitted files locally. Loading [the hosted page](https://danieldliang.github.io/pavua/) trusts the code delivered by that site. GitHub Pages [logs visitor IP addresses](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection). Opening external links contacts those destinations. For a sensitive review, [authenticate the offline release or audit and build it](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/README.md#getting-a-trusted-copy) before opening a share. Use a trusted browser and device.

## Interpreting verification

Verify the original share with software obtained independently of its sender. Treat snapshots, notes and paths as untrusted data. Never run included code merely because its history verified. Check any expected identities and file bytes separately. A released viewer's checksum checks its bytes against the expected digest. Establish trust in that digest or in the release key through an independent channel.

A valid signature authenticates a sequence under a key. A timestamp bounds when a commitment already existed. Neither can establish human authorship, the absence of AI assistance, the latest state or the absence of undisclosed branches. A key holder can sign simulated activity. The [verification specification](https://github.com/danieldliang/pavua/blob/v2.2.2/PORTABLE.md) describes the coverage policy, trust windows and handling of gaps and conflicts.
