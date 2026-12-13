# Repository agent guide

## Version and release policy

- `package.json` at the repository root is the single source for the host, `plugin-sdk`, and `qtools-plugin` release version. Keep these three components on one lockstep SemVer version. The CLI's exact SDK dependency must use that same version.
- Use `npm run version:check` to verify the root version, workspace packages, Tauri/Cargo metadata, lockfiles, SDK runtime constants, and the distributed developer-tool bundle. Do not hand-edit secondary version fields.
- Prepare a version with `npm run version:set -- <version>`. This synchronizes package metadata, regenerates sample plugin archives and the developer-tool bundle, and runs the version checks. Use strict SemVer without a `v` prefix.
- Ordinary development commits and pushes do not bump the version and do not publish update metadata. Debug packages include the source commit in their package name and record the full source commit and dirty state in `build-info.json`.
- Use prerelease versions for test candidates, such as `0.7.0-rc.1`, then increment the candidate (`rc.2`, and so on) when a new candidate is needed. Do not send a prerelease to the stable update channel.
- Publish a tested release as a stable SemVer version such as `0.7.0`, commit the synchronized version, and tag that exact commit `v0.7.0`. Stable packaging and publishing require synchronized versions, a clean committed tree, and a matching tag. The release publisher validates the built files and tag before publishing.
- Use a patch increment for compatible fixes and a minor increment for a feature release under the current `0.x` series. Do not reuse a released tag or lower any component version.
- Plugin manifest `version`, `engines.qtools`, and plugin data-schema versions describe plugin compatibility/data contracts; they are independent of the platform release version. Minimum supported host versions in API docs and schemas are compatibility floors, so keep historical floors when a later SDK or host release remains backward compatible.
- Keep acceptance records and prior release notes as historical snapshots. Update current-version summaries and generated distribution metadata; do not rewrite old test evidence to match a new candidate.

## Current release state

- Read `package.json` and `docs/releases/unreleased.md` for the active candidate; promote it only after acceptance.
- The latest local stable host tag before this candidate work is `v0.4.1`. Repository package numbers alone do not prove a package was published externally.
- Version-setting does not create commits, tags, or remote pushes. Follow the caller's explicit direction for those Git operations.

## Useful checks

- Version consistency and generated developer-tool bundle: `npm run version:check`
- Plugin SDK and CLI tests: `npm run plugin:test`
- Full frontend tests: `npm test`
- Release packaging and publishing scripts are stable-channel operations; use the debug package flow for local candidate testing.
