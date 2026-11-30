# Compressinator project conventions

Compressinator is a Windows x64 desktop app built with Tauri, TypeScript, and Rust. It uses FFmpeg and FFprobe installed by the user and found on PATH to compress, convert, and trim videos locally.

## Branches

- Use `main` for merged work and release builds.
- Use `feat/<feature>` for new functionality, such as `feat/video-trimming` or `feat/bulk-compression`.
- Use `ui/<area>` for UI-only work, such as `ui/compressinator-interface`, and `chore/<task>` for maintenance or release preparation.
- Start new branches from an updated `main`. To bring later changes into a published feature branch, fetch and merge `origin/main` from that branch.

```powershell
git switch main
git pull --ff-only origin main
git switch -c feat/output-folder
git push -u origin HEAD
```

## Commits and pushes

Use a short commit subject in the form `type: imperative summary`. Add a brief body when a commit spans several related changes.

| Type | Use | Example |
| --- | --- | --- |
| `feat` | New functionality | `feat: add batch video compression and conversion` |
| `fix` | Behavior or regression fixes | `fix: preserve existing outputs when retrying failed jobs` |
| `style` | Visual changes | `style: hide the main scrollbar while keeping scrolling enabled` |
| `docs` | Documentation | `docs: add Windows installer build instructions` |
| `chore` | Maintenance or release preparation | `chore: prepare v1.0.0 release` |

Review the changes, stage the intended files, and commit before pushing. Use `git push -u origin HEAD` for the first push of a new branch and `git push` for later pushes. Open a pull request into `main` when the feature is ready.

```powershell
git status --short
git add -- README.md AGENTS.md
git diff --cached --stat
git commit -m "docs: record project conventions"
git push
```

After completing and verifying a requested repository change, stage the files you changed and create a local commit. Keep unrelated edits and previously staged work out of that commit. Report the commit hash and subject. For a request that only asks for a commit message, provide the message. Push, tag, or publish only when explicitly requested.

## Versioning

Keep the current version during development, even when a branch contains many changes. Bump the version when preparing a release and choose the bump based on the most significant change since the last release. Group related changes into one release.

| Bump | When to use it | Example |
| --- | --- | --- |
| Patch | Bug fixes, small UI polish, or maintenance that ships to users | `1.0.0 → 1.0.1` |
| Minor | New functionality that preserves existing workflows | `1.0.0 → 1.1.0` |
| Major | Breaking changes, or the first stable release | `0.1.0 → 1.0.0` or `1.0.0 → 2.0.0` |

For every release, verify that the app version matches in all five files before building.

- `package.json` and both root package version entries in `package-lock.json`. Use `npm version 1.0.0 --no-git-tag-version`, replacing `1.0.0` with the release version.
- `src-tauri/tauri.conf.json`. The app footer reads this version at runtime.
- The app package in `src-tauri/Cargo.toml` and its entry in `src-tauri/Cargo.lock`. Update the manifest, then let Cargo refresh the lockfile and verify the entry.

Use `1.0.0` in the version files and `v1.0.0` for the release tag and displayed version. Verify the new version in the locally built app footer before tagging.

## Verification and source releases

- Use `npm ci` to install locked dependencies and `npm run tauri dev` for desktop development.
- Run `npm run build` for TypeScript and frontend checks. Run `cargo check --manifest-path src-tauri/Cargo.toml` for Rust changes.
- Test the desktop app with user-installed FFmpeg for changes involving file selection, trimming and clip playback, batch progress, cancellation and retry, or output handling. Verify that originals and existing outputs are preserved.
- Publish only source. Use a clean Git snapshot for the public repository because older commits contain bundled binaries. Keep FFmpeg, FFprobe, installers, and build outputs out of the public source.
