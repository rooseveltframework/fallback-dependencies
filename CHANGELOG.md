## 2.0.6

- Added warnings that suggest the right name for misspelled settings, environment variables, and flags.
- Fixed `removeStaleDirectories` deleting scoped dependencies, and deleting everything a `reposFile` declares when that file can't be read.
- Fixed clones being deleted along with any local work in them when git can't read them or they have no remote.
- Fixed commits made on a detached clone being dropped by the next run.
- Fixed the app's own git remote being overwritten when running from a git hook, or when a clone's `.git` folder is damaged.
- Fixed git remotes you added to a clone being overwritten, or failing the update when they can't be reached.
- Fixed runs hanging instead of trying the next fallback when an SSH host can't be found.
- Fixed credentials in git urls being logged.
- Fixed `fallbackDependencies` being skipped when one of the `fallbackDevDependencies` fails.
- Fixed a failed `npm ci`, `npm install`, or `prepare` build not being retried on the next run.
- Fixed shorthand specs such as `github:org/repo` requiring SSH access when HTTPS works.
- Fixed clones staying on the old branch when the default branch of their remote changes.
- Fixed updating a clone to a branch that has the same name as a folder in the repo.
- Fixed an incomplete clone being left behind when a fallback doesn't have the requested commit.
- Fixed cloning into an existing empty folder.
- Fixed crashes when a spec is not a string, and when a folder in the app's path has `node_modules` as part of its name.
- Fixed `.npmrc` values being misread when they are single-quoted, `false`, `null`, or a date, or when they contain a comment or an escaped character.
- Fixed `cafile` and uppercase `NPM_CONFIG_*` environment variables being ignored.
- Fixed repeated attempts to connect to an unreachable host over SSH.
- Fixed stack traces being logged when a git repo can't be reached.
- Updated dependencies.

## 2.0.5

- Fixed a bug which caused `npm ci`, `npm install`, or `prepare` build on a fallback-dependency to log the failure but return a 0 exit code. Now it fails the run with a non-zero exit code once every other fallback-dependency has been processed.
- Fixed `removeStaleDirectories` deleting every `fallbackDevDependencies` clone when both lists deposit into the same folder.
- Fixed re-cloning destroying local work.
- Fixed a failure inside an existing clone, such as a checkout blocked by uncommitted changes, moving on to the next fallback and repointing the clone's remote at it.
- Fixed a clone being moved off a local branch of your own that isn't tracking a remote branch. The clone is now left on it.
- Fixed npm's package cache not being shared. The cache folder npm is configured with was used as the content cache itself, so a second cache was built beside npm's.
- Fixed a clone's remote not being repointed when the new url was a prefix of the old one, or appeared anywhere else in the clone's git config.
- Fixed fallback-dependencies being placed relative to wherever the script was started rather than inside the app.
- Fixed `FALLBACK_DEPENDENCIES_*` on/off environment variables treating `false` as on.
- Fixed more concurrent ssh connections than intended being opened while resolving git specs.
- Fixed an extracted registry package possibly not matching the version that was checked, and a different package of the same version being treated as already installed.
- Improved error output for failed git commands, which no longer prints a stack trace.
- Changed `npm` to be run without a shell where possible, avoiding a Node.js deprecation warning.
- Updated dependencies.

## 2.0.4

- Improved up-to-date detection performance by resolving specs and inspecting existing targets concurrently across dependencies instead of one at a time, while still applying any needed updates, clones, and `npm ci` runs in declared order.
- Improved local git checks to run asynchronously alongside remote resolution rather than spawning multiple blocking `git` calls per dependency, and avoided a duplicate `git ls-remote` network round-trip when cloning a named ref.
- Improved fallback speed when a higher-priority host is unreachable by skipping connection retry backoff when another fallback is available and caching host-level network failures for the remainder of the run.
- Improved up-to-date checks for existing clones already detached on a short commit id by no longer triggering a temporary clone during resolution.
- Updated dependencies.

## 2.0.3

- Fixed updating an existing clone failing when a tag on the remote had been moved to a different commit.
- Fixed only the final fallback's error being logged when all fallbacks for a dependency fail. Every failed attempt's error is now reported.
- Updated various dependencies.

## 2.0.2

- Altered git fallback-dependencies with a `prepare` script to now build the way npm builds them, with their `devDependencies` installed. Set `skipPrepare`, or the `FALLBACK_DEPENDENCIES_SKIP_PREPARE` environment variable, to opt out.
- Fixed npm configuration being ignored when fetching from the npm registry. The global, user, and project `.npmrc` files are now read the same way npm reads them, so `registry`, scoped registries, auth tokens, proxy settings, TLS options, and the npm cache all apply. Previously a fallback-dependency on a private registry was requested from the public one.
- Fixed a fallback-dependency staying detached when its committish was removed from the spec. Being on the right commit is no longer treated as up to date on its own; a spec that names a branch now also requires the clone to be checked out on that branch.
- Fixed a fallback-dependency being re-cloned whenever a different url in its list was used, even when that url was a mirror holding the same history. The remote is now repointed and the clone updated in place, and it is only rebuilt when the new location shares no history with it.

## 2.0.1

- Breaking: removed the `enableCheckout` option and the `FALLBACK_DEPENDENCIES_ENABLE_CHECKOUT` environment variable. Existing clones are now always updated in place when that is possible, so the option had no remaining purpose beyond forcing needless re-clones.
- Fixed a regression in 2.0.0 that caused every fallback-dependency to be deleted and re-cloned on every run, because the already-up-to-date check was only reached when `enableCheckout` was on, and it was off by default. A clone sitting on the commit its spec resolves to is now left alone.
  - Accordingly as well:
    - A branch that has moved ahead is now fast forwarded instead of re-cloned.
    - A clone with local commits ahead of its remote is now left alone instead of being rebuilt.
    - A clone that has diverged from its remote is now reported as a failure and left untouched, rather than having local commits discarded.

## 2.0.0

- Breaking: dependencies are now declared using [npm package specs](https://docs.npmjs.com/cli/v11/using-npm/package-spec) instead of the `<url> -b <version>` syntax. You will need to migrate to the new syntax; dependencies declared using the old syntax are rejected with an error explaining how to update them.
  - How to migrate:
    - `"https://example.com/team/thing.git -b 1.0.5"` → `"git+https://example.com/team/thing.git#1.0.5"`
    - `"https://example.com/team/thing.git -b main"` → `"git+https://example.com/team/thing.git#main"`
    - `"https://example.com/team/thing.git -b 0f4bcd1"` → `"git+https://example.com/team/thing.git#0f4bcd1"`
    - `"/absolute/path/to/repo.git"` → `"git+file:///absolute/path/to/repo.git"`
- Breaking: minimum supported Node.js version is now 22.20.0.
- Added support for fetching fallback-dependencies from the npm registry, e.g. `"teddy@^1.0.0"`.
- Added support for resolving a version from a repo's tags with a semver range, e.g. `"#semver:^1.0.0"`.
- Added support for git hosts that npm has no shorthand for, and for `git+file://` urls. Previously only GitHub, GitLab, and Bitbucket urls could be resolved.
- Fixed the spec transport being rewritten to HTTPS, which broke authentication for repos that are only reachable over SSH.
- Updated dependencies.

## 1.1.4

- Fixed bug where attempting to checkout a new tag present only on the remote incorrectly reported the clone was already on that version.

## 1.1.3

- Added option to enable checking out rather than recloning when changing versions via `FALLBACK_DEPENDENCIES_ENABLE_CHECKOUT` environment variable or `enableCheckout` in `fallbackDependencies` package.json config.

## 1.1.2

- Fixed `FALLBACK_DEPENDENCIES_RERUN_NPM_CI` / `rerunNpmCi` setting to only apply to dependencies that have not been updated.

## 1.1.1

- Fixed bug where `npm ci` was not running on git pulls/checkouts when `FALLBACK_DEPENDENCIES_RERUN_NPM_CI` or `rerunNpmCi` is set.
- Fixed race condition where "Process killed due to timeout" error was being thrown randomly.

## 1.1.0

- Added option to pass CLI arguments to `npm ci` via `FALLBACK_DEPENDENCIES_NPM_CI_ARGS` environment variable or `npmCiArgs` in `fallbackDependencies` package.json config.
- Added option to run `npm ci` on clones even if they already exist via `FALLBACK_DEPENDENCIES_RERUN_NPM_CI` environment variable or `rerunNpmCi` in `fallbackDependencies` package.json config.
- Added option to clear out stale directories from dependency target folder via `FALLBACK_DEPENDENCIES_REMOVE_STALE_DIRECTORIES` environment variable or `removeStaleDirectories` in `fallbackDependencies` package.json config.
- Added option to set `FALLBACK_DEPENDENCIES_PREFERRED_WILDCARD` value in `fallbackDependencies` package.json config via `preferredWildcard`.
- Added support for git cloning / pulling from non-tagged commits.
- Updated various dependencies.

## 1.0.3

- Fixed bug that resulted in hard to understand errors if `git` wasn't functioning properly on your system.
- Updated various dependencies.

## 1.0.2

- Fixed bug causing old dependencies to be removed unnecessary.
- Fixed fallbacks not working.
- Updated various dependencies.

## 1.0.1

- Refactored some code to tighten some things up.
- Updated various dependencies.

## 1.0.0

- Altered fallbackDependencies to no longer install devDependencies of a given repo. You can restore this behavior by declaring it in fallbackDevDependencies instead.
- Added support for FALLBACK_DEPENDENCIES_PREFERRED_WILDCARD environment variable to move a preferred domain up to the top of list of fallback dependencies to try regardless of the order specified in the app's config.
- Updated various dependencies.

## 0.1.6

- Backed out `--omit=dev` change from 0.1.5 that prevented fallback-dependencies from installing devDependencies of a given repo.

## 0.1.5

- fallback-dependencies will now detect if your clone is out of date in the case of `-b` versioned entries. If it's out of date, it will remove the old clone and re-clone it.
- fallback-dependencies will no longer install devDependencies of a given repo.

## 0.1.4

- You can now prevent a fallback-dependency from being installed in a situation where the repo is not a direct dependency of the root project by appending the `:directOnly` flag to the end of the dependency name.
- Various dependencies updated.

## 0.1.3

- You can now skip installing dependencies of a fallback-dependency by appending the ` -skip-deps` flag to the end of the dependency.
- Various dependencies updated.

## 0.1.2

- Added some detection of clones sourced from specific git tags to display a more helpful error message when trying to update non-updatable clones.
- Various dependencies updated.

## 0.1.1

- Added feature to source repo locations from a separate, external file.
- Various dependencies updated.

## 0.1.0

- Initial version.
