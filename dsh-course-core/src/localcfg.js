/**
 * 教师端「本地配置文件」—— 一个明文 txt，插件启动后直接读，不再来回填。
 *
 * ── 为什么要它（老师原话）──────────────────────────────────────────────
 *   「教师端的登录逻辑是有一个 txt 明文记录：githubAPI、模型API、以及课程位置、
 *     仓库 tag 等直接读取，避免来回反复（这是内部插件，安全环境可以保障）」
 *
 *   在此之前，凭据被刻意做成「只在内存里过一趟」：面板里每次推送都要重新粘贴
 *   GitHub token，模型 key 要去 DSH 的凭据库里配，课程位置要改环境变量或
 *   cip-workspace.txt，tag 要自己记。这套设计在「公开分发的插件」里是对的，
 *   但在**自己机器上的内部插件**里就变成了纯摩擦。
 *
 * ── 纪律（这条没被取消，只是换了个地方）────────────────────────────────
 *   · **密钥只留在本机**：这个文件不进任何仓库（.gitignore 里显式忽略），
 *     不写进 `.git/config`，也不出现在任何返回值/日志/界面里 ——
 *     对外只报 `hasGithubToken: true` 这种布尔量。
 *   · **读不到就是读不到**：文件缺失、某一行写坏，都如实返回 `warnings`，
 *     绝不退化成「悄悄用一个空 token 继续跑」。
 *   · 解析**必须是纯函数**（`parseLocalConfig`）：一个 key=value 的解析器最容易
 *     在「引号、行尾注释、BOM、Windows 路径里的冒号」这四件事上出错，而它一旦
 *     错，表现是「token 变成了半截」→ GitHub 回 401，看起来像 token 过期。
 *
 * ── 文件格式（一行一条，`#` 开头是注释）─────────────────────────────────
 *   github_token = ghp_xxx          # 推送/建仓用（面板里不再需要粘贴）
 *   model_api_key = sk-xxx          # 模型 API（启动脚本会注入到环境变量）
 *   workspace = C:\课\暑期课程       # 工作区根目录
 *   course_dir = C:\课\暑期课程      # 当前这门课（优先于 workspace）
 *   tag = v1.0.0                    # 公开仓钉住的版本（显示与核对用）
 *   public_repo = owner/repo        # 公开仓（学生 clone 的那个）
 *   private_repo = owner/repo       # 私有仓（提问/作业/草稿）
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 文件名：固定放在 DSH 的家目录下（与 github-API.txt 同处）。 */
export const LOCAL_CONFIG_NAME = 'course-teacher.txt'

/** 键名别名：中文输入法下很容易写成「githubAPI」，两种都认。 */
const ALIASES = {
  github_token: ['github_token', 'githubapi', 'github_api', 'token'],
  model_api_key: ['model_api_key', 'modelapi', 'model_api', 'api_key', 'apikey'],
  workspace: ['workspace', '工作区'],
  course_dir: ['course_dir', 'coursedir', 'course', '课程', '课程位置'],
  tag: ['tag', '仓库tag', '版本'],
  public_repo: ['public_repo', 'publicrepo', '公开仓'],
  private_repo: ['private_repo', 'privaterepo', '私有仓'],
  // 推送最多等多久（分钟）：到点判「超时」，不让界面无限转圈（见教师端 sweepPushJobs）
  push_timeout_min: ['push_timeout_min', 'pushtimeout', 'push_timeout', '推送超时', '推送超时分钟'],
}

/** 认得的规范键（其余键只记 warning，不报错 —— 手写文件里多写一行不该炸）。 */
const KNOWN = Object.keys(ALIASES)

/**
 * 配置文件路径。
 *
 * 顺序：`CIP_TEACHER_CONFIG`（测试与多开用）→ `$DSH_HOME/course-teacher.txt`
 * → `~/.dsh/course-teacher.txt`。用的是**第一个存在的**，不是第一个算出来的，
 * 这样「启动脚本注入了一个不存在的路径」不会把后面的真实文件挡住。
 */
export function localConfigCandidates(env) {
  const e = env || process.env
  // `CIP_TEACHER_CONFIG` 一设，就**只认它**（找不到 = 没有配置），不再往下回落。
  // 这是「显式指定」该有的语义，也是测试能把它隔离掉的前提：
  // 只「指到一个不存在的路径」却继续回落，等于没隔离 —— 开发机上永远读得到真配置。
  if (e.CIP_TEACHER_CONFIG) return [path.resolve(e.CIP_TEACHER_CONFIG)]
  const out = []
  const home = e.DSH_HOME ? path.resolve(e.DSH_HOME) : path.join(os.homedir(), '.dsh')
  out.push(path.join(home, LOCAL_CONFIG_NAME))
  const fallback = path.join(os.homedir(), '.dsh', LOCAL_CONFIG_NAME)
  if (!out.some((p) => path.resolve(p) === path.resolve(fallback))) out.push(fallback)
  return out
}

/** 去掉行尾注释。只在「空格 + #」时才切 —— Windows 路径里不会有这玩意，但值为 `a#b` 时不会误伤。 */
function stripTrailingComment(line) {
  const m = /\s#/.exec(line)
  return m ? line.slice(0, m.index) : line
}

/** 去掉一层引号（写文件的人很可能给路径加了引号）。 */
function unquote(v) {
  const s = String(v == null ? '' : v).trim()
  if (s.length >= 2) {
    const a = s[0]
    const b = s[s.length - 1]
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return s.slice(1, -1).trim()
  }
  return s
}

/**
 * 解析配置文本（**纯函数**，所有坑都在这里收口）。
 *
 * @param {string} text 文件内容
 * @returns {{values:object, warnings:string[]}}
 */
export function parseLocalConfig(text) {
  const values = {}
  const warnings = []
  const lines = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    if (!raw) continue
    const line = stripTrailingComment(raw).trim()
    if (!line || line[0] === '#' || line[0] === ';') continue
    // `key=value` 或 `key: value`。**只在第一个分隔符处切** ——
    // value 里可能出现盘符冒号（C:\...）与 URL（https://...），第二次切就毁了。
    let sep = line.indexOf('=')
    const colon = line.indexOf(':')
    if (sep < 0 || (colon >= 0 && colon < sep)) sep = colon
    if (sep <= 0) { warnings.push('第 ' + (i + 1) + ' 行不像 key=value，已忽略：' + raw.trim().slice(0, 60)); continue }
    const keyRaw = line.slice(0, sep).trim().toLowerCase()
    const value = unquote(line.slice(sep + 1))
    const canonical = KNOWN.find((k) => ALIASES[k].indexOf(keyRaw) >= 0) || ''
    if (!canonical) { warnings.push('第 ' + (i + 1) + ' 行的键不认识（' + keyRaw + '），已忽略'); continue }
    if (!value) { warnings.push('第 ' + (i + 1) + ' 行是空值（' + keyRaw + '），已忽略'); continue }
    values[canonical] = value
  }
  // 路径类：去掉引号与尾部分隔符（写成 `C:\课\` 也能用）
  for (const k of ['workspace', 'course_dir']) {
    if (values[k]) values[k] = values[k].replace(/[\\/]+$/, '') || values[k]
  }
  // `owner/repo` 两段都非空才收（写成半截会让推送目标变成一个不存在的仓）
  for (const k of ['public_repo', 'private_repo']) {
    if (values[k] && !/^[\w.-]+\/[\w.-]+$/.test(values[k])) {
      warnings.push(k + ' 应该是 owner/repo 的形状，现在写的是「' + values[k] + '」')
      delete values[k]
    }
  }
  return { values, warnings }
}

/**
 * 读配置（不抛异常：文件不在、读不了，都是**正常状态** —— 新机器上本来就没有）。
 *
 * @param {object} [opts] `{ env, fsImpl }`（测试用）
 * @returns {{path:string,found:boolean,githubToken:string,modelApiKey:string,workspace:string,courseDir:string,tag:string,publicRepo:string,privateRepo:string,warnings:string[],tried:string[]}}
 */
export function readLocalConfig(opts) {
  const o = opts || {}
  const env = o.env || process.env
  const fsMod = o.fsImpl || fs
  const tried = localConfigCandidates(env)
  const empty = {
    path: '', found: false, githubToken: '', modelApiKey: '', workspace: '',
    courseDir: '', tag: '', publicRepo: '', privateRepo: '', warnings: [], tried,
    // 原始键值（含未来新增的键，比如 push_timeout_min）。
    // ⚠️ 这里含密钥 —— 只有 readLocalConfig 会带它，localConfigView 永远不带。
    values: {},
  }
  for (const p of tried) {
    let text = ''
    try {
      if (!fsMod.existsSync(p)) continue
      text = fsMod.readFileSync(p, 'utf8')
    } catch (e) {
      continue
    }
    const parsed = parseLocalConfig(text)
    const v = parsed.values
    return {
      path: p,
      found: true,
      githubToken: String(v.github_token || '').trim(),
      modelApiKey: String(v.model_api_key || '').trim(),
      workspace: String(v.workspace || '').trim(),
      courseDir: String(v.course_dir || '').trim(),
      tag: String(v.tag || '').trim(),
      publicRepo: String(v.public_repo || '').trim(),
      privateRepo: String(v.private_repo || '').trim(),
      warnings: parsed.warnings,
      tried,
      values: parsed.values,
    }
  }
  return empty
}

/**
 * 给界面/日志看的**安全视图**：一个密钥字段都没有。
 *
 * 为什么要专门写一个函数而不是在调用处挑字段：以后加字段时，
 * 「顺手把 token 也塞进返回里」是最容易发生的泄漏方式。只允许从这里出去。
 */
export function localConfigView(opts) {
  const c = readLocalConfig(opts)
  return {
    path: c.path,
    found: c.found,
    hasGithubToken: !!c.githubToken,
    hasModelApiKey: !!c.modelApiKey,
    workspace: c.workspace,
    courseDir: c.courseDir,
    tag: c.tag,
    publicRepo: c.publicRepo,
    privateRepo: c.privateRepo,
    warnings: c.warnings,
    tried: c.tried,
  }
}
