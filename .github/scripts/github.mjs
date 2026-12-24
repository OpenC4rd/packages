// GitHub API 和 catalog 分支的薄封装。

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { botComments, buildIndex } from './market.mjs'

const repository = () => process.env.GITHUB_REPOSITORY
const toJson = value => `${JSON.stringify(value, null, 2)}\n`

/** GET 遇到临时错误会重试；写操作不重试，留给下一次运行补完。 */
export async function api(method, path, { body, allow = [] } = {}) {
  const url = path.startsWith('https://') ? path : `${process.env.GITHUB_API_URL}/repos/${repository()}${path}`
  const binary = Buffer.isBuffer(body)
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        'content-type': binary ? 'application/octet-stream' : 'application/json',
        'x-github-api-version': '2022-11-28',
      },
      body: body && !binary ? JSON.stringify(body) : body,
      signal: AbortSignal.timeout(180_000),
    }).catch(error => ({ ok: false, status: 0, text: async () => String(error) }))
    if (response.ok) return response.status === 204 ? null : response.json()
    if (allow.includes(response.status)) return null
    const transient = response.status === 0 || response.status === 429 || response.status >= 500
    if (method !== 'GET' || !transient || attempt === 3) {
      throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(await response.text())}`)
    }
    await sleep(attempt * 1000)
  }
}

async function listAll(path) {
  const items = []
  for (let page = 1; ; page += 1) {
    const batch = await api('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

/** 按编号从小到大；先投的先处理。 */
export async function listIssues(label, state = 'open') {
  const issues = await listAll(`/issues?labels=${label}&state=${state}&sort=created&direction=asc`)
  return issues
    .filter(issue => !issue.pull_request && issue.user)
    .sort((left, right) => left.number - right.number)
}

export const listComments = number => listAll(`/issues/${number}/comments`)

/** 上次运行可能停在评论之后，所以内容相同的最后一条不重复发。 */
export async function commentOnce(number, body) {
  const last = botComments(await listComments(number)).at(-1)
  if (last?.body !== body) await api('POST', `/issues/${number}/comments`, { body: { body } })
}

export const addLabel = (number, label) => api('POST', `/issues/${number}/labels`, { body: { labels: [label] } })
export const removeLabel = (number, label) => api('DELETE', `/issues/${number}/labels/${label}`, { allow: [404] })
export const closeIssue = (number, reason) => (
  api('PATCH', `/issues/${number}`, { body: { state: 'closed', state_reason: reason } })
)

export async function isMaintainer(issue) {
  if (['OWNER', 'MEMBER', 'COLLABORATOR'].includes(issue.author_association)) return true
  const login = encodeURIComponent(issue.user.login)
  const access = await api('GET', `/collaborators/${login}/permission`, { allow: [404] })
  return ['admin', 'maintain', 'write'].includes(access?.permission)
}

const releaseTag = number => `issue-${number}`
const findRelease = number => api('GET', `/releases/tags/${releaseTag(number)}`, { allow: [404] })

/** 建 Release 并放上归档，返回下载地址。上次留下一半的 Release 直接接着用。 */
export async function publishRelease(number, coordinate, fileName, bytes) {
  const release = await findRelease(number) ?? await api('POST', '/releases', {
    body: {
      tag_name: releaseTag(number),
      name: coordinate,
      body: `\`${coordinate}\`\n\n#${number}`,
      make_latest: 'false',
    },
  })
  for (const asset of release.assets) await api('DELETE', `/releases/assets/${asset.id}`, { allow: [404] })
  const uploadUrl = release.upload_url.replace(/\{.*$/, '')
  const asset = await api('POST', `${uploadUrl}?name=${encodeURIComponent(fileName)}`, { body: bytes })
  return asset.browser_download_url
}

export async function deleteRelease(number) {
  const release = await findRelease(number)
  if (release) await api('DELETE', `/releases/${release.id}`, { allow: [404] })
  // 标签不存在时 GitHub 回 422。
  await api('DELETE', `/git/refs/tags/${releaseTag(number)}`, { allow: [404, 422] })
}

// ---- catalog 分支 ----

function git(directory, ...args) {
  const token = Buffer.from(`x-access-token:${process.env.GITHUB_TOKEN}`).toString('base64')
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${process.env.GITHUB_SERVER_URL}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${token}`,
    },
  })
}

/** 把 catalog 分支取到一个空目录。分支还不存在就从空的开始；其他失败一律抛出，不能当成空的。 */
export function openCatalog(directory) {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '-q', '-b', 'catalog')
  git(directory, 'remote', 'add', 'origin', `${process.env.GITHUB_SERVER_URL}/${repository()}.git`)
  if (git(directory, 'ls-remote', 'origin', 'refs/heads/catalog').trim()) {
    git(directory, 'fetch', '-q', '--depth=1', 'origin', 'catalog')
    git(directory, 'reset', '-q', '--hard', 'FETCH_HEAD')
  }
}

export function readRecords(directory) {
  const folder = join(directory, 'records')
  if (!existsSync(folder)) return []
  return readdirSync(folder)
    .filter(name => /^\d+\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(folder, name), 'utf8')))
}

/** 写回全部记录和索引；有变化才提交，从不强推。 */
export function saveCatalog(directory, records) {
  mkdirSync(join(directory, 'records'), { recursive: true })
  for (const record of records) writeFileSync(join(directory, 'records', `${record.issue}.json`), toJson(record))
  writeFileSync(join(directory, 'index.json'), toJson(buildIndex(records)))
  git(directory, 'add', '-A')
  if (!git(directory, 'status', '--porcelain')) return
  git(
    directory,
    '-c', 'user.name=github-actions[bot]',
    '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit', '-q', '-m', 'Update catalog',
  )
  git(directory, 'push', '-q', 'origin', 'HEAD:refs/heads/catalog')
}
