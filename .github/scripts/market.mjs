// 集市的规则，全是纯函数：不碰网络、文件和 git。

import { createHash } from 'node:crypto'

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const BOT_LOGIN = 'github-actions[bot]'

export const sha256 = data => createHash('sha256').update(data).digest('hex')
export const bodyHash = issue => sha256(issue.body ?? '')
export const coordinateOf = item => `${item.author}/${item.name}@${item.version}`
export const hasLabel = (issue, name) => issue.labels.some(label => label.name === name)

// ---- 从 Issue 正文里取内容 ----

const SEGMENT = String.raw`[\w.~%+-]+`
const SOURCE_PATTERNS = [
  new RegExp(String.raw`^https://github\.com/user-attachments/files/\d+/${SEGMENT}\.(?:zip|ocpack)$`, 'i'),
  new RegExp(String.raw`^https://github\.com/${SEGMENT}/${SEGMENT}/releases/download/${SEGMENT}/${SEGMENT}$`, 'i'),
]

/** 正文里唯一的一个来源地址；没有或不止一个时返回错误代码。 */
export function findSource(body) {
  const tokens = (body ?? '').match(/https:\/\/github\.com\/[\w.~%+/?#=&:@-]+/gi) ?? []
  const urls = new Set(tokens
    .map(token => token.replace(/[.?:]+$/, ''))
    // URL 归一化后变了样，说明里面有 `..` 之类的路径段。
    .filter(url => SOURCE_PATTERNS.some(pattern => pattern.test(url)) && new URL(url).href === url))
  if (urls.size === 0) return { code: 'source_missing' }
  if (urls.size > 1) return { code: 'source_ambiguous' }
  return { url: [...urls][0] }
}

const SLUG = /^(?!.*--)[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/
const VERSION = /^(?=.{5,64}$)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/

const isIdentity = item => SLUG.test(item.author) && SLUG.test(item.name) && VERSION.test(item.version)

/** 撤下表单里的坐标：正文中恰好有一行是坐标。 */
export function findCoordinate(body) {
  const found = (body ?? '').split('\n').flatMap(line => {
    const match = /^([^/@]+)\/([^/@]+)@([^/@]+)$/.exec(line.trim().replace(/^`|`$/g, ''))
    if (!match) return []
    const item = { author: match[1].toLowerCase(), name: match[2].toLowerCase(), version: match[3] }
    return isIdentity(item) ? [coordinateOf(item)] : []
  })
  return found.length === 1 ? found[0] : null
}

// ---- 校验结果 ----

const isText = (value, max) => typeof value === 'string' && [...value].length <= max && !/\p{Cc}/u.test(value)
const isEntry = entry => SLUG.test(entry.key) && isText(entry.title, 80)

/** 校验任务的产物只当数据看：逐字段重新检查，只取认识的字段。 */
export function readResult(raw) {
  const { author, name, version, title, description, license, fingerprint, cover } = raw
  const fonts = raw.fonts.map(({ key, title }) => ({ key, title }))
  const iconSeries = raw.iconSeries.map(({ key, title, count }) => ({ key, title, count }))
  const valid = isIdentity(raw)
    && isText(title, 80) && isText(description, 500) && isText(license, 64)
    && /^[0-9a-f]{64}$/.test(fingerprint)
    && (cover === undefined || /^cover\.(png|jpe?g|webp|gif|avif|svg)$/.test(cover))
    && fonts.every(isEntry)
    && iconSeries.every(entry => isEntry(entry) && Number.isSafeInteger(entry.count) && entry.count >= 0)
  if (!valid) throw new Error('Unexpected validator result')
  return { author, name, version, title, description, license, fingerprint, cover, fonts, iconSeries }
}

// ---- 发布与撤下 ----

const byPublication = (left, right) => (
  left.publishedAt < right.publishedAt ? -1
    : left.publishedAt > right.publishedAt ? 1
      : left.issue - right.issue
)

/** 同坐标的记录，不分大小写；撤下的也算占用。 */
export function findRecord(records, coordinate) {
  return records.find(record => coordinateOf(record).toLowerCase() === coordinate.toLowerCase())
}

/** 作者名的主人：第一个用它发布的账号；还没人用过时是 undefined。 */
export function authorOwner(records, author) {
  return records.filter(record => record.author === author).sort(byPublication)[0]?.contributorId
}

/** 撤下请求指向哪条记录，请求者是不是发布者本人；读不出来时返回错误代码。 */
export function findWithdrawal(records, body, userId) {
  const coordinate = findCoordinate(body)
  if (!coordinate) return { code: 'coordinate_invalid' }
  const record = findRecord(records, coordinate)
  return record ? { record, isPublisher: record.contributorId === userId } : { code: 'not_found' }
}

export function buildIndex(records) {
  const packages = new Map()
  for (const record of records.filter(record => !record.withdrawn).sort(byPublication)) {
    const { author, name, contributor, contributorId, withdrawn, ...version } = record
    const key = `${author}/${name}`
    const versions = packages.get(key)?.versions ?? []
    packages.set(key, { author, name, contributor, versions: [...versions, version] })
  }
  const sorted = [...packages.keys()].sort().map(key => packages.get(key))
  return { schema: 1, packages: sorted }
}

// ---- 给投稿者的话 ----

const REASONS = {
  source_missing: [
    '没有找到素材包文件。请把 .ocpack 改名为 .zip 后拖进来，或填写 GitHub Release 的下载地址。',
    'No package file was found. Attach the .ocpack renamed to .zip, or give a GitHub Release download address.',
  ],
  source_ambiguous: [
    '找到了不止一个素材包文件。一个 Issue 只能投一个素材包，请只保留一个附件或下载地址。',
    'More than one package file was found. Keep a single attachment or download address per issue.',
  ],
  source_not_found: [
    '下载地址打不开，请确认文件存在并且公开。',
    'The download address does not work. Make sure that the file exists and is public.',
  ],
  archive_too_large: ['素材包超过 64 MiB。', 'The package is larger than 64 MiB.'],
  archive_invalid: [
    '文件不是有效的 .ocpack。请从 OpenCard 重新导出，不要自行重新压缩。',
    'The file is not a valid .ocpack. Export it from OpenCard again and do not repack it.',
  ],
  fingerprint_missing: [
    '素材包里没有有效的指纹。请从 OpenCard 重新导出。',
    'The package has no valid fingerprint. Export it from OpenCard again.',
  ],
  fingerprint_mismatch: [
    '素材包的内容和它的指纹对不上，可能在导出后被改过。请从 OpenCard 重新导出。',
    'The content does not match the fingerprint, so it may have been changed after export. Export it from OpenCard again.',
  ],
  manifest_invalid: [
    '素材包的清单读不出来。请从 OpenCard 重新导出。',
    'The package manifest cannot be read. Export it from OpenCard again.',
  ],
  identity_invalid: [
    '作者名或包名不合规：只能用小写字母、数字和 `.` `_` `-`，首尾是字母或数字，不能有连续的 `-`，最长 64 个字符。',
    'The author or package name is invalid: use lowercase letters, digits, `.`, `_` and `-`, start and end with a letter or digit, no consecutive `-`, 64 characters at most.',
  ],
  version_invalid: [
    '版本号不合规：请用 `1.2.3` 或 `1.2.3-beta.1` 这样的写法。',
    'The version is invalid: write it like `1.2.3` or `1.2.3-beta.1`.',
  ],
  title_too_long: ['标题超过 80 个字符。', 'The title is longer than 80 characters.'],
  description_too_long: ['描述超过 500 个字符。', 'The description is longer than 500 characters.'],
  license_too_long: ['许可证超过 64 个字符。', 'The license is longer than 64 characters.'],
  duplicate: [
    '这个版本已经发布过。发布后的版本不能替换，撤下后也不能重用，请提高版本号。',
    'This version has already been published. It cannot be replaced, or reused after withdrawal. Raise the version number.',
  ],
  author_taken: [
    '这个作者名属于另一个 GitHub 账号，请换一个作者名。',
    'This author name belongs to another GitHub account. Choose a different one.',
  ],
}

const rejectionMarker = hash => `<!-- ocpack:rejected ${hash} -->`

export function rejectionComment(code, hash, coordinate) {
  const [chinese, english] = REASONS[code] ?? REASONS.archive_invalid
  return [
    ...(coordinate ? [`\`${coordinate}\``, ''] : []),
    `没有发布：${chinese}`,
    `Not published: ${english}`,
    '',
    '编辑这个 Issue 的正文后会自动重新检查。',
    'Edit the text of this issue and it will be checked again.',
    '',
    rejectionMarker(hash),
  ].join('\n')
}

export const RETRY_COMMENT = [
  '暂时没能下载文件，下次运行时会自动重试，也可以编辑这个 Issue 立即重试。',
  'The file could not be downloaded for now. It is retried on the next run, or as soon as you edit this issue.',
].join('\n')

export const publishedComment = coordinate => [
  `\`${coordinate}\` 已发布，几分钟后会出现在素材包集市里。`,
  `\`${coordinate}\` is published and will show up in the market within a few minutes.`,
].join('\n')

export const withdrawnComment = coordinate => [
  `\`${coordinate}\` 已撤下。这个版本号不能再用。`,
  `\`${coordinate}\` is withdrawn. This version number cannot be used again.`,
].join('\n')

const WITHDRAW_PROBLEMS = {
  coordinate_invalid: [
    '没有读到坐标，请按 `author/name@1.0.0` 的写法重新提交一份。',
    'No coordinate was found. Submit a new form with a coordinate like `author/name@1.0.0`.',
  ],
  not_found: ['集市里没有这个版本。', 'There is no such version in this market.'],
  not_allowed: [
    '只有发布者本人或仓库维护者可以撤下这个版本。',
    'Only its publisher or a maintainer of this repository can withdraw this version.',
  ],
}

export const withdrawProblemComment = code => WITHDRAW_PROBLEMS[code].join('\n')

/** 只认机器人自己写的评论，别人抄一份标记没有用。 */
export const botComments = comments => comments.filter(comment => comment.user?.login === BOT_LOGIN)

/** 被退回之后正文没有变过，就不用再查。维护者去掉 `needs-fix` 再手动运行 Catalog 可以强制重查。 */
export function isRejectedUnchanged(issue, comments) {
  if (!hasLabel(issue, 'needs-fix')) return false
  const last = botComments(comments).findLast(comment => comment.body.includes('<!-- ocpack:rejected '))
  return last?.body.includes(rejectionMarker(bodyHash(issue))) ?? false
}
