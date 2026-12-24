import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  authorOwner, bodyHash, buildIndex, findCoordinate, findRecord, findSource, findWithdrawal,
  isRejectedUnchanged, readResult, rejectionComment,
} from './market.mjs'

const record = (issue, coordinate, extra = {}) => {
  const [, author, name, version] = /^(.+)\/(.+)@(.+)$/.exec(coordinate)
  return {
    author, name, version, issue, title: name, verified: false, contributor: `user${issue}`, contributorId: issue,
    withdrawn: false, publishedAt: `2026-01-01T00:00:${String(issue).padStart(2, '0')}Z`, ...extra,
  }
}

test('source: accepts one allowlisted address', () => {
  const upload = 'https://github.com/user-attachments/files/123/my-pack.zip'
  const release = 'https://github.com/o/r.x/releases/download/v1.0%2Fa/pack.ocpack'
  assert.deepEqual(findSource(`### file\n\n[my pack.zip](${upload})\n\n### link\n\n_No response_`), { url: upload })
  assert.deepEqual(findSource(release), { url: release })
  assert.deepEqual(findSource(`${release}.\n${release}`), { url: release })
})

test('source: rejects anything else', () => {
  for (const body of [
    null, '', 'https://example.com/a.zip', 'http://github.com/user-attachments/files/1/a.zip',
    'https://github.com.evil.com/user-attachments/files/1/a.zip', 'https://github.com/user-attachments/files/x/a.zip',
    'https://github.com/user-attachments/files/1/a.exe', 'https://github.com/o/r/archive/main.zip',
    'https://github.com/o/r/releases/download/../a.zip', 'https://github.com/o/r/releases/download/%2e%2e/a.zip',
    'https://github.com/o/r/releases/download/v1/a.zip?x=1', 'https://github.com/o/r/releases/download/v1/a.zip#x',
  ]) assert.deepEqual(findSource(body), { code: 'source_missing' }, String(body))
  assert.deepEqual(
    findSource('https://github.com/user-attachments/files/1/a.zip https://github.com/user-attachments/files/2/a.zip'),
    { code: 'source_ambiguous' },
  )
})

test('withdrawal coordinate', () => {
  assert.equal(findCoordinate('### Coordinate\r\n\r\n A/b@1.0.0-RC.1 \r\n'), 'a/b@1.0.0-RC.1')
  assert.equal(findCoordinate('`a/b@1.0.0`'), 'a/b@1.0.0')
  for (const body of [null, 'a/b', 'a/b@v1.0.0', 'a/b@1.0.0\nc/d@1.0.0', '@me/b@1.0.0', 'a--b/c@1.0.0']) {
    assert.equal(findCoordinate(body), null, String(body))
  }
})

test('withdrawal decision', () => {
  const records = [record(1, 'a/b@1.0.0')]
  assert.deepEqual(findWithdrawal(records, 'a/b@1.0.0', 1), { record: records[0], isPublisher: true })
  assert.equal(findWithdrawal(records, 'a/b@1.0.0', 2).isPublisher, false)
  assert.deepEqual(findWithdrawal(records, 'a/b@2.0.0', 1), { code: 'not_found' })
  assert.deepEqual(findWithdrawal(records, 'nothing', 1), { code: 'coordinate_invalid' })
})

test('duplicates ignore case and include withdrawn records', () => {
  const records = [record(1, 'a/b@1.0.0-beta', { withdrawn: true })]
  assert.equal(findRecord(records, 'a/b@1.0.0-BETA'), records[0])
  assert.equal(findRecord(records, 'a/b@1.0.0'), undefined)
})

test('an author belongs to its first publisher by time, not by issue number', () => {
  const records = [
    record(1, 'a/b@1.0.0', { publishedAt: '2026-02-01T00:00:00Z' }),
    record(5, 'a/c@1.0.0', { withdrawn: true }),
  ]
  assert.equal(authorOwner(records, 'a'), 5)
  assert.equal(authorOwner(records, 'z'), undefined)
})

test('index is deterministic and hides internal fields', () => {
  const records = [
    record(3, 'b/x@1.0.0'), record(2, 'a/y@1.1.0', { contributor: 'late' }), record(1, 'a/y@1.0.0'),
    record(4, 'a/y@2.0.0', { withdrawn: true }),
  ]
  const index = buildIndex(records)
  assert.deepEqual(index, buildIndex([...records].reverse()))
  assert.deepEqual(index.packages.map(item => `${item.author}/${item.name}`), ['a/y', 'b/x'])
  assert.equal(index.packages[0].contributor, 'late')
  assert.deepEqual(index.packages[0].versions, [
    { version: '1.0.0', issue: 1, title: 'y', verified: false, publishedAt: '2026-01-01T00:00:01Z' },
    { version: '1.1.0', issue: 2, title: 'y', verified: false, publishedAt: '2026-01-01T00:00:02Z' },
  ])
  assert.deepEqual(buildIndex([]), { schema: 1, packages: [] })
})

test('rejection marker: only the bot, only the same body, only with the label', () => {
  const issue = { body: 'x', labels: [{ name: 'needs-fix' }] }
  const comment = (body, login = 'github-actions[bot]') => ({ user: { login }, body })
  const rejected = comment(rejectionComment('duplicate', bodyHash(issue), 'a/b@1.0.0'))
  assert.equal(isRejectedUnchanged(issue, [rejected]), true)
  assert.equal(isRejectedUnchanged({ ...issue, body: 'y' }, [rejected]), false)
  assert.equal(isRejectedUnchanged({ ...issue, labels: [] }, [rejected]), false)
  assert.equal(isRejectedUnchanged(issue, [comment(rejected.body, 'someone')]), false)
  assert.equal(isRejectedUnchanged(issue, [rejected, comment(rejectionComment('duplicate', 'other'))]), false)
})

test('validator results are checked again', () => {
  const good = {
    author: 'a', name: 'b', version: '1.0.0', title: 'T', description: '', license: 'MIT', cover: 'cover.svg',
    fingerprint: '0'.repeat(64), fonts: [{ key: 'k', title: 'K', more: 1 }], iconSeries: [{ key: 'k', title: 'K', count: 2 }],
  }
  assert.deepEqual(readResult({ ...good, extra: 1 }).fonts, [{ key: 'k', title: 'K' }])
  for (const bad of [
    { author: '../x' }, { name: '@me' }, { version: '1.0.0+b' }, { title: 'a\nb' }, { cover: '../cover.svg' },
    { fingerprint: 'x' }, { iconSeries: [{ key: 'k', title: 'K', count: -1 }] },
  ]) assert.throws(() => readResult({ ...good, ...bad }), JSON.stringify(bad))
})
