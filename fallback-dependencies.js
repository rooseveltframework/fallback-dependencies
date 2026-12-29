const { execFile, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { promisify } = require('node:util')
const Logger = require('roosevelt-logger')
const npa = require('npm-package-arg')
const pacote = require('pacote')

const logger = new Logger()
const LIST_TYPES = ['fallbackDevDependencies', 'fallbackDependencies']
const NESTED_VARIABLE = 'FALLBACK_DEPENDENCIES_INITIATED_COMMAND' // set while a dependency's own dependencies are being installed

// the settings that an environment variable can override
const SETTING_VARIABLES = {
  npmCiArgs: 'FALLBACK_DEPENDENCIES_NPM_CI_ARGS',
  preferredWildcard: 'FALLBACK_DEPENDENCIES_PREFERRED_WILDCARD',
  removeStaleDirectories: 'FALLBACK_DEPENDENCIES_REMOVE_STALE_DIRECTORIES',
  rerunNpmCi: 'FALLBACK_DEPENDENCIES_RERUN_NPM_CI',
  skipPrepare: 'FALLBACK_DEPENDENCIES_SKIP_PREPARE'
}

// what git and ssh say when a host cannot be reached. timeouts are not included because they are often temporary
const UNREACHABLE = /Could not resolve host|Could(?: not|n't) connect to server|Name or service not known|nodename nor servname provided|No address associated with hostname|Connection refused|Network is unreachable|No route to host/i
const deadHosts = new Map() // hosts found to be unreachable during this run and the error each one gave

const limitResolving = limiter(24)
const limitSsh = limiter(6) // OpenSSH servers start dropping connections at 10 by default

// an error whose message is all the user needs, so it is logged without a stack trace
class FallbackError extends Error {
  constructor (message) {
    super(hideCredentials(message))
  }
}

// a problem with what is already on disk, which no other fallback can fix
class LocalStateError extends FallbackError {}

// remove the credentials from any http url in a message
function hideCredentials (text) {
  return text.replace(/(https?:\/\/)[^/\s]*@/g, '$1')
}

// log an error, with its stack trace only if it is unexpected
function logError (e) {
  logger.error(e instanceof FallbackError || e.code ? e.message : e)
}

// run at most limit tasks at a time, in the order they were queued
function limiter (limit) {
  const queue = []
  let active = 0
  return async task => {
    if (active < limit) active++
    else await new Promise(resolve => queue.push(resolve)) // a finishing task hands over its slot, so active stays the same
    try {
      return await task()
    } finally {
      if (queue.length > 0) queue.shift()()
      else active--
    }
  }
}

// run a git command in a clone and return its trimmed output
async function git (args, dir) {
  try {
    const { stdout } = await promisify(execFile)('git', args, {
      cwd: dir,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)) }, // keeps git out of the app's own repo if the clone is broken
      maxBuffer: Infinity
    })
    return stdout.trim()
  } catch (e) {
    throw new LocalStateError(`git ${args.join(' ')} failed in ${dir}: ${e.stderr?.trim() || e.message}`)
  }
}

// the same, but null when the command fails
function gitOrNull (args, dir) {
  return git(args, dir).catch(() => null)
}

// the branch a spec names, or its remote's default branch if it names no version. empty for a tag, commit id or semver range
async function wantedBranch (dir, remote, { gitCommittish, gitRange }) {
  const prefix = `refs/remotes/${remote}/`
  const ref = !gitRange && await gitOrNull(['rev-parse', '--symbolic-full-name', prefix + (gitCommittish || 'HEAD')], dir)
  return ref ? ref.slice(prefix.length) : ''
}

// describe what would be lost if a clone was deleted, or an empty string if it can all be fetched again. untracked files are not counted
async function localWork (dir) {
  const work = []
  if (await git(['status', '--porcelain', '--untracked-files=no'], dir)) work.push('uncommitted changes')
  if (await git(['stash', 'list'], dir)) work.push('stashed changes')
  if (await git(['rev-list', '-n', '1', '--exclude=refs/stash', '--exclude=refs/tags/*', '--all', '--not', '--remotes'], dir)) work.push('commits that are not on any remote')
  return new Intl.ListFormat('en-US').format(work)
}

// a folder's parsed package.json, or an empty object if it cannot be read
function readPackageJson (dir) {
  try {
    return JSON.parse(fs.readFileSync(`${dir}/package.json`, 'utf8')) ?? {}
  } catch {
    return {}
  }
}

function remove (dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

// a setting from its environment variable if that is set, otherwise from package.json
function setting (config, name) {
  const value = process.env[SETTING_VARIABLES[name]]?.trim()
  return value ? !/^(?:false|0|no|off)$/i.test(value) && value : config[name]
}

// levenshtein distance between two strings, ignoring case
function editDistance (a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      const substitution = a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + substitution)
    }
    row = next
  }
  return row[b.length]
}

// warn about names that look like a misspelling of a known one
function warnAboutTypos (names, known, location) {
  for (const name of names) {
    if (known.includes(name)) continue
    const closest = known.toSorted((a, b) => editDistance(name, a) - editDistance(name, b))[0]
    if (editDistance(name, closest) <= Math.max(2, closest.length / 4)) logger.warn(`Unrecognized "${name}" in ${location}. Did you mean "${closest}"?`)
  }
}

// resolve the first fallback that can be reached, starting at index, and compare it to what is installed
//
// nothing on disk is changed. failures are added to the dependency's errors
async function resolveFallback ({ dir, fallbacks, errors }, index = 0) {
  for (; index < fallbacks.length; index++) {
    try {
      if (typeof fallbacks[index] !== 'string') throw new FallbackError(`${JSON.stringify(fallbacks[index])} is not a package spec.`)
      const spec = fallbacks[index].replace(/ -skip-deps$/, '')
      const skipDeps = spec !== fallbacks[index]
      if (spec.includes(' -b ')) throw new FallbackError(`"${spec}" uses the "<url> -b <version>" syntax that was removed in fallback-dependencies 2.0.0. Use an npm package spec instead, e.g. "git+https://example.com/some/repo.git#<version>".`)
      const parsed = npa(spec)
      if (parsed.type === 'file' || parsed.type === 'directory') throw new FallbackError(`"${spec}" was read as a local path rather than a git repo. To clone a git repo from the local filesystem, use a git+file:// url, e.g. "git+file:///absolute/path/to/repo.git".`)

      if (parsed.type !== 'git') {
        const installed = readPackageJson(dir)
        const isInstalled = parsed.type === 'version' && installed.name === parsed.name && installed.version === parsed.fetchSpec // an exact version never changes, so it needs no request
        return { index, spec, skipDeps, manifest: isInstalled ? installed : await pacote.manifest(spec, npmConfig) }
      }

      const { fetchSpec, gitCommittish, hosted } = parsed
      const isClone = fs.existsSync(`${dir}/.git/config`)
      const [head, onBranch, remotes] = await Promise.all([
        ['rev-parse', 'HEAD'],
        ['branch', '--show-current'],
        ['config', '--get-regexp', '^remote\\..*\\.url$']
      ].map(args => isClone ? gitOrNull(args, dir) : ''))

      // the name of the remote that points at a url
      const remoteOn = url => remotes?.split('\n').find(line => line.endsWith(`.url ${url}`))?.slice('remote.'.length, -`.url ${url}`.length)

      // resolve a git spec to the url and commit to fetch
      const isLast = index === fallbacks.length - 1
      const options = isLast || npmConfig.fetchRetries !== undefined ? npmConfig : { ...npmConfig, retry: { retries: 0 } } // move on to the next fallback instead of retrying
      const resolve = target => {
        const host = target.fetchSpec.match(/^(?:\w+:\/\/)?(?:[^@/]*@)?[^/:]+(?::\d+)?/)?.[0]
        const isSsh = target.fetchSpec.startsWith('ssh://') || !target.fetchSpec.includes('://')
        const attempt = async () => {
          try {
            if (!isLast && deadHosts.has(host)) throw deadHosts.get(host)
            const found = npa(await pacote.resolve(target, options))
            return { url: found.fetchSpec, commit: found.gitCommittish }
          } catch (e) {
            if (UNREACHABLE.test(e.stderr)) deadHosts.set(host, e)
            throw e.code ? new FallbackError(`Could not resolve ${target.raw}: ${e.stderr || e.message}`) : e
          }
        }
        return isSsh ? limitSsh(attempt) : attempt()
      }

      let resolved
      if (/^[0-9a-f]{4,39}$/i.test(gitCommittish) && !onBranch && head?.startsWith(gitCommittish.toLowerCase()) && remoteOn(fetchSpec) && await gitOrNull(['show-ref', gitCommittish], dir) === null) {
        resolved = { url: fetchSpec, commit: head } // already on this short commit id, which pacote would clone the whole repo to look up
      } else if (fetchSpec) {
        resolved = await resolve(parsed)
      } else {
        // a shorthand such as github:org/repo uses https if it works and ssh if not. hiding the host from pacote makes it resolve over exactly the url it is given
        const [https, ssh] = ['https', 'sshurl'].map(transport => Object.assign(npa(hosted[transport]({ noCommittish: false, noGitPlus: false })), { hosted: null }))
        resolved = await resolve(https).catch(e => {
          errors.push(e)
          return resolve(ssh)
        })
        if (remoteOn(ssh.fetchSpec)) resolved.url = ssh.fetchSpec // a clone made over ssh stays on ssh
      }

      const { url, commit } = resolved
      const remote = remoteOn(url) ?? 'origin'
      const repoint = !remoteOn(url) && (remotes?.includes('remote.origin.url ') ? 'set-url' : 'add') // the git remote subcommand that points origin at the url, if no remote does yet
      const branch = isClone && await wantedBranch(dir, remote, parsed)
      const upToDate = isClone && head === commit && onBranch === branch
      return { index, skipDeps, parsed, url, commit, isClone, onBranch, remote, repoint, branch, upToDate }
    } catch (e) {
      errors.push(e)
    }
  }
}

// a git hook running this script exports its own repo, which git would then use instead of the clone it is run in
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete process.env[name]

// run from the app, which is the folder whose node_modules this script is in
process.chdir(process.argv[1].split(/(?<=[\\/])node_modules[\\/]/)[0])
const pkg = require(path.resolve('package.json'))

// npm's configuration as pacote options, so registry packages are fetched the way npm would fetch them
//
// npm exports most of its settings to scripts but not auth tokens, so the .npmrc files are read as well
const exported = {}
for (const [name, value] of Object.entries(process.env)) {
  const key = name.match(/^npm_config_(.+)/i)?.[1]
  if (key && value) exported[key.startsWith('//') ? key : key.replace(/(?!^)_/g, '-').toLowerCase()] = value
}
const expand = text => text.replace(/\$\{([^${}?]+)(\??)\}/g, (reference, name, optional) => process.env[name] ?? (optional ? '' : reference))
const npmrc = {}
for (const file of [exported.globalconfig, exported.userconfig ?? path.join(os.homedir(), '.npmrc'), '.npmrc']) {
  let lines = []
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n')
  } catch {} // none of these files has to exist
  for (const line of lines) {
    const [, key, value] = line.match(/^\s*([^\s;#[=][^=]*?)\s*=\s*(.*?)\s*$/) ?? []
    // an unquoted value ends where a comment starts, unless the ; or # is escaped
    if (key) npmrc[expand(key)] = expand(value.match(/^(["'])(.*)\1$/)?.[2] ?? value.replace(/(?<!\\)\s*[;#].*$/, '').replace(/\\([\\;#])/g, '$1'))
  }
}
const optionNames = { 'fetch-retries': 'fetchRetries', 'https-proxy': 'httpsProxy', maxsockets: 'maxSockets', noproxy: 'noProxy', 'strict-ssl': 'strictSSL' }
const literals = { true: true, false: false, null: null }
const npmConfig = {}
for (const [key, value] of Object.entries({ ...npmrc, ...exported })) npmConfig[optionNames[key] ?? key] = Object.hasOwn(literals, value) ? literals[value] : value
const inHome = file => file.replace(/^~(?=[\\/])/, () => os.homedir())
if (npmConfig.before) npmConfig.before = new Date(npmConfig.before)
if (npmConfig.cache) npmConfig.cache = path.join(inHome(npmConfig.cache), '_cacache') // where npm keeps packages inside its cache folder
if (npmConfig.cafile && fs.existsSync(inHome(npmConfig.cafile))) npmConfig.ca = fs.readFileSync(inHome(npmConfig.cafile), 'utf8')

warnAboutTypos(Object.keys(pkg), LIST_TYPES, 'package.json')
warnAboutTypos(Object.keys(process.env).filter(name => name.startsWith('FALLBACK_')), [...Object.values(SETTING_VARIABLES), NESTED_VARIABLE], 'the environment')

// load the lists that declare any repos
const lists = []
for (const listType of LIST_TYPES) {
  const config = pkg[listType] ?? {}
  warnAboutTypos(Object.keys(config), ['dir', 'repos', 'reposFile', ...Object.keys(SETTING_VARIABLES)], listType)
  if (!config.repos && !config.reposFile) continue
  let reposFile = {}
  let isComplete = true
  try {
    if (config.reposFile) reposFile = require(path.resolve(config.reposFile))
  } catch (e) {
    isComplete = false
    logger.error(`Could not load ${listType}.reposFile.`)
    logError(e)
  }

  const listDir = config.dir || 'fallback_dependencies'
  const preferredWildcard = setting(config, 'preferredWildcard')
  const dependencies = Object.entries({ ...config.repos, ...reposFile }).map(([key, value]) => {
    const [name, flag] = key.split(':')
    if (flag) warnAboutTypos([flag], ['directOnly'], `"${key}"`)
    const fallbacks = [value].flat()
    for (const fallback of fallbacks) warnAboutTypos(String(fallback).match(/(?<= )\S+$/) ?? [], ['-skip-deps'], `a spec for "${name}"`)
    const preferred = fallbacks.findIndex(fallback => preferredWildcard && String(fallback).includes(preferredWildcard))
    if (preferred > 0) fallbacks.unshift(...fallbacks.splice(preferred, 1))
    return { name, flag, dir: `${listDir}/${name}`, fallbacks, errors: [] }
  })
  lists.push({ listType, config, listDir, isComplete, dependencies })
}

;(async () => {
  if (lists.length === 0) return

  const check = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 5000 })
  if (!check.stdout?.startsWith('git version')) throw new FallbackError(`Could not run git: ${(check.error?.message || check.stderr || check.stdout || 'git --version printed nothing').trim()}`)

  // look up git repos without asking for a password, as pacote does by default, and with a timeout, because ssh can wait forever for a host that it cannot find
  npmConfig.env = { ...process.env }
  if (await gitOrNull(['config', '--global', 'core.askPass'], '.') === null) npmConfig.env.GIT_ASKPASS ??= 'echo'
  if (await gitOrNull(['config', '--global', 'core.sshCommand'], '.') === null) npmConfig.env.GIT_SSH_COMMAND ??= 'ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=30'

  for (const { listType, config, listDir, dependencies } of lists) {
    fs.mkdirSync(listDir, { recursive: true })
    const rerunNpmCi = setting(config, 'rerunNpmCi')
    const failedToClone = []
    const failedToInstall = []

    const wanted = dependencies.filter(({ name, flag }) => {
      const skip = process.env[NESTED_VARIABLE] && flag && (flag === 'directOnly' || listType === 'fallbackDependencies')
      if (skip) logger.log(`Skipping ${name} because it is not a direct dependency.`)
      return !skip
    })

    // resolve every dependency at once, then fetch and install them one at a time in the order they were declared
    const resolved = await Promise.all(wanted.map(dependency => limitResolving(() => resolveFallback(dependency))))
    for (const [i, dependency] of wanted.entries()) {
      const { name, dir, fallbacks, errors } = dependency
      let fallback = resolved[i]
      let outcome // changed, unchanged or skipped once a fallback has worked

      while (fallback && !outcome) {
        const { index, spec, manifest, parsed, url, commit, isClone, onBranch, remote, repoint, upToDate } = fallback
        let isNew = false // whether dir is being created from scratch
        if (index > 0) logger.log(`Trying fallback ${index + 1} of ${fallbacks.length} for ${name}...`)
        try {
          // registry packages
          if (manifest) {
            const installed = readPackageJson(dir)
            if (installed.name === manifest.name && installed.version === manifest.version) {
              logger.log(`Already up to date: ${dir} is already at version ${manifest.version}.`)
              outcome = 'unchanged'
              continue
            }
            const work = fs.existsSync(`${dir}/.git`) && await localWork(dir)
            if (work) throw new LocalStateError(`Not replacing ${dir} with ${manifest.name}@${manifest.version} from the registry because it is a git clone with ${work}. Reconcile or remove it by hand.`)
            logger.log(`Extracting ${manifest.name}@${manifest.version} to ${dir}`)
            remove(dir)
            isNew = true
            await pacote.extract(spec, dir, { ...npmConfig, resolved: manifest._resolved, integrity: manifest._integrity }) // exactly the tarball that was resolved
            outcome = 'changed'
            continue
          }

          if (!isClone && fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
            logger.error(`Cannot update ${dir} because it does not appear to be a git repo!`)
            outcome = 'skipped'
            continue
          }

          const source = hideCredentials(url)
          const version = parsed.gitCommittish || parsed.gitRange // empty if the spec only names a repo

          // existing clones
          if (isClone) {
            if (repoint) {
              await git(['remote', repoint, 'origin', url], dir)
              logger.log(`Pointing ${dir} at ${source} because ${repoint === 'add' ? 'it has no git remote named origin' : 'a different git url was supplied'}.`)
            }
            if (upToDate) {
              logger.log(`Already up to date: ${dir} from ${source} is already up to date.`)
              outcome = 'unchanged'
              continue
            }

            // a branch with no upstream or commits on no branch are someone's work in progress
            const expected = version || fallback.branch
            const isOwnWork = onBranch
              ? expected && onBranch !== expected && await gitOrNull(['rev-parse', '--abbrev-ref', `${onBranch}@{upstream}`], dir) === null
              : await git(['rev-list', '-n', '1', 'HEAD', '--not', '--branches', '--remotes', '--tags'], dir)
            if (isOwnWork) {
              logger.log(`Leaving ${dir} alone because it is checked out on ${onBranch ? `${onBranch}, a local branch with no upstream` : 'commits that are not on any branch'}. Check out ${parsed.gitCommittish || fallback.branch || commit} there yourself to update it.`)
              outcome = 'unchanged'
              continue
            }

            // look for local work before fetching moves the refs it is compared to
            const work = await localWork(dir)

            // fetch from the remote and return whether the clone has the commit
            const fetch = async () => {
              await git(['fetch', '--tags', '--force', remote], dir).catch(e => {
                throw new FallbackError(e.message) // the remote's fault, so worth trying the next fallback
              })
              return await gitOrNull(['cat-file', '-e', `${commit}^{commit}`], dir) !== null
            }
            if (!await fetch()) {
              await gitOrNull(['config', `remote.${remote}.fetch`, `+refs/heads/*:refs/remotes/${remote}/*`], dir) // a clone made with --single-branch does not fetch other branches
              if (!await fetch()) throw new FallbackError(`Cannot reach ${commit} from ${source}.`)
            }
            if (!version && await gitOrNull(['rev-parse', `${remote}/HEAD`], dir) !== commit) await gitOrNull(['remote', 'set-head', remote, '--auto'], dir) // the default branch may have changed

            const branch = await wantedBranch(dir, remote, parsed)
            if (!branch) {
              await git(['checkout', '--detach', commit], dir)
              logger.log(`Successfully checked out ${parsed.gitCommittish || commit}.`)
              outcome = 'changed'
              continue
            }

            await git(['-c', `checkout.defaultRemote=${remote}`, 'switch', branch], dir)
            if (await gitOrNull(['merge-base', '--is-ancestor', 'HEAD', commit], dir) !== null) {
              await git(['merge', '--ff-only', commit], dir)
              logger.log(`Successfully updated branch ${branch}.`)
              outcome = 'changed'
              continue
            }
            if (await gitOrNull(['merge-base', '--is-ancestor', commit, 'HEAD'], dir) !== null) {
              logger.log(`Leaving ${dir} alone because it has local commits that are ahead of ${branch}.`)
              outcome = 'unchanged'
              continue
            }
            if (work) throw new LocalStateError(`${dir} has diverged from ${branch} on ${source}, but re-cloning it would destroy its ${work}. Reconcile or remove it by hand.`)
            logger.log(`${dir} no longer shares history with ${branch} on ${source}. It will be re-cloned.`)
            remove(dir)
          }

          // new clones. a version is checked out separately, so the default branch's files are left out of the clone if the spec names one
          logger.log(`Trying to clone ${source} ${name}`)
          isNew = true
          const args = ['clone', '--origin', 'origin', ...(version ? ['--no-checkout'] : []), '--', url, name]
          if (spawnSync('git', args, { cwd: listDir, stdio: 'inherit' }).status !== 0) throw new FallbackError(`failed to clone ${url}`)
          if (version) {
            const branch = await wantedBranch(dir, 'origin', parsed)
            await git(branch ? ['checkout', '-B', branch, '--track', `origin/${branch}`] : ['checkout', '--detach', commit], dir)
            logger.log(`Successfully cloned ${source} and checked out ${parsed.gitCommittish || commit}.`)
          }
          outcome = 'changed'
        } catch (e) {
          errors.push(e)
          if (isNew) remove(dir)
          fallback = e instanceof LocalStateError && !isNew ? undefined : await resolveFallback(dependency, index + 1)
        }
      }

      if (!outcome) {
        logger.error(`Unable to resolve dependency ${name} — all fallbacks failed to clone!\n`)
        for (const e of errors) logError(e)
        failedToClone.push(name)
        continue
      }

      // install the dependency's own dependencies, which also runs its prepare script. npm only does the latter for git dependencies
      const unfinished = `${dir}/.git/fallback-dependencies-unfinished` // exists until an install succeeds, so that a failed one is retried
      if (outcome === 'skipped' || fallback.skipDeps || (outcome === 'unchanged' && !rerunNpmCi && !fs.existsSync(unfinished))) continue
      const hasLockfile = fs.existsSync(`${dir}/package-lock.json`)
      const build = !fallback.manifest && !setting(config, 'skipPrepare') && readPackageJson(dir).scripts?.prepare
      if (!hasLockfile && !build) continue

      const args = [hasLockfile ? 'ci' : 'install']
      if (listType === 'fallbackDependencies' && !build) args.push('--omit=dev') // a build needs its devDependencies
      const npmCiArgs = setting(config, 'npmCiArgs') || []
      args.push(...(Array.isArray(npmCiArgs) ? npmCiArgs : npmCiArgs.split(/\s+/).filter(Boolean)))
      logger.log(`Running npm ${args[0]} on ${dir}${build ? ' and building it with its prepare script' : ''}...`)
      if (!fallback.manifest) fs.writeFileSync(unfinished, '')

      // use the npm that started this install, or the one on the PATH, which on Windows is a script that needs a shell
      const npmCli = process.env.npm_execpath
      const command = /npm-cli\.c?js$/.test(npmCli) ? [process.execPath, npmCli, ...args] : ['npm', ...args]
      const options = { cwd: dir, env: { ...process.env, [NESTED_VARIABLE]: 'true' }, stdio: 'inherit' }
      const { error, status } = command[0] === 'npm' && process.platform === 'win32'
        ? spawnSync(command.join(' '), { ...options, shell: true })
        : spawnSync(command[0], command.slice(1), options)
      if (status === 0) {
        remove(unfinished)
        continue
      }
      if (error) logger.error(error.message)
      logger.error(`Fatal error: unable to install dependencies for: ${name}`)
      failedToInstall.push(name)
    }

    // remove folders that no list using this folder declares, as long as all of those lists could be read
    const sharing = lists.filter(list => path.resolve(list.listDir) === path.resolve(listDir))
    if (setting(config, 'removeStaleDirectories') && sharing.every(list => list.isComplete)) {
      const declared = sharing.flatMap(list => list.dependencies.map(({ name }) => name))
      const foldersIn = parent => fs.readdirSync(`${listDir}/${parent}`, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => parent + entry.name)
      const isClone = folder => fs.existsSync(`${listDir}/${folder}/.git`)
      // a scoped dependency such as @org/dep is a folder inside a folder
      const folders = foldersIn('').flatMap(folder => {
        const nested = declared.includes(folder) || isClone(folder) ? [] : foldersIn(`${folder}/`)
        return nested.some(name => declared.includes(name) || isClone(name)) ? nested : folder
      })
      let removed = false
      for (const folder of folders.filter(folder => !declared.includes(folder))) {
        try {
          const work = isClone(folder) && await localWork(`${listDir}/${folder}`)
          if (work) throw new LocalStateError(`it has ${work}. Remove it by hand once that work is safe.`)
          remove(`${listDir}/${folder}`)
          removed = true
        } catch (e) {
          logger.error(`Not removing stale directory ${listDir}/${folder} because ${e.message}`)
        }
      }
      if (removed) logger.log(`Removed stale directories from ${listDir}`)
    }

    // fail the run once every dependency has had its turn
    if (failedToClone.length > 0 || failedToInstall.length > 0) {
      process.exitCode = 1
      logger.log('')
      for (const [failed, action] of [[failedToClone, 'clone'], [failedToInstall, 'install their own dependencies']]) {
        if (failed.length > 0) logger.error(`${failed.length} out of ${dependencies.length} dependencies failed to ${action}, including:`)
        for (const name of failed) logger.error(`  ${name}`)
      }
    }
  }
})().catch(e => {
  logError(e)
  process.exitCode = 1
})
