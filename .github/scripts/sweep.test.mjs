// 整条流程的模拟：假的 GitHub API（替换 fetch）、真的本地 git 仓库、假的校验器。
// 设 REAL_VALIDATOR 和 SAMPLE_PACKAGE 时，另外用真的校验器跑一次样例包。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { check } from './check.mjs'
import { publish } from './publish.mjs'
import { sha256 } from './market.mjs'

const realFetch = globalThis.fetch
const API = 'https://api.test'
let root, hub, sweeps

// 假的校验器：归档本身就是一份 JSON 结果；内容里有 cover 就写一个封面文件。
const FAKE_VALIDATOR = `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const [archive, folder] = process.argv.slice(2)
const result = JSON.parse(readFileSync(archive, 'utf8'))
if (result.crash) process.exit(3)
if (result.cover) writeFileSync(folder + '/' + result.cover, 'cover')
console.log(JSON.stringify(result))
`

const pack = (coordinate, extra = {}) => {
  const [, author, name, version] = /^(.+)\/(.+)@(.+)$/.exec(coordinate)
  return JSON.stringify({
    ok: true, author, name, version, title: name, description: '', license: '', fonts: [], iconSeries: [],
    fingerprint: '0'.repeat(64), ...extra,
  })
}

function createHub() {
  const issues = new Map()
  const comments = new Map()
  const releases = new Map()
  const files = new Map()
  const permissions = new Map()
  const state = { issues, comments, releases, files, permissions, writes: [], fail: () => false, nextId: 1 }

  state.open = (number, { label = 'package', user = number, body, file, labels = [], ...extra }) => {
    if (file !== undefined) {
      body = `[p.zip](https://github.com/user-attachments/files/${number}/p.zip)`
      files.set(`https://github.com/user-attachments/files/${number}/p.zip`, file)
    }
    issues.set(number, {
      number, body, state: 'open', labels: [label, ...labels].map(name => ({ name })),
      user: { id: user, login: `user${user}` }, author_association: 'NONE', ...extra,
    })
    comments.set(number, [])
  }

  const json = (status, value) => new Response(status === 204 ? null : JSON.stringify(value), { status })
  state.fetch = async (input, options = {}) => {
    const url = new URL(input)
    const method = options.method ?? 'GET'
    if (url.host === 'github.com') {
      assert.equal(options.headers, undefined, 'downloads carry no credentials')
      const file = files.get(url.href)
      if (file === undefined) return new Response('', { status: 404 })
      return file.status ? new Response('', file) : new Response(file)
    }
    const path = url.pathname.replace('/repos/me/market', '')
    if (state.fail(method, path)) return json(500, { message: 'boom' })
    if (method !== 'GET') state.writes.push(`${method} ${path}`)
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body
    const page = list => {
      const at = (Number(url.searchParams.get('page')) - 1) * 100
      return json(200, list.slice(at, at + 100))
    }
    const route = pattern => pattern.exec(`${method} ${path}`)
    let match
    if (route(/^GET \/issues$/)) {
      const [label, wanted] = [url.searchParams.get('labels'), url.searchParams.get('state')]
      return page([...issues.values()].filter(issue => (
        issue.labels.some(item => item.name === label) && (wanted === 'all' || issue.state === wanted)
      )))
    }
    if ((match = route(/^GET \/issues\/(\d+)\/comments$/))) return page(comments.get(Number(match[1])))
    if ((match = route(/^POST \/issues\/(\d+)\/comments$/))) {
      comments.get(Number(match[1])).push({ user: { login: 'github-actions[bot]' }, body: body.body })
      return json(201, {})
    }
    if ((match = route(/^POST \/issues\/(\d+)\/labels$/))) {
      const issue = issues.get(Number(match[1]))
      for (const name of body.labels) if (!issue.labels.some(item => item.name === name)) issue.labels.push({ name })
      return json(200, [])
    }
    if ((match = route(/^DELETE \/issues\/(\d+)\/labels\/(.+)$/))) {
      const issue = issues.get(Number(match[1]))
      const kept = issue.labels.filter(item => item.name !== match[2])
      const found = kept.length < issue.labels.length
      issue.labels = kept
      return json(found ? 200 : 404, [])
    }
    if ((match = route(/^PATCH \/issues\/(\d+)$/))) {
      Object.assign(issues.get(Number(match[1])), body)
      return json(200, {})
    }
    if ((match = route(/^GET \/collaborators\/(.+)\/permission$/))) {
      return json(200, { permission: permissions.get(match[1]) ?? 'read' })
    }
    if ((match = route(/^GET \/releases\/tags\/(.+)$/))) {
      const release = releases.get(match[1])
      return release ? json(200, release) : json(404, {})
    }
    if (route(/^POST \/releases$/)) {
      if (releases.has(body.tag_name)) return json(422, { message: 'already_exists' })
      const id = state.nextId++
      const release = { id, tag: body.tag_name, assets: [], upload_url: `${API}/upload/${body.tag_name}{?name,label}` }
      releases.set(body.tag_name, release)
      return json(201, release)
    }
    if ((match = route(/^POST \/upload\/(.+)$/))) {
      const name = url.searchParams.get('name')
      const release = releases.get(match[1])
      if (release.assets.some(asset => asset.name === name)) return json(422, { message: 'already_exists' })
      const asset = {
        id: state.nextId++, name, sha256: sha256(body),
        browser_download_url: `https://github.com/me/market/releases/download/${match[1]}/${name}`,
      }
      release.assets.push(asset)
      return json(201, asset)
    }
    if ((match = route(/^DELETE \/releases\/assets\/(\d+)$/))) {
      for (const release of releases.values()) {
        release.assets = release.assets.filter(asset => asset.id !== Number(match[1]))
      }
      return json(204)
    }
    if ((match = route(/^DELETE \/releases\/(\d+)$/))) {
      for (const [tag, release] of releases) if (release.id === Number(match[1])) releases.delete(tag)
      return json(204)
    }
    if (route(/^DELETE \/git\/refs\/tags\//)) return json(422, { message: 'Reference does not exist' })
    throw new Error(`Unexpected request: ${method} ${input}`)
  }
  state.lastComment = number => comments.get(number).at(-1)?.body ?? ''
  state.has = (number, name) => issues.get(number).labels.some(label => label.name === name)
  return state
}

const remote = () => join(root, 'me/market.git')
const git = (...args) => execFileSync('git', ['-C', remote(), ...args], { encoding: 'utf8' })
const commits = () => Number(git('rev-list', '--count', 'catalog'))
const read = path => JSON.parse(git('show', `catalog:${path}`))
const versions = () => read('index.json').packages.flatMap(item => (
  item.versions.map(version => `${item.author}/${item.name}@${version.version}`)
))

/** 跑一遍两个任务；`between` 在检查和发布之间执行。每次都用新目录，和真实的运行一样。 */
async function sweep(between = () => {}) {
  const folder = join(root, `run-${sweeps++}`)
  mkdirSync(folder)
  await check(join(folder, 'a'), join(folder, 'result'))
  between()
  return publish(join(folder, 'b'), join(folder, 'result'))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'market-'))
  sweeps = 0
  hub = createHub()
  execFileSync('git', ['init', '-q', '--bare', remote()])
  writeFileSync(join(root, 'validator'), FAKE_VALIDATOR, { mode: 0o755 })
  Object.assign(process.env, {
    GITHUB_REPOSITORY: 'me/market', GITHUB_API_URL: API, GITHUB_TOKEN: 'secret',
    GITHUB_SERVER_URL: pathToFileURL(root).href, VALIDATOR: join(root, 'validator'),
  })
  globalThis.fetch = (...args) => hub.fetch(...args)
})

afterEach(() => {
  globalThis.fetch = realFetch
  rmSync(root, { recursive: true, force: true })
})

test('an empty repository gets an empty index', async () => {
  assert.equal(await sweep(), true)
  assert.deepEqual(read('index.json'), { schema: 1, packages: [] })
})

test('publishes a submission, and a second sweep changes nothing', async () => {
  const file = pack('a/b@1.0.0', { cover: 'cover.svg' })
  hub.open(12, { file })
  assert.equal(await sweep(), true)
  const [version] = read('index.json').packages[0].versions
  assert.equal(version.url, 'https://github.com/me/market/releases/download/issue-12/b-1.0.0.ocpack')
  assert.equal(version.sha256, sha256(file))
  assert.equal(version.size, file.length)
  assert.equal(version.cover, 'covers/12.svg')
  assert.match(version.publishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  assert.equal('contributorId' in version, false)
  assert.equal(git('show', 'catalog:covers/12.svg'), 'cover')
  assert.equal(read('records/12.json').contributorId, 12)
  assert.equal(hub.issues.get(12).state_reason, 'completed')
  assert.match(hub.lastComment(12), /`a\/b@1\.0\.0` 已发布/)

  hub.writes.length = 0
  assert.equal(await sweep(), true)
  assert.deepEqual(hub.writes, [])
  assert.equal(commits(), 1)
})

test('one sweep handles many submissions; the lower number wins a coordinate', async () => {
  hub.open(2, { file: pack('a/b@1.0.0') })
  hub.open(1, { file: pack('a/b@1.0.0') })
  for (let number = 3; number <= 105; number += 1) hub.open(number, { file: pack(`u${number}/p@1.0.0`) })
  assert.equal(await sweep(), true)
  assert.equal(versions().length, 104)
  assert.equal(read('records/1.json').contributorId, 1)
  assert.match(hub.lastComment(2), /已经发布过/)
  assert.equal(hub.has(2, 'needs-fix'), true)
  assert.equal(hub.issues.get(2).state, 'open')
  assert.equal(hub.issues.get(105).state, 'closed')
})

test('author names belong to their first publisher, except for maintainers', async () => {
  hub.open(1, { user: 7, file: pack('a/b@1.0.0') })
  await sweep()
  hub.open(2, { user: 8, file: pack('a/c@1.0.0') })
  hub.open(3, { user: 7, file: pack('a/d@1.0.0') })
  hub.open(4, { user: 9, file: pack('a/e@1.0.0'), author_association: 'MEMBER' })
  hub.open(5, { user: 10, file: pack('a/f@1.0.0') })
  hub.permissions.set('user10', 'write')
  await sweep()
  assert.deepEqual(versions(), ['a/b@1.0.0', 'a/d@1.0.0', 'a/e@1.0.0', 'a/f@1.0.0'])
  assert.match(hub.lastComment(2), /另一个 GitHub 账号/)
})

test('a rejected submission is only checked again after an edit', async () => {
  hub.open(1, { file: JSON.stringify({ ok: false, code: 'fingerprint_mismatch', detail: '@everyone' }), labels: ['verified'] })
  await sweep()
  assert.match(hub.lastComment(1), /指纹对不上/)
  assert.doesNotMatch(hub.lastComment(1), /everyone/)
  await sweep()
  assert.equal(hub.has(1, 'verified'), false)
  hub.issues.get(1).labels.push({ name: 'verified' })
  await sweep()
  hub.writes.length = 0
  await sweep()
  assert.deepEqual(hub.writes, [])

  hub.files.set('https://github.com/user-attachments/files/99/p.zip', pack('a/b@1.0.0'))
  hub.issues.get(1).body = 'https://github.com/user-attachments/files/99/p.zip'
  hub.issues.get(1).labels.push({ name: 'verified' })
  await sweep()
  assert.deepEqual(versions(), ['a/b@1.0.0'])
  assert.equal(hub.has(1, 'needs-fix'), false)
  assert.equal(read('records/1.json').verified, false)
  assert.equal(hub.issues.get(1).state, 'closed')
})

test('needs-fix without a bot marker is checked again', async () => {
  hub.open(1, { file: pack('a/b@1.0.0'), labels: ['needs-fix'] })
  await sweep()
  assert.deepEqual(versions(), ['a/b@1.0.0'])
})

test('bad sources and validator crashes are rejected, failed downloads are retried', async () => {
  hub.open(1, { body: 'nothing here' })
  hub.open(2, { body: 'https://github.com/user-attachments/files/404/p.zip' })
  hub.open(3, { file: JSON.stringify({ crash: true }) })
  hub.open(4, { file: { status: 503 } })
  hub.open(5, { file: Buffer.alloc(64 * 1024 * 1024 + 1) })
  await sweep()
  await sweep()
  assert.match(hub.lastComment(1), /没有找到素材包文件/)
  assert.match(hub.lastComment(2), /下载地址打不开/)
  assert.match(hub.lastComment(3), /不是有效的/)
  assert.match(hub.lastComment(5), /超过 64 MiB/)
  assert.match(hub.lastComment(4), /暂时没能下载/)
  assert.equal(hub.comments.get(4).length, 1)
  assert.equal(hub.has(4, 'needs-fix'), false)
  hub.files.set('https://github.com/user-attachments/files/4/p.zip', pack('a/b@1.0.0'))
  await sweep()
  assert.deepEqual(versions(), ['a/b@1.0.0'])
})

test('a body edited or an issue closed between the two jobs is not published', async () => {
  hub.open(1, { file: pack('a/b@1.0.0') })
  hub.open(2, { file: pack('a/c@1.0.0') })
  await sweep(() => {
    hub.issues.get(1).body += ' edited'
    hub.issues.get(2).state = 'closed'
  })
  assert.deepEqual(versions(), [])
  await sweep()
  assert.deepEqual(versions(), ['a/b@1.0.0'])
})

test('recovers when a run dies after the release but before the record', async () => {
  hub.open(1, { file: pack('a/b@1.0.0') })
  const hook = join(remote(), 'hooks/pre-receive')
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await assert.rejects(sweep())
  assert.equal(hub.releases.get('issue-1').assets.length, 1)
  assert.equal(hub.issues.get(1).state, 'open')
  assert.equal(hub.comments.get(1).length, 0)
  rmSync(hook)
  assert.equal(await sweep(), true)
  assert.deepEqual(versions(), ['a/b@1.0.0'])
  assert.equal(hub.releases.get('issue-1').assets.length, 1)
  assert.equal(hub.issues.get(1).state, 'closed')
})

test('recovers when a run dies after the push but before closing', async () => {
  hub.open(1, { file: pack('a/b@1.0.0') })
  hub.open(2, { file: pack('c/d@1.0.0') })
  hub.fail = (method, path) => method === 'PATCH' && path === '/issues/1'
  assert.equal(await sweep(), false)
  assert.equal(hub.issues.get(1).state, 'open')
  assert.equal(hub.issues.get(2).state, 'closed')
  hub.fail = () => false
  hub.issues.get(1).body = 'edited afterwards'
  assert.equal(await sweep(), true)
  assert.equal(hub.issues.get(1).state, 'closed')
  assert.equal(hub.comments.get(1).length, 1)
  assert.equal(commits(), 1)
  // 重新打开也只是再关上。
  hub.issues.get(1).state = 'open'
  await sweep()
  assert.equal(hub.issues.get(1).state, 'closed')
  assert.equal(hub.comments.get(1).length, 1)
})

test('one failing submission does not stop the others', async () => {
  hub.open(1, { file: pack('a/b@1.0.0') })
  hub.open(2, { file: pack('c/d@1.0.0') })
  hub.fail = (method, path) => path === '/upload/issue-1'
  assert.equal(await sweep(), false)
  assert.deepEqual(versions(), ['c/d@1.0.0'])
  hub.fail = () => false
  await sweep()
  assert.deepEqual(versions(), ['a/b@1.0.0', 'c/d@1.0.0'])
})

test('the verified label can come and go after closing', async () => {
  hub.open(1, { file: pack('a/b@1.0.0') })
  await sweep()
  hub.issues.get(1).labels.push({ name: 'verified' })
  await sweep()
  assert.equal(read('index.json').packages[0].versions[0].verified, true)
  hub.issues.get(1).labels.pop()
  await sweep()
  assert.equal(read('index.json').packages[0].versions[0].verified, false)
})

test('withdrawal: publisher and maintainers only, and the version stays used', async () => {
  hub.open(1, { user: 7, file: pack('a/b@1.0.0', { cover: 'cover.png' }) })
  hub.open(2, { user: 7, file: pack('a/b@1.1.0') })
  await sweep()
  hub.open(3, { label: 'withdraw', user: 8, body: 'a/b@1.0.0' })
  hub.open(4, { label: 'withdraw', user: 8, body: 'a/b@9.0.0' })
  hub.open(5, { label: 'withdraw', user: 8, body: 'hello' })
  await sweep()
  for (const number of [3, 4, 5]) assert.equal(hub.issues.get(number).state_reason, 'not_planned')
  assert.equal(versions().length, 2)

  hub.open(6, { label: 'withdraw', user: 7, body: '### Coordinate\n\na/b@1.0.0' })
  hub.open(7, { label: 'withdraw', user: 9, body: 'a/b@1.1.0', author_association: 'OWNER' })
  await sweep()
  assert.deepEqual(versions(), [])
  assert.equal(hub.releases.size, 0)
  assert.equal(read('records/1.json').withdrawn, true)
  assert.throws(() => git('show', 'catalog:covers/1.png'))
  assert.equal(hub.issues.get(6).state_reason, 'completed')

  hub.open(8, { user: 7, file: pack('a/b@1.0.0') })
  await sweep()
  assert.match(hub.lastComment(8), /已经发布过/)
})

test('withdrawal recovers when the release could not be deleted', async () => {
  hub.open(1, { file: pack('a/b@1.0.0') })
  await sweep()
  hub.open(2, { label: 'withdraw', user: 1, body: 'a/b@1.0.0' })
  hub.fail = (method, path) => method === 'DELETE' && path.startsWith('/releases/')
  assert.equal(await sweep(), false)
  assert.deepEqual(versions(), [])
  assert.equal(hub.issues.get(2).state, 'open')
  hub.fail = () => false
  assert.equal(await sweep(), true)
  assert.equal(hub.releases.size, 0)
  assert.equal(hub.issues.get(2).state_reason, 'completed')
})

const { REAL_VALIDATOR, SAMPLE_PACKAGE } = process.env
test('the real validator accepts a real package', { skip: !REAL_VALIDATOR || !SAMPLE_PACKAGE }, async () => {
  process.env.VALIDATOR = REAL_VALIDATOR
  const file = readFileSync(SAMPLE_PACKAGE)
  hub.open(1, { file })
  assert.equal(await sweep(), true)
  const [version] = read('index.json').packages[0].versions
  assert.equal(version.sha256, sha256(file))
  assert.equal(version.cover, 'covers/1.svg')
  assert.ok(version.iconSeries.length > 0)
})
