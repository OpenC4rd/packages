// 有写权限的任务：按 check.mjs 的结果发布、退回、撤下。不解开归档。
//
// 顺序保证中断后可以续上：Release 在前，catalog 推送是唯一的提交点，评论和关闭在推送之后。
// 每次运行都扫一遍所有打开的投稿与撤下请求，补完上次没做完的部分。

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addLabel, closeIssue, commentOnce, deleteRelease, isMaintainer, listIssues, openCatalog,
  publishRelease, readRecords, removeLabel, saveCatalog,
} from './github.mjs'
import {
  RETRY_COMMENT, authorOwner, bodyHash, coordinateOf, findRecord, findWithdrawal, hasLabel,
  publishedComment, readResult, rejectionComment, sha256, withdrawProblemComment, withdrawnComment,
} from './market.mjs'

async function finishPublished(issue, record) {
  if (!record.withdrawn) await commentOnce(issue.number, publishedComment(coordinateOf(record)))
  if (hasLabel(issue, 'needs-fix')) await removeLabel(issue.number, 'needs-fix')
  await closeIssue(issue.number, 'completed')
}

async function reject(issue, code, coordinate) {
  await deleteRelease(issue.number)
  // 先加标签：只有标签没有标记时会重查，不会漏掉说明。
  await addLabel(issue.number, 'needs-fix')
  await commentOnce(issue.number, rejectionComment(code, bodyHash(issue), coordinate))
}

async function createRecord(issue, result, folder, catalogDirectory) {
  const { cover, fingerprint, fonts, iconSeries, ...identity } = result
  const bytes = readFileSync(join(folder, 'package.ocpack'))
  const url = await publishRelease(
    issue.number, coordinateOf(result), `${result.name}-${result.version}.ocpack`, bytes,
  )
  let coverPath
  if (cover) {
    coverPath = `covers/${issue.number}${extname(cover)}`
    mkdirSync(join(catalogDirectory, 'covers'), { recursive: true })
    copyFileSync(join(folder, cover), join(catalogDirectory, coverPath))
  }
  return {
    ...identity,
    ...(coverPath && { cover: coverPath }),
    fonts,
    iconSeries,
    url,
    size: bytes.length,
    sha256: sha256(bytes),
    fingerprint,
    publishedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    issue: issue.number,
    verified: false,
    contributor: issue.user.login,
    contributorId: issue.user.id,
    withdrawn: false,
  }
}

/** 处理一份投稿，返回推送之后要做的事；没有可做的就返回 undefined。 */
async function processSubmission(issue, records, catalogDirectory, resultDirectory) {
  const existing = records.find(record => record.issue === issue.number)
  if (existing) return () => finishPublished(issue, existing)

  const folder = join(resultDirectory, String(issue.number))
  if (!existsSync(join(folder, 'result.json'))) return undefined
  const raw = JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8'))
  // 检查之后正文又改了：编辑事件会带来下一次运行。
  if (raw.bodyHash !== bodyHash(issue)) return undefined
  if (raw.retry) return () => commentOnce(issue.number, RETRY_COMMENT)
  if (!raw.ok) return () => reject(issue, raw.code)

  const result = readResult(raw)
  const coordinate = coordinateOf(result)
  if (findRecord(records, coordinate)) return () => reject(issue, 'duplicate', coordinate)
  const owner = authorOwner(records, result.author)
  if (owner !== undefined && owner !== issue.user.id && !await isMaintainer(issue)) {
    return () => reject(issue, 'author_taken', coordinate)
  }
  const record = await createRecord(issue, result, folder, catalogDirectory)
  records.push(record)
  return () => finishPublished(issue, record)
}

async function processWithdrawal(issue, records, catalogDirectory) {
  const refuse = code => async () => {
    await commentOnce(issue.number, withdrawProblemComment(code))
    await closeIssue(issue.number, 'not_planned')
  }
  const { code, record, isPublisher } = findWithdrawal(records, issue.body, issue.user.id)
  if (code) return refuse(code)
  if (!isPublisher && !await isMaintainer(issue)) return refuse('not_allowed')
  record.withdrawn = true
  if (record.cover) rmSync(join(catalogDirectory, record.cover), { force: true })
  return async () => {
    await deleteRelease(record.issue)
    await commentOnce(issue.number, withdrawnComment(coordinateOf(record)))
    await closeIssue(issue.number, 'completed')
  }
}

export async function publish(catalogDirectory, resultDirectory) {
  openCatalog(catalogDirectory)
  const records = readRecords(catalogDirectory)
  const submissions = await listIssues('package')
  const withdrawals = await listIssues('withdraw')
  const followUps = []
  let failed = false
  // 一个 Issue 出错不拖累其他的；没做完的下次运行补上。
  const attempt = async (issue, action) => {
    try {
      return await action()
    } catch (error) {
      failed = true
      console.error(`#${issue.number} ${JSON.stringify(String(error))}`)
    }
  }
  const run = async (issue, process) => {
    const followUp = await attempt(issue, process)
    if (followUp) followUps.push([issue, followUp])
  }

  for (const issue of submissions) {
    await run(issue, () => processSubmission(issue, records, catalogDirectory, resultDirectory))
  }
  for (const issue of withdrawals) await run(issue, () => processWithdrawal(issue, records, catalogDirectory))

  const verified = new Set((await listIssues('verified', 'all')).map(issue => issue.number))
  // 退回过的投稿内容可能换过，发布前加的验证不算数。列表可能滞后，所以同时从集合里去掉。
  for (const issue of submissions.filter(issue => hasLabel(issue, 'needs-fix') && hasLabel(issue, 'verified'))) {
    verified.delete(issue.number)
    await attempt(issue, () => removeLabel(issue.number, 'verified'))
  }
  for (const record of records) record.verified = verified.has(record.issue)

  saveCatalog(catalogDirectory, records)
  for (const [issue, followUp] of followUps) await attempt(issue, followUp)
  return !failed
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await publish('catalog', 'result') ? 0 : 1
}
