const fs = require('fs')
const os = require('os')
const path = require('path')
const Logger = require('roosevelt-logger')
const logger = new Logger()
const { spawnSync, spawn } = require('child_process')
const pacote = require('pacote')
const npa = require('npm-package-arg')
let pkgPath = process.argv[1] // full path of postinstall script being executed, presumably buried in node_modules in your app
pkgPath = pkgPath.split('node_modules')[0] // take only the part preceding node_modules
const pkg = require(pkgPath + 'package.json') // require the package.json in that folder

const LIST_TYPES = ['fallbackDevDependencies', 'fallbackDependencies']

// a git command that failed; its message is git's own stderr, which is what a user needs to see, so it is logged without a stack trace
class GitError extends Error {}

// a problem with the existing copy on disk rather than with the fallback being fetched: trying the remaining fallbacks cannot fix it and would only repoint the clone's remote for nothing, so it fails the dependency outright
class LocalStateError extends Error {}

// read one .npmrc, expanding the ${VAR} references npm supports in its values
function readNpmrc (file) {
  const config = {}
  let contents
  try {
    contents = fs.readFileSync(file, 'utf8')
  } catch {
    return config // a missing .npmrc simply contributes nothing
  }
  for (const line of contents.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith(';') || trimmed.startsWith('#') || trimmed.startsWith('[')) continue
    const separator = trimmed.indexOf('=')
    if (separator === -1) continue
    const key = trimmed.slice(0, separator).trim()
    let value = trimmed.slice(separator + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    config[key] = value.replace(/\$\{([^}]+)\}/g, (match, name) => process.env[name] ?? match)
  }
  return config
}

// npm's own configuration, so that registry, scoped registries, auth tokens, proxies and the shared cache all behave here exactly as they do for npm itself
//
// the .npmrc files are read directly because npm exports only some of its resolved config to lifecycle scripts, deliberately withholding auth tokens; whatever it does export wins, since that is what npm resolved for this run
function npmConfig () {
  const config = {}
  // the project .npmrc is the one belonging to the app being installed into, which is pkgPath; npm_config_local_prefix would point at whatever project invoked npm, which is not the same thing when this runs as a nested install
  const files = [
    process.env.npm_config_globalconfig,
    process.env.npm_config_userconfig || path.join(os.homedir(), '.npmrc'),
    path.join(pkgPath, '.npmrc')
  ]
  for (const file of files) {
    if (file) Object.assign(config, readNpmrc(file))
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('npm_config_') || value === '') continue
    config[key.slice('npm_config_'.length).replace(/_/g, '-')] = value
  }
  // a few options reach npm-registry-fetch under a different name than .npmrc spells them
  const aliases = { 'strict-ssl': 'strictSSL', 'https-proxy': 'httpsProxy', noproxy: 'noProxy', 'fetch-retries': 'fetchRetries', maxsockets: 'maxSockets' }
  for (const [from, to] of Object.entries(aliases)) {
    if (config[from] !== undefined) config[to] = config[from]
  }
  if (config.strictSSL !== undefined) config.strictSSL = config.strictSSL !== 'false' && config.strictSSL !== false
  // npm's cache setting names the folder that holds the content cache rather than the cache itself; npm hands pacote its _cacache subfolder, so do the same or pacote builds a second cache beside npm's instead of sharing it
  if (config.cache) {
    const cache = config.cache.startsWith('~/') ? path.join(os.homedir(), config.cache.slice(2)) : config.cache
    config.cache = path.join(cache, '_cacache')
  }
  return config
}

const npmOpts = npmConfig()

const registryTypes = new Set(['version', 'range', 'tag', 'alias', 'remote']) // npm spec types that resolve to a tarball rather than a git repo

// whether an on/off setting is on, letting an environment variable override the package.json value; "false", "0", "no" and "off" read as off so that setting one of these variables to false does what it says
function settingEnabled (envName, configValue) {
  const value = process.env[envName]
  if (value !== undefined && value !== '') return !/^(?:false|0|no|off)$/i.test(value.trim())
  return Boolean(configValue)
}

function gitFailure (args, result) {
  if (result.error) return new GitError(`git ${args[0]} could not be run: ${result.error.message}`)
  const stderr = result.stderr ? result.stderr.toString().trim() : ''
  return new GitError(stderr || `git ${args[0]} exited with code ${result.status}`)
}

// run a git command, returning its trimmed stdout and throwing its stderr if it fails
function git (args, cwd) {
  const result = spawnSync('git', args, {
    shell: false,
    cwd
  })
  if (result.status !== 0) throw gitFailure(args, result)
  return result.stdout.toString().trim()
}

// trimmed stdout of a git command, or null when it fails, for lookups where failure is an answer rather than an error
function gitOrNull (args, cwd, input) {
  const result = spawnSync('git', args, { shell: false, cwd, input })
  return result.status === 0 ? result.stdout.toString().trim() : null
}

// async equivalents used during the concurrent up-to-date check phase so local git calls do not block the event loop
function gitAsync (args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      shell: false,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) reject(new GitError(stderr.trim() || `git ${args[0]} exited with code ${code}`))
      else resolve(stdout.trim())
    })
  })
}

async function gitOrNullAsync (args, cwd) {
  try {
    return await gitAsync(args, cwd)
  } catch {
    return null
  }
}

// the url a remote is configured with, exactly as written, so it can be compared for equality rather than searched for in the config file
function remoteUrl (dir, remote) {
  return gitOrNull(['config', '--get', `remote.${remote}.url`], dir)
}

// every commit a remote-tracking ref points at right now, captured before a fetch moves them
function remoteTrackingCommits (dir) {
  const out = gitOrNull(['for-each-ref', '--format=%(objectname)', 'refs/remotes'], dir)
  return out ? out.split('\n').filter(Boolean) : []
}

// what deleting an existing clone would destroy that cannot be fetched again: changes to tracked files, stashes, and commits that no remote-tracking ref points at
//
// knownRemoteCommits are remote-tracking ref values from before a fetch moved them, so history the clone only ever got from a remote, including history the remote has since rewritten, is not mistaken for local work; untracked files are not counted, because build output and installed dependencies are untracked and would otherwise pin every clone in place forever
function localWork (dir, knownRemoteCommits = []) {
  const work = []
  if (gitOrNull(['status', '--porcelain', '--untracked-files=no'], dir)) work.push('uncommitted changes')
  if (gitOrNull(['rev-parse', '--verify', '--quiet', 'refs/stash'], dir) !== null) work.push('stashed changes')
  const tips = ['--branches']
  if (gitOrNull(['rev-parse', '--verify', '--quiet', 'HEAD'], dir) !== null) tips.unshift('HEAD') // HEAD as well, for commits made while detached
  const exclusions = knownRemoteCommits.map(commit => '^' + commit).join('\n') + '\n' // passed on stdin because a clone can have more refs than a command line holds
  if (gitOrNull(['rev-list', '-n', '1', ...tips, '--not', '--remotes', '--stdin'], dir, exclusions)) work.push('commits that are not on any remote')
  return work
}

function listOf (items) {
  return items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1]
}

const DEFAULT_CONCURRENCY = 24 // max dependencies to probe/resolve concurrently
const SSH_CONCURRENCY = 6 // cap concurrent ssh handshakes below OpenSSH's default MaxStartups (10:30:60)
const shortShaRe = /^[0-9a-f]{4,39}$/i
// failures that say the host itself cannot be reached at all; timeouts are deliberately left out because they are often transient and @npmcli/git retries them, so one slow handshake should not write a host off for the whole run
const hostUnreachableRe = /Could not resolve host|Could(?: not|n't) connect to server|Name or service not known|nodename nor servname provided|No address associated with hostname|Connection refused|Network is unreachable|No route to host|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i

// simple async semaphore for bounding concurrent ssh probes
//
// a finishing task hands its slot straight to the next waiter rather than freeing it, so a caller arriving before the waiter wakes cannot take the slot too and push the count over the limit
function createSemaphore (limit) {
  let active = 0
  const queue = []
  return async function run (fn) {
    if (active < limit) active++
    else await new Promise(resolve => queue.push(resolve)) // the slot is handed over already counted
    try {
      return await fn()
    } finally {
      if (queue.length > 0) queue.shift()()
      else active--
    }
  }
}

const runSshLimited = createSemaphore(SSH_CONCURRENCY)

const scpLikeRe = /^(?:[^@/:]+@)?([^@/:]+):(?!\/\/)/ // scp-style ssh address such as git@example.com:org/repo.git

// how a git spec reaches the network: an origin key (scheme + host[:port]) so host-level transport failures can be cached across dependencies, and whether resolving it may open an ssh connection
function gitTransport (parsed) {
  const url = parsed.fetchSpec
  if (!url) {
    // a hosted shortcut such as github:org/repo has no fetchSpec; pacote tries https first and falls back to ssh, so it may need an ssh connection
    if (parsed.hosted) return { origin: `hosted://${parsed.hosted.domain}`, ssh: true }
    return { origin: null, ssh: false }
  }
  const scp = url.match(scpLikeRe)
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return { origin: `ssh://${scp[1].toLowerCase()}`, ssh: true }
  try {
    const u = new URL(url)
    if (u.protocol === 'file:') return { origin: null, ssh: false }
    return { origin: `${u.protocol}//${u.host}`, ssh: u.protocol === 'ssh:' }
  } catch {
    return { origin: null, ssh: false }
  }
}

function errorMessage (err) {
  if (!err) return ''
  if (typeof err === 'string') return err
  return [err.message, err.stderr, err.code].filter(Boolean).join('\n')
}

// log an error, leaving off the stack trace for the errors this module raises itself, whose message already says everything useful
function logError (err) {
  logger.error(err instanceof GitError || err instanceof LocalStateError ? err.message : err)
}

// run an async worker over items with bounded concurrency, preserving input order in the returned array
async function mapWithConcurrency (items, limit, worker) {
  const results = new Array(items.length)
  let nextIndex = 0
  const count = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: count }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index], index)
    }
  }))
  return results
}

// sanity check that git actually works
function assertGitWorks () {
  return new Promise((resolve, reject) => {
    const gitProcess = spawn('git', [], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'] // hide all output from this sanity check command from the console
    })

    let error = ''

    gitProcess.on('error', (err) => {
      error += err.toString()
    })

    const timeout = setTimeout(() => {
      gitProcess.kill()
      logger.error('Process killed due to timeout.')
    }, 5000)

    gitProcess.on('close', (code) => {
      clearTimeout(timeout)
      if (code !== 1) { // git's help messages exit with code 1
        if (error) logger.error(error)
        reject(new Error(`git process failed with code ${code}`))
      } else resolve()
    })
  })
}

// parse a spec, rejecting the formats that this module used to accept but no longer does
function parseSpec (spec) {
  if (spec.includes(' -b ')) throw new Error(`"${spec}" uses the "<url> -b <version>" syntax that was removed in fallback-dependencies 2.0.0. Use an npm package spec instead, e.g. "git+https://example.com/some/repo.git#<version>".`)
  const parsed = npa(spec)
  if (parsed.type === 'directory' || parsed.type === 'file') throw new Error(`"${spec}" was read as a local path rather than a git repo. To clone a git repo from the local filesystem, use a git+file:// url, e.g. "git+file:///absolute/path/to/repo.git".`)
  if (parsed.type !== 'git' && !registryTypes.has(parsed.type)) throw new Error(`"${spec}" is not a spec that fallback-dependencies knows how to fetch.`)
  return parsed
}

// name of the branch the remote points HEAD at
function defaultBranch (dir, remote) {
  const name = remote || git(['remote'], dir).split('\n')[0].trim()
  return git(['rev-parse', '--abbrev-ref', `${name}/HEAD`], dir).replace(name + '/', '')
}

// the branch the spec expects the clone to be sitting on, or null when the spec pins a commit that has to be checked out detached
//
// answered from the clone's own remote-tracking refs so that a run with nothing to do costs no network; a branch created upstream since the last fetch reads as a tag here, which only leaves the clone detached on the right commit until something else changes
function expectedBranch (targetDir, remote, requestedRef, requestedRange) {
  if (requestedRange) return null // a semver range resolves to a tag
  if (!requestedRef) return defaultBranch(targetDir, remote) // no committish means the remote's default branch
  if (/^[0-9a-f]{40}$/i.test(requestedRef)) return null // a full commit id can never be a branch name
  return gitOrNull(['show-ref', '--verify', `refs/remotes/${remote}/${requestedRef}`], targetDir) === null ? null : requestedRef
}

async function expectedBranchAsync (targetDir, remote, requestedRef, requestedRange) {
  if (requestedRange) return null // a semver range resolves to a tag
  if (!requestedRef) {
    const ref = await gitOrNullAsync(['rev-parse', '--abbrev-ref', `${remote}/HEAD`], targetDir)
    return ref ? ref.replace(remote + '/', '') : null
  }
  if (/^[0-9a-f]{40}$/i.test(requestedRef)) return null // a full commit id can never be a branch name
  return (await gitOrNullAsync(['show-ref', '--verify', `refs/remotes/${remote}/${requestedRef}`], targetDir)) === null ? null : requestedRef
}

// read the local git state needed to decide whether targetDir is already up to date, running concurrently with network resolution
async function inspectLocalGit (targetDir) {
  if (!fs.existsSync(targetDir)) return { exists: false }
  if (!fs.existsSync(targetDir + '/.git/config')) return { exists: true, isGitRepo: false }
  const [remoteOut, revOut] = await Promise.all([
    gitOrNullAsync(['remote'], targetDir),
    gitOrNullAsync(['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], targetDir)
  ])
  const remote = remoteOut ? remoteOut.split('\n')[0].trim() : ''
  if (!remote) return { exists: true, isGitRepo: true, remote: null }
  const url = await gitOrNullAsync(['config', '--get', `remote.${remote}.url`], targetDir)
  let head = null
  let onBranch = null
  if (revOut) {
    const [sha, symref] = revOut.split('\n')
    head = sha || null
    onBranch = symref && symref.startsWith('refs/heads/') ? symref.slice('refs/heads/'.length) : null
  }
  return { exists: true, isGitRepo: true, remote, url, head, onBranch }
}

// a short commit id is not in ls-remote, so pacote would otherwise clone the entire repo into a temp dir just to expand it; skip that when the existing clone is already detached on that exact commit
async function matchesLocalShortSha (parsed, targetDir, local) {
  const ref = parsed.gitCommittish
  if (!ref || parsed.gitRange || !shortShaRe.test(ref)) return false
  if (!local.exists || !local.isGitRepo || !local.remote || !local.head || local.onBranch !== null) return false
  if (!parsed.fetchSpec || local.url !== parsed.fetchSpec) return false
  if (!local.head.toLowerCase().startsWith(ref.toLowerCase())) return false
  const [asBranch, asTag] = await Promise.all([
    gitOrNullAsync(['show-ref', '--verify', `refs/remotes/${local.remote}/${ref}`], targetDir),
    gitOrNullAsync(['show-ref', '--verify', `refs/tags/${ref}`], targetDir)
  ])
  return asBranch === null && asTag === null
}

// stop a re-clone that would destroy work which exists only in this clone
function assertSafeToReclone (targetDir, knownRemoteCommits, reason) {
  const work = localWork(targetDir, knownRemoteCommits)
  if (work.length > 0) throw new LocalStateError(`${targetDir} ${reason}, but re-cloning it would destroy its ${listOf(work)}. Reconcile or remove it by hand.`)
}

// bring an existing clone to the commit the spec resolves to, returning false when nothing needed doing or 'reclone' when the clone cannot get there
//
// throws rather than recloning when the clone holds work that starting over would destroy, because these directories are live working copies people commit in; a failed fetch is marked as the remote's fault so the next fallback can be tried, and any other failure is about the clone itself
function updateGitClone (targetDir, url, commit, requestedRef, requestedRange, knownRemote) {
  const remote = knownRemote || git(['remote'], targetDir).split('\n')[0].trim()
  const head = git(['rev-parse', 'HEAD'], targetDir)
  const onBranch = gitOrNull(['branch', '--show-current'], targetDir) || null // null when the clone is detached
  const wantBranch = expectedBranch(targetDir, remote, requestedRef, requestedRange)

  // being on the right commit is not enough: a clone left detached by an earlier tag or commit spec still has to be moved onto the branch once the spec asks for one
  if (head === commit && onBranch === wantBranch) {
    logger.log('Already up to date: ' + targetDir + ' from ' + url + ' is already up to date.')
    return false
  }

  // a branch with no upstream was made by hand in this working copy rather than by this module, so switching away from it would pull someone's work out from under them
  if (onBranch !== null && onBranch !== wantBranch && gitOrNull(['rev-parse', '--abbrev-ref', `${onBranch}@{upstream}`], targetDir) === null) {
    logger.log(`Leaving ${targetDir} alone because it is checked out on ${onBranch}, a local branch with no upstream. Check out ${wantBranch || requestedRef || commit} there yourself to update it.`)
    return false
  }

  // what this clone last saw the remote pointing at, read before fetching so that local commits can later be told apart from a remote that rewrote its history
  const lastSynced = wantBranch === null ? null : gitOrNull(['rev-parse', `${remote}/${wantBranch}`], targetDir)
  const knownRemoteCommits = remoteTrackingCommits(targetDir)

  try {
    git(['fetch', '--all', '--tags', '--force'], targetDir)
  } catch (e) {
    e.remote = true
    throw e
  }
  if (gitOrNull(['cat-file', '-e', `${commit}^{commit}`], targetDir) === null) { // the commit the spec resolves to cannot be obtained at all
    logger.log('Cannot reach ' + commit + ' from ' + url + '.')
    assertSafeToReclone(targetDir, knownRemoteCommits, `cannot reach ${commit} from ${url}`)
    return 'reclone'
  }

  const branch = expectedBranch(targetDir, remote, requestedRef, requestedRange) // recomputed now that the remote-tracking refs are current
  if (branch === null) { // a tag, commit id or semver range can only be checked out detached
    git(['checkout', '--detach', commit], targetDir)
    logger.log(`Successfully checked out ${requestedRef || commit}.`)
    return true
  }

  git(['checkout', branch], targetDir) // a branch stays checked out so the working tree remains usable
  const branchHead = git(['rev-parse', 'HEAD'], targetDir)
  if (branchHead === commit) {
    logger.log(`Successfully checked out ${branch}.`)
    return true
  }
  if (gitOrNull(['merge-base', '--is-ancestor', branchHead, commit], targetDir) !== null) { // the branch simply moved ahead, so fast forward onto what was just fetched
    git(['merge', '--ff-only', commit], targetDir)
    logger.log(`Successfully updated branch ${branch}.`)
    return true
  }
  if (gitOrNull(['merge-base', '--is-ancestor', commit, branchHead], targetDir) !== null) { // local commits sit on top of the remote, so there is nothing to pull
    logger.log('Leaving ' + targetDir + ' alone because it has local commits that are ahead of ' + branch + '.')
    return false
  }
  if (branchHead === lastSynced) { // the branch never moved, so the history it holds came from the remote; anything else that would be lost is checked before starting over
    logger.log(targetDir + ' no longer shares history with ' + branch + ' on ' + url + '.')
    assertSafeToReclone(targetDir, knownRemoteCommits, `no longer shares history with ${branch} on ${url}`)
    return 'reclone'
  }
  throw new LocalStateError(`${targetDir} has diverged from ${branch} on ${url}. Reconcile or remove it by hand; refusing to re-clone over local commits.`)
}

// fetch a git spec into targetDir, returning false if the existing clone was already up to date
function fetchGitDependency (spec, parsed, targetDir, parentDir, dependency) {
  const url = spec.url // git-usable url, whether or not the host is one npm has a shorthand for
  const commit = spec.commit // the specific commit the spec resolved to
  const requestedRef = parsed.gitCommittish // branch, tag or commit id as the user wrote it, if any
  const requestedRange = parsed.gitRange // semver range as the user wrote it, if any
  let reClone = false

  if (fs.existsSync(targetDir)) {
    if (!fs.existsSync(targetDir + '/.git/config')) {
      logger.error('Cannot update ' + targetDir + ' because it does not appear to be a git repo!')
      return 'skip' // move on to next dep
    }
    const remoteOut = gitOrNull(['remote'], targetDir)
    if (remoteOut === null || remoteOut === '') {
      logger.log('Removing ' + targetDir + ' because it has no git remote. It will be re-cloned.')
      fs.rmSync(path.resolve(targetDir), { recursive: true, force: true })
      reClone = true
    } else {
      const remote = remoteOut.split('\n')[0].trim()
      let updated
      try {
        // a different url is often just another mirror of the same repo, which fallback lists are full of, so repoint the remote and let the update decide whether the history actually matches rather than rebuilding on the url alone
        if (remoteUrl(targetDir, remote) !== url) {
          logger.log('Pointing ' + targetDir + ' at ' + url + ' because a different git url was supplied.')
          git(['remote', 'set-url', remote, url], targetDir)
        }
        updated = updateGitClone(targetDir, url, commit, requestedRef, requestedRange, remote)
      } catch (e) {
        if (e.remote || e instanceof LocalStateError) throw e
        throw new LocalStateError(`Could not update ${targetDir}: ${errorMessage(e)}`)
      }
      if (updated !== 'reclone') return updated
      logger.log('Removing ' + targetDir + '. It will be re-cloned.')
      fs.rmSync(path.resolve(targetDir), { recursive: true, force: true })
      reClone = true
    }
  }

  if (reClone || !fs.existsSync(targetDir)) {
    logger.log('Trying to clone ' + url + ' ' + dependency)
    // when no ref or range is specified we want the default branch directly; otherwise clone with --no-checkout and inspect the clone's local remote-tracking refs instead of paying for a second network ls-remote
    const defaultBranchOnly = !requestedRef && !requestedRange
    const args = ['clone']
    if (!defaultBranchOnly) args.push('--no-checkout') // avoid checking out a tree we are about to replace
    args.push('--', url, dependency) // -- so that nothing in the url can be read as an option
    const output = spawnSync('git', args, {
      shell: false,
      stdio: [0, 1, 2], // display output from git
      cwd: path.resolve(parentDir) // where we're cloning the repo to
    })
    if (output.status !== 0) throw new Error(`failed to clone ${url}`)
    if (!defaultBranchOnly) {
      const remote = git(['remote'], targetDir).split('\n')[0].trim()
      const branch = expectedBranch(targetDir, remote, requestedRef, requestedRange)
      if (branch !== null) {
        git(['checkout', '-B', branch, '--track', `${remote}/${branch}`], targetDir)
      } else {
        git(['checkout', '--detach', commit], targetDir)
        logger.log(`Successfully cloned ${url} and checked out ${requestedRef || commit}.`)
      }
    }
  }
  return true
}

function readInstalledPackageJson (targetDir) {
  try {
    return JSON.parse(fs.readFileSync(targetDir + '/package.json', 'utf8'))
  } catch {
    return null
  }
}

// whether what is extracted in targetDir is the package and version a manifest describes
function isInstalled (installed, manifest) {
  return Boolean(installed) && installed.name === manifest.name && installed.version === manifest.version
}

// extract a registry spec into targetDir using an already-resolved manifest
async function extractRegistryDependency (spec, manifest, targetDir) {
  if (fs.existsSync(targetDir)) {
    const installed = readInstalledPackageJson(targetDir)
    if (isInstalled(installed, manifest)) {
      logger.log('Already up to date: ' + targetDir + ' is already at version ' + manifest.version + '.')
      return false
    }
    // a registry fallback can be reached after a git fallback fails, and the directory may hold a clone someone works in
    if (fs.existsSync(targetDir + '/.git')) {
      const work = localWork(targetDir)
      if (work.length > 0) throw new LocalStateError(`Not replacing ${targetDir} with ${manifest.name}@${manifest.version} from the registry because it is a git clone with ${listOf(work)}. Reconcile or remove it by hand.`)
    }
    fs.rmSync(path.resolve(targetDir), { recursive: true, force: true })
  }
  logger.log('Extracting ' + manifest.name + '@' + manifest.version + ' to ' + targetDir)
  // extract exactly the tarball the manifest was resolved to, so a range or tag that moves in the meantime cannot swap in a different version than the one checked above
  await pacote.extract(spec.raw, targetDir, { ...npmOpts, resolved: manifest._resolved, integrity: manifest._integrity })
  return true
}

// resolve a git spec via pacote, caching host-level network unreachability across dependencies and skipping retry backoff when another fallback is waiting
//
// a cached dead host is only skipped while another fallback is waiting; a dependency's last fallback always gets a real attempt with retries, so a host written off by some other dependency cannot fail one that has nowhere else to go
async function resolveGitSpec (spec, parsed, hasMoreFallbacks, deadHosts) {
  const { origin, ssh: isSsh } = gitTransport(parsed)
  if (origin && hasMoreFallbacks && deadHosts.has(origin)) throw deadHosts.get(origin)
  const resolveOpts = (hasMoreFallbacks && npmOpts.fetchRetries === undefined)
    ? { ...npmOpts, retry: { retries: 0 } }
    : npmOpts
  const resolve = async () => {
    const resolvedString = await pacote.resolve(spec, resolveOpts)
    const resolved = npa(resolvedString)
    return { url: resolved.fetchSpec, commit: resolved.gitCommittish }
  }
  try {
    return isSsh ? await runSshLimited(resolve) : await resolve()
  } catch (e) {
    if (origin && hostUnreachableRe.test(errorMessage(e))) deadHosts.set(origin, e)
    throw e
  }
}

function splitSpecFlags (fallback) {
  if (fallback.slice(-11) === ' -skip-deps') {
    return { spec: fallback.slice(0, -11), skipDeps: true }
  }
  return { spec: fallback, skipDeps: false }
}

// phase 1: resolve specs and check whether targetDir is already up to date, without mutating disk so every dependency can be probed in parallel
async function probeDependency (entry, deadHosts) {
  const { dependency, fallbacks, targetDir } = entry
  const errors = []
  const logs = []
  let localPromise = null
  const getLocalGit = () => {
    // a local inspection failure is not a fault of the fallback being resolved, so report no usable remote and leave the authoritative checks to the update phase instead of failing this fallback
    if (!localPromise) localPromise = inspectLocalGit(targetDir).catch(() => ({ exists: fs.existsSync(targetDir), isGitRepo: true, remote: null }))
    return localPromise
  }

  for (const [i, fallback] of fallbacks.entries()) {
    const { spec, skipDeps } = splitSpecFlags(fallback)
    try {
      const parsed = parseSpec(spec)
      if (parsed.type === 'git') {
        let resolved
        let local
        if (parsed.gitCommittish && shortShaRe.test(parsed.gitCommittish) && !parsed.gitRange) {
          local = await getLocalGit()
          if (await matchesLocalShortSha(parsed, targetDir, local)) {
            resolved = { url: parsed.fetchSpec, commit: local.head }
          } else {
            resolved = await resolveGitSpec(spec, parsed, i < fallbacks.length - 1, deadHosts)
          }
        } else {
          // overlap the local git inspection with the remote ls-remote round-trip
          const [resolvedResult, localResult] = await Promise.all([
            resolveGitSpec(spec, parsed, i < fallbacks.length - 1, deadHosts),
            getLocalGit()
          ])
          resolved = resolvedResult
          local = localResult
        }

        if (local.exists && !local.isGitRepo) {
          return {
            status: 'skip',
            dependency,
            targetDir,
            logs,
            errorLog: 'Cannot update ' + targetDir + ' because it does not appear to be a git repo!'
          }
        }

        if (local.exists && local.remote && local.head === resolved.commit) {
          const wantBranch = await expectedBranchAsync(targetDir, local.remote, parsed.gitCommittish, parsed.gitRange)
          if (local.onBranch === wantBranch) {
            return {
              status: 'upToDate',
              isGit: true,
              dependency,
              targetDir,
              skipDeps,
              url: resolved.url,
              remote: local.remote,
              needsRepoint: local.url !== resolved.url,
              logs
            }
          }
        }

        return {
          status: 'needsUpdate',
          isGit: true,
          dependency,
          targetDir,
          fallbacks,
          fallbackIndex: i,
          spec,
          parsed,
          resolved,
          skipDeps,
          logs,
          errors
        }
      } else {
        // exact registry versions are immutable, so skip the manifest network request when that exact package and version are already extracted
        if (parsed.type === 'version' && fs.existsSync(targetDir) && !fs.existsSync(targetDir + '/.git')) {
          const installed = readInstalledPackageJson(targetDir)
          if (installed && installed.name === parsed.name && installed.version === parsed.fetchSpec) {
            return {
              status: 'upToDate',
              isGit: false,
              dependency,
              targetDir,
              skipDeps,
              message: 'Already up to date: ' + targetDir + ' is already at version ' + installed.version + '.',
              logs
            }
          }
        }

        const manifest = await pacote.manifest(spec, npmOpts)
        if (fs.existsSync(targetDir) && isInstalled(readInstalledPackageJson(targetDir), manifest)) {
          return {
            status: 'upToDate',
            isGit: false,
            dependency,
            targetDir,
            skipDeps,
            message: 'Already up to date: ' + targetDir + ' is already at version ' + manifest.version + '.',
            logs
          }
        }

        return {
          status: 'needsUpdate',
          isGit: false,
          dependency,
          targetDir,
          fallbacks,
          fallbackIndex: i,
          spec,
          parsed,
          manifest,
          skipDeps,
          logs,
          errors
        }
      }
    } catch (e) {
      errors.push(e)
      if (fallbacks.length > i + 1) logs.push('Trying fallback...')
    }
  }

  return { status: 'failed', dependency, targetDir, errors, logs }
}

// how to run npm without a shell where possible
//
// npm_execpath names the npm that started this install, which node can run directly; failing that, npm is found on PATH, except on Windows, where npm is a .cmd that only a shell can start, and the shell is handed one command line because passing an argument array alongside shell: true is deprecated
function npmCommand (args) {
  const npmCli = process.env.npm_execpath
  if (npmCli && /npm-cli\.c?js$/.test(npmCli)) return { command: process.execPath, args: [npmCli, ...args], shell: false }
  if (process.platform !== 'win32') return { command: 'npm', args, shell: false }
  return { command: ['npm', ...args].join(' '), args: [], shell: true }
}

// install a fetched dependency's own dependencies, and build it the way npm builds a git dependency, returning false if npm failed
//
// npm runs a git dependency's prepare script, installing its devDependencies first because that is where the build toolchain lives; npm ci and npm install both run prepare themselves, so the work here is deciding which command to run and whether devDependencies are needed
function installDependencies (list, targetDir, dependency, isGit) {
  const hasLockfile = fs.existsSync(targetDir + '/package-lock.json')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(targetDir + '/package.json', 'utf8'))
  } catch {
    manifest = {}
  }
  const skipPrepare = settingEnabled('FALLBACK_DEPENDENCIES_SKIP_PREPARE', list.config.skipPrepare)
  const build = isGit && !skipPrepare && Boolean(manifest.scripts && manifest.scripts.prepare)
  if (!hasLockfile && !build) return true // nothing to install and nothing to build

  const args = [hasLockfile ? 'ci' : 'install']
  if (list.listType === 'fallbackDependencies' && !build) args.push('--omit=dev') // devDependencies are kept when a build needs them
  const npmCiArgs = process.env.FALLBACK_DEPENDENCIES_NPM_CI_ARGS || list.config.npmCiArgs
  if (npmCiArgs) { // add specified args to npm ci
    if (Array.isArray(npmCiArgs)) args.push(...npmCiArgs)
    else args.push(...npmCiArgs.split(/\s+/).filter(Boolean))
  }
  logger.log('Running npm ' + args[0] + ' on ' + targetDir + (build ? ' and building it with its prepare script...' : '...'))
  const npm = npmCommand(args)
  const output = spawnSync(npm.command, npm.args, {
    env: { ...process.env, FALLBACK_DEPENDENCIES_INITIATED_COMMAND: 'true' },
    shell: npm.shell,
    stdio: [0, 1, 2], // display output from npm
    cwd: path.resolve(targetDir)
  })
  if (output.status !== 0) {
    if (output.error) logger.error(output.error.message)
    logger.error(`Fatal error: unable to install dependencies for: ${dependency}`)
    return false
  }
  return true
}

// a list's settings, with its repos merged from reposFile and every entry made an array of fallbacks, or null when the list is not declared
//
// loaded once per list, so that removing stale directories can see the repos of the other list before that list is processed
const loadedLists = new Map()
function loadList (listType) {
  if (loadedLists.has(listType)) return loadedLists.get(listType)
  const config = pkg[listType]
  let list = null
  if (config && (config.repos || config.reposFile)) { // do nothing if these entries in package.json aren't there
    let reposFile = {}
    if (config.reposFile) {
      try {
        reposFile = require(path.resolve(pkgPath, config.reposFile))
      } catch (e) {
        logger.error(`Could not load ${listType}.reposFile.`)
        logger.error(e)
      }
    }
    const repos = {}
    for (const [key, value] of Object.entries({ ...config.repos, ...reposFile })) {
      repos[key] = Array.isArray(value) ? [...value] : [value] // coerce to an array of one member if given a string
    }
    const preferredWildcard = process.env.FALLBACK_DEPENDENCIES_PREFERRED_WILDCARD || config.preferredWildcard
    if (preferredWildcard) {
      for (const specs of Object.values(repos)) {
        const index = specs.findIndex(spec => spec.includes(preferredWildcard))
        if (index > 0) specs.unshift(...specs.splice(index, 1))
      }
    }
    list = { listType, config, repos, dir: config.dir || 'fallback_dependencies' }
  }
  loadedLists.set(listType, list)
  return list
}

// remove directories that no list depositing into this list's directory declares, keeping any that hold work which exists nowhere else
function removeStaleDirectories (list) {
  const declared = new Set()
  for (const listType of LIST_TYPES) {
    const other = loadList(listType)
    if (!other || path.resolve(other.dir) !== path.resolve(list.dir)) continue // both lists share fallback_dependencies by default, so neither may treat the other's repos as stale
    for (const key of Object.keys(other.repos)) declared.add(key.split(':')[0])
  }
  const directories = fs.readdirSync(list.dir, { withFileTypes: true }).filter(dirent => dirent.isDirectory()).map(dirent => dirent.name)
  let removed = 0
  for (const name of directories) {
    if (declared.has(name)) continue
    const dir = list.dir + '/' + name
    if (fs.existsSync(dir + '/.git')) {
      const work = localWork(dir)
      if (work.length > 0) {
        logger.error(`Not removing stale directory ${dir} because it has ${listOf(work)}. Remove it by hand once that work is safe.`)
        continue
      }
    }
    fs.rmSync(path.resolve(dir), { recursive: true, force: true })
    removed++
  }
  if (removed > 0) logger.log('Removed stale directories from ' + list.dir)
}

async function processList (listType) {
  const list = loadList(listType)
  if (!list) return
  try {
    fs.mkdirSync(list.dir, { recursive: true }) // make the directory to deposit deps to
  } catch (e) {
    logger.error(e)
    process.exit(1)
  }
  const rerunNpmCi = settingEnabled('FALLBACK_DEPENDENCIES_RERUN_NPM_CI', list.config.rerunNpmCi)
  const entries = []
  for (const [fullDep, fallbacks] of Object.entries(list.repos)) {
    let dependency = fullDep
    const depFlags = fullDep.split(':')
    if (depFlags.length > 1) {
      dependency = depFlags[0]
      if (listType === 'fallbackDependencies' || depFlags[1] === 'directOnly') {
        if (process.env.FALLBACK_DEPENDENCIES_INITIATED_COMMAND) {
          logger.log('Skipping ' + dependency + ' because it is not a direct dependency.')
          continue
        }
      }
    }
    entries.push({
      dependency,
      fallbacks,
      targetDir: list.dir + '/' + dependency
    })
  }

  // phase 1: probe all dependencies concurrently to resolve specs and detect already up-to-date targets
  const deadHosts = new Map()
  const probeResults = await mapWithConcurrency(entries, DEFAULT_CONCURRENCY, entry => probeDependency(entry, deadHosts))

  // phase 2: apply updates, clones, and npm installs in declared order so output stays readable and deterministic
  const failedToClone = []
  const failedToInstall = []
  const install = (targetDir, dependency, isGit) => {
    if (!installDependencies(list, targetDir, dependency, isGit)) failedToInstall.push(dependency)
  }
  const reportFailure = (dependency, errors) => {
    logger.error('Unable to resolve dependency ' + dependency + ' — all fallbacks failed to clone!\n')
    for (const err of errors) logError(err)
    failedToClone.push(dependency)
  }
  for (const result of probeResults) {
    for (const line of result.logs) logger.log(line)

    if (result.status === 'skip') {
      logger.error(result.errorLog)
      continue
    }

    if (result.status === 'upToDate') {
      if (result.needsRepoint) {
        logger.log('Pointing ' + result.targetDir + ' at ' + result.url + ' because a different git url was supplied.')
        git(['remote', 'set-url', result.remote, result.url], result.targetDir)
      }
      logger.log(result.message || ('Already up to date: ' + result.targetDir + ' from ' + result.url + ' is already up to date.'))
      if (rerunNpmCi && !result.skipDeps) install(result.targetDir, result.dependency, result.isGit)
      continue
    }

    if (result.status === 'failed') {
      reportFailure(result.dependency, result.errors)
      continue
    }

    // status === 'needsUpdate': apply the already-resolved fallback, and if it fails continue through any remaining fallbacks
    const { dependency, targetDir, fallbacks, errors } = result
    for (let i = result.fallbackIndex; i < fallbacks.length; i++) {
      const preResolved = i === result.fallbackIndex
      const { spec, skipDeps } = preResolved ? result : splitSpecFlags(fallbacks[i])
      try {
        const parsed = preResolved ? result.parsed : parseSpec(spec)
        let updated
        if (parsed.type === 'git') {
          const resolved = preResolved
            ? result.resolved
            : await resolveGitSpec(spec, parsed, i < fallbacks.length - 1, deadHosts)
          updated = fetchGitDependency({ raw: spec, ...resolved }, parsed, targetDir, list.dir, dependency)
          if (updated === 'skip') break // move on to next dep
        } else {
          const manifest = preResolved ? result.manifest : await pacote.manifest(spec, npmOpts)
          updated = await extractRegistryDependency({ raw: spec }, manifest, targetDir)
        }
        if (!updated && !rerunNpmCi) break // stop checking fallbacks
        if (!skipDeps) install(targetDir, dependency, parsed.type === 'git')
        break // if it successfully fetches, skip trying the fallback
      } catch (e) {
        errors.push(e)
        // a problem with what is already on disk would be the same whichever fallback came next
        if (e instanceof LocalStateError || fallbacks.length === i + 1) {
          reportFailure(dependency, errors)
          break
        }
        logger.log('Trying fallback...')
      }
    }
  }

  if (settingEnabled('FALLBACK_DEPENDENCIES_REMOVE_STALE_DIRECTORIES', list.config.removeStaleDirectories)) removeStaleDirectories(list)

  // fail the install if any dependency could not be fetched or installed, after every other dependency has had its turn
  if (failedToClone.length > 0 || failedToInstall.length > 0) {
    const total = Object.keys(list.repos).length
    logger.log('')
    if (failedToClone.length > 0) {
      logger.error(`${failedToClone.length} out of ${total} dependencies failed to clone, including:`)
      for (const dependency of failedToClone) logger.error('  ' + dependency)
    }
    if (failedToInstall.length > 0) {
      logger.error(`${failedToInstall.length} out of ${total} dependencies failed to install their own dependencies, including:`)
      for (const dependency of failedToInstall) logger.error('  ' + dependency)
    }
    process.exit(1)
  }
}

async function executeFallbackList (listTypes) {
  await assertGitWorks()
  process.chdir(pkgPath) // every relative path in the config means a path inside the app, wherever npm happened to start this script
  for (const listType of listTypes) await processList(listType)
}

executeFallbackList(LIST_TYPES).catch(e => {
  logError(e)
  process.exit(1)
})
