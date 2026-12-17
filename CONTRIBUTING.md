# Contributing

Thanks for your interest in `@atypica/foundry`. This document covers local setup,
the checks a change must pass, and how changes land.

## Dev setup

Node ≥ 26.4 and pnpm are managed by [mise](https://mise.jdx.dev/):

```sh
mise install          # install the pinned node + pnpm versions
mise run install      # install dependencies (`pnpm install`)
```

Run tasks with `mise run <task>`:

| Task               | What it does                                              |
| ------------------ | --------------------------------------------------------- |
| `install`          | Install dependencies (`pnpm install`).                    |
| `install-root`     | Install only the root package dependencies.               |
| `test`             | Unit tests (offline, no secrets).                         |
| `typecheck`        | `tsc --noEmit`.                                           |
| `build`            | Bundle with tsup.                                         |
| `test-examples`    | Build, then typecheck `examples/` against the public API. |
| `docs`             | Regenerate the TypeDoc API reference (`docs/api`).        |
| `docs-check`       | Regenerate and fail on any diff in `docs/api`.            |
| `pack-smoke`       | Pack, then typecheck and import the tarball in a clean project. |
| `pack-smoke-fixture` | Sync the pinned pack-smoke fixture with `package.json`.        |
| `test-integration` | Opt-in integration tests that call a real model.          |
| `factory`          | Manual smoke test: build, then run the reference factory. |
| `project`          | Manual smoke test: build, then run the reference project workflow. |
| `example`          | Manual smoke test: build, then run `examples/run.ts`.     |

`test-integration`, `factory` and `project` are opt-in (they call a real model) and are not
part of the default checks. See the README for API-key setup. CI runs the gated
isolated suite (`test-isolated-integration`) on Linux, where container-created
Unix sockets can be reached from the host.

If `package.json` dependencies or peer ranges change, regenerate the
`pack-smoke` fixture so its pinned tree and ranges stay in sync:

```sh
mise run pack-smoke-fixture
```

## Definition of done

A change is ready to merge when:

- [ ] `mise run test` passes.
- [ ] `mise run typecheck` passes.
- [ ] `mise run build` passes.
- [ ] `mise run test-examples` passes (if `examples/` changed).
- [ ] `mise run pack-smoke` passes (if packaging or the public API changed).
- [ ] `mise run docs-check` passes (if the public API changed).
- [ ] New or changed public API has JSDoc.
- [ ] Affected `docs/guide/` pages are updated.
- [ ] `docs/roadmap.md` updated if the work starts, finishes, or defers an item.
- [ ] Deferred findings are persisted in the roadmap, an area follow-up file, or an issue (see `AGENTS.md`).
- [ ] Independent review completed and an explicit `approve` verdict recorded on the PR (see `AGENTS.md`).

## Comment rule

Do not add comments in `src/` — the only exception is JSDoc on exported/public
symbols (the API reference is generated from it).

## PR flow

- Keep PRs small and focused on a single logical change that can be reviewed and
  merged on its own. For large work, break it into phases and land one phase per
  PR; prefer iterative delivery over a single big-bang PR. See `AGENTS.md`.
- Every PR, including tiny test-only or docs-only fixes, needs an independent
  reviewer verdict before merge; CI is verification, not review. Address
  findings and request a fresh re-review of fixes (see `AGENTS.md`).
- PRs are **squash-merged** into `main`.
- Use the PR template checklist and fill in the summary.

## Release

Releases after the first one are automated with [Release Please](https://github.com/googleapis/release-please):

1. Release Please opens a `release-please--branches--main` PR that bumps
   `package.json`, `src/version.json` and `CHANGELOG.md` from conventional
   commits since the last tag. It is created with `GITHUB_TOKEN`, so it does not
   trigger CI; the `prepublishOnly` checks and `pack-smoke` run in the publish
   job are the release gate.
2. Merging that PR makes Release Please create the `vX.Y.Z` tag and GitHub
   release. The same workflow checks out the tag, verifies it matches
   `package.json`, runs `mise run pack-smoke` and publishes to npm with trusted
   publishing and provenance.

While pre-1.0, both features and fixes bump the patch version (`0.2.x`); use a
`Release-As: 0.3.0` footer on a commit when you deliberately want a new minor.

The publish job uses npm trusted publishing (OIDC), not an `NPM_TOKEN` secret.
One-time setup, immediately before the first automated release:

- In the npm package settings, add a Trusted Publisher for GitHub Actions with
  organisation `atypica-uk`, repository `foundry`, workflow
  `release.yml` and environment `npm`. Trusted publishers created after
  2026-09-03 default to stage-only publishing; tick **Allow npm publish**.
- A new trusted publisher must complete its first publish within two days, so
  configure it just before the release, not right after the manual `0.1.0`.
- The repository must allow GitHub Actions to create pull requests (Release
  Please needs it).

### Release app token

The `atypica-uk` organization disables write permissions for `GITHUB_TOKEN`, so
the built-in token cannot create release tags or GitHub releases. Create a
GitHub App for release automation:

- Repository permissions: **Contents** read/write, **Issues** read/write,
  **Pull requests** read/write.
- Install it on `foundry`.
- Add `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as repository Actions
  secrets.

When those secrets exist, the Release workflow mints a short-lived app token and
uses it for Release Please and the untagged-release fallback. The app token also
makes release PRs trigger CI (closing `R2`). Without the app, Release Please can
still open release PRs but cannot tag or release; use the manual recovery above.

To recover a failed publish, run the `Release` workflow manually with the
existing `vX.Y.Z` tag as its input.

If the workflow reports `There are untagged, merged release PRs outstanding`,
the release PR was merged but its tag was not created (for example after an
earlier permission failure). The Release workflow now recovers this
automatically: it creates the tag and GitHub release at the merge commit, swaps
the `autorelease: pending` label for `autorelease: tagged`, and continues to the
publish job. This is a workaround for a
[known release-please bug](https://github.com/googleapis/release-please-action/issues/1205)
with single-package Node repos and `include-component-in-tag: false`.

The manual recovery remains:

1. Create and push the tag at the release PR's merge commit.
2. Create the GitHub release for that tag.
3. Change the merged PR's label from `autorelease: pending` to
   `autorelease: tagged`.
4. Run the `Release` workflow manually with the tag.

For a manual release (or the first publish):

1. Confirm npm access with `npm whoami` and `npm owner ls @atypica/foundry`.
2. For a real API change, update `package.json` and `src/version.json`, add a
   `CHANGELOG.md` entry, run `mise run docs`, and commit the regenerated
   `docs/api` tree. A version bump alone does not change the generated API
   reference.
3. Run `mise run pack-smoke` to install the packed tarball in a clean temp
   project, typecheck a consumer and import the package.
4. Run `npm pack --dry-run` and confirm the tarball contains only `dist`,
   `README.md`, `LICENSE`, `CHANGELOG.md` and `package.json`.
5. Publish with `npm publish --access public` while the repository is public.
   The `prepublishOnly` script re-runs the checks first. Provenance is generated
   only by the GitHub Actions OIDC workflow; a local publish cannot attest.
6. Create and push the matching `vX.Y.Z` tag (for the first release,
   `v0.1.0`) so Release Please has a baseline.
