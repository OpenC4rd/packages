// 只读任务：下载并校验所有待处理的投稿，结果写进 result/<编号>/，交给 publish.mjs。

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listComments, listIssues, openCatalog, readRecords } from './github.mjs'
import { MAX_ARCHIVE_BYTES, bodyHash, findSource, isRejectedUnchanged } from './market.mjs'

/** 返回 `{ bytes }` 或 `{ code }`；临时故障返回 `{ retry: true }`，不算投稿者的错。 */
async function downloadOnce(url) {
  try {
    // 不带凭证。超时包括读取内容的时间。
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
    if (response.status === 404 || response.status === 410) return { code: 'source_not_found' }
    if (!response.ok) return { retry: true }
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > MAX_ARCHIVE_BYTES) return { code: 'archive_too_large' }
      chunks.push(chunk)
    }
    return { bytes: Buffer.concat(chunks) }
  } catch {
    return { retry: true }
  }
}

async function download(url) {
  const first = await downloadOnce(url)
  if (!first.retry) return first
  await sleep(2000)
  return downloadOnce(url)
}

function validate(archive, folder) {
  try {
    const output = execFileSync(process.env.VALIDATOR, [archive, folder], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return JSON.parse(output)
  } catch (error) {
    if (['ENOENT', 'EACCES'].includes(error.code)) throw error
    return { ok: false, code: 'archive_invalid', detail: `Validator failed: ${error.message}` }
  }
}

async function checkIssue(issue, folder) {
  const source = findSource(issue.body)
  if (source.code) return { ok: false, code: source.code }
  const file = await download(source.url)
  if (file.retry) return { ok: false, retry: true }
  if (file.code) return { ok: false, code: file.code }
  const archive = join(folder, 'package.ocpack')
  writeFileSync(archive, file.bytes)
  return validate(archive, folder)
}

export async function check(catalogDirectory, resultDirectory) {
  openCatalog(catalogDirectory)
  const published = new Set(readRecords(catalogDirectory).map(record => record.issue))
  const checked = []
  mkdirSync(resultDirectory, { recursive: true })
  for (const issue of await listIssues('package')) {
    if (published.has(issue.number)) continue
    if (isRejectedUnchanged(issue, await listComments(issue.number))) continue
    const folder = join(resultDirectory, String(issue.number))
    mkdirSync(folder)
    const result = await checkIssue(issue, folder)
    writeFileSync(join(folder, 'result.json'), JSON.stringify({ ...result, bodyHash: bodyHash(issue) }))
    // 只以 JSON 形式进日志：里面可能有包内路径。
    console.log(`#${issue.number} ${JSON.stringify({ ok: result.ok, code: result.code, detail: result.detail })}`)
    checked.push(issue.number)
  }
  // 总有一个文件，产物才不会是空的。
  writeFileSync(join(resultDirectory, 'checked.json'), JSON.stringify(checked))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await check('catalog', 'result')
