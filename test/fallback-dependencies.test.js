const test = require('node:test')
const assert = require('node:assert/strict')
const { X509Certificate } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { rootCertificates } = require('node:tls')
const { pathToFileURL } = require('node:url')
const {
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
} = require('./helpers')

const skipShim = isWindows ? 'needs a stand-in for a command' : false

// a repo with three versions: v1.0.0 tagged, v1.1.0 tagged, and an untagged v1.2.0 on main
function versionedRepo (sandbox, name = 'dep') {
  return createRepo(sandbox, name, [
    { files: { 'package.json': { name, version: '1.0.0' } }, tag: 'v1.0.0', name: 'v1' },
    { files: { 'package.json': { name, version: '1.1.0' } }, tag: 'v1.1.0', name: 'v11' },
    { files: { 'package.json': { name, version: '1.2.0' } }, name: 'v12' }
  ])
}

test('fetching git dependencies', async t => {
  await t.test('clones a dependency into the configured directory', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')), 'the dependency was not cloned')
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '1.2.0')
  })

  await t.test('defaults to a fallback_dependencies directory', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { repos: { dep: repo.url } })

    run(app)

    assert.ok(fs.existsSync(path.join(app, 'fallback_dependencies/dep')), 'the default directory was not used')
  })

  await t.test('accepts a single spec as a string rather than an array', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })

    assert.equal(run(app).status, 0)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')))
  })

  await t.test('stays on the branch when the spec names one', t => {
    const sandbox = sandboxed(t)
    const repo = createRepo(sandbox, 'dep', [
      { files: { 'package.json': { name: 'dep', version: '1.0.0' } } },
      { files: { 'package.json': { name: 'dep', version: '2.0.0' } }, branch: 'next' }
    ])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#next` } })

    run(app)

    const dep = path.join(app, 'lib/dep')
    assert.equal(currentBranch(dep), 'next', 'the clone should be left on the requested branch')
    assert.equal(installedVersion(dep), '2.0.0')
  })

  await t.test('stays on the default branch when the spec names no committish', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })

    run(app)

    assert.equal(currentBranch(path.join(app, 'lib/dep')), 'main')
  })

  await t.test('detaches at the commit a tag points to', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#v1.0.0` } })

    run(app)

    const dep = path.join(app, 'lib/dep')
    assert.equal(currentBranch(dep), null, 'a tag should be checked out detached')
    assert.equal(installedVersion(dep), '1.0.0')
    assert.equal(git(['rev-parse', 'HEAD'], dep), repo.tags['v1.0.0'])
  })

  await t.test('detaches at a specific commit id', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#${repo.commitIds.v11}` } })

    run(app)

    const dep = path.join(app, 'lib/dep')
    assert.equal(currentBranch(dep), null, 'a commit id should be checked out detached')
    assert.equal(git(['rev-parse', 'HEAD'], dep), repo.commitIds.v11)
    assert.equal(installedVersion(dep), '1.1.0')
  })

  await t.test('resolves a semver range against the repo tags', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#semver:^1.0.0` } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '1.1.0', 'the highest tagged version should be used')
  })
})

test('updating dependencies that are already present', async t => {
  await t.test('reports that an unchanged dependency is already up to date', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })

    run(app)
    const result = run(app)

    assert.match(result.output, /Already up to date/)
  })

  await t.test('pulls new commits and stays on the branch', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)

    addCommit(repo, { 'package.json': { name: 'dep', version: '1.3.0' } })
    const result = run(app)

    const dep = path.join(app, 'lib/dep')
    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(dep), '1.3.0', 'new commits should have been pulled')
    assert.equal(currentBranch(dep), 'main', 'pulling should not detach the clone')
  })

  await t.test('switches from a tag to a branch without recloning', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#v1.0.0` } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.writeFileSync(path.join(dep, 'marker.txt'), 'still the same clone')

    setRepos(app, { dep: repo.url })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(currentBranch(dep), 'main')
    assert.equal(installedVersion(dep), '1.2.0')
    assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone should have been reused, not recloned')
  })

  await t.test('detaches onto a tag without recloning', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.writeFileSync(path.join(dep, 'marker.txt'), 'still the same clone')

    setRepos(app, { dep: `${repo.url}#v1.0.0` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(currentBranch(dep), null, 'switching to a tag should detach')
    assert.equal(installedVersion(dep), '1.0.0')
    assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone should have been reused, not recloned')
  })

  await t.test('updates a clone when a tag on the remote has been moved to a different commit', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#v1.0.0` } })
    run(app)
    const dep = path.join(app, 'lib/dep')

    // move v1.0.0 on the remote and add a v1.3.0 tag
    git(['tag', '-f', 'v1.0.0', 'main'], repo.work)
    git(['push', '-q', '--force', '--tags', repo.bare], repo.work)
    addCommit(repo, { 'package.json': { name: 'dep', version: '1.3.0' } }, { tag: 'v1.3.0' })

    setRepos(app, { dep: `${repo.url}#v1.3.0` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(dep), '1.3.0')
  })

  for (const [label, spec] of [['no committish', ''], ['a branch', '#main'], ['a tag', '#v1.0.0'], ['a semver range', '#semver:^1.0.0']]) {
    await t.test(`leaves an up to date clone alone when the spec names ${label}`, t => {
      const sandbox = sandboxed(t)
      const repo = versionedRepo(sandbox)
      const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url + spec } })
      assert.equal(run(app).status, 0)
      const dep = path.join(app, 'lib/dep')
      const clonedAt = git(['rev-parse', 'HEAD'], dep)
      fs.writeFileSync(path.join(dep, 'marker.txt'), 'must survive a second run')

      const result = run(app)

      assert.equal(result.status, 0, result.output)
      assert.match(result.output, /Already up to date/)
      assert.doesNotMatch(result.output, /Trying to clone/, 'an unchanged clone must not be re-cloned')
      assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone was destroyed and re-cloned')
      assert.equal(git(['rev-parse', 'HEAD'], dep), clonedAt)
    })
  }

  await t.test('leaves an up to date clone alone on every subsequent run', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    fs.writeFileSync(path.join(app, 'lib/dep/marker.txt'), 'must survive every run')

    for (let i = 0; i < 3; i++) {
      const result = run(app)
      assert.doesNotMatch(result.output, /Trying to clone/, `run ${i + 2} re-cloned`)
    }

    assert.ok(fs.existsSync(path.join(app, 'lib/dep/marker.txt')))
  })

  await t.test('fast forwards a moved branch instead of recloning', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.writeFileSync(path.join(dep, 'marker.txt'), 'must survive an update')

    addCommit(repo, { 'package.json': { name: 'dep', version: '1.4.0' } })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.doesNotMatch(result.output, /Trying to clone/, 'a moved branch should fast forward, not reclone')
    assert.equal(installedVersion(dep), '1.4.0')
    assert.equal(currentBranch(dep), 'main')
    assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone should have been reused')
  })

  await t.test('restores the git remote of a clone that has lost it without touching local commits', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    git(['remote', 'remove', 'origin'], dep)
    const commit = commitLocally(dep)

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /has no git remote/)
    assert.equal(git(['remote', 'get-url', 'origin'], dep), pathToFileURL(repo.bare).href)
    assert.equal(git(['rev-parse', 'HEAD'], dep), commit, 'local work must never be destroyed')
  })

  await t.test('reports a commit id that exists nowhere rather than claiming success', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#main` } })
    run(app)

    setRepos(app, { dep: `${repo.url}#0000000000000000000000000000000000000001` })
    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /Cannot reach 0000000000000000000000000000000000000001/)
    assert.match(result.output, /failed to clone/)
  })

  await t.test('refuses to reclone over a clone that has diverged', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    commitLocally(dep)
    addCommit(repo, { 'package.json': { name: 'dep', version: '1.4.0' } }) // the remote moves too, so the two have diverged

    const result = run(app)

    assert.equal(result.status, 1, 'a diverged clone should be reported as a failure')
    assert.match(result.output, /has diverged/)
    assert.ok(fs.existsSync(path.join(dep, 'FEATURE.txt')), 'local work must never be destroyed')
  })

  await t.test('leaves a clone alone when it has local commits ahead of the remote', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    commitLocally(dep)

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /local commits that are ahead of main/)
    assert.ok(fs.existsSync(path.join(dep, 'FEATURE.txt')), 'local work must be preserved')
  })

  await t.test('checks out the branch when the committish is dropped from the spec', t => {
    const sandbox = sandboxed(t)
    const repo = createRepo(sandbox, 'dep', [{ files: { 'package.json': { name: 'dep', version: '1.0.0' } }, tag: 'v1.0.0' }])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#v1.0.0` } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    assert.equal(currentBranch(dep), null, 'a tag should start out detached')
    fs.writeFileSync(path.join(dep, 'marker.txt'), 'must survive')

    setRepos(app, { dep: repo.url }) // the tag pointed at the branch tip, so the commit does not change
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(currentBranch(dep), 'main', 'dropping the committish should move the clone onto the default branch')
    assert.doesNotMatch(result.output, /Trying to clone/, 'it should check out, not reclone')
    assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone should have been reused')
  })

  await t.test('is a no-op once the committish has been dropped and the branch checked out', t => {
    const sandbox = sandboxed(t)
    const repo = createRepo(sandbox, 'dep', [{ files: { 'package.json': { name: 'dep', version: '1.0.0' } }, tag: 'v1.0.0' }])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)

    const result = run(app)

    assert.match(result.output, /Already up to date/)
    assert.equal(currentBranch(path.join(app, 'lib/dep')), 'main')
  })

  await t.test('reuses the clone when the url changes to a mirror at the same commit', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const mirror = mirrorRepo(sandbox, repo, 'mirror')
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#main` } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.writeFileSync(path.join(dep, 'marker.txt'), 'must survive a url change')

    setRepos(app, { dep: `${mirror.url}#main` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.doesNotMatch(result.output, /Trying to clone/, 'a mirror at the same commit should not trigger a reclone')
    assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone should have been reused')
    assert.match(git(['remote', 'get-url', 'origin'], dep), /mirror\.git$/, 'the remote should have been repointed')
  })

  await t.test('fast forwards when the url changes to a mirror that is ahead', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#main` } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.writeFileSync(path.join(dep, 'marker.txt'), 'must survive a url change')

    addCommit(repo, { 'package.json': { name: 'dep', version: '1.5.0' } })
    const mirror = mirrorRepo(sandbox, repo, 'mirror') // mirrored after the new commit, so it is ahead of what was cloned
    setRepos(app, { dep: `${mirror.url}#main` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.doesNotMatch(result.output, /Trying to clone/, 'a mirror sharing history should fast forward, not reclone')
    assert.equal(installedVersion(dep), '1.5.0')
    assert.ok(fs.existsSync(path.join(dep, 'marker.txt')), 'the clone should have been reused')
  })

  await t.test('reclones when the url changes to a repo with unrelated history', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const unrelated = createRepo(sandbox, 'unrelated', [{ files: { 'package.json': { name: 'dep', version: '9.9.9' } } }])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#main` } })
    run(app)
    fs.writeFileSync(path.join(app, 'lib/dep/marker.txt'), 'should not survive')

    setRepos(app, { dep: `${unrelated.url}#main` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /no longer shares history/)
    assert.ok(!fs.existsSync(path.join(app, 'lib/dep/marker.txt')), 'an unrelated repo must replace the clone')
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '9.9.9')
  })

  await t.test('reclones when the resolved commit is no longer reachable upstream', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#side` } })
    createBranch(repo, 'side', { 'package.json': { name: 'dep', version: '5.0.0' } })
    run(app)
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '5.0.0')

    rewriteBranch(repo, 'side', { 'package.json': { name: 'dep', version: '6.0.0' } }) // force push rewrites the branch, orphaning what was cloned
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '6.0.0')
  })

  await t.test('reclones when a different url is supplied', t => {
    const sandbox = sandboxed(t)
    const first = versionedRepo(sandbox, 'first')
    const second = createRepo(sandbox, 'second', [{ files: { 'package.json': { name: 'dep', version: '9.0.0' } } }])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: first.url } })
    run(app)

    setRepos(app, { dep: second.url })
    const result = run(app)

    assert.match(result.output, /a different git url was supplied/)
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '9.0.0')
  })

  await t.test('refuses to reclone over uncommitted and stashed changes when the remote rewrote its history', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#side` } })
    createBranch(repo, 'side', { 'package.json': { name: 'dep', version: '5.0.0' } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.writeFileSync(path.join(dep, 'package.json'), 'an edit to stash')
    git(['-c', 'user.email=dev@example.com', '-c', 'user.name=dev', 'stash', '-q'], dep)
    fs.writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'dep', version: '5.0.0', edited: true }))

    rewriteBranch(repo, 'side', { 'package.json': { name: 'dep', version: '6.0.0' } })
    const result = run(app)

    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /would destroy its uncommitted changes and stashed changes/)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dep, 'package.json'), 'utf8')).edited, true, 'the uncommitted edit must survive')
  })

  await t.test('refuses to reclone over commits on another local branch', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#side` } })
    createBranch(repo, 'side', { 'package.json': { name: 'dep', version: '5.0.0' } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    git(['checkout', '-q', '-b', 'experiment'], dep)
    commitLocally(dep)
    git(['checkout', '-q', 'side'], dep)

    rewriteBranch(repo, 'side', { 'package.json': { name: 'dep', version: '6.0.0' } })
    const result = run(app)

    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /commits that are not on any remote/)
    assert.ok(git(['rev-parse', '--verify', 'experiment'], dep), 'the local branch must survive')
  })

  await t.test('repoints the remote when the new url is a prefix of the old one', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const longerBare = repo.bare + '-mirror' // dep.git-mirror, whose url contains dep.git's
    git(['clone', '-q', '--bare', repo.work, longerBare], sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${gitUrl(longerBare)}#main` } })
    run(app)
    const dep = path.join(app, 'lib/dep')

    setRepos(app, { dep: `${repo.url}#main` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(git(['remote', 'get-url', 'origin'], dep), /dep\.git$/, 'the remote should have been repointed')
  })

  await t.test('stops at a problem with the existing clone instead of trying the next fallback', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const mirror = mirrorRepo(sandbox, repo, 'mirror')
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#v1.0.0` } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    const originalUrl = git(['remote', 'get-url', 'origin'], dep)
    fs.writeFileSync(path.join(dep, 'package.json'), 'an edit that checking out main would overwrite') // blocks the checkout

    setRepos(app, { dep: [`${repo.url}#main`, `${mirror.url}#main`] })
    const result = run(app)

    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /switch main failed in lib\/dep: error: Your local changes/)
    assert.doesNotMatch(result.output, /Trying fallback/, 'another mirror cannot fix the clone itself')
    assert.equal(git(['remote', 'get-url', 'origin'], dep), originalUrl, 'the remote should not have been repointed at the next fallback')
    assert.equal(fs.readFileSync(path.join(dep, 'package.json'), 'utf8'), 'an edit that checking out main would overwrite')
  })

  await t.test('leaves a clone alone when it is on a local branch with no upstream', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    git(['checkout', '-q', '-b', 'experiment'], dep)

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /checked out on experiment, a local branch with no upstream/)
    assert.equal(currentBranch(dep), 'experiment', 'the clone should not have been moved off the branch')
  })

  await t.test('refuses to touch a target directory that is not a git repo', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    fs.mkdirSync(path.join(app, 'lib/dep'), { recursive: true })
    fs.writeFileSync(path.join(app, 'lib/dep/someones-work.txt'), 'do not delete me')

    const result = run(app)

    assert.match(result.output, /does not appear to be a git repo/)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/someones-work.txt')), 'a non-repo directory must be left alone')
  })

  await t.test('clones into a target directory that is empty', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    fs.mkdirSync(path.join(app, 'lib/dep'), { recursive: true })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '1.2.0')
  })

  await t.test('leaves remotes a developer added alone', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    git(['remote', 'add', 'alice', 'file:///nowhere/fork.git'], dep) // comes before origin and cannot be reached
    addCommit(repo, { 'package.json': { name: 'dep', version: '1.3.0' } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(dep), '1.3.0')
    assert.equal(git(['remote', 'get-url', 'alice'], dep), 'file:///nowhere/fork.git')
  })

  await t.test('switches to the new default branch when it changes on the remote', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    createBranch(repo, 'develop', { 'package.json': { name: 'dep', version: '2.0.0' } })
    git(['symbolic-ref', 'HEAD', 'refs/heads/develop'], repo.bare)

    const result = run(app)

    const dep = path.join(app, 'lib/dep')
    assert.equal(result.status, 0, result.output)
    assert.equal(currentBranch(dep), 'develop')
    assert.equal(installedVersion(dep), '2.0.0')
    assert.equal(git(['rev-parse', 'main'], dep), repo.commitIds.v12, 'the old branch should not have been moved')
  })

  await t.test('switches to a branch that has the same name as a folder', t => {
    const sandbox = sandboxed(t)
    const repo = createRepo(sandbox, 'dep', [
      { files: { 'package.json': { name: 'dep', version: '1.0.0' }, 'docs/index.md': 'docs' } },
      { files: { 'package.json': { name: 'dep', version: '2.0.0' } }, branch: 'docs' }
    ])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)

    setRepos(app, { dep: `${repo.url}#docs` })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(currentBranch(path.join(app, 'lib/dep')), 'docs')
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '2.0.0')
  })

  await t.test('switches a clone made with --single-branch to another branch', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    createBranch(repo, 'side', { 'package.json': { name: 'dep', version: '5.0.0' } })
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#side` } })
    const dep = path.join(app, 'lib/dep')
    git(['clone', '-q', '--single-branch', pathToFileURL(repo.bare).href, dep], sandbox)

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(currentBranch(dep), 'side')
    assert.equal(installedVersion(dep), '5.0.0')
  })

  await t.test('leaves a clone alone when commits were made on a detached checkout', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#v1.0.0` } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    const commit = commitLocally(dep)

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /checked out on commits that are not on any branch/)
    assert.equal(git(['rev-parse', 'HEAD'], dep), commit, 'local work must never be destroyed')
  })

  await t.test('does not delete a clone that git cannot read', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    fs.rmSync(path.join(dep, '.git/HEAD'))

    const result = run(app)

    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /failed in lib\/dep: fatal: not a git repository/)
    assert.ok(fs.existsSync(path.join(dep, 'package.json')), 'the clone must survive')
  })

  await t.test('does not touch the repo the app itself is in', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    run(app)
    const dep = path.join(app, 'lib/dep')
    git(['init', '-q', '.'], app)
    git(['remote', 'add', 'origin', 'https://example.com/app.git'], app)
    addCommit(repo, { 'package.json': { name: 'dep', version: '1.3.0' } })

    // a git hook exports the repo it runs in
    const result = run(app, { GIT_DIR: path.join(app, '.git') })
    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(dep), '1.3.0')
    assert.equal(git(['remote', 'get-url', 'origin'], app), 'https://example.com/app.git')

    // git looks for a repo in the parent folders of a broken clone
    fs.rmSync(path.join(dep, '.git/HEAD'))
    run(app)
    assert.equal(git(['remote', 'get-url', 'origin'], app), 'https://example.com/app.git')
  })
})

test('fallback behavior', async t => {
  await t.test('falls back to the next spec when the first cannot be reached', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const missing = gitUrl(path.join(sandbox, 'remotes', 'nope.git'))
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: [missing, repo.url] } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /Trying fallback/)
    assert.equal(installedVersion(path.join(app, 'lib/dep')), '1.2.0')
  })

  await t.test('exits non-zero and names the dependency when every fallback fails', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, {
      dir: 'lib',
      repos: { dep: [gitUrl(path.join(sandbox, 'a.git')), gitUrl(path.join(sandbox, 'b.git'))] }
    })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /1 out of 1 dependencies failed to clone/)
    assert.match(result.output, /dep/)
    assert.match(result.output, /a\.git/, 'should log the error from the first fallback')
    assert.match(result.output, /b\.git/, 'should log the error from the final fallback')
    assert.doesNotMatch(result.output, /^ +at /m, 'should not log stack traces')
  })

  await t.test('does not log the credentials in a url', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: 'git+https://someone:s3cret@127.0.0.1:1/dep.git' } })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /Could not resolve git\+https:\/\/127\.0\.0\.1:1\/dep\.git/)
    assert.doesNotMatch(result.output, /s3cret/)
  })

  await t.test('leaves nothing behind when a repo does not have the commit, so another one can be used', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const mirror = mirrorRepo(sandbox, repo, 'mirror')
    const commit = addCommit(repo, { 'package.json': { name: 'dep', version: '1.3.0' } }) // the mirror does not have this commit
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${mirror.url}#${commit}` } })
    const dep = path.join(app, 'lib/dep')
    assert.equal(run(app).status, 1)
    assert.ok(!fs.existsSync(dep), 'a clone that could not be finished should have been removed')

    setRepos(app, { dep: [`${mirror.url}#${commit}`, `${repo.url}#${commit}`] })
    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(dep), '1.3.0')
  })

  await t.test('reports a dependency without a usable spec and fetches the others', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { broken: null, dep: repo.url } })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /null is not a package spec/)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')))
  })

  await t.test('stops connecting to a host over ssh once it turns out to be unreachable', t => {
    const sandbox = sandboxed(t)
    const calls = path.join(sandbox, 'calls.txt')
    const ssh = path.join(sandbox, 'ssh.js')
    fs.writeFileSync(ssh, `require('node:fs').appendFileSync(${JSON.stringify(calls)}, '.'); console.error('Connection refused'); process.exitCode = 255`)
    const repos = {}
    for (let i = 0; i < 10; i++) repos[`dep${i}`] = [`git+ssh://git@example.com/dep${i}.git`, gitUrl(path.join(sandbox, 'missing.git'))]
    const app = createApp(sandbox, { dir: 'lib', repos })

    run(app, { GIT_SSH_COMMAND: `"${process.execPath}" "${ssh}"`, GIT_SSH_VARIANT: 'ssh' })

    assert.equal(fs.readFileSync(calls, 'utf8').length, 6, 'only the connections made at the same time should be attempted')
  })

  await t.test('gives ssh a timeout unless the user has configured an ssh command', { skip: skipShim }, t => {
    const sandbox = sandboxed(t)
    const calls = path.join(sandbox, 'calls.txt')
    const gitConfig = path.join(sandbox, 'gitconfig')
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: 'git+ssh://git@example.com/dep.git' } })
    const env = { PATH: fakeCommand(sandbox, 'ssh', `#!/bin/sh\necho "$*" > '${calls}'\nexit 255\n`), GIT_CONFIG_GLOBAL: gitConfig, GIT_SSH_COMMAND: undefined }

    run(app, env)
    assert.match(fs.readFileSync(calls, 'utf8'), /-o ConnectTimeout=30 /)

    fs.writeFileSync(gitConfig, '[core]\n\tsshCommand = ssh -o ConnectTimeout=5\n')
    run(app, env)
    assert.match(fs.readFileSync(calls, 'utf8'), /^-o ConnectTimeout=5 /)
  })

  // environment variables that make git use local folders in place of GitHub, over the transports that should work
  function fakeGitHub (sandbox, working) {
    const env = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_GLOBAL: path.join(sandbox, 'gitconfig') } // a file that does not exist, so that a developer's own git config is not used
    for (const [i, url] of ['https://github.com/', 'ssh://git@github.com/'].entries()) {
      const folder = working.includes(url.split(':')[0]) ? 'remotes' : 'missing'
      env[`GIT_CONFIG_KEY_${i}`] = `url.${pathToFileURL(path.join(sandbox, folder)).href}/.insteadOf`
      env[`GIT_CONFIG_VALUE_${i}`] = url
    }
    return env
  }

  await t.test('fetches a host shorthand over https when it works', t => {
    const sandbox = sandboxed(t)
    versionedRepo(sandbox, 'org/dep')
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: 'github:org/dep' } })

    const result = run(app, fakeGitHub(sandbox, ['https']))

    assert.equal(result.status, 0, result.output)
    assert.equal(git(['config', 'remote.origin.url'], path.join(app, 'lib/dep')), 'https://github.com/org/dep.git')
  })

  await t.test('fetches a host shorthand over ssh when https does not work and stays on it', t => {
    const sandbox = sandboxed(t)
    versionedRepo(sandbox, 'org/dep')
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: 'github:org/dep' } })

    const first = run(app, fakeGitHub(sandbox, ['ssh']))
    const second = run(app, fakeGitHub(sandbox, ['https', 'ssh']))

    assert.equal(first.status, 0, first.output)
    assert.match(second.output, /Already up to date/)
    assert.equal(git(['config', 'remote.origin.url'], path.join(app, 'lib/dep')), 'ssh://git@github.com/org/dep.git')
  })

  await t.test('moves a preferred spec to the front of the list', t => {
    const sandbox = sandboxed(t)
    const preferred = createRepo(sandbox, 'preferred', [{ files: { 'package.json': { name: 'dep', version: '2.0.0' } } }])
    const other = createRepo(sandbox, 'other', [{ files: { 'package.json': { name: 'dep', version: '1.0.0' } } }])
    const app = createApp(sandbox, {
      dir: 'lib',
      preferredWildcard: 'preferred.git',
      repos: { dep: [other.url, preferred.url] }
    })

    run(app)

    assert.equal(installedVersion(path.join(app, 'lib/dep')), '2.0.0', 'the preferred spec should have been tried first')
  })

  await t.test('honors the preferred wildcard environment variable', t => {
    const sandbox = sandboxed(t)
    const preferred = createRepo(sandbox, 'preferred', [{ files: { 'package.json': { name: 'dep', version: '2.0.0' } } }])
    const other = createRepo(sandbox, 'other', [{ files: { 'package.json': { name: 'dep', version: '1.0.0' } } }])
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: [other.url, preferred.url] } })

    run(app, { FALLBACK_DEPENDENCIES_PREFERRED_WILDCARD: 'preferred.git' })

    assert.equal(installedVersion(path.join(app, 'lib/dep')), '2.0.0')
  })
})

test('fetching registry dependencies', async t => {
  await t.test('extracts an exact version from the registry', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@1.0.1' } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(path.join(app, 'lib/logger')), '1.0.1')
    assert.ok(!fs.existsSync(path.join(app, 'lib/logger/.git')), 'a registry package is not a git clone')
  })

  await t.test('resolves a semver range from the registry', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@^1.0.0' } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(installedVersion(path.join(app, 'lib/logger')), /^1\./)
  })

  await t.test('re-extracts when what is on disk cannot be read', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@1.0.1' } })
    run(app)
    fs.writeFileSync(path.join(app, 'lib/logger/package.json'), 'not json at all')

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(path.join(app, 'lib/logger')), '1.0.1', 'the package should have been extracted again')
  })

  await t.test('leaves an already extracted package alone', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@1.0.1' } })
    run(app)

    const result = run(app)

    assert.match(result.output, /already at version 1\.0\.1/)
  })

  await t.test('falls back from an unreachable git spec to a registry spec', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, {
      dir: 'lib',
      repos: { logger: [gitUrl(path.join(sandbox, 'missing.git')), 'roosevelt-logger@1.0.1'] }
    })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.equal(installedVersion(path.join(app, 'lib/logger')), '1.0.1')
  })

  await t.test('refuses to replace a git clone holding local commits with a registry fallback', t => {
    const sandbox = sandboxed(t)
    const repo = createRepo(sandbox, 'logger', [{ files: { 'package.json': { name: 'roosevelt-logger', version: '0.0.1' } } }])
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: repo.url } })
    run(app)
    const clone = path.join(app, 'lib/logger')
    commitLocally(clone)

    // the git repo can no longer be reached, so the registry fallback gets used
    setRepos(app, { logger: [gitUrl(path.join(sandbox, 'missing.git')), 'roosevelt-logger@1.0.1'] })
    const result = run(app)

    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /Not replacing lib\/logger/)
    assert.ok(fs.existsSync(path.join(clone, 'FEATURE.txt')), 'local work must never be destroyed')
  })

  await t.test('shares the content cache npm itself uses', t => {
    const sandbox = sandboxed(t)
    const cache = path.join(sandbox, 'npm-cache')
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@1.0.1' } })

    const result = run(app, { npm_config_cache: cache })

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(cache, '_cacache')), 'packages should be cached where npm keeps them')
    assert.ok(!fs.existsSync(path.join(cache, 'index-v5')), 'the cache folder itself should not be used as the content cache')
  })
})

test('configuration', async t => {
  await t.test('reads repos from a reposFile', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', reposFile: 'fallback-dependencies.json' }, {
      reposFile: { name: 'fallback-dependencies.json', contents: { dep: repo.url } }
    })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')))
  })

  await t.test('merges repos and reposFile', t => {
    const sandbox = sandboxed(t)
    const inline = createRepo(sandbox, 'inline', [{ files: { 'package.json': { name: 'inline', version: '1.0.0' } } }])
    const fromFile = createRepo(sandbox, 'fromfile', [{ files: { 'package.json': { name: 'fromfile', version: '1.0.0' } } }])
    const app = createApp(sandbox, {
      dir: 'lib',
      reposFile: 'fallback-dependencies.json',
      repos: { inline: inline.url }
    }, { reposFile: { name: 'fallback-dependencies.json', contents: { fromfile: fromFile.url } } })

    run(app)

    assert.ok(fs.existsSync(path.join(app, 'lib/inline')), 'the inline repo was not fetched')
    assert.ok(fs.existsSync(path.join(app, 'lib/fromfile')), 'the reposFile repo was not fetched')
  })

  await t.test('reports a reposFile that cannot be read', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', reposFile: 'missing.json', repos: { dep: repo.url } })

    const result = run(app)

    assert.match(result.output, /Could not load fallbackDependencies.reposFile/)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep')), 'the inline repos should still be fetched')
  })

  await t.test('removes stale directories when asked', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', removeStaleDirectories: true, repos: { dep: repo.url } })
    run(app)
    fs.mkdirSync(path.join(app, 'lib/stale'), { recursive: true })

    run(app)

    assert.ok(!fs.existsSync(path.join(app, 'lib/stale')), 'the stale directory should have been removed')
    assert.ok(fs.existsSync(path.join(app, 'lib/dep')), 'the live dependency should have been kept')
  })

  await t.test('keeps directories named by a directOnly dependency when removing stale ones', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, {
      dir: 'lib',
      removeStaleDirectories: true,
      repos: { 'dep:directOnly': repo.url }
    })

    run(app)
    run(app)

    assert.ok(fs.existsSync(path.join(app, 'lib/dep')), 'a directOnly dependency should not be treated as stale')
  })

  await t.test('keeps the other list\'s dependencies when both share a directory and stale ones are removed', t => {
    const sandbox = sandboxed(t)
    const prod = versionedRepo(sandbox, 'prod')
    const dev = versionedRepo(sandbox, 'devdep')
    const app = createApp(sandbox, { repos: { prod: prod.url } }, { extra: { fallbackDevDependencies: { repos: { devdep: dev.url } } } })

    const result = run(app, { FALLBACK_DEPENDENCIES_REMOVE_STALE_DIRECTORIES: 'true' })

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'fallback_dependencies/devdep')), 'a fallbackDevDependencies repo is not stale')
    assert.ok(fs.existsSync(path.join(app, 'fallback_dependencies/prod')), 'a fallbackDependencies repo is not stale')
  })

  await t.test('does not remove a stale directory that holds local work', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', removeStaleDirectories: true, repos: { dep: repo.url } })
    const clones = ['lib/stale', 'lib/@org/stale']
    for (const clone of clones) {
      fs.mkdirSync(path.join(app, clone), { recursive: true })
      git(['init', '-q', '.'], path.join(app, clone))
      commitLocally(path.join(app, clone))
    }
    fs.mkdirSync(path.join(app, 'lib/broken/.git'), { recursive: true })

    const result = run(app)

    for (const clone of clones) {
      assert.ok(result.output.includes(`Not removing stale directory ${clone} because it has commits that are not on any remote`), result.output)
      assert.ok(fs.existsSync(path.join(app, clone, 'FEATURE.txt')), 'local work must never be destroyed')
    }
    assert.match(result.output, /Not removing stale directory lib\/broken because git status/)
    assert.ok(fs.existsSync(path.join(app, 'lib/broken')), 'a clone that git cannot read must survive')
  })

  await t.test('keeps a scoped dependency but not the rest of its scope when removing stale directories', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', removeStaleDirectories: true, repos: { '@org/dep': repo.url, '@org/stale': repo.url } })
    run(app)

    setRepos(app, { '@org/dep': repo.url })
    run(app)

    assert.ok(fs.existsSync(path.join(app, 'lib/@org/dep/.git')), 'the live dependency should have been kept')
    assert.ok(!fs.existsSync(path.join(app, 'lib/@org/stale')), 'the stale directory should have been removed')
  })

  await t.test('removes no stale directories when the reposFile cannot be read', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', removeStaleDirectories: true, reposFile: 'fallback-dependencies.json' }, {
      reposFile: { name: 'fallback-dependencies.json', contents: { dep: repo.url } }
    })
    run(app)
    fs.writeFileSync(path.join(app, 'fallback-dependencies.json'), 'not json at all')

    run(app)

    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')), 'a dependency that may still be declared should have been kept')
  })

  await t.test('reads false in an environment variable as off', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', removeStaleDirectories: true, repos: { dep: repo.url } })
    fs.mkdirSync(path.join(app, 'lib/stale'), { recursive: true })

    run(app, { FALLBACK_DEPENDENCIES_REMOVE_STALE_DIRECTORIES: 'false' })

    assert.ok(fs.existsSync(path.join(app, 'lib/stale')), 'the environment variable should have turned removal off')
  })

  await t.test('puts dependencies in the app even when started from another directory', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    const elsewhere = path.join(sandbox, 'elsewhere')
    fs.mkdirSync(elsewhere)

    const result = run(app, {}, elsewhere)

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')), 'the dependency should be cloned inside the app')
    assert.ok(!fs.existsSync(path.join(elsewhere, 'lib')), 'nothing should be written where the script happened to be started')
  })

  await t.test('works in a folder that has node_modules in its name', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } }, { name: 'my_node_modules_app' })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')))
  })

  await t.test('skips a directOnly dependency when invoked from another install', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { 'dep:directOnly': repo.url } }, { listType: 'fallbackDevDependencies' })

    const result = run(app, { FALLBACK_DEPENDENCIES_INITIATED_COMMAND: 'true' })

    assert.match(result.output, /Skipping dep because it is not a direct dependency/)
    assert.ok(!fs.existsSync(path.join(app, 'lib/dep')), 'a directOnly dependency should not be fetched indirectly')
  })

  await t.test('processes fallbackDevDependencies as well as fallbackDependencies', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } }, { listType: 'fallbackDevDependencies' })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')))
  })

  await t.test('processes fallbackDependencies when one of the fallbackDevDependencies fails', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } }, {
      extra: { fallbackDevDependencies: { dir: 'lib', repos: { missing: gitUrl(path.join(sandbox, 'missing.git')) } } }
    })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')))
  })

  await t.test('does nothing when no fallback dependencies are declared', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, {})

    const result = run(app)

    assert.equal(result.status, 0, result.output)
  })
})

test('misspelled configuration', async t => {
  await t.test('suggests what was probably meant', t => {
    const sandbox = sandboxed(t)
    const missing = gitUrl(path.join(sandbox, 'missing.git'))
    const app = createApp(sandbox, {
      dir: 'lib',
      removeStaleDirectory: true,
      repos: { 'one:directonly': missing, two: `${missing} --skip-deps` }
    }, { extra: { fallbackDevDependancies: {} } })

    const result = run(app, { FALLBACK_DEPENDENCIES_SKIP_PREPAR: 'true' })

    for (const [misspelled, location, suggestion] of [
      ['fallbackDevDependancies', 'package.json', 'fallbackDevDependencies'],
      ['removeStaleDirectory', 'fallbackDependencies', 'removeStaleDirectories'],
      ['directonly', '"one:directonly"', 'directOnly'],
      ['--skip-deps', 'a spec for "two"', '-skip-deps'],
      ['FALLBACK_DEPENDENCIES_SKIP_PREPAR', 'the environment', 'FALLBACK_DEPENDENCIES_SKIP_PREPARE']
    ]) assert.ok(result.output.includes(`Unrecognized "${misspelled}" in ${location}. Did you mean "${suggestion}"?`), `${misspelled} was not reported:\n${result.output}`)
  })

  await t.test('says nothing about names that are spelled correctly or have nothing to do with this module', t => {
    const sandbox = sandboxed(t)
    const missing = gitUrl(path.join(sandbox, 'missing.git'))
    const app = createApp(sandbox, {
      '//': 'a comment',
      dir: 'lib',
      npmCiArgs: [],
      preferredWildcard: 'missing',
      removeStaleDirectories: false,
      rerunNpmCi: false,
      skipPrepare: false,
      repos: { 'one:directOnly': `${missing} -skip-deps`, two: 'thing@>=1.0.0 <1.0.0' }
    }, { extra: { dependencies: {}, devDependencies: {}, optionalDependencies: {}, peerDependencies: {}, bundleDependencies: [] } })

    const result = run(app, { FALLBACK_DEPENDENCIES_SKIP_PREPARE: 'true', FALLBACK_LOCALE: 'en', npm_config_registry: 'http://127.0.0.1:1/' })

    assert.doesNotMatch(result.output, /Did you mean/)
  })
})

test('installing the dependencies of a dependency', async t => {
  // a lockfile is what makes npm ci run in a dependency
  function repoWithLockfile (sandbox, scripts) {
    return createRepo(sandbox, 'dep', [{
      files: {
        'package.json': { name: 'dep', version: '1.0.0', scripts },
        'package-lock.json': { name: 'dep', lockfileVersion: 3, requires: true, packages: { '': { name: 'dep', version: '1.0.0' } } }
      }
    }])
  }

  await t.test('runs npm ci when the dependency ships a lockfile', t => {
    const sandbox = sandboxed(t)
    const repo = repoWithLockfile(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })

    const result = run(app)

    assert.match(result.output, /Running npm ci on/)
  })

  await t.test('skips npm ci when the spec ends in -skip-deps', t => {
    const sandbox = sandboxed(t)
    const repo = repoWithLockfile(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url} -skip-deps` } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.doesNotMatch(result.output, /Running npm ci on/)
    assert.ok(fs.existsSync(path.join(app, 'lib/dep/.git')), 'the repo should still be cloned')
  })

  await t.test('reruns npm ci on an unchanged dependency when asked', t => {
    const sandbox = sandboxed(t)
    const repo = repoWithLockfile(sandbox)
    const app = createApp(sandbox, { dir: 'lib', rerunNpmCi: true, repos: { dep: repo.url } })
    run(app)

    const result = run(app)

    assert.match(result.output, /Already up to date/)
    assert.match(result.output, /Running npm ci on/, 'npm ci should run again despite being up to date')
  })

  await t.test('finishes the other dependencies but fails the run when one fails to install', t => {
    const sandbox = sandboxed(t)
    const repo = createRepo(sandbox, 'dep', [{
      files: {
        'package.json': { name: 'dep', version: '1.0.0' },
        'package-lock.json': 'this is not a lockfile'
      }
    }])
    const other = versionedRepo(sandbox, 'other')
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url, other: other.url } })

    const result = run(app)

    assert.equal(result.status, 1, 'a dependency that fails to install should fail the install')
    assert.match(result.output, /unable to install dependencies for: dep/)
    assert.match(result.output, /1 out of 2 dependencies failed to install their own dependencies/)
    assert.ok(fs.existsSync(path.join(app, 'lib/other/.git')), 'the remaining dependencies should still be fetched')
  })

  await t.test('retries an install that failed on the next run', t => {
    const sandbox = sandboxed(t)
    const repo = repoWithLockfile(sandbox, { preinstall: 'node -e "require(\'fs\').readFileSync(\'../../allowed.txt\')"' }) // fails until the app has that file
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    assert.equal(run(app).status, 1)
    fs.writeFileSync(path.join(app, 'allowed.txt'), '')

    const retried = run(app)
    const unchanged = run(app)

    assert.equal(retried.status, 0, retried.output)
    assert.match(retried.output, /Running npm ci on/)
    assert.doesNotMatch(unchanged.output, /Running npm ci on/, 'an install that worked should not be repeated')
  })

  await t.test('passes npmCiArgs through as a string or an array', t => {
    const sandbox = sandboxed(t)
    const repo = repoWithLockfile(sandbox)

    const asString = createApp(sandbox, { dir: 'lib', npmCiArgs: '--no-audit --no-fund', repos: { dep: repo.url } }, { name: 'string-app' })
    assert.equal(run(asString).status, 0)

    const asArray = createApp(sandbox, { dir: 'lib', npmCiArgs: ['--no-audit', '--no-fund'], repos: { dep: repo.url } }, { name: 'array-app' })
    assert.equal(run(asArray).status, 0)
  })
})

test('rejected specs', async t => {
  await t.test('names the spec when no tag satisfies its semver range', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#semver:^9.0.0` } })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /Could not resolve git\+file:.*dep\.git#semver:\^9\.0\.0: No matching version found/)
  })

  await t.test('explains that the legacy -b syntax was removed', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url} -b v1.0.0` } })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /syntax that was removed in fallback-dependencies 2\.0\.0/)
  })

  await t.test('explains that a bare local path must be a git+file url', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.bare } })

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /use a git\+file:\/\/ url/)
  })
})

test('the git sanity check', async t => {
  await t.test('fails when git does not behave as expected', { skip: skipShim }, t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    const fakePath = fakeCommand(sandbox, 'git', '#!/bin/sh\nexit 0\n')

    const result = run(app, { PATH: fakePath, Path: fakePath })

    assert.equal(result.status, 1)
    assert.match(result.output, /Could not run git: git --version printed nothing/)
  })

  await t.test('fails when git is not installed at all', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    // an empty directory as the whole PATH
    const emptyBin = path.join(sandbox, 'emptybin')
    fs.mkdirSync(emptyBin, { recursive: true })

    const result = run(app, { PATH: emptyBin, Path: emptyBin })

    assert.equal(result.status, 1)
    assert.match(result.output, /ENOENT/)
  })

  await t.test('kills the check when git hangs', { skip: skipShim }, t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: repo.url } })
    // exec replaces the shell with sleep, so that killing it ends the sleep
    const fakePath = fakeCommand(sandbox, 'git', '#!/bin/sh\nexec sleep 30\n')

    const result = run(app, { PATH: fakePath, Path: fakePath })

    assert.equal(result.status, 1)
    assert.match(result.output, /Could not run git: .*ETIMEDOUT/)
  })
})

test('npm configuration', async t => {
  // npm does not export scoped registries to scripts, so a request to one shows that the .npmrc was read
  const unreachable = 'http://127.0.0.1:1/'

  await t.test('honors a scoped registry from a project .npmrc', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { thing: '@fdtest/thing@1.0.0' } })
    fs.writeFileSync(path.join(app, '.npmrc'), `@fdtest:registry=${unreachable}\nfetch-retries=0\n`)

    const result = run(app)

    assert.equal(result.status, 1)
    assert.match(result.output, /127\.0\.0\.1:1/, 'the scoped registry from .npmrc should have been used')
  })

  await t.test('expands environment variables in .npmrc values', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { thing: '@fdtest/thing@1.0.0' } })
    const reference = '$' + '{FD_TEST_REGISTRY}' // split so the linter does not read it as a template literal
    fs.writeFileSync(path.join(app, '.npmrc'), `@fdtest:registry=${reference}\nfetch-retries=0\n`)

    const result = run(app, { FD_TEST_REGISTRY: unreachable })

    assert.equal(result.status, 1)
    assert.match(result.output, /127\.0\.0\.1:1/, 'the environment variable reference should have been expanded')
  })

  await t.test('reads npm settings from the environment in any case', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { thing: 'thing@1.0.0' } })

    const result = run(app, { NPM_CONFIG_REGISTRY: unreachable, NPM_CONFIG_FETCH_RETRIES: '0' })

    assert.match(result.output, /request to http:\/\/127\.0\.0\.1:1\/thing failed, reason/)
  })

  for (const [label, npmrc, expected = /request to http:\/\/127\.0\.0\.1:1\/@fdtest%2fthing failed, reason/] of [
    ['a value in single quotes', `@fdtest:registry='${unreachable}'`],
    ['a comment after a value', `@fdtest:registry=${unreachable} ; ours`],
    ['an escaped semicolon', `@fdtest:registry=${unreachable}a\\;b/`, /request to http:\/\/127\.0\.0\.1:1\/a;b\/@fdtest%2fthing failed, reason/],
    ['a setting that is turned off', `@fdtest:registry=${unreachable}\noffline=false`],
    ['a setting that is null', `@fdtest:registry=${unreachable}\nproxy=null`],
    ['a date', `@fdtest:registry=${unreachable}\nbefore=2026-01-01`]
  ]) {
    await t.test(`understands ${label} in .npmrc`, t => {
      const sandbox = sandboxed(t)
      const app = createApp(sandbox, { dir: 'lib', repos: { thing: '@fdtest/thing@1.0.0' } })
      fs.writeFileSync(path.join(app, '.npmrc'), `${npmrc}\nfetch-retries=0\n`)

      const result = run(app, { npm_config_cache: path.join(sandbox, 'npm-cache') }) // npm always exports this one

      assert.match(result.output, expected)
    })
  }

  await t.test('trusts only the certificates in the file that cafile names', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@1.0.1' } })
    const unrelated = rootCertificates.find(certificate => new X509Certificate(certificate).subject.includes('C=HU')) // a certificate authority that the npm registry does not use
    fs.writeFileSync(path.join(app, 'ca.pem'), unrelated)
    fs.writeFileSync(path.join(app, '.npmrc'), 'cafile=ca.pem\nfetch-retries=0\n')

    const result = run(app, { npm_config_cache: path.join(sandbox, 'npm-cache') }) // an empty cache, so that the registry has to be contacted

    assert.equal(result.status, 1)
    assert.match(result.output, /unable to get (?:local )?issuer certificate/)
  })
})

test('building git dependencies', async t => {
  // a repo that is built by its prepare script
  function buildableRepo (sandbox) {
    return createRepo(sandbox, 'needsbuild', [{
      files: {
        'package.json': {
          name: 'needsbuild',
          version: '1.0.0',
          scripts: { prepare: 'node -e "require(\'fs\').writeFileSync(\'BUILT.txt\', \'built\')"' }
        }
      }
    }])
  }

  await t.test('runs the prepare script the way npm does', t => {
    const sandbox = sandboxed(t)
    const repo = buildableRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { needsbuild: `${repo.url}#main` } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.ok(fs.existsSync(path.join(app, 'lib/needsbuild/BUILT.txt')), 'the prepare script should have been run')
  })

  await t.test('skips the build when skipPrepare is set', t => {
    const sandbox = sandboxed(t)
    const repo = buildableRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', skipPrepare: true, repos: { needsbuild: `${repo.url}#main` } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.ok(!fs.existsSync(path.join(app, 'lib/needsbuild/BUILT.txt')), 'skipPrepare should have prevented the build')
  })

  await t.test('skips the build when the environment variable is set', t => {
    const sandbox = sandboxed(t)
    const repo = buildableRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { needsbuild: `${repo.url}#main` } })

    run(app, { FALLBACK_DEPENDENCIES_SKIP_PREPARE: 'true' })

    assert.ok(!fs.existsSync(path.join(app, 'lib/needsbuild/BUILT.txt')), 'the environment variable should have prevented the build')
  })

  await t.test('still builds when the environment variable is set to false', t => {
    const sandbox = sandboxed(t)
    const repo = buildableRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { needsbuild: `${repo.url}#main` } })

    run(app, { FALLBACK_DEPENDENCIES_SKIP_PREPARE: 'false' })

    assert.ok(fs.existsSync(path.join(app, 'lib/needsbuild/BUILT.txt')), 'false should not have turned the build off')
  })

  await t.test('skips the build when the spec opts out of dependencies', t => {
    const sandbox = sandboxed(t)
    const repo = buildableRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { needsbuild: `${repo.url}#main -skip-deps` } })

    run(app)

    assert.ok(!fs.existsSync(path.join(app, 'lib/needsbuild/BUILT.txt')), '-skip-deps should have prevented the build')
  })

  await t.test('does not build a dependency that has no prepare script', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#main` } })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.doesNotMatch(result.output, /prepare script/)
  })
})

test('up-to-date detection performance paths', async t => {
  await t.test('detects an up to date short commit id without touching the remote', t => {
    const sandbox = sandboxed(t)
    const repo = versionedRepo(sandbox)
    const shortSha = repo.commitIds.v11.slice(0, 7)
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: `${repo.url}#${shortSha}` } })

    const first = run(app)
    assert.equal(first.status, 0, first.output)
    const dep = path.join(app, 'lib/dep')
    assert.equal(git(['rev-parse', 'HEAD'], dep), repo.commitIds.v11)
    assert.equal(currentBranch(dep), null)

    // remove the remote so that any attempt to use it fails
    fs.rmSync(repo.bare, { recursive: true, force: true })
    const second = run(app)

    assert.equal(second.status, 0, second.output)
    assert.match(second.output, /Already up to date/)
    assert.equal(git(['rev-parse', 'HEAD'], dep), repo.commitIds.v11)
  })

  await t.test('detects an already extracted exact registry version without querying the registry', t => {
    const sandbox = sandboxed(t)
    const app = createApp(sandbox, { dir: 'lib', repos: { logger: 'roosevelt-logger@1.0.1' } })

    assert.equal(run(app).status, 0)

    // point npm at an unreachable registry so that any request fails
    fs.writeFileSync(path.join(app, '.npmrc'), 'registry=http://127.0.0.1:1/\nfetch-retries=0\n')
    const second = run(app)

    assert.equal(second.status, 0, second.output)
    assert.match(second.output, /already at version 1\.0\.1/)
  })

  await t.test('handles a mixed batch of up to date, updated, fresh, and fallback dependencies concurrently', t => {
    const sandbox = sandboxed(t)
    const unchanged = versionedRepo(sandbox, 'unchanged')
    const moving = versionedRepo(sandbox, 'moving')
    const fresh = versionedRepo(sandbox, 'fresh')
    const dead = 'git+http://127.0.0.1:1/unreachable'

    const app = createApp(sandbox, {
      dir: 'lib',
      repos: {
        unchanged: `${unchanged.url}#v1.0.0`,
        moving: `${moving.url}#main`
      }
    })
    assert.equal(run(app).status, 0)

    // advance moving, add fresh, and put an unreachable host ahead of every repo
    addCommit(moving, { 'package.json': { name: 'moving', version: '1.3.0' } })
    setRepos(app, {
      unchanged: [`${dead}/unchanged.git#v1.0.0`, `${unchanged.url}#v1.0.0`],
      moving: [`${dead}/moving.git#main`, `${moving.url}#main`],
      fresh: [`${dead}/fresh.git#v1.1.0`, `${fresh.url}#v1.1.0`]
    })

    const result = run(app)

    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /Already up to date: lib\/unchanged/)
    assert.equal(installedVersion(path.join(app, 'lib/unchanged')), '1.0.0')
    assert.equal(installedVersion(path.join(app, 'lib/moving')), '1.3.0')
    assert.equal(currentBranch(path.join(app, 'lib/moving')), 'main')
    assert.equal(installedVersion(path.join(app, 'lib/fresh')), '1.1.0')
    assert.equal(currentBranch(path.join(app, 'lib/fresh')), null)
  })

  await t.test('gives the last fallback a real attempt even when its host was already written off', t => {
    const sandbox = sandboxed(t)
    const dead = 'git+http://127.0.0.1:1'
    const app = createApp(sandbox, { dir: 'lib', repos: { dep: [`${dead}/first.git#main`, `${dead}/last.git#main`] } })

    const result = run(app)

    // git's own error for the last fallback shows that it was tried
    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /unable to access 'http:\/\/127\.0\.0\.1:1\/last\.git/)
  })
})
