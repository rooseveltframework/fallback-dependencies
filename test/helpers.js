// fixture builders shared by the tests
//
// every test gets its own temp directory holding bare git repos to fetch from and an app to fetch them into

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')
const { stripVTControlCharacters } = require('node:util')

const isWindows = os.platform() === 'win32'

// run a git command, throwing a useful message if it fails
function git (args, cwd) {
  const result = spawnSync('git', args, { cwd, shell: false, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}:\n${result.stderr}`)
  return result.stdout.trim()
}

// create a temp directory that is removed when the test ends, whether it passed or not
function sandboxed (t) {
  const sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fallback-deps-')) // realpath because macOS hands out a symlinked temp directory, which would break url comparisons
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }))
  return sandbox
}

// write files into a directory. files maps each path to a string or to an object that gets serialized as JSON
function writeFiles (dir, files) {
  for (const [file, contents] of Object.entries(files)) {
    const destination = path.join(dir, file)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2))
  }
}

// build a bare git repo to serve as a remote
//
// commits is a list of { files, name, tag, branch } applied in order. name is the key its commit id is returned under
function createRepo (sandbox, name, commits) {
  const work = path.join(sandbox, 'work', name)
  const bare = path.join(sandbox, 'remotes', `${name}.git`)
  fs.mkdirSync(work, { recursive: true })
  git(['init', '-q', '-b', 'main', '.'], work)
  git(['config', 'user.email', 'test@example.com'], work)
  git(['config', 'user.name', 'fallback-dependencies tests'], work)
  git(['config', 'commit.gpgsign', 'false'], work)
  git(['config', 'tag.gpgsign', 'false'], work)

  const tags = {}
  const commitIds = {}
  for (const [index, commit] of commits.entries()) {
    if (commit.branch) git(['checkout', '-q', '-b', commit.branch], work)
    writeFiles(work, commit.files)
    git(['add', '-A'], work)
    git(['commit', '-q', '-m', `commit ${index}`], work)
    const id = git(['rev-parse', 'HEAD'], work)
    if (commit.name) commitIds[commit.name] = id
    if (commit.tag) {
      git(['tag', commit.tag], work)
      tags[commit.tag] = id
    }
  }
  git(['checkout', '-q', 'main'], work)

  fs.mkdirSync(path.dirname(bare), { recursive: true })
  git(['clone', '-q', '--bare', work, bare], sandbox)
  return { work, bare, url: gitUrl(bare), tags, commitIds }
}

// the git+file:// url that names a local repo in an npm package spec
function gitUrl (repoPath) {
  return 'git+' + pathToFileURL(repoPath).href
}

// add a commit to main and publish it to the remote
function addCommit (repo, files, { tag } = {}) {
  writeFiles(repo.work, files)
  git(['add', '-A'], repo.work)
  git(['commit', '-q', '-m', 'another commit'], repo.work)
  if (tag) git(['tag', tag], repo.work)
  git(['push', '-q', '--tags', repo.bare, 'main'], repo.work)
  return git(['rev-parse', 'HEAD'], repo.work)
}

// start a new branch on the remote
function createBranch (repo, branch, files) {
  git(['checkout', '-q', '-b', branch], repo.work)
  publishBranch(repo, branch, files)
}

// replace a branch's history on the remote, so that whatever was cloned from it before is orphaned
function rewriteBranch (repo, branch, files) {
  git(['checkout', '-q', branch], repo.work)
  git(['reset', '-q', '--hard', 'main'], repo.work)
  publishBranch(repo, branch, files)
}

// commit files to the branch that is checked out, force push it and go back to main
function publishBranch (repo, branch, files) {
  writeFiles(repo.work, files)
  git(['add', '-A'], repo.work)
  git(['commit', '-q', '-m', `commit to ${branch}`], repo.work)
  git(['push', '-q', '--force', repo.bare, branch], repo.work)
  git(['checkout', '-q', 'main'], repo.work)
}

// create a second remote with the same history
function mirrorRepo (sandbox, repo, name) {
  const bare = path.join(sandbox, 'remotes', `${name}.git`)
  git(['clone', '-q', '--bare', repo.work, bare], sandbox)
  return { bare, url: gitUrl(bare) }
}

// commit something in a clone the way a developer working in it would, and return the commit id
function commitLocally (clone) {
  fs.writeFileSync(path.join(clone, 'FEATURE.txt'), 'unpushed local work')
  git(['add', '-A'], clone)
  git(['-c', 'user.email=dev@example.com', '-c', 'user.name=dev', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'local work'], clone)
  return git(['rev-parse', 'HEAD'], clone)
}

// build an app that declares fallback dependencies. extra is added to its package.json
function createApp (sandbox, config, { listType = 'fallbackDependencies', reposFile, name = 'app', extra } = {}) {
  const app = path.join(sandbox, name)
  writeFiles(app, {
    'package.json': {
      name,
      version: '1.0.0',
      scripts: { postinstall: 'node node_modules/fallback-dependencies/fallback-dependencies.js' },
      ...extra,
      [listType]: config
    }
  })
  if (reposFile) writeFiles(app, { [reposFile.name]: reposFile.contents })

  // install this module the way npm links a file: dependency. a junction needs no elevated privileges on Windows
  fs.mkdirSync(path.join(app, 'node_modules'))
  fs.symlinkSync(path.resolve(__dirname, '..'), path.join(app, 'node_modules', 'fallback-dependencies'), 'junction')
  return app
}

// replace the repos an app declares
function setRepos (app, repos) {
  const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'))
  pkg.fallbackDependencies.repos = repos
  writeFiles(app, { 'package.json': pkg })
}

// run the module the same way the postinstall script would
function run (app, env = {}, cwd = app) {
  const result = spawnSync(process.execPath, [path.join(app, 'node_modules', 'fallback-dependencies', 'fallback-dependencies.js')], {
    cwd,
    shell: false,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', ...env } // the tests match git's messages in English
  })
  return { status: result.status, output: stripVTControlCharacters(result.stdout + result.stderr) }
}

// create a stand-in for a command and return a PATH that finds it first. Windows cannot use one, because Node only spawns scripts there with a shell
function fakeCommand (sandbox, command, script) {
  const bin = path.join(sandbox, 'fakebin')
  writeFiles(bin, { [command]: script })
  fs.chmodSync(path.join(bin, command), 0o755)
  return bin + path.delimiter + process.env.PATH
}

// read the version in a fetched dependency's package.json
function installedVersion (dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
}

// the branch a clone is on, or null when its HEAD is detached
function currentBranch (dir) {
  return git(['branch', '--show-current'], dir) || null
}

module.exports = {
  addCommit,
  commitLocally,
  createApp,
  createBranch,
  createRepo,
  currentBranch,
  fakeCommand,
  git,
  gitUrl,
  installedVersion,
  isWindows,
  mirrorRepo,
  rewriteBranch,
  run,
  sandboxed,
  setRepos
}
