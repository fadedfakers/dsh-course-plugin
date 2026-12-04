/**
 * dsh-course-core —— 学生端与教师端两个插件共享的宿主内核
 *
 * 为什么要有这个包：
 *   学生端和教师端必须是**两个可独立安装的插件**（各自的侧栏入口、各自的
 *   /cip-stu、/cip-tea 路由前缀）。但两边要做的事有大量重叠：解析课程结构索引、
 *   读课件、读教案、调模型、读写问题条目、按教案批改。
 *   如果各自复制一份，任何一处修 bug 都要改两遍，而且必然漂移 —— 这个项目里
 *   已经吃过一次亏（客户端和宿主对 m.file 的理解不一致，导致所有图片都加载不出来）。
 *
 * ⚠️ 路由前缀为什么必须是两个（这是 DSH 的硬约束，不是设计偏好）：
 *   webServer.register 对重复的 (kind, path) 会**直接抛错** ——
 *   路由模式属于「组合级契约」，撞车就是配置错误。
 *   所以两个插件各带自己的前缀，也正因为前缀不同，它们**可以装在同一个
 *   DSH 进程里同时运行**，这正是老师想在一台机器上对测两端的前提。
 *
 * 公共数据面（设计原则.md 第 2/3 条）：
 *   两个插件通过**同一个课程工作区目录**交换数据。工作区可以是：
 *     · 老师机：私有工作区（含全部模块、全部学生数据）
 *     · 学生机：clone 下来的公开仓（只含已发布内容）
 *   目录分工（每个位置只有一个写入方，因此不会互相覆盖）：
 *     课程问题池/公共/            老师写（策展后），学生读
 *     课程问题池/学生/<学号>/      该学生自己写，老师读
 *     作业提交/<学号>/            该学生自己写，老师读
 *     课程中心/                   课程数据（公开仓分发）
 */
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
// 缓存层：派生数据（课程树 / 提交清单）的加速。单一事实来源仍是磁盘原始文件，
// 条目按来源 mtime+size 失效；缓存坏了只会退化成重算，不会让面板出错。
import { cached, statOf, sameStat, clearCache, cacheInfo, cacheDir } from './cache.js'
// L1「可配置」：这门课的形状（章节名/目录名/词表/教案骨架）从课程配置解析，
// 读不到就用内置默认值 —— 默认值就是这门课原来的形状。
import { resolveLayout, layoutReport } from './layout.js'
// 版本控制信息：这套面板与课程内容是哪个版本发出去的（老师要据此给学生一条克隆命令）
import { versionInfo, versionSummary } from './version.js'
// 教师端本地配置（明文 txt）：课程位置/仓库 tag/凭据都由它来，见 localcfg.js 顶部。
import { readLocalConfig, localConfigView } from './localcfg.js'
// 仓库事实（读 .git/config 与 HEAD）+ 两个解析器。
// ⚠️ `parseAheadBehind` 必须是**严格锚定**的那一版（见 repo.js 的注释：
//    宽松正则会从提交日期里抓出"领先 8、落后 19"，而看起来毫无破绽）。
import { readRepoState, parseAheadBehind, parseChangedPaths } from './repo.js'
// 首次启动向导的**判断**部分（纯函数）：地址解析、默认落点、目录现状、能不能往下走。
// 动作部分（起 git、写文件）在本文件 createCore 里的 `setup.*`，因为要用到运行时知识。
import {
  parseRepoInput, defaultTargetDir, inspectTarget, judgeTarget, WORKSPACE_MARKER,
  courseConfigFromIndex, cloneArgs, versionArgs, explainCloneOutput,
  buildEnrollText, parseEnrollText,
  parseGitProgress, phaseLabel,
} from './setup.js'
// 媒体的取用策略（本地优先 → 远程回退 → 落缓存）。纯函数放这里，
// 真正的 fetch / 写盘在 createCore 的 registerMedia 里。
import { validateMediaBase, mediaRemoteUrl, mediaCachePath, looksLikeMedia, contentTypeOf, fetchMediaResumable } from './media.js'
// 「资料」清单：课件原件 / 讲义 PDF / 数据集怎么给学生（读清单、判类型、定预览方式）。
// 见 resources.js 顶部的长注释 —— 它回答的是老师那句「资料放哪、学生从哪连」。
import { normalizeManifest, previewTarget, slidesJump, sizeText, MATERIAL_KINDS } from './resources.js'
// 起子进程并**收回输出**（git / 发布工具）。用它而不是 spawnSync 的 encoding：
// 沙箱不给管道，带 encoding 的 spawnSync 一律 EPERM 且不抛异常。
import { runCaptured, runOutput, runExitCode } from './run.js'

// ── 工作区解析 ────────────────────────────────────────────────
/**
 * 兜底工作区。**故意留空** —— 这条改动是「通用插件」的地基。
 *
 * 这里原来写的是 `'C:\\Users\\Administrator\\Desktop\\暑期课程'`，也就是**教师机
 * 的绝对路径**。它有两个后果，第二个更坏：
 *   ① 换一台机器必然落空（学生机、新电脑、CI 都是）；
 *   ② **在教师本机上它恰好存在**，于是「一个候选都没通过校验」那条分支
 *      永远走不到 —— 提示写坏了、向导没接上，都不会有人发现。
 *
 * 现在留空，解析链就只剩「用户真的配过」的来源（环境变量 / 配置文件）。
 * 一台没配过的新机器会**如实**得到 resolved:false，界面据此走向导。
 * 留空时**不再把工作目录当兜底**（那等于换了个写死的路径，只是更难查）。
 *
 * 导出保留：verify-workspace-unresolved.mjs 用它判断「本机还有没有内置兜底」，
 * 并据此选测哪条分支。它现在不该是一个真实存在的目录。
 */
const DEFAULT_WORKSPACE = ''

export function readWorkspaceFile(p) {
  try {
    const t = fs.readFileSync(p, 'utf8').trim()
    if (!t) return null
    const first = t.split(/\r?\n/).map((l) => l.replace(/^\uFEFF/, '').trim())
      .find((l) => l && l[0] !== '#' && l[0] !== ';')
    return first || null
  } catch (e) { return null }
}

/**
 * ── 工作区解析（支持多课程）─────────────────────────────────────────────
 *
 * 老师同时任教多门课，学生也各上各的课，所以「工作区」要能区分课程。
 *
 * 目录形状（推荐的共享式布局）：
 *
 *   <根>/                          共享课程内容：课件、预览图、插件、教案、教学大纲
 *     课程中心/课程结构索引.json
 *     课程/<课程码>/                每门课**只有私有数据**（体积很小：问题池 + 作业提交）
 *       课程问题池/公共|学生/
 *       作业提交/<学号>/
 *
 * 为什么共享内容不按课程复制：实测这门课的共享内容是 **105 MB / 489 文件**，
 * 而每门课的私有数据只有 **0.3 MB**。按课程复制共享内容，装 5 门课就是 500 MB
 * 的重复，且任何一次课件更新都要重复 5 遍。共享内容留在根目录，
 * 由发布工具把它写进每个课程的公开仓。
 *
 * 解析顺序（每一级都验证「像不像课程工作区」）：
 *   1. CIP_COURSE_DIR    直接指定课程目录（最高优先级，测试与多开都用它）
 *   2. CIP_WORKSPACE + CIP_COURSE_CODE   根目录 + 课程码 → <根>/课程/<码>
 *   3. CIP_WORKSPACE     旧布局：根目录本身就是一个课程
 *   4. 配置文件 → 内置默认值（同上两种形状都试）
 *
 * 兼容旧布局是刻意的：本次改动之前所有数据都在「根目录即课程」的形状里，
 * 直接要求迁移会让「改一行代码就跑不起来」。两种形状都能跑，
 * 迁移就能作为**独立的一步**去做与验证。
 */
export const COURSE_HOME_DIR = '课程'

/**
 * **每门课私有**的数据目录/文件。
 *
 * 为什么需要这份清单，而不是只靠「文件在哪」判断（见下面 abs() 的注释）：
 *   判据「课程目录里有这一项就用课程目录」对**已经存在**的东西是准的，
 *   但对**还没被创建**的东西是错的 —— 第一次写之前谁都不存在，于是落到了
 *   工作区根目录；而落下去之后它就在根目录里「存在」了，从此这门课的所有
 *   私有数据都跟着去了根目录。多课程共享式布局下，这等于把 A 班的答题
 *   和 B 班的混在一起，而且一切看起来都正常。
 *
 * 所以：这几项**永远**归课程目录，其余仍按「文件在哪」判断（课件、教案、
 * 结构索引是共享内容，必须留在根目录，不能一刀切）。
 * 新增私有数据目录时记得加进来 —— 加漏的症状就是上面那种「静默混课」。
 */
export const PRIVATE_RELS = ['课程问题池', '作业提交', '教案草稿', '课程配置.json', '学生名册.json', '我的身份.json', '资料.json', '资料']

/**
 * 一个目录「像不像课程工作区」。
 *
 * ⚠️ 判据是**结构索引文件**，不是「有 课程中心/ 目录」。
 *    踩过：课程目录里放了一份 课程配置.json（在 课程中心/ 下），
 *    于是那个课程目录自己满足「有课程中心」→ 解析时被当成工作区选走，
 *    结果「共享内容在根目录」这条布局完全失效（测试第 2/3/4 组全红）。
 *    结构索引是每门课唯一的骨架文件，拿它当判据最不容易误判。
 */
function looksLikeWorkspace(abs) {
  return fs.existsSync(path.join(abs, '课程中心', '课程结构索引.json'))
}

/** 列出根目录下所有课程（<根>/课程/<课程码>/）。 */
export function listCourses(rootAbs) {
  const base = path.join(rootAbs, COURSE_HOME_DIR)
  const out = []
  try {
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const dir = path.join(base, e.name)
      // 配置放在课程目录**根部**，不放进 课程中心/ ——
      // 课程中心/ 是全校共享内容（索引、课件），往里面放每门课的东西会让
      // 「课程目录」看起来也像个工作区，解析时就会选错。
      const cfgFile = path.join(dir, '课程配置.json')
      let title = ''
      try { title = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).title || '' } catch (err) { /* 没有配置就用目录名 */ }
      out.push({ code: e.name, dir, title, hasConfig: !!title })
    }
  } catch (e) { /* 没有「课程」目录就是单课程布局 */ }
  return out.sort((a, b) => a.code.localeCompare(b.code))
}

/**
 * 解析课程工作区。
 *
 * @param {{defaultWorkspace?: string}} [opts]
 *        defaultWorkspace：最后一道兜底的目录。**只给测试用**。
 *        为什么要留这个口子：兜底值是 `DEFAULT_WORKSPACE`（教师机绝对路径），
 *        在教师本机上恰好存在，于是「所有候选都落空」那条分支**永远走不到** ——
 *        想验它就必须能在不改真实目录的前提下把兜底换掉。
 *        踩过的坑：试过用 Rename-Item 把真实工作区临时改名来制造落空，
 *        被系统拒绝（目录被运行中的 DSH 占着）—— 所以改成注入，不再动真实目录。
 */
export function resolveWorkspace(opts = {}) {
  // 兜底值：显式传进来的优先（测试用），否则内置那个（现在是空串）。
  // ⚠️ 空串 = **没有兜底**，必须当成「不加这个候选」而不是「把当前目录当兜底」——
  //    path.resolve('') 会得到进程的工作目录，那等于又写死一个路径，
  //    而且是「运行 DSH 时恰好站在哪」这种更难查的写死。
  const defaultWorkspace = opts.defaultWorkspace !== undefined ? opts.defaultWorkspace : DEFAULT_WORKSPACE
  const tried = []
  /** 候选：[说明, 目录, 课程码]；课程码为空表示「这个目录本身就是课程」 */
  const candidates = []
  const push = (how, dir, code) => candidates.push([how, dir, code || ''])

  // 1. 直接指定课程目录
  if (process.env.CIP_COURSE_DIR) push('环境变量 CIP_COURSE_DIR', process.env.CIP_COURSE_DIR, '')

  // 1b. 本地配置文件（`~/.dsh/course-teacher.txt`）：
  //     老师的要求是「课程位置直接读取，不要来回改环境变量」。
  //     ⚠️ 优先级必须**低于**所有环境变量（CIP_COURSE_DIR / CIP_WORKSPACE）：
  //        显式环境变量是"这一次就要它"的意思，测试与多开也都靠它；
  //        配置文件是"平时用这个"。第一版把它排在 CIP_WORKSPACE 前面，
  //        路由校验立刻红了 —— 设了 CIP_WORKSPACE 临时目录，却被真实配置挡住。
  const localCfg = readLocalConfig()
  const cfgCourse = localCfg.courseDir || ''
  const cfgRoot = localCfg.workspace || ''

  // 2/3/4. 工作区来源，**严格按这个顺序**（显式 env > 本地配置 > 指针文件 > 内置兜底）：
  //   · 环境变量是「这一次就要它」：测试、多开、临时指路都靠它；
  //   · 本地配置（course-teacher.txt）才是老师平时改的那一处；
  //   · cip-workspace.txt 是向导写的那份，最后兜底。
  // 每个"根"都要先试 课程/<码> 子目录、最后才试根目录本身 —— 共享式布局里
  // 根目录也有 课程中心/（共享内容），顺序反了就永远选不到子课程。
  const codes = []
  if (process.env.CIP_COURSE_CODE) codes.push(process.env.CIP_COURSE_CODE)

  /** 最后试过的那个"根"：一个候选都没通过时，它比"配置文件路径"更像答案。 */
  let lastRootDir = ''
  const pushRoot = (how, root) => {
    const absRoot = path.resolve(root)
    lastRootDir = absRoot
    for (const code of codes) push(how + ' + 课程码 ' + code, absRoot, code)
    const found = listCourses(absRoot)
    for (const c of found) push(how + ' → 课程/' + c.code, absRoot, c.code)
    // 兜底：旧的「根目录本身就是课程」布局
    if (!found.length) push(how + '（单课程布局）', absRoot, '')
  }

  if (process.env.CIP_WORKSPACE) pushRoot('环境变量 CIP_WORKSPACE', process.env.CIP_WORKSPACE)
  // cfgCourse 是「这个目录本身是课程」，与 CIP_COURSE_DIR 同义
  if (cfgCourse) push('本地配置 course_dir', cfgCourse, '')
  if (cfgRoot) pushRoot('本地配置 workspace', cfgRoot)
  const wf = process.env.CIP_WORKSPACE_FILE || path.join(os.homedir(), '.dsh', 'cip-workspace.txt')
  const fromFile = readWorkspaceFile(wf)
  if (fromFile) pushRoot('配置文件 ' + wf, fromFile)
  // 内置兜底只在**真的配了一个**时才进候选（见 DEFAULT_WORKSPACE 的注释：
  // 它现在是空串，一台没配过的新机器不该被塞进任何一个目录）。
  if (defaultWorkspace) pushRoot('内置默认值', defaultWorkspace)
  for (const [how, dir, code] of candidates) {
    const abs = code ? path.join(path.resolve(dir), COURSE_HOME_DIR, code) : path.resolve(dir)
    let target = abs
    // 课程目录里没有共享内容时，向上一层找（共享式布局里课程中心在根目录）。
    // 必须**逐级向上**找，不能只看一层 —— 根/课程/<码>/ 与 根/ 之间可能还有中间层。
    let hops = 0
    while (!looksLikeWorkspace(target) && hops < 3) {
      const up = path.dirname(target)
      if (up === target) break
      target = up; hops += 1
    }
    if (!looksLikeWorkspace(target)) continue
    const shared = target !== abs
    const label = how + ' → ' + target + (shared ? '（共享内容在上层）' : '')
    tried.push(label + ' ✓')
    return { dir: target, courseDir: abs, courseCode: code, how: label, tried, shared, resolved: true }
  }

  // ── 一个候选都没通过校验：**必须说人话，不能静默给一个不存在的目录** ──────────
  //
  // 谁会走到这里（**这条分支现在已经变成常态了，不再是"教师机上永远走不到"**）：
  // 兜底值 `DEFAULT_WORKSPACE` 以前是教师机的绝对路径，在教师本机上恰好存在，
  // 于是这条分支永远命不中 —— 换一台机器（新电脑、学生机、CI）就必然落空，
  // 而落空的表现过去是「面板空着、一句提示都没有」。现在兜底是空串，
  // **一台没配过工作区的机器就会如实走到这里**，界面据此进首次启动向导。
  //
  // 踩过的坑：原来的实现是
  //     return { dir: path.resolve(first[1]), how: first[0] + '（未验证）' }
  // 即「把第一个候选**原样**当成答案，只在文案里加个括号」。后果是插件带着一个
  // 不存在的目录继续往下跑：面板空着、没有任何一处报错，老师只能靠猜。
  //
  // 现在：dir 仍然给一个**能安全拼接的字符串**（保持向后兼容，避免下游 path.join 崩），
  // 但把「没解析成功」变成**机器可判的字段** resolved:false。
  //
  // ⚠️ 没有任何候选时**不能**回落到 `path.resolve('')` —— 那是进程的工作目录，
  //    等于又写死一个「运行时恰好站在哪」的路径，比原来那个更难查。
  //    所以这里落到**配置文件名本身**（一个明确不存在、且能安全拼接的路径）。
  // 注意：这里不能再引用 `roots`（改成 pushRoot 之后它已经不存在了）。
  // 优先落到「本地配置里写的课程位置」，其次是指针文件本身 —— 两者都明确不存在或
  // 未通过校验，能安全拼接，也不会变成「进程恰好站在哪」。
  // 顺序有讲究：最后试过的那个「根」比配置文件路径更像答案 —— 它是用户**真的配过**的
  // 目录，只是缺 课程结构索引.json（例如刚 clone 下来还没装全）。退到"配置文件路径"
  // 只在连根都没有时发生（新机器）。这条曾经写错一次：媒体探针的假工作区没有索引文件，
  // 靠这一档兜底才跑得起来，改成只回落到文件路径后它 18 条断言集体变红。
  const fallback = lastRootDir || cfgCourse || cfgRoot || wf
  return {
    dir: path.resolve(fallback),
    courseDir: path.resolve(fallback),
    courseCode: '',
    how: '未找到课程工作区（所有候选都没通过校验）',
    tried,
    shared: false,
    resolved: false,
    // 失败时提示里要给出**可照抄**的修复办法，所以把兜底值也带上
    defaultWorkspace,
    /** 没配过时该往哪写：界面上的首次启动向导要用它 */
    workspaceFile: wf,
  }
}

// ── 常量 ──────────────────────────────────────────────────────
/**
 * git 本体在哪。
 *
 * ⚠️ 教师机上 git 在 `D:\Git\cmd\git.exe`，而**它未必在 PATH 里** ——
 *    面板进程是 DSH 拉起来的，继承的是 DSH 自己的环境。只写 'git' 会得到
 *    ENOENT，报出来却是「找不到 git」，明明装了。
 *    所以先试写死的路径，再回落 PATH 里的 `git`。
 */
/** git 可执行文件（见 gitBin 的注释：`CIP_GIT_BIN` 只给断言用） */
export function gitBin() {
  const override = process.env.CIP_GIT_BIN
  if (override && fs.existsSync(override)) return override
  return fs.existsSync('D:\\Git\\cmd\\git.exe') ? 'D:\\Git\\cmd\\git.exe' : 'git'
}

/**
 * 真正的 argv：Windows 上 **`.cmd` / `.bat` 不能被直接 spawn**，必须经 `cmd /c`。
 *
 * ⚠️ 这一条是**实测**出来的，不是习惯写法：本机（DSH 沙箱）里
 *   `spawnSync('<某个>.cmd')` → `EPERM`，而 `spawnSync('cmd.exe', ['/c', '<那个>.cmd'])` → 正常。
 * 真 git 是 `git.exe`，走不到这一支；只有断言用的假 git（一个 `.cmd` 包装）
 * 需要它 —— 于是"clone 成功路径"才有办法在没有可用 git 传输栈的机器上被端到端验。
 * 写成**一处**而不是在每个调用点各判一次：那种散开必然漏（漏了的症状是
 * 「这台机器上跑不了 git」，看起来像环境问题）。
 */
export function gitArgv(git, args) {
  if (/\.(cmd|bat)$/i.test(String(git))) {
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/c', git, ...args] }
  }
  return { cmd: git, args }
}

/**
 * 杀**一整棵**子进程树，不只是直接那个子进程。
 *
 * ⚠️ 为什么 `child.kill()` 不够 —— 这是被测试抓出来的，不是想出来的：
 *    当 git 不是 `git.exe` 而是一个 `.cmd` 包装器时（本项目就用这种做法做测试夹具，
 *    用户那边也可能遇到 scoop/chocolatey 装的 shim），`gitArgv` 会把它包成
 *    `cmd /c <git.cmd> …`。这时 `child` 是 **cmd.exe**，
 *    `child.kill()` 杀掉 cmd.exe 之后，它下面那个真正的 git/node **会继续跑**。
 *    后果很具体：超时提示里说"已经把它停掉了"，而它其实还在后台下载、
 *    继续往落点目录里写 —— 老师重试时撞上"目录非空"，
 *    而他会以为是插件没清理干净（提示里恰好又说是他没删）。
 *
 * Windows 上唯一可靠的做法是 `taskkill /T`（杀掉整棵树）。
 * `stdio: 'ignore'` 是**必须**的：沙箱不给管道，捕获输出会 EPERM，
 * 而这里本来也不需要它的输出。
 */
function killTree(child) {
  if (!child) return
  try { child.kill() } catch (e) { /* 已经退了 */ }
  if (process.platform !== 'win32') return
  if (!child.pid) return
  try {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch (e) { /* 杀不掉也不能因此把任务卡住 —— 上面那次 kill 至少杀了直接子进程 */ }
}

export const CHAPTERS = ['第一章', '第二章', '第三章']
export const MODULES = ['模块一', '模块二', '模块三', '模块四', '模块五']
export const TYPES = ['概念问题', '代码报错', '环境问题', '数值稳定性', '作业疑问', '讲义问题', '内容建议']
export const SEVERITIES = ['阻塞', '高', '中', '低']
export const STATUSES = ['待处理', '已答复', '待复盘', '已沉淀', '转教案修订']
export const SOURCES = ['课堂', '作业', 'B站评论', '私聊', '答疑课', '自测', '阅读器框选图区', '阅读器拖选文字']
/**
 * 知识领域分类 —— **受控词表**，不给模型自由发挥。
 *
 * 为什么不用自由标签：问题一多，自由标签必然发散（「损失曲面」「损失函数」
 * 「loss landscape」会变成三个标签），检索反而更难。受控词表照课程骨架定，
 * 稳定、可枚举、且与教案模块能对上。
 *
 * 与 TYPES 正交，两个都要留：
 *   TYPES  = 问题的**性质**（概念没懂？环境炸了？）→ 决定老师怎么处理
 *   TOPICS = 涉及的**知识领域** → 决定去哪找、和谁重复
 */
export const TOPICS = [
  '数学推导',       // 线性代数、概率、矩阵化重构、公式变形
  '损失与优化',     // 损失曲面、优化器、正则化、泛化
  '工程与调试',     // 环境、报错、可复现性、随机性
  '训练技巧',       // 初始化、混合精度、Profiling、数据管道
  '视觉任务',       // 卷积、检测、分割、Transformer
  '多模态与3D',     // BEV、LiDAR、VLM、SAM
  '工作流与方法论',  // Vibe Coding、提示词、项目管理
  '其他',
]

export const SLIDES_DIR = '课程中心\\预览数据'
export const MEDIA_DIR_REL = '课程中心\\预览数据\\media'
export const INDEX_REL = '课程中心\\课程结构索引.json'

/**
 * ── 学生提交（作业）────────────────────────────────────────────────────
 *
 * 作业形态比「一个 .py 文件」多得多：手推公式是拍照、推导是打字的、
 * 实验报告是 md、notebook 是 .ipynb。所以提交要能装**文本 + 文件 + 图片**三类。
 *
 * 文件类型故意比课件宽松：课件只放行栅格图（避免误传工程文件），
 * 而作业可能是 pdf、zip、docx。仍然是一份**白名单**，只是更长。
 */
export const SUBMIT_EXT = (process.env.CIP_SUBMIT_EXT
  || '.py,.ipynb,.md,.txt,.yaml,.yml,.json,.csv,.tsv,.pdf,.zip,.png,.jpg,.jpeg,.webp,.gif,.tex,.r,.m,.cpp,.c,.h,.java,.js,.ts')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
export function submitExtAllowed(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''))
  return m ? SUBMIT_EXT.indexOf('.' + m[1].toLowerCase()) >= 0 : false
}
/** 单个二进制附件上限（图片/PDF）。文本另有 MAX_SUB_BYTES 限制。 */
export const MAX_BLOB_BYTES = Number(process.env.CIP_MAX_BLOB_BYTES) > 0
  ? Number(process.env.CIP_MAX_BLOB_BYTES) : 12 * 1024 * 1024
/** 一次提交最多带几个附件。 */
export const MAX_SUBMIT_FILES = Number(process.env.CIP_MAX_SUBMIT_FILES) > 0
  ? Number(process.env.CIP_MAX_SUBMIT_FILES) : 8

/**
 * ── 课程标识（可配置） ────────────────────────────────────────────────
 *
 * 这个面板不是只为「深度学习」这一门课做的。要装到别的课上，需要变的
 * 只有下面几个值，所以它们**优先从工作区的 JSON 读**，读不到才用内置默认：
 *
 *     课程中心/课程配置.json
 *     {
 *       "title": "课程名", "code": "课程码", "term": "学期",
 *       "goal": "一句话课程目标", "note": "备注（显示在统计行右侧）"
 *     }
 *
 * ⚠️ 为什么只搬这几个字段（而不是 CHAPTRES/MODULES/TOPICS 一起搬）：
 *   那些是**枚举**，它们出现在受控词表、批改提示词、下拉框默认值里，
 *   散落在十几处。一次性全搬成「配置驱动」会让这次改动横跨所有视图，
 *   而现在的首要任务是先把界面版块逐块定下来 —— 界面定完之后再搬枚举，
 *   返工量最小。这里先解决「学生打开面板看到的是本课程的名字」这个
 *   最显眼的问题。（详见 课程中心/课程数据模型.md §3 的 7 处硬编码。）
 */
export const COURSE_DEFAULTS = {
  title: '深度学习课程',
  code: '',
  term: '',
  goal: '',
  note: '',
  /**
   * 媒体源（课件图 / 视频 / 讲义 PDF 从哪取）。
   *
   * 空 = 只用本机工作区里那份（今天的行为，离线优先）。
   * 填了 = 本机没有的媒体去这个地址取回来，并落进 `课程中心/.cache/media/`。
   *
   * 为什么做成配置而不是写死在插件里：课件图**不该**和课程骨架绑在同一条分发通道上
   * （一个 13.6 MB 基本不变，一个 0.3 MB 每周改，混在一起就是「改个错别字全班重下 14 MB」）。
   * 有了这一项，「媒体放哪」变成老师的一行配置：GitHub raw、对象存储、学校 NAS 都行，
   * 插件与 publish 都不用改。见 src/media.js 顶部的长注释。
   *
   * ⚠️ 这里**只放地址**。地址要过 validateMediaBase 的三关（见 media.js）：
   *    不带凭据、必须 http(s)、结尾斜杠归一。
   */
  mediaBase: '',
}
// 统一约定：课程配置在**各自目录的根部** ——
//   工作区（共享内容）: <工作区>/课程配置.json
//   每门课（私有）    : <根>/课程/<课程码>/课程配置.json
// 不再放在 课程中心/ 里：那个目录是全校共享内容，往里放每门课的东西会让
// 「课程目录」看起来也像个工作区，解析时会被选错（测试抓到过）。
export const COURSE_CONFIG_REL = '课程配置.json'

/**
 * 课程配置里**结构类**的字段：它们不是显示用的，而是决定插件怎么认这门课的文件。
 * readCourseConfig 必须把它们搬出来 —— 漏一个的症状是「配置写了、面板毫无反应」，
 * 而且不报错（端到端测试抓过一次：layout 与 topics 根本没传出来）。
 */
export const LAYOUT_PASSTHROUGH = ['layout', 'topics', 'issueTypes', 'severities', 'planSections']
/**
 * 读课程配置。**按顺序**在多个目录里找 课程配置.json，先找到的字段优先。
 *
 * 为什么要多个目录：共享式布局下每门课的配置在**课程目录**里
 * （它是每门课私有的），而旧的单课程布局里它在工作区根目录。
 * 只读一个地方就会出现「明明写了课程码，面板里却是空的」——
 * 而这个症状看起来像解析失败，其实只是读错了地方。
 *
 * 任何异常都退回默认值：配置坏了不该让面板打不开。
 */
export function readCourseConfig(dirs) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean)
  const out = Object.assign({}, COURSE_DEFAULTS, { source: '内置默认值' })
  const seen = []
  for (const dir of list) {
    const rel = path.join(dir, COURSE_CONFIG_REL)
    if (seen.indexOf(rel) >= 0) continue
    seen.push(rel)
    try {
      if (!fs.existsSync(rel)) continue
      const j = JSON.parse(fs.readFileSync(rel, 'utf8'))
      for (const k of Object.keys(COURSE_DEFAULTS)) {
        // 先找到的非空值优先：课程目录里的配置覆盖根目录的
        if (out[k] === COURSE_DEFAULTS[k] && typeof j[k] === 'string' && j[k]) out[k] = j[k]
      }
      // ── L1：结构类字段（layout / 词表 / 教案骨架）也要搬出来 ─────────────
      // ⚠️ 这一段是**端到端测试抓出来的漏**：原来只搬上面那 5 个字符串字段，
      //    于是 `layout`、`topics` 这类对象/数组**在读完配置的那一刻就被丢掉了** ——
      //    而 layout.js 明明会解析它们。症状是「配置写了、面板毫无反应」而且不报错：
      //    看起来像解析器坏了，其实是配置压根没传过去。
      //    凡是「换一门课就会不一样」的字段，都必须在这里显式列出来。
      for (const k of LAYOUT_PASSTHROUGH) {
        if (out[k] !== undefined) continue
        const v = j[k]
        if (v && typeof v === 'object') out[k] = v
      }
      if (out.source === '内置默认值') out.source = rel
    } catch (e) {
      out.source = '内置默认值（读取 ' + rel + ' 失败：' + String(e && e.message).slice(0, 80) + '）'
    }
  }
  return out
}

/** 公共数据面（见文件头注释） */
export const PUBLIC_ITEMS_REL = '课程问题池\\公共'
export const STUDENT_ITEMS_REL = '课程问题池\\学生'
export const SUBMIT_ROOT_REL = '作业提交'

/**
 * 「资料」：课件原件 / 讲义 PDF / 数据集 / 代码包。
 *
 * 两条约定，都很硬：
 *   · **清单是 `资料.json`**（工作区根目录）—— 老师维护它，面板读它渲染"资料"页
 *   · **仓内文件放 `资料/`** —— 清单里 `file` 是相对它（或 `资料/` 下的）路径
 * 文件**不在这里**的（原始 pptx、视频、数据集）就写 `url` 指向 Releases / 对象存储。
 *
 * 为什么清单要放在**工作区根目录**而不是 `课程中心/` 下：后者是"全校共享内容"
 * （课件、索引），而资料是**这门课**的东西 —— 与 课程配置.json / 教案/ 同一个层级。
 * 放错地方的症状是"多课程布局下 A 班的资料出现在 B 班"，而且不报错。
 */
export const MATERIALS_REL = '资料.json'
export const MATERIALS_DIR = '资料'

export const SECTION_ORDER = ['原始提问', '现象', '初步判断', 'AI 答复', '处理结论', '复盘', '问题总结', '教师归档']
export const THREAD_TITLE = '追问记录'
export const MAX_THREAD_TURNS = Number(process.env.CIP_MAX_TURNS) > 0 ? Number(process.env.CIP_MAX_TURNS) : 40

export const MAX_SUB_BYTES = Number(process.env.CIP_MAX_SUB_BYTES) > 0 ? Number(process.env.CIP_MAX_SUB_BYTES) : 4 * 1024 * 1024
export const ALLOWED_EXT = (process.env.CIP_ALLOWED_EXT || '.py,.ipynb,.md,.txt,.yaml,.yml,.json,.csv,.tsv')
const VIDEO_EXT = /\.(mp4|mov|webm|avi|m4v)$/i
const RASTER_EXT = ['.webp', '.png', '.jpg', '.jpeg', '.gif']

// ── 纯工具 ────────────────────────────────────────────────────
export const oneLine = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim()
export const pad4 = (v) => { const n = String(v == null ? '' : v).replace(/\D/g, ''); return (n || '0').padStart(4, '0').slice(-4) }
export function today() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
export function nowIso() { return new Date().toISOString() }
export function slugify(text, fallback) {
  const s = String(text || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, '-').replace(/^-+|-+$/g, '')
  return (s || fallback || 'item').slice(0, 40)
}
/** 学号/身份标识：只允许安全字符，避免用它拼路径时被穿越 */
export function safeId(v) {
  const s = String(v == null ? '' : v).replace(/[^A-Za-z0-9_\u4e00-\u9fa5.-]/g, '').replace(/^\.+/, '')
  return s.slice(0, 40)
}
export function extAllowed(nm) {
  const m = /\.([a-z0-9]+)$/i.exec(String(nm || ''))
  return m ? ALLOWED_EXT.split(',').map((x) => x.trim().toLowerCase()).indexOf('.' + m[1].toLowerCase()) >= 0 : false
}

function yamlValue(raw) {
  const v = String(raw == null ? '' : raw).trim()
  if (!v) return ''
  if (v[0] === '"' && v[v.length - 1] === '"') return v.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"')
  if (v[0] === "'" && v[v.length - 1] === "'") return v.slice(1, -1)
  if (v[0] === '[') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : v } catch (e) { return v } }
  return v
}
export function parseMarkdown(text) {
  const n = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(n)
  if (!m) return { fields: {}, body: n }
  const fields = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*):\s?(.*)$/.exec(line)
    if (kv) fields[kv[1]] = yamlValue(kv[2])
  }
  return { fields, body: n.slice(m[0].length) }
}
export function parseSections(body) {
  const out = []
  const text = String(body == null ? '' : body)
  const re = /^##\s+(.+)$/gm
  const hits = []
  let m = re.exec(text)
  while (m !== null) { hits.push({ title: m[1].trim(), start: m.index, end: m.index + m[0].length }); m = re.exec(text) }
  for (let i = 0; i < hits.length; i += 1) {
    const stop = i + 1 < hits.length ? hits[i + 1].start : text.length
    out.push({ title: hits[i].title, content: text.slice(hits[i].end, stop).trim() })
  }
  if (!out.length && text.trim()) out.push({ title: '正文', content: text.trim() })
  return out
}
export function sectionOf(body, title, fb) {
  for (const s of parseSections(body)) if (s.title === title) return s.content || fb
  return fb
}
export function fold(title, value) {
  const t = String(value == null ? '' : value).replace(/\s+$/, '')
  return t ? '## ' + title + '\n\n' + t + '\n' : ''
}
const esc = (v) => '"' + oneLine(v).replace(/"/g, "'") + '"'
export function serialize(fields, body) {
  // ⚠️ 这是一个**白名单**：不在 order 里的字段会被静默丢掉，不报错。
  //    已经踩过两次：slideSeq（提问来自第几个课件课时）与 evidence（跨页证据块数）
  //    都写进了 fields 却没进这个列表，条目文件里根本找不到 —— 而下游全都正常，
  //    所以只有「断言文件内容」的测试才抓得到。新增字段记得往这里加。
  const order = ['id', 'title', 'summary', 'topic', 'concept', 'loc', 'source', 'module', 'lesson', 'type', 'severity', 'status',
    'created', 'updated', 'reporter', 'student', 'audit', 'owner', 'related_files', 'ai', 'tokens',
    'faq_id', 'linked_issue', 'common', 'slideSeq', 'evidence']
  const lines = ['---']
  for (const k of order) {
    const v = fields[k]
    if (v === undefined || v === null || v === '') continue
    // 数字不加引号：slideSeq 之类是编号，写成 "3" 迟早有人按字符串比较
    lines.push(k + ': ' + (Array.isArray(v) ? JSON.stringify(v) : (typeof v === 'number' ? String(v) : esc(v))))
  }
  lines.push('---', '')
  return lines.join('\n') + String(body || '').replace(/^\n+/, '')
}
export function pickEnum(v, allowed, fallback) {
  const s = oneLine(v)
  return allowed.indexOf(s) >= 0 ? s : fallback
}

// ── 追问线程（结构化存 JSON，和给人读的 md 分开）──────────────
// 为什么不用 md 里的一个小节存线程：多轮问答里有代码块、$公式$、换行，
// 塞进 `## 追问记录` 再解析回来非常容易出错（转义、缩进、空行都会被吃掉）。
// md 保持「给人看」，线程用 JSON 保持「给程序读写」。
export function threadPathFor(itemRel) { return itemRel.replace(/\.md$/i, '') + '.thread.json' }
export function readThread(absThread) {
  try { const j = JSON.parse(fs.readFileSync(absThread, 'utf8')); return Array.isArray(j.turns) ? j.turns : [] } catch (e) { return [] }
}
export function writeThread(absThread, turns) {
  fs.mkdirSync(path.dirname(absThread), { recursive: true })
  fs.writeFileSync(absThread, JSON.stringify({ updatedAt: nowIso(), turns }, null, 2), 'utf8')
}
/** 渲染线程为 md 小节（只用于人读，程序不从这里解析回去） */
export function renderThread(turns) {
  if (!turns.length) return ''
  const parts = ['## ' + THREAD_TITLE + '\n']
  turns.forEach((t, i) => {
    parts.push('**第 ' + (i + 1) + ' 轮追问**\n\n' + String(t.q || '').trim() + '\n')
    parts.push('**AI 作答**\n\n' + String(t.a || '').trim() + '\n')
  })
  return parts.join('\n')
}

// ── 模型调用 ──────────────────────────────────────────────────
export const STUDENT_SYSTEM = [
  '你是一位深度学习课程的助教，正在回答学生的提问。',
  '课程风格：必须回到数学推导与机制，不接受只给结论或只背 API。',
  '要求：',
  '1. 如果消息里带了图片，那是学生从课件里框选的一块，请先读懂它，再回答。',
  '2. 先直接回答学生问的那一点，不要复述问题。',
  '3. 数学公式一律用 LaTeX 写在 $...$ 或 $$...$$ 里。',
  '4. 指出学生可能的误区。',
  '5. 如果有可执行的自查步骤，给出具体做法。',
  '6. 控制在 400 字以内，不要客套话。',
  '7. 如果不确定，直接说不确定，不要编造。',
  '8. 这是多轮对话，后面每一轮都要给完整回答，不要说「同上」「见上」。',
].join('\n')

export const TITLE_SYSTEM = [
  '你在为深度学习课程的「问题池」拟标题。',
  '任务：把一次学生提问凝练成**一句话标题**，让老师扫一眼就知道这条问的是什么。',
  '',
  '风格要求（必须严格统一，因为整个问题池要看起来像一个人写的）：',
  '- 12–24 个汉字，单行，不加标点结尾。',
  '- 以问句或陈述句直陈困惑点，例如「为什么负特征值意味着鞍点」「Adam 二阶矩为何要偏差校正」。',
  '- 用课程里的术语，不要用「关于…的问题」「求助」「请问」这类外壳。',
  '- 不要包含课时号、日期、学号。',
  '',
  '只输出标题本身，不要引号、不要解释、不要换行。',
].join('\n')

/**
 * 标题 + 分类，一次产出（见 prompt.js 的 makeFacets）。
 * 强行要求 JSON：分类必须是受控词表里的一个，概念标签用课程术语。
 */
export const FACETS_SYSTEM = [
  '你在为深度学习课程的「问题池」做条目整理。给你一次学生提问，你要同时输出三样东西。',
  '',
  '【title】凝练成一句话标题。风格要求（整个问题池要看起来像同一个人写的）：',
  '- 12–24 个汉字，单行，不加标点结尾。',
  '- 以问句或陈述句直陈困惑点，例如「为什么负特征值意味着鞍点」。',
  '- 用课程里的术语，不要「关于…的问题」「求助」「请问」这类外壳。',
  '- 不含课时号、日期、学号。',
  '',
  '【topic】这条提问涉及的**知识领域**，必须从下面这个列表里**原样选一个**：',
  TOPICS.map((t) => '  - ' + t).join('\n'),
  '选不出来就用「其他」。不要自己造词，不要输出列表外的值。',
  '',
  '【concept】这条提问真正卡住的**具体概念**，2–12 字，用课程里的术语',
  '（例如「Hessian 负特征值」「Adam 偏差校正」「Einops 内存布局」）。',
  '最多 3 个词，用「、」分隔。不要写句子、不要写「学生不懂」这类空话。',
  '',
  '只输出一个 JSON 对象，不要解释、不要 markdown 代码块：',
  '{"title":"...","topic":"...","concept":"..."}',
].join('\n')

export const SUMMARY_SYSTEM = [
  '你在为深度学习课程的问题池做「问题总结」。',
  '给你一段学生提问与 AI 的往返问答，请输出两到三句话的凝练总结，包含：',
  '① 学生真正卡住的概念是什么；② 结论是什么。',
  '风格与标题保持一致：直陈、用课程术语、不客套。不要写「该学生」「本文」这类词。',
  '只输出总结正文，不要标题行。',
].join('\n')

export const GRADER_SYSTEM = [
  '你是一位深度学习课程的助教，正在批改学生作业。',
  '下面会给你：① 本课时教案（含学习目标与验收标准）② 学生提交的代码 ③ 批改维度表。',
  '批改原则（很重要）：',
  '- 以教案为准。教案要求学生用的方法（例如“仅用 NumPy 手写”），就不要因为学生用了 sklearn 而给高分——那正是本次要检查的对齐点。',
  '- 逐条对照教案的《验收标准》小节，逐条给出通过/不通过/无法判断与证据。',
  '- 不要给出最终分数或等级。你只做客观初筛与证据列举，成绩判定由教师完成。',
  '- 指出具体行号或代码片段作为证据；没有证据的判断不要写。',
  '- 数学式子用 LaTeX（$...$）。',
  '- 最后用 `### 问题清单` 起一节，逐条列出发现的问题，每条一行，格式：`- [严重度] 问题描述（证据）`。严重度取 阻塞/高/中/低。',
  '  这一节会被程序解析出来存进问题池，所以格式必须严格。',
].join('\n')

/**
 * 从批改正文里取出《问题清单》小节。
 *
 * ⚠️ 这里曾经错过一次：GRADER_SYSTEM 要求模型输出 `### 问题清单`（三级标题，
 *    因为它挂在批改正文的二级结构下面），但取小节用的 sectionOf() 只认 `##`。
 *    结果模型老老实实按格式输出了，解析器却一条也取不到 —— 问题池永远是空的，
 *    而正文看起来完全正常，极难发现。
 *    教训：解析器的语义必须和提示词的字面要求对齐；对齐不了就在解析侧兼容。
 */
export function issueSection(answer) {
  const text = String(answer || '')
  // 先按 ## （模型有时会升格），再按 ###
  const byTwo = sectionOf(text, '问题清单', '')
  if (oneLine(byTwo)) return byTwo
  const re = /^#{2,4}\s*问题清单\s*$/m
  const m = re.exec(text)
  if (!m) return ''
  const rest = text.slice(m.index + m[0].length)
  const next = /^#{2,4}\s+\S/m.exec(rest)
  return (next ? rest.slice(0, next.index) : rest).trim()
}

/** 解析批改输出末尾的《问题清单》小节，转成结构化问题 */
export function parseIssueList(answer) {
  const body = issueSection(answer)
  const out = []
  for (const line of String(body).split('\n')) {
    const m = /^\s*[-*]\s*\[(阻塞|高|中|低)\]\s*(.+?)\s*$/.exec(line)
    if (m) out.push({ severity: m[1], text: oneLine(m[2]) })
  }
  return out
}

/**
 * 把检索型模型的调用接进来 —— 一次模型调用，返回文本 + token 用量。
 * 用量用于把费用归到发起方。
 *
 * `choice` 允许调用方指定 provider/model/reasoningEffort（学生在面板上选的）。
 * 不指定时沿用 DSH 会话当前的模型选择 —— 但**不猜**：读不到就明确说读不到，
 * 而不是悄悄塞一个默认模型进去。原来 fallback 到 'deepseek-flash'，
 * 结果是「面板显示用的是我选的模型、实际跑的是另一个」，而日志里看不出来。
 */
export async function callModel(ctx, { system, messages, trace, choice }) {
  const log = trace || []
  const llm = ctx.get('llm')
  if (llm === undefined) { log.push('llm 不可用'); throw new Error('llm 服务不可用') }
  const picked = choice && choice.provider && choice.model ? choice : null
  const selector = ctx.get('agentDefaultModel')
  let sel = null
  try { sel = selector && typeof selector.currentSelection === 'function' ? selector.currentSelection() : null } catch (e) { sel = null }
  const src = picked || sel
  if (!src || !src.provider || !src.model) {
    log.push('拿不到 provider/model')
    throw new Error('拿不到模型选择：面板里选一个模型，或先在 DSH 里设置默认模型')
  }
  const provider = src.provider
  const model = src.model
  const effort = picked ? picked.reasoningEffort : src.reasoningEffort
  log.push('模型: ' + provider + '/' + model + (effort ? (' (effort=' + effort + ')') : '') + (picked ? ' [面板指定]' : ' [会话默认]'))
  let answer = ''
  let failure = ''
  const usage = { inputTokens: 0, outputTokens: 0 }
  const req = { provider, model, messages, system }
  if (effort) req.reasoningEffort = effort
  for await (const chunk of llm.stream(req)) {
    if (chunk.type === 'text-delta') answer += chunk.text
    if (chunk.type === 'usage' && chunk.usage) {
      usage.inputTokens += Number(chunk.usage.inputTokens || 0)
      usage.outputTokens += Number(chunk.usage.outputTokens || 0)
    }
    if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
      failure = (chunk.reason.failure && chunk.reason.failure.message) || 'unknown'
    }
  }
  if (failure) { log.push('模型报错: ' + failure); throw new Error('模型返回错误：' + failure) }
  if (!oneLine(answer)) throw new Error('模型未返回文本内容')
  log.push('回包字符数: ' + answer.length + ' · tokens in/out ' + usage.inputTokens + '/' + usage.outputTokens)
  return { text: answer.trim(), usage, provider, model, reasoningEffort: effort || '' }
}

/**
 * 可选模型目录 —— 给学生端的「用哪个模型回答」下拉框用。
 *
 * 为什么需要这个：DSH 自己的模型选择是**整场会话**级别的，而学生的问题是
 * 「这一条我想用便宜/快的，那一条我想用强的」。两者不是一回事，
 * 所以面板要能按提问单独指定。
 *
 * 任何一步失败都退化成「只有会话默认那一项」，绝不因为目录拿不到就打不开面板。
 */
export async function listModelCatalog(ctx) {
  const out = { providers: [], models: [], current: null, warnings: [] }
  try {
    const selector = ctx.get('agentDefaultModel')
    const sel = selector && typeof selector.currentSelection === 'function' ? selector.currentSelection() : null
    if (sel && sel.provider && sel.model) out.current = { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort || '' }
  } catch (e) { out.warnings.push('读会话默认模型失败：' + oneLine(e && e.message)) }
  const llm = ctx.get('llm')
  if (llm === undefined) { out.warnings.push('llm 服务不可用，只能使用会话默认模型'); return out }
  let providers = []
  try {
    providers = typeof llm.listProviders === 'function' ? (llm.listProviders() || []) : []
  } catch (e) { out.warnings.push('列 provider 失败：' + oneLine(e && e.message)) }
  for (const p of providers) {
    const pid = p && (p.id || p.provider)
    if (!pid) continue
    out.providers.push({ id: pid, name: (p && p.name) || pid })
    try {
      const list = typeof llm.listModels === 'function' ? (await llm.listModels(pid)) : []
      for (const m of (list || [])) {
        if (!m || !m.id) continue
        out.models.push({
          provider: pid, model: m.id, name: m.name || m.id,
          description: m.description || '',
          // 能不能看图，直接决定「框选截图提问」这条路走不走得通
          image: !!(m.inputModalities && m.inputModalities.indexOf('image') >= 0),
        })
      }
    } catch (e) { out.warnings.push('列 ' + pid + ' 的模型失败：' + oneLine(e && e.message)) }
  }
  // 会话默认那个模型如果不在目录里，也要出现在下拉框里 —— 否则用户会发现
  // 「当前用的模型选不到」，只能被迫改用别的。
  if (out.current) {
    const has = out.models.some((m) => m.provider === out.current.provider && m.model === out.current.model)
    if (!has) out.models.unshift({ provider: out.current.provider, model: out.current.model, name: out.current.model + '（会话默认）', description: '', image: null, offCatalog: true })
  }
  return out
}

/**
 * 没解析到课程工作区时，打出一组**能照做**的提示。
 *
 * 为什么值得单独成函数：
 *   1. 这是新机器上最先撞到的坑，而且原来完全静默 —— 解析链的兜底是
 *      `DEFAULT_WORKSPACE`（**教师机的绝对路径**），在教师本机上恰好存在，
 *      所以这条分支永远走不到，也就永远没人发现提示有问题。
 *   2. 分支走不到 = 没法用 createCore 端到端触发（本机默认路径确实存在）。
 *      抽成纯函数之后可以直接喂一个 resolved:false 的 WS 来验，
 *      不需要为了造场景去动真实目录（试过 Rename，被运行中的 DSH 占着，拒了）。
 *
 * @param {{resolved?:boolean,tried?:string[],how?:string}} WS resolveWorkspace() 的结果
 * @param {string} workspace 解析出来的目录（可能并不存在）
 * @param {string} label 插件显示名，用于前缀
 * @param {{warning?:(...a:any[])=>void}} [logger] 默认 console
 * @returns {boolean} 是否真的打了提示
 */
export function reportUnresolvedWorkspace(WS, workspace, label, logger = console) {
  if (WS && WS.resolved !== false) return false
  const warn = logger.warning || logger.warn
  if (typeof warn !== 'function') return false
  const p = (s) => warn.call(logger, '[' + label + '] ' + s)
  p('⚠ 没找到课程工作区：' + workspace)
  p('   这台机器还没有配过课程工作区（解析链里不再有任何"写死的内置路径"了 ——'
    + '以前那个兜底是教师机绝对路径，在别的机器上必然落空，而且落空时不报错）。')
  p('   最省事的修法：**打开面板，它会给出首次启动向导**。')
  p('     · 机器上已经有课程仓（clone 过、或者就是开发机）→ 展开「更多选项」，')
  p('       填那个目录点「就用这个目录」—— 只登记、不联网、不 clone。')
  p('     · 机器上什么都没有 → 填老师给的公开仓地址，它会 clone 到 ~/DSH-<课程码>。')
  p('     ⚠️ 升级上来的**开发机/教师机**属于前一种：别去 clone 第二份，直接指到现有工作区。')
  p('   想手工配也可以（任选一条，改完重启 DSH）：')
  p('     ① 设环境变量 CIP_WORKSPACE=<你的课程工作区目录>')
  p('     ② 或把这一行目录写进 ' + path.join(os.homedir(), '.dsh', 'cip-workspace.txt')
    + (WS && WS.workspaceFile && path.resolve(WS.workspaceFile) !== path.resolve(path.join(os.homedir(), '.dsh', 'cip-workspace.txt'))
      ? '（这台机器上被 CIP_WORKSPACE_FILE 指到了 ' + WS.workspaceFile + '）' : ''))
  p('        （在课程仓根目录跑 templates/install.ps1 会自动写）')
  p('     ③ 共享式布局再加 CIP_COURSE_CODE=<课程码>，定位到 <根>' + path.sep + '课程' + path.sep + '<课程码>')
  p('   判据：该目录下要有「课程中心' + path.sep + '课程结构索引.json」。')
  p('   尝试过的候选：' + (WS && WS.tried && WS.tried.length ? WS.tried.join(' | ') : '（一个候选都没有 —— 没配过）'))
  return true
}

export function msg(role, text, provider, model) {
  const base = { id: 'cip-' + Math.random().toString(36).slice(2), role, content: [{ type: 'text', text }] }
  if (role === 'assistant') base.source = { kind: 'model', provider: provider || 'unknown', model: model || 'unknown' }
  else base.source = { kind: 'plugin', plugin: 'course-panel' }
  return base
}

// ── 核心：把所有共享能力装进一个 ctx ───────────────────────────
/**
 * @param ctx     Cordis 上下文
 * @param opts.prefix      本插件的路由前缀，例如 '/cip-stu'
 * @param opts.role        'student' | 'teacher'
 * @param opts.pkgRoot     本插件包根（用于找自带的 katex/css）
 * @param opts.label       日志用名字
 */
export function createCore(ctx, opts) {
  const { prefix, role, pkgRoot, label } = opts
  const isTeacher = role === 'teacher'
  /**
   * 工作区解析结果 —— ⚠️ `let` 而不是 `const`：**首次启动向导**会在同一个进程里
   * 把它换掉（clone 完立刻就能用，不必让用户重启 DSH）。
   *
   * 为什么敢在运行中换：向导那一步是**同步**换完 `WS / WORKSPACE / COURSE_DIR /
   * COURSE` 四个值再清缓存的 —— Node 单线程，中间插不进任何别的请求。
   * 这个理由与 useCourse（换课）完全一样，那边也是 `let`。
   * 一旦有人把它改成 await，就会出现「一个请求读到新工作区、另一个读到旧的」，
   * 而且是静默串数据。
   */
  let WS = resolveWorkspace()
  let WORKSPACE = WS.dir
  /**
   * 课程私有数据的根。共享式布局里它是 <根>/课程/<课程码>，旧布局里等于 WORKSPACE。
   *
   * ⚠️ 是 `let` 而不是 `const`：老师可以**在面板里换课**（见下面的 useCourse），
   *    首次启动向导也会换它（换了工作区，课程目录当然跟着换）。
   */
  let COURSE_DIR = WS.courseDir || WS.dir
  const fsMod = ctx.get('fs')
  // katex 与样式表是**核心包**自带的，不是各插件自带的 —— 只维护一份。
  // （pkgRoot 是各插件自己的包根，那里只有它的 client.js。）
  const CORE_LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')
  const katexDir = process.env.CIP_KATEX_DIR || path.join(CORE_LIB, 'katex')
  const cache = {
    slides: null, slidesAt: 0, chapterCode: '', mediaOk: null, mediaError: '',
    index: null, indexAt: 0, tree: null, katexOk: fs.existsSync(path.join(katexDir, 'katex.min.js')),
  }
  const P = {
    media: prefix + '-media', katex: prefix + '-katex', css: prefix + '.css', api: prefix + '-api',
    // 提交附件与提问截图（各自独立前缀，避免与上面几个前缀二义）
    sub: prefix + '-sub', shot: prefix + '-shot',
    // 诊断页走独立前缀：与 .css 那个前缀不重叠，避免前缀路由二义
    diag: prefix + '-diag',
    /**
     * 「资料」里那些仓内文件（转好的 PDF、讲义、数据集小样）。
     *
     * 为什么不复用 `-media`：那条路由的取值域被钉死在「章节/文件名」两段，
     * 且只认课件目录与三章白名单（见 registerMedia 的校验）——那是它该有的样子，
     * 硬塞进资料路径只会让它长出两种语义。与 registerSubmissions 不复用 media
     * 是同一个理由，写在那边注释里。
     */
    mat: prefix + '-mat',
  }
  if (!cache.mediaOk && ctx.webServer !== undefined) cache.mediaOk = true
  if (!cache.mediaOk) cache.mediaError = 'webServer 不可用'

  /**
   * 相对路径 → 绝对路径。
   *
   * ⚠️ 这里有一个**归属判断**：问题池与作业提交是每门课私有数据，
   *    在共享式布局下它们住在 <根>/课程/<课程码>/ 里；而课件、教案、
   *    课程结构索引是全校共享内容，住在根目录。
   *    判断方式**两条**：先看 rel 的第一段是不是 PRIVATE_RELS 里的私有项
   *    （私有项永远归课程目录）；不是的话再用「课程目录里有没有这一项」——
   *    不写死一份共享内容清单，因为清单会在新增课件目录时悄悄过期。
   *    旧的单课程布局下 COURSE_DIR === WORKSPACE，两边一致，行为不变。
   */
  const abs = (rel) => {
    if (/^[A-Za-z]:/.test(rel)) return rel
    if (COURSE_DIR !== WORKSPACE) {
      // 私有数据看**清单**（首次写入前磁盘上还不存在，靠 exists 判断必然判错）
      const first = String(rel).split(/[\\/]/)[0]
      if (PRIVATE_RELS.indexOf(first) >= 0) return path.join(COURSE_DIR, rel)
      const inCourse = path.join(COURSE_DIR, rel)
      if (fs.existsSync(inCourse)) return inCourse
    }
    return path.join(WORKSPACE, rel)
  }
  // 课程标识：工作区可覆盖（见 COURSE_DEFAULTS 注释）。放在这里而不是模块顶层，
  // 是因为它依赖 WORKSPACE —— 写死在模块顶层会让「换一门课」变成「改代码」。
  // 课程配置优先读课程目录（每门课自己的课程码/课程名），没有再看根目录。
  let COURSE = readCourseConfig([COURSE_DIR, WORKSPACE])

  /**
   * 媒体源（见 COURSE_DEFAULTS.mediaBase 与 src/media.js）。
   *
   * 环境变量优先于课程配置：**同一份课程包发给不同班级时**，
   * 老师可能想让 A 班走局域网、B 班走对象存储 —— 那用一个环境变量切换，
   * 不必改课程包（改了课程包就要重新发布、所有学生重下）。
   *
   * 无效值一律**当作没配**并留一句能看懂的说明（`MEDIA_BASE_WHY`）：
   * 一个拼错的地址如果不作声，症状是「图全都加载不出来」，
   * 而配置看起来完全正确 —— 那是最难查的一类。
   */
  let MEDIA_BASE = ''
  let MEDIA_BASE_WHY = ''
  /** 缓存目录：取回来的媒体落在这里（下次就走本地那一档，断网也能看） */
  const MEDIA_CACHE_REL = '课程中心\\.cache\\media'
  const mediaCacheRootAbs = () => path.join(COURSE_DIR, MEDIA_CACHE_REL)
  function refreshMediaBase() {
    const raw = process.env.CIP_MEDIA_BASE || COURSE.mediaBase || ''
    const v = validateMediaBase(raw)
    if (!raw) { MEDIA_BASE = ''; MEDIA_BASE_WHY = ''; return }
    if (!v.ok) { MEDIA_BASE = ''; MEDIA_BASE_WHY = '媒体源配置无效，已当没配：' + v.why; return }
    MEDIA_BASE = v.base
    MEDIA_BASE_WHY = process.env.CIP_MEDIA_BASE ? '来自环境变量 CIP_MEDIA_BASE' : '来自 课程配置.json 的 mediaBase'
  }
  refreshMediaBase()

  /**
   * ── L1：把「这门课的形状」从配置里取出来 ──────────────────────────────
   *
   * 下面这几个名字与**模块级常量同名**，这是有意的：局部声明会遮蔽模块级的，
   * 于是 createCore 里那几十处 `INDEX_REL` / `SLIDES_DIR` 一个字都不用改，
   * 就全部跟着配置走了。改 6 行 vs 改 270 处 —— 而后者必然漏。
   *
   * 模块级那份仍然保留：工具脚本（course-repo.mjs 等）在 createCore 之外用它，
   * 拿的就是默认形状。两边都以 layout.js 的默认值为准，所以不会漂移。
   *
   * ⚠️ 还没跟着走的地方（下一轮）：`plan.js` 的 `indexAbs()` 用的是
   *    **模块级** INDEX_REL（它 import 的是模块导出，遮蔽影响不到它）。
   *    所以换课时索引重建仍指向默认路径 —— 这是已知的、待接的一处。
   */
  const LAYOUT = resolveLayout(COURSE)
  const INDEX_REL = LAYOUT.indexRel
  const SLIDES_DIR = LAYOUT.slidesDir
  const MEDIA_DIR_REL = LAYOUT.slidesDir + '\\' + LAYOUT.mediaSub
  const PUBLIC_ITEMS_REL = LAYOUT.questionsRel + '\\公共'
  const STUDENT_ITEMS_REL = LAYOUT.questionsRel + '\\学生'
  const SUBMIT_ROOT_REL = LAYOUT.submitRel
  // ── 章节名单：与 INDEX_REL 同一套手法（局部遮蔽模块级的『第一章..三』）──────
  //
  // 为什么必须遮蔽：getSlides / 媒体路由 / info() 三处都按 CHAPTERS 校验章名。
  // 模块级那份是深度学习课的三章；换领域的课（CV 有 8 章）不遮蔽的话，
  // 第 4 章起 getSlides 会回落第二章（静默读错课）、媒体路由 400（图全挂），
  // 而且一条错都不报 —— 就是 L1 换课最怕的那种「看起来正常、实际全坏」。
  // 默认值不变（LAYOUT.chapters 缺省仍是 第一章..三），老工作区零改动。
  const CHAPTERS = LAYOUT.chapters
  /**
   * 读文本。第二个参数是**编码**，默认 utf8。
   * 之所以要支持别的编码：批改时要把学生拍的照片读成 base64 发进模型消息，
   * 而那张图是二进制的 —— 用 utf8 读二进制会得到一堆替换字符（不报错，但图废了），
   * 症状是「模型说图看不清」，很难往编码上想。
   */
  const readText = (rel, enc) => fs.readFileSync(abs(rel), enc || 'utf8')
  const writeText = (rel, c) => { const p = abs(rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c, 'utf8') }
  /**
   * 写**二进制**。与 writeText 分开是必须的，不是洁癖：
   * writeText 固定传 'utf8'，用它写 Buffer 会先按 utf8 解码再编码回去 ——
   * 非法字节被替换成 U+FFFD，文件就不再是那张图了，而且**不报错**。
   * 症状是「存的截图/附件打开是坏的」，很难往编码上想。
   */
  const writeBytes = (rel, buf) => { const p = abs(rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf) }
  const exists = (rel) => fs.existsSync(abs(rel))
  const listDir = (rel) => { try { return fs.readdirSync(abs(rel), { withFileTypes: true }) } catch (e) { return [] } }

  // ── 课程结构 ──
  /**
   * 清掉本进程内存里的派生数据。
   *
   * 为什么需要它（而不是等 TTL）：树的内存层**没有过期时间** ——
   * 它只在「索引或教案目录的 mtime 变了」时才该重算。而 mtime 变化
   * 发生在**同一个进程刚刚写完文件之后**（老师采纳教案草稿、重建索引），
   * 那时候没有任何东西会去重新比对指纹，于是面板会一直显示旧结论：
   * 「已经采纳了，可面板还写着教案未撰写」。这是必须显式失效的场景。
   */
  function invalidateCache() {
    cache.index = null; cache.indexAt = 0
    cache.tree = null
    cache.slides = null; cache.slidesAt = 0; cache.chapterCode = ''
    try { clearCache(WORKSPACE) } catch (e) { /* 磁盘快照清不掉不影响正确性 */ }
    /**
     * 媒体源也在这里刷新一次。
     *
     * `mediaBase` 是**课程配置**里的字段，而换课、走向导都会重读课程配置 ——
     * 不刷新的话，切到另一门课后媒体还在从上一门课的地址取。
     * 那不会报错：只是取回来一堆 404，或者更糟 —— **取到另一门课的图**。
     * 挂在 invalidateCache 上是刻意的：那三个赋值点（换课两处、向导一处）
     * 都已经在调它，新增字段只需挂一处。
     */
    try { refreshMediaBase() } catch (e) { /* 刷新失败就沿用上一次的值 */ }
    return true
  }

  /**
   * 换一门课 —— **不重启**。
   *
   * 老师同时教几门课时，「切课」是低频但必须顺手的动作：一门课一个面板、
   * 每次切都重启 DSH，那这个功能等于没有。而热切换在这里是安全的，
   * 因为要换的三样（COURSE_DIR / COURSE / 所有缓存）能在**一个同步块**里换完 ——
   * Node 单线程，中间插不进任何别的请求。一旦这里出现 await，就会出现
   * 「请求读到 A 课的目录、B 课的配置」这种静默串数据，所以这个函数
   * **必须是同步的**，不要为了「顺便读一下配置」而改成 async。
   *
   * 为什么共享内容（课件/教案/结构索引）不跟着换：它们是全校一份，
   * 住在工作区根目录，换课只换**私有数据**那一半（问题池、作业、草稿、名册）。
   */
  function useCourse(code) {
    const want = oneLine(code)
    const root = WORKSPACE
    // 指定了课程码就必须找到它 —— **不能**找不到就悄悄回落到根目录。
    // 「切到 B 课，结果你还在看 A 课的数据」是这类功能最坏的失败方式：
    // 界面一切正常，而老师在给 B 班讲 A 班的问题。
    if (want) {
      const dir = path.join(root, COURSE_HOME_DIR, want)
      if (!fs.existsSync(dir)) {
        const have = listCourses(root).map((c) => c.code)
        throw new Error('课程目录不存在：' + dir
          + (have.length ? ('　可切的课：' + have.join('、')) : '　（' + root + ' 下没有「' + COURSE_HOME_DIR + '」目录）'))
      }
      COURSE_DIR = dir
      COURSE = readCourseConfig([COURSE_DIR, WORKSPACE])
      invalidateCache()
      return { ok: true, code: COURSE.code || want, dir: COURSE_DIR, shared: COURSE_DIR !== WORKSPACE }
    }
    // 空课程码 = 回到「根目录本身即课程」的旧布局（单课程机器上就是这一档）
    COURSE_DIR = root
    COURSE = readCourseConfig([COURSE_DIR, WORKSPACE])
    invalidateCache()
    return { ok: true, code: COURSE.code || '', dir: COURSE_DIR, shared: false }
  }

  // ── 首次启动向导 ─────────────────────────────────────────────
  /**
   * 把某个目录**认成**当前工作区（同步换掉四个值 + 清缓存）。
   *
   * ⚠️ 必须同步（理由同 useCourse）：`WS / WORKSPACE / COURSE_DIR / COURSE`
   *    四个值要么一起换，要么不换。中间一旦有 await，别的请求就会读到
   *    「新工作区 + 旧课程配置」这种组合，而它不会报错，只会串数据。
   *
   * 认之前**必须**自己再校验一次结构索引：调用方（向导）已经校验过一遍，
   * 但那个校验发生在**写配置之前**，而这里是最后一道 —— 认错了的后果是
   * 面板从此指向一个空目录，直到有人手工改回配置文件。
   */
  function adoptWorkspace(dirAbs, how, extra) {
    const abs = path.resolve(dirAbs)
    const marker = path.join(abs, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])
    if (!fs.existsSync(marker)) {
      return { ok: false, error: '这个目录不是课程工作区（缺 课程中心\\课程结构索引.json）：' + abs }
    }
    WS = {
      dir: abs, courseDir: abs, courseCode: '', resolved: true,
      how: how || '首次启动向导', tried: [abs + ' ✓'], shared: false,
      workspaceFile: WS.workspaceFile || defaultWorkspaceFile(),
    }
    /**
     * `extra.courseDir`：共享式布局下**切到某一门课**时用（顶栏的课程切换器）。
     *
     * 那种布局里 `课程/<码>/` 自己**没有** `课程中心/` —— 共享内容（索引、课件）
     * 在上一层。所以「工作区目录」与「课程目录」是两个不同的东西，
     * 只认前者的写法会把切换到的课又指回根目录（看起来切换成功、其实没换）。
     *
     * ⚠️ 判据（`课程中心\课程结构索引.json`）仍然只对**工作区目录**成立，
     *    上面那行 existsSync 检查的就是它 —— 不要改成检查 courseDir。
     */
    const courseDirAbs = (extra && extra.courseDir) ? path.resolve(extra.courseDir) : abs
    WS.courseDir = courseDirAbs
    WS.courseCode = (extra && extra.courseCode) || ''
    WS.shared = courseDirAbs !== abs
    WORKSPACE = abs
    COURSE_DIR = abs
    COURSE = readCourseConfig([COURSE_DIR, WORKSPACE])
    /**
     * ⚠️ 课名从**索引**里补一道，因为这一步紧跟在「刚 clone 下来」后面：
     *    `readCourseConfig` 只读 `课程配置.json`，而那份配置是 ensureCourseConfig()
     *    在**这之后**才写的 —— 于是这一刻 COURSE.title 还是内置默认名。
     *    后果不是显示不好看：`setupUse` 把 `adopted.course` 当作「真课名」回给界面
     *    （让用户核对「这是不是我那门课」），拿到默认名就等于让他核对了一个假信息。
     *    验收当场抓到这一条（断言：返回里带真课名）。
     *
     * 顺序有意为之：先读配置（用户手工填的 code/goal 优先），再用索引补**空**的字段。
     */
    try {
      const idx = JSON.parse(fs.readFileSync(marker, 'utf8'))
      /**
       * ⚠️ 切换课程时**不许**用根目录那份索引补课名 —— 顺序在这里很关键。
       *
       * 共享式布局里 `课程中心\课程结构索引.json` 在**根目录**，而它是**共享**内容：
       * 拿它给某一门课起名，等于把 A 课的名字挂到 B 课上（而界面会一本正经地显示）。
       * 这时课名的唯一来源是 `listCourses()` —— 它读的是**那门课自己的**
       * `课程配置.json`，也就是用户在切换器里刚刚点的那一项。
       * 所以这条判断必须排在索引补名**之前**：排在后面的话，
       * 索引已经把 title 换成根目录那个名字了，这里的条件（"还是默认名"）永远不成立。
       */
      const switching = !!(extra && extra.title)
      if (switching && oneLine(COURSE.title) === COURSE_DEFAULTS.title) {
        COURSE = Object.assign({}, COURSE, { title: String(extra.title) })
      }
      // ⚠️ 判据是「title 还是**内置默认值**」，不是「title 非空」——
      //    readCourseConfig 读不到配置时给的就是占位名「深度学习课程」，
      //    那个值**非空**，所以写成 `!COURSE.title` 会让补写永远不发生。
      //    手误成 `!oneLine('')` 更坏：恒为真，每次向导都把真课名冲掉。
      //    这一步是「用户核对这是不是我那门课」的信息来源，说错了就是让他核对假信息。
      if (!switching && idx && idx.course && oneLine(COURSE.title) === COURSE_DEFAULTS.title) {
        COURSE = Object.assign({}, COURSE, { title: String(idx.course) })
      }
      // 索引里有课程码时也补上（面板要用它拼仓名 / 默认落点）。
      // 切换时用 extra.courseCode（列表里那一项的码），同样不拿根目录的索引去猜。
      if (switching && extra.courseCode && !oneLine(COURSE.code)) {
        COURSE = Object.assign({}, COURSE, { code: String(extra.courseCode) })
      }
      if (idx && idx.code && !oneLine(COURSE.code)) {
        COURSE = Object.assign({}, COURSE, { code: String(idx.code) })
      }
    } catch (e) { /* 索引读不动就保持默认名，不影响把工作区认下来 */ }
    invalidateCache()
    return { ok: true, dir: WORKSPACE, course: COURSE.title || '', how: WS.how }
  }

  /** 配置文件路径（解析链真的会去读的那一个）。 */
  function defaultWorkspaceFile() {
    return process.env.CIP_WORKSPACE_FILE || path.join(os.homedir(), '.dsh', 'cip-workspace.txt')
  }

  /**
   * 把工作区路径写进配置文件 —— **下一次启动也能找到它**。
   *
   * ⚠️ 写不进去**不是致命错误**：这一步只是让下次启动省事，而本次进程已经
   *    通过 adoptWorkspace() 认下了这个目录。所以调用方拿到 ok:false 时，
   *    应该把原因显示出来（多半是沙箱/权限），但**不要**因此把整次向导判失败 ——
   *    用户的课已经装好了，只是下次开机要重来一遍向导。
   *
   * 带 BOM 的写法是错的：`readWorkspaceFile` 会剥掉 BOM，但别的工具不一定，
   * 而路径前多一个看不见的字符会让 existsSync 一律为假 —— 那是最难查的一类。
   */
  function writeWorkspaceFile(dirAbs) {
    const wf = defaultWorkspaceFile()
    try {
      fs.mkdirSync(path.dirname(wf), { recursive: true })
      const lines = [
        '# 课程工作区路径 —— 由面板的「首次启动向导」写入，供课程面板插件读取。',
        '# 想换位置（比如把仓挪走了），改这一行即可；也可以用环境变量 CIP_WORKSPACE 覆盖。',
        path.resolve(dirAbs),
      ]
      fs.writeFileSync(wf, lines.join('\r\n') + '\r\n', 'utf8')
      return { ok: true, file: wf }
    } catch (e) {
      return {
        ok: false, file: wf,
        error: '工作区已经认下来了，但**写不进配置文件**（' + oneLine(e && e.message) + '）。'
          + '本次可以用；下次启动面板还会再问一次。想一劳永逸，手工把这一行写进 ' + wf + '：'
          + path.resolve(dirAbs),
      }
    }
  }

  /**
   * 把真课名写进 `课程配置.json`（与 install.ps1 的 4c 步同一个口径）。
   *
   * 为什么向导也要做这一步：走到向导的机器通常**没跑过 install.ps1**
   * （那正是它落空的原因）。不写这份配置的话，面板顶栏会显示内置默认名，
   * 而真课名就躺在刚 clone 下来的索引里 —— 学生第一眼看到的就是错的课名。
   *
   * 已经存在就**不覆盖**：用户可能手工填过 code / goal / 章的映射，
   * 那些索引里没有，覆盖等于把他填的删掉。只在缺的时候补一份，并把
   * 索引里有的字段补进缺失项。
   */
  function ensureCourseConfig(dirAbs) {
    const cfgPath = path.join(dirAbs, COURSE_CONFIG_REL)
    const idxPath = path.join(dirAbs, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])
    let idx = null
    try { idx = JSON.parse(fs.readFileSync(idxPath, 'utf8')) } catch (e) { idx = null }
    if (!idx) return { ok: false, error: '读不到课程结构索引，没法写课程配置：' + idxPath }
    const fresh = courseConfigFromIndex(idx, { sourceNote: '由面板的首次启动向导生成（从 课程中心\\课程结构索引.json）' })
    let existed = false
    try {
      if (fs.existsSync(cfgPath)) {
        existed = true
        const cur = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
        let changed = false
        // 只补**空**的：title 空就填真课名；code 空就填课程码。
        for (const k of ['title', 'code']) {
          if (!String(cur[k] || '').trim() && fresh[k]) { cur[k] = fresh[k]; changed = true }
        }
        if (!cur.layout || typeof cur.layout !== 'object') { cur.layout = fresh.layout; changed = true }
        if (changed) fs.writeFileSync(cfgPath, JSON.stringify(cur, null, 2), 'utf8')
        return { ok: true, file: cfgPath, existed: true, changed }
      }
    } catch (e) {
      // 配置坏了不能把向导弄挂：重写一份好的，并把坏的那份留个备份名。
      try { fs.renameSync(cfgPath, cfgPath + '.bak') } catch (e2) { /* 留不下备份也继续 */ }
    }
    fs.writeFileSync(cfgPath, JSON.stringify(fresh, null, 2), 'utf8')
    return { ok: true, file: cfgPath, existed, changed: true }
  }

  /**
   * 向导要的全部状态。
   *
   * ⚠️ `workspaceResolved` 是**唯一**决定界面要不要提示「先去配工作区」的字段；
   *    这里再算一遍而不是复用 `WS.resolved`，是为了让 adoptWorkspace 之后就立刻
   *    变 true（同一个进程里不再提示），不用等重启。
   */
  function setupState() {
    const wf = defaultWorkspaceFile()
    const home = os.homedir()
    let dirs = []
    try {
      dirs = fs.readdirSync(home, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^DSH-/i.test(e.name))
        .map((e) => {
          const p = path.join(home, e.name)
          const marker = path.join(p, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])
          return { dir: p, looksLikeWorkspace: fs.existsSync(marker) }
        })
        .slice(0, 8)
    } catch (e) { dirs = [] }
    return {
      workspaceResolved: WS.resolved !== false,
      workspace: WORKSPACE,
      how: WS.how,
      tried: WS.tried || [],
      workspaceFile: wf,
      // 用户以前 clone 过的课（`~/DSH-*`）：新机器上多半就是它，
      // 摆出来比让他重新敲一遍路径省事。
      nearby: dirs,
      home,
      // 界面据此拼默认落点（`~/DSH-<课程码>`）—— 规则在 setup.js 里，只有一份
      courseTitle: COURSE.title || '',
      courseCode: COURSE.code || '',
      role,
    }
  }

  /**
   * `setup.clone`：把公开仓 clone 到落点，然后校验 + 认下来 + 写配置。
   *
   * 顺序是刻意的，每一步失败都有不同的说法：
   *   ① 解析地址（错了就没必要往下走）
   *   ② 看落点现状（**绝不覆盖**别人的目录）
   *   ③ clone（失败时把 git 原文与推断原因一起给出来）
   *   ④ 校验结构索引（这是「解析器认工作区的唯一依据」）
   *   ⑤ 认下来（同步换值）→ ⑥ 写配置文件 + 课程配置（失败不影响本次可用）
   */
  /**
   * 同步版的 clone（**现在没人调它了**，留着是因为它把"顺序与每步的说法"写全了，
   * 而 `runCloneJob` 是它的异步孪生兄弟）。
   *
   * ⚠️ 两处逻辑必须一致 —— 改一处要看另一处。真正在跑的是 `runCloneJob`。
   *    判据：`verify-setup-wizard.mjs` 的 ⑧ 与 ⑧c 分别走这两条路，任一处漂移都会红。
   */
  async function setupClone(input) {
    const repoInput = oneLine(input.repo)
    const parsed = parseRepoInput(repoInput)
    if (!parsed.ok) return { ok: false, step: 'parse', error: parsed.error }
    const wantDir = oneLine(input.dir) || defaultTargetDir(os.homedir(), parsed.name, COURSE.code)
    // 版本：老师给的接入文字里写了 `版本 = v1.0.0`，学生就该一次拿到那一版。
    // 合法性由 cloneArgs 再过一遍（非法 ref 会被丢掉，退回整仓 clone）。
    const tag = oneLine(input && input.tag)
    const target = path.resolve(wantDir)
    const state = inspectTarget(target, {
      exists: (p) => fs.existsSync(p),
      isDir: (p) => { try { return fs.statSync(p).isDirectory() } catch (e) { return false } },
      listDir: (p) => { try { return fs.readdirSync(p) } catch (e) { return [] } },
    })
    const verdict = judgeTarget(state)
    if (!verdict.ok && verdict.mode === 'use-existing') {
      // 已经是仓库：不 clone，直接问「要不要就用它」—— 这多半是用户指到了自己的旧 clone
      const adopted = adoptWorkspace(target, '首次启动向导（已有仓库）')
      if (adopted.ok) {
        const cfg = ensureCourseConfig(target)
        const wf = writeWorkspaceFile(target)
        return { ok: true, mode: 'existing', dir: target, state, steps: [{ cmd: '（已在本地，未 clone）', code: 0, out: '' }], courseConfig: cfg, workspaceFile: wf }
      }
      return { ok: false, step: 'inspect', error: verdict.note }
    }
    if (!verdict.ok) return { ok: false, step: 'inspect', error: verdict.note, state }

    const git = gitBin()
    const probeArgv = gitArgv(git, versionArgs())
    const probe = runCaptured(probeArgv.cmd, probeArgv.args, { timeout: 20000, hintDir: findWriteHint() })
    if (runExitCode(probe) !== 0) {
      return {
        ok: false, step: 'git',
        error: '这台机器上跑不了 git（' + git + '）：' + (runOutput(probe) || '没有输出')
          + '　git 是 clone 与后续「拉取更新」都要用的东西，先装它（或把它放进 PATH）再回来。',
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const args = cloneArgs(parsed.remote, target, plan.tag)
    const cloneArgv = gitArgv(git, args)
    const r = runCaptured(cloneArgv.cmd, cloneArgv.args, { timeout: 600000, hintDir: findWriteHint() })
    const explained = explainCloneOutput(r, parsed.name)
    const steps = [{ cmd: 'git ' + args.join(' '), code: runExitCode(r), out: runOutput(r).slice(-4000) }]
    if (!explained.ok) return { ok: false, step: 'clone', error: explained.why, steps, remote: parsed.remote, dir: target }

    // ④ 校验：只有结构索引存在才算「真的是一份课程仓」。
    //    这条判据不猜 —— host.js 的 looksLikeWorkspace() 用的也是它。
    const marker = path.join(target, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])
    if (!fs.existsSync(marker)) {
      return {
        ok: false, step: 'verify', steps, remote: parsed.remote, dir: target,
        error: 'clone 成功了，但这个仓里没有「' + WORKSPACE_MARKER.join('\\') + '」——'
          + '它可能只是一个空仓、或者不是课程仓（老师那边还没发布过）。'
          + '请找老师确认公开仓，或改填另一个地址。落点：' + target,
      }
    }
    const adopted = adoptWorkspace(target, '首次启动向导（clone 下来的）')
    if (!adopted.ok) return { ok: false, step: 'verify', error: adopted.error, steps, dir: target }
    const cfg = ensureCourseConfig(target)
    const wf = writeWorkspaceFile(target)
    return {
      ok: true, mode: 'clone', dir: target, remote: parsed.remote, steps,
      course: adopted.course, courseConfig: cfg, workspaceFile: wf,
    }
  }

  /**
   * `setup.use`：工作区**已经在**本机（手工 clone 过 / 从别处拷来的），只是没配过。
   * 不 clone、不联网，只校验 + 认下来 + 写配置。这一档在新机器上很常见
   * （用户其实已经把仓拷过来了，只是不知道要写配置文件）。
   */
  function setupUse(input) {
    const wantDir = oneLine(input.dir)
    if (!wantDir) return { ok: false, step: 'parse', error: '还没填目录。' }
    // 版本：老师给的接入文字里写了 `版本 = v1.0.0`，学生就该一次拿到那一版。
    // 合法性由 cloneArgs 再过一遍（非法 ref 会被丢掉，退回整仓 clone）。
    const tag = oneLine(input && input.tag)
    const target = path.resolve(wantDir)
    if (!fs.existsSync(target)) {
      return { ok: false, step: 'inspect', error: '这个目录不存在：' + target }
    }
    const adopted = adoptWorkspace(target, '首次启动向导（指定已有目录）')
    if (!adopted.ok) return { ok: false, step: 'verify', error: adopted.error }
    const cfg = ensureCourseConfig(target)
    const wf = writeWorkspaceFile(target)
    return { ok: true, mode: 'existing', dir: target, course: adopted.course, courseConfig: cfg, workspaceFile: wf }
  }

  /**
   * clone 之前的**同步判断**：解析地址 → 看落点现状 → 判断能不能往下走。
   *
   * ── 为什么单独抽出来（而不是留在任务里）──────────────────────────────────
   * 这三步**不碰网络、不起进程**，快得可以忽略；而它们要回答的恰恰是
   * 「这个地址/这个落点行不行」—— 用户最想**立刻**知道的那类问题。
   * 放进异步任务之后，这些判断会拖到"下一帧"才回来，界面上先闪一下
   * "准备中…" 再报错，而错误本来可以瞬间给出。
   * 所以：**能同步回答的都同步回答**，只有真的 clone 才进任务。
   *
   * 两条路（`startCloneJob` 与这里的 `plan`）**必须给出同一套判据** ——
   * 断言 `verify-setup-wizard.mjs` 对有副作用的那几条只测 plan（同步、可测），
   * 对"起任务"只测它立刻返回 jobId。
   *
   * @returns {{ok:true, parsed:object, target:string, state:object}
   *          |{ok:false, step:string, error:string, state?:object}}
   */
  function planClone(input) {
    const repoInput = oneLine(input && input.repo)
    const parsed = parseRepoInput(repoInput)
    if (!parsed.ok) return { ok: false, step: 'parse', error: parsed.error }
    const wantDir = oneLine(input && input.dir) || defaultTargetDir(os.homedir(), parsed.name, COURSE.code)
    // 版本：老师给的接入文字里写了 `版本 = v1.0.0`，学生就该一次拿到那一版。
    // 合法性由 cloneArgs 再过一遍（非法 ref 会被丢掉，退回整仓 clone）。
    const tag = oneLine(input && input.tag)
    const target = path.resolve(wantDir)
    const state = inspectTarget(target, {
      exists: (p) => fs.existsSync(p),
      isDir: (p) => { try { return fs.statSync(p).isDirectory() } catch (e) { return false } },
      listDir: (p) => { try { return fs.readdirSync(p) } catch (e) { return [] } },
    })
    const verdict = judgeTarget(state)
    if (!verdict.ok) {
      return {
        ok: false, step: 'inspect', state, mode: verdict.mode, error: verdict.note,
        // 「已经是仓库」那一档不是错误，是**换一条路**：直接用现有目录（见 startCloneJob）
        useExisting: verdict.mode === 'use-existing',
      }
    }
    return { ok: true, parsed, target, state, tag }
  }

  /**
   * ── clone 放进后台任务（老师提的「加一个进度条可视化」）────────────────────
   *
   * 为什么要变成"任务"而不是一个同步动作：
   *   clone 一个课程仓要几十秒到几分钟，而界面在此之前只能说一句"处理中…"。
   *   git 自己一直在往 stderr 写进度（`--progress` 就是干这个的），我们要做的是
   *   **把它接出来给界面**，而不是让用户对着一个不动的小时转圈。
   *
   * ── 为什么用 spawn 而不是 runCaptured ────────────────────────────────────
   * `runCaptured` 是**同步**的：它要等子进程结束才返回，中间拿不到任何东西。
   * 而这里要边跑边读。所以用 `spawn`，并且**沿用同一套沙箱绕法**：
   *   本沙箱不给命名管道（带管道的 `stdio: 'pipe'` 一律 EPERM，而且不抛异常），
   *   所以 stdout/stderr 重定向到**文件**，再由轮询去读那个文件的最新一行。
   *   这与 runCaptured 的做法一致，只是把"跑完再读"换成"边跑边读"。
   *
   * ⚠️ 由此带来两个必须守住的性质：
   *   ① 轮询读文件**每次都要容错**（文件还没建、只写了一半、被删了）——
   *      轮询里的异常绝对不能冒出去把任务弄挂；
   *   ② 任务状态要能被**多次**读（界面每 500ms 读一次），而且**跑完不能立刻删**——
   *      否则最后一次读到的还是 running，界面会永远停在 99%。
   */
  const cloneJobs = new Map()
  const CLONE_JOB_TTL_MS = 10 * 60 * 1000

  /** 起一个任务：立刻返回 jobId，clone 在后台跑 */
  function startCloneJob(input) {
    const jobId = 'clone-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    const job = {
      id: jobId, status: 'running', step: '准备中', percent: 0, phase: '', counts: '', rate: '',
      dir: '', remote: '', startedAt: Date.now(), endedAt: 0, result: null, lines: [],
    }
    cloneJobs.set(jobId, job)
    // 清理过期任务（跑完 10 分钟后丢掉，避免长跑进程里越积越多）
    for (const [k, v] of cloneJobs) {
      if (v.endedAt && Date.now() - v.endedAt > CLONE_JOB_TTL_MS) cloneJobs.delete(k)
    }
    // 立刻开跑（不 await）：动作本身马上返回 jobId，界面靠 setup.progress 轮询
    Promise.resolve().then(() => runCloneJob(job, input)).catch((e) => {
      job.status = 'failed'
      job.endedAt = Date.now()
      job.result = { ok: false, step: 'clone', error: 'clone 任务内部错误：' + oneLine(e && e.message) }
    })
    return jobId
  }

  async function runCloneJob(job, input) {
    // ⚠️ 判断全部走 planClone（同步、与界面那一条路**同一套判据**）——
    //    两处各写一份的话，"界面上说不行、任务里却继续跑"这种分叉迟早会出现。
    const plan = planClone(input)
    if (!plan.ok) {
      job.dir = plan.target || job.dir
      // 「已经是仓库」：不 clone，直接认下来（这多半是用户指到了自己的旧 clone）
      if (plan.useExisting) {
        job.step = '检查落点'
        const adopted = adoptWorkspace(path.resolve(oneLine(input.dir) || plan.target), '首次启动向导（已有仓库）')
        if (adopted.ok) {
          const cfg = ensureCourseConfig(path.resolve(oneLine(input.dir) || plan.target))
          const wf = writeWorkspaceFile(path.resolve(oneLine(input.dir) || plan.target))
          job.status = 'done'; job.endedAt = Date.now(); job.percent = 100; job.step = '已认下来（没有 clone）'
          job.result = {
            ok: true, mode: 'existing', dir: path.resolve(oneLine(input.dir) || plan.target),
            steps: [{ cmd: '（已在本地，未 clone）', code: 0, out: '' }],
            courseConfig: cfg, workspaceFile: wf, course: adopted.course,
          }
          return
        }
      }
      job.status = 'failed'; job.endedAt = Date.now()
      job.result = { ok: false, step: plan.step, error: plan.error }
      return
    }
    const { parsed, target } = plan
    job.dir = target
    job.remote = parsed.remote
    // ⚠️ 这一行在重构时被漏掉过一次：`git` 没定义，于是任务走到这里就抛
    //    「git is not defined」，而它被任务外层的 catch 包成"内部错误" ——
    //    用户看到的是"clone 任务内部错误"，完全不知道是缺了一行赋值。
    //    断言 ⑧c 抓到的（它读 result.error 的内容）。
    const git = gitBin()
    job.step = '检查 git'
    const probeArgv = gitArgv(git, versionArgs())
    const probe = runCaptured(probeArgv.cmd, probeArgv.args, { timeout: 20000, hintDir: findWriteHint() })
    if (runExitCode(probe) !== 0) {
      job.status = 'failed'; job.endedAt = Date.now()
      job.result = {
        ok: false, step: 'git',
        error: '这台机器上跑不了 git（' + git + '）：' + (runOutput(probe) || '没有输出')
          + '　git 是 clone 与后续「拉取更新」都要用的东西，先装它（或把它放进 PATH）再回来。',
      }
      return
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })

    // ── 真正跑 clone：输出重定向到文件，边跑边读 ──
    const args = cloneArgs(parsed.remote, target, plan.tag)
    job.step = '正在 clone'
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cip-clone-'))
    const outPath = path.join(tmp, 'out.txt')
    const errPath = path.join(tmp, 'err.txt')
    const r = await new Promise((resolve) => {
      let child = null
      let settled = false
      let timedOut = false
      const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
      try {
        const ofd = fs.openSync(outPath, 'w')
        const efd = fs.openSync(errPath, 'w')
        const ga = gitArgv(git, args)
        child = spawn(ga.cmd, ga.args, { stdio: ['ignore', ofd, efd], windowsHide: true })
        /**
         * ⚠️ 硬超时。这条异步路（为了进度条而用 spawn 边跑边读）**原来一个超时都没有** ——
         *    而同步那条路（runCaptured）是有的（600000）。
         *
         * 少了它的后果不是"慢"，是**出不来**：网络半死不活时（公司代理吞包、
         * 酒店/校园网的 captive portal、网线拔了）clone 会一直挂着，老师的进度条
         * 永远停在「正在 clone」，界面没有任何按钮能让他退出 —— 唯一的出路是重启 DSH。
         * 而那时他并不知道该不该等。"永远 running"是这套向导里最糟的一种失败。
         *
         * 10 分钟是按「几百 MB 的课程仓 + 慢网」留的余量，不是按"看起来够快"。
         * 超时后**必须 kill 掉子进程**：只是不再等它的话，它会继续占着落点目录，
         * 老师重试时撞上"目录非空"又是另一个看不懂的错。
         *
         * ⚠️ `CIP_CLONE_TIMEOUT_MS` 是**给测试用的**口子（与本项目其它测试口子
         *    同一套做法：CIP_GIT_BIN / CIP_WORKSPACE_FILE / CIP_COURSE_DIR）。
         *    没有它，"超时这条路"就只能靠真等 10 分钟来验 —— 等于永远没人验，
         *    而它是**唯一一条能把老师从"永远转圈"里救出来**的路。
         */
        const timeoutMs = Number(process.env.CIP_CLONE_TIMEOUT_MS) > 0
          ? Number(process.env.CIP_CLONE_TIMEOUT_MS) : 600000
        const killTimer = setTimeout(() => {
          timedOut = true
          killTree(child)
        }, timeoutMs)
        const timer = setInterval(() => {
          // 轮询 stderr 的最新一行 → 解析成进度。**所有异常都吞掉**：
          // 轮询失败最多是进度不动，绝不能把 clone 弄挂。
          try {
            if (!child.__cipFdsClosed) { /* 见下面 close 处理 */ }
            const tail = fs.readFileSync(errPath, 'utf8')
            const last = tail.split(/[\r\n]/).filter((s) => s.trim()).pop() || ''
            const p = parseGitProgress(last)
            if (p.kind === 'progress') {
              job.phase = p.phase
              job.step = phaseLabel(p.phase) + (p.counts ? '（' + p.counts + '）' : '')
              job.counts = p.counts
              job.rate = p.rate
              // clone 的进度条上限给到 95%：最后 5% 留给"校验 + 认下来 + 写配置"，
              // 否则进度条会先到 100% 再卡住，看起来像卡死
              job.percent = Math.min(95, Math.round(p.percent * 0.95))
            } else if (p.kind === 'phase') {
              job.step = phaseLabel(p.phase)
              job.phase = p.phase
            }
          } catch (e) { /* 轮询读不到就跳过这一轮 */ }
        }, 400)
        child.on('error', (e) => { clearInterval(timer); clearTimeout(killTimer); finish({ status: null, error: e, timedOut }) })
        child.on('close', (code) => {
          clearInterval(timer)
          clearTimeout(killTimer)
          try { fs.closeSync(ofd) } catch (e) { /* 已关 */ }
          try { fs.closeSync(efd) } catch (e) { /* 已关 */ }
          finish({ status: code, error: null, timedOut })
        })
      } catch (e) { finish({ status: null, error: e, timedOut }) }
    })
    let stdout = ''
    let stderr = ''
    try { stdout = fs.readFileSync(outPath, 'utf8') } catch (e) { /* 没有就没有 */ }
    try { stderr = fs.readFileSync(errPath, 'utf8') } catch (e) { /* 同上 */ }
    const captured = { status: r.status, stdout, stderr, error: r.error }
    const explained = explainCloneOutput(captured, parsed.name)
    const steps = [{ cmd: 'git ' + args.join(' '), code: runExitCode(captured), out: runOutput(captured).slice(-4000) }]
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (e) { /* 清不掉不影响 */ }
    // 超时先说，别让下面的 explainCloneOutput 去解释一份因为被杀而残缺的输出 ——
    // 那会给出"连不上"之类的答案，而真实原因是"它挂住太久了"。
    if (r.timedOut) {
      job.status = 'failed'; job.endedAt = Date.now(); job.step = 'clone 超时'
      job.result = {
        ok: false, step: 'clone', steps, remote: parsed.remote, dir: target,
        error: 'clone 跑了超过 10 分钟还没结束，已经把它停掉了。多半是网络把它卡住了'
          + '（公司代理、酒店/校园网那种要先登录的页面、或者网线断了）。'
          + '换个网络重来一次通常就好；如果重来时提示落点不是空的，把 '
          + target + ' 里那份没下完的东西删掉再点一次'
          + '（**插件不会替你删目录** —— 它从第一天起就不动你没让它动的东西）。'
          + '实在不行可以让老师把课程仓打包发给你，用「更多选项 → 就用这个目录」指过来。',
      }
      return
    }
    if (!explained.ok) {
      job.status = 'failed'; job.endedAt = Date.now(); job.step = 'clone 失败'
      job.result = { ok: false, step: 'clone', error: explained.why, steps, remote: parsed.remote, dir: target }
      return
    }
    job.percent = 96; job.step = '校验课程结构'
    const marker = path.join(target, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])
    if (!fs.existsSync(marker)) {
      job.status = 'failed'; job.endedAt = Date.now()
      job.result = {
        ok: false, step: 'verify', steps, remote: parsed.remote, dir: target,
        error: 'clone 成功了，但这个仓里没有「' + WORKSPACE_MARKER.join('\\') + '」——'
          + '它可能只是一个空仓、或者不是课程仓（老师那边还没发布过）。'
          + '请找老师确认公开仓，或改填另一个地址。落点：' + target,
      }
      return
    }
    job.percent = 98; job.step = '登记到面板'
    const adopted = adoptWorkspace(target, '首次启动向导（clone 下来的）')
    if (!adopted.ok) {
      job.status = 'failed'; job.endedAt = Date.now()
      job.result = { ok: false, step: 'verify', error: adopted.error, steps, dir: target }
      return
    }
    const cfg = ensureCourseConfig(target)
    const wf = writeWorkspaceFile(target)
    job.status = 'done'; job.endedAt = Date.now(); job.percent = 100; job.step = '配好了'
    job.result = {
      ok: true, mode: 'clone', dir: target, remote: parsed.remote, steps,
      course: adopted.course, courseConfig: cfg, workspaceFile: wf,
    }
  }

  /** 界面轮询它拿进度：只回状态，不回大块数据（每次 500ms 一次的东西要小） */
  function cloneProgress(jobId) {
    const job = cloneJobs.get(String(jobId || ''))
    if (!job) return { ok: false, error: '这个任务不在了（可能已过期，或宿主重启过）—— 重新点一次即可。' }
    return {
      ok: true, jobId: job.id, status: job.status,
      step: job.step, phase: job.phase, percent: job.percent, counts: job.counts, rate: job.rate,
      dir: job.dir, remote: job.remote,
      elapsedMs: (job.endedAt || Date.now()) - job.startedAt,
      done: job.status !== 'running',
      result: job.status === 'running' ? null : job.result,
    }
  }

  /** runCaptured 的临时文件落点提示：工作区可能是空的，用一个必然可写的目录。 */
  function findWriteHint() {    try { return fs.existsSync(WORKSPACE) ? WORKSPACE : os.homedir() } catch (e) { return undefined }
  }

  /**
   * ── 课程切换 ────────────────────────────────────────────────────────────
   *
   * 老师的原话：「课程切换（展示/切换公开仓）没做」。
   *
   * 实际情况是：**解析链早就会解析多门课**（`resolveWorkspace` 会遍历
   * `<根>/课程/<码>/`，共享式布局里共享内容在上一层），
   * 但界面上**没有任何地方**告诉你现在是哪一门、也没有任何办法切过去 ——
   * 于是老师只能靠改环境变量或手改那个配置文件。功能在、入口不在。
   *
   * 这一组补的就是入口，而且刻意**只做两件事**：
   *   · `course.list`  **只读**：这台机器上还有哪几门课可以切过去；
   *   · `course.switch` 切过去（**写的是那门课自己的目录**，见下面的注释）。
   *
   * ⚠️ 为什么"切过去"要写**课程目录**而不是根目录：
   *    共享式布局里根目录下有 `课程/A`、`课程/B` 两门课，把根目录写进配置文件，
   *    下次启动 `resolveWorkspace` 会**自动挑第一个**（按码排序）——
   *    于是老师切到 B、重启之后又变回 A。症状是"切换不管用"，
   *    而中间没有任何一步会报错。写课程目录之后，
   *    解析链从那个目录向上找到共享内容，认出来的就是这一门。
   */
  function courseEntry(dirAbs, how, code) {
    const abs = path.resolve(dirAbs)
    let title = ''
    try { title = oneLine(JSON.parse(fs.readFileSync(path.join(abs, COURSE_CONFIG_REL), 'utf8')).title) } catch (e) { /* 没有配置就用索引 */ }
    if (!title) {
      try { title = oneLine(JSON.parse(fs.readFileSync(path.join(abs, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1]), 'utf8')).course) } catch (e) { /* 两处都读不到就留空 */ }
    }
    return { dir: abs, code: String(code || ''), title, how }
  }

  const samePath = (a, b) => {
    try { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() } catch (e) { return false }
  }

  function courseState() {
    const root = path.resolve(WORKSPACE)
    const curDir = path.resolve(COURSE_DIR || WORKSPACE)
    const seen = new Set([curDir.toLowerCase()])
    const options = []
    // ① 当前这门（永远排第一，界面于是总能显示"现在在哪"）
    options.push(Object.assign(courseEntry(curDir, '当前', WS.courseCode), { kind: 'current', isCurrent: true }))
    /**
     * ② 同一个根目录下**另外那几门**（共享式布局）。
     *    ⚠️ 用 `listCourses(root)` 而不是自己 readdir：那个函数同时给出
     *       "这门课有没有自己的 课程配置.json"，是课名的唯一来源（见 adoptWorkspace 的注释）。
     */
    for (const c of listCourses(root)) {
      if (seen.has(c.dir.toLowerCase())) continue
      seen.add(c.dir.toLowerCase())
      options.push(Object.assign(courseEntry(c.dir, '同一目录下的课程', c.code), { kind: 'layout', isCurrent: false }))
    }
    /**
     * ③ `~/DSH-*`（向导已经算过的那一份，见 setupState）。
     *    老师手上有几个 clone 时，这是最省事的切换方式 —— 不必敲路径。
     *
     * ⚠️ 只把**看起来像工作区**的那些放进可点列表（列一个点不动的项比不列更糟），
     *    但那些**不像工作区**的目录也要带出来（`nearbyRejected`）：
     *    老师在文件管理器里明明看得见 `~/DSH-xxx`，而切换器里一个都没有 ——
     *    不说原因的话，他只会得出"这个切换器是坏的"。
     */
    const nearby = []
    const nearbyRejected = []
    try {
      for (const e of fs.readdirSync(os.homedir(), { withFileTypes: true })) {
        if (!e.isDirectory() || !/^DSH-/i.test(e.name)) continue
        const p = path.join(os.homedir(), e.name)
        const marker = path.join(p, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])
        let ok = false
        try { ok = fs.existsSync(marker) } catch (err) { ok = false }
        if (ok) nearby.push(p)
        else nearbyRejected.push({ dir: p, why: '里面没有 ' + WORKSPACE_MARKER.join('\\') + '，所以它不是一个课程工作区' })
        if (nearby.length >= 8 && nearbyRejected.length >= 8) break
      }
    } catch (e) { /* 读不到家目录就当没有 */ }
    for (const p of nearby) {
      if (seen.has(p.toLowerCase())) continue
      seen.add(p.toLowerCase())
      options.push(Object.assign(courseEntry(p, '这台机器上以前 clone 的', ''), { kind: 'nearby', isCurrent: false }))
    }
    return {
      ok: true,
      current: Object.assign(courseEntry(curDir, WS.how || '', WS.courseCode), {
        workspace: root, shared: !!WS.shared, courseTitle: COURSE.title || '',
      }),
      options,
      // ⚠️ `canSwitch` **不再用来决定"要不要显示入口"**，只用来决定"要不要摆下拉框"。
      //    这个区分是被真实反馈逼出来的：用户说"刷新后还是没看到能切换课程的入口" ——
      //    而那台机器上只有一个工作区（他自己那门课），于是 others 为空、
      //    界面退化成一个**纯文字标签**，看起来就是"没做"。
      //    入口必须**永远在**：哪怕只有一门课，也要能点开、能填一个目录指过来。
      canSwitch: options.length > 1,
      // 看见了但用不了的（不是工作区）：界面要能说出原因，而不是装作没看见
      nearbyRejected,
      home: os.homedir(),
      workspaceFile: defaultWorkspaceFile(),
    }
  }

  /**
   * 切到另一门课 —— **一个入口，两种情形**。
   *
   * 为什么合成一个而不是给界面两个动作：
   *   对老师来说"换一门课"就是一件事。分成「同目录下换课」与「换到另一个 clone」
   *   两条路，界面就得自己判断该调哪个 —— 判断散在两处必然漂移，
   *   而漂移的症状是"点了没反应"或者"切过去还是旧数据"。
   *
   * 两种情形的差别只在**代价**，不在语义：
   *   · `dir` 就在当前根目录的 `课程/` 下 → 热切换（`useCourse`，同步换三个值 + 清缓存），
   *     共享内容本来就在同一个根，不必重新认工作区；
   *   · 别的目录（另一个 clone、另一个根）→ 向上找共享内容 → 重新认下来。
   */
  function courseSwitch(args) {
    const want = oneLine(args && args.dir)
    if (!want) return { ok: false, error: '没说要切到哪一门课。' }
    const abs = path.resolve(want)
    const root = path.resolve(WORKSPACE)
    const code = oneLine(args && args.code)
    const markerOk = (d) => {
      try { return fs.existsSync(path.join(d, WORKSPACE_MARKER[0], WORKSPACE_MARKER[1])) } catch (e) { return false }
    }

    // 情形一：同一根目录下的另一门课（`<根>/课程/<码>/`）
    const inRootCourses = path.join(root, COURSE_HOME_DIR)
    const isSibling = code && samePath(path.dirname(abs), inRootCourses)
    if (isSibling) {
      // ⚠️ 必须**真的**存在才算数：`useCourse` 找不到课程码时会抛，
      //    那是对的（绝不能悄悄回落到根目录 —— 见 useCourse 的注释）。
      //    但抛出来的异常在这里**接住并变成 ok:false**：这个函数既被 HTTP 层调，
      //    也被断言与被 `switchCourse` 直接调；让它在一条路上抛、另一条路上返回
      //    `{ok:false}`，调用方就得两套写法都写一遍 —— 而漏掉一套的症状是
      //    "点了切换什么都没发生，控制台里一行红字"。统一成返回对象。
      let r = null
      try {
        r = useCourse(code)
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) }
      }
      const wf = writeWorkspaceFile(abs)
      // ⚠️ 这里不能调 `info()`：它是 core **返回对象上的一个键**，
      //    不是本作用域里的函数（第一版就是这么写的，一调用就是
      //    `info is not defined`，而它只在"同根换课"这一条路上才炸）。
      //    要回给界面的那几个字段，直接从 courseState() 拿。
      return Object.assign({ ok: true, switchedTo: abs, workspaceFile: wf }, r, courseState())
    }

    // 情形二：换到另一个目录（另一个 clone / 另一个根）
    let target = abs
    let hops = 0
    while (!markerOk(target) && hops < 3) {
      const up = path.dirname(target)
      if (up === target) break
      target = up
      hops += 1
    }
    if (!markerOk(target)) {
      return {
        ok: false,
        error: '这个目录不是课程工作区（缺 ' + WORKSPACE_MARKER.join('\\') + '）：' + abs
          + '　切换只认这一个判据 —— 与首次启动向导、与解析链用的是同一条。',
      }
    }
    // 传 title/code 的理由见 adoptWorkspace 里那段：共享布局下根目录那份索引
    // **不是**这门课的索引，不能拿它起名。
    const entry = courseEntry(abs, '面板顶栏切换', code)
    const adopted = adoptWorkspace(target, '面板顶栏切换课程', {
      courseDir: abs, courseCode: code, title: entry.title,
    })
    if (!adopted.ok) return adopted
    // 写**课程目录**（不是工作区目录）：共享式布局里根目录下有 A、B 两门课，
    // 写根目录的话下次启动会按码排序自动挑第一个 —— 老师切到 B、重启又变回 A，
    // 症状是"切换不管用"，而中间没有任何一步会报错。
    const wf = writeWorkspaceFile(abs)
    return Object.assign({ ok: true, switchedTo: abs, workspaceFile: wf }, courseState())
  }

  /**
   * ── 自动更新（学生端要课程内容；教师端要学生推上来的东西）──────────────
   *
   * 老师的要求（原话）：「自动查找 GitHub 上公开仓的更新信息并定时重新更新，
   * 比如使用期间十分钟一次，重新启用时自动更新」。
   *
   * 这一块**只解决"公开仓 → 学生看到"那一段**：它拉的是**本工作区的上游**。
   * 它**不能**把学生的私有提问送到老师那儿 —— 那些数据从来没进过任何一个
   * 学生能写、老师能读的地方（见交接文档四之三十八）。
   * 别把它当成那一件事的答案。
   *
   * 三条硬约束，每一条都对应一种真的会毁数据的方式：
   *
   *   ① **只 fast-forward**（`git pull --ff-only`）。绝不 rebase、绝不 merge：
   *      老师的工作区里有教案草稿，学生的工作区里有他的提问，
   *      自动跑一次 merge 出冲突，用户看到的是一个他完全看不懂的状态。
   *      快进不了就**如实说"要你手动处理"**，把命令给他。
   *
   *   ② **有未提交改动时一步都不动**（`git status --porcelain` 非空就拒）。
   *      他没提交的东西可能正是他刚写的一段教案 —— 自动 pull 撞上它
   *      要么失败、要么产生 merge，两种都比"这次不更新"糟得多。
   *
   *   ③ **失败只提示，不报红错**。离线是常态（这个项目里 GitHub 时通时不通），
   *      一条会随网络变红的提示会训练用户无视所有提示。
   *      所以这一组动作**永远返回 `ok:true`**，用 `level` 字段说清状态。
   */
  function updateState() {
    const ws = WORKSPACE
    const st = readRepoState(ws)
    const out = {
      ok: true, workspace: ws, hasRepo: !!st.hasRepo, remote: st.remoteSafe || st.remoteAny || '',
      branch: st.branch || '', dirty: false, changed: 0,
      behind: null, ahead: null, canPull: false,
      level: 'unknown', text: '', hint: '', pullCmd: '',
    }
    if (!st.hasRepo) {
      out.level = 'no-repo'
      out.text = '这个工作区还不是 git 仓库 —— 没有上游可以更新。'
      return out
    }
    if (!out.remote) {
      out.level = 'no-remote'
      out.text = '工作区没有连远端 —— 更新无从谈起。'
      return out
    }
    const git = gitBin()
    // 改动：只看**跟踪文件**的改动。忽略项不算 ——
    // 学生的提问、`我的身份.json` 都在 .gitignore 里，
    // 不该因为"他有提问"就把自动更新整个关掉（那会让这个功能对最需要它的人失效）。
    const stt = runCaptured(git, ['--no-optional-locks', '-C', ws, 'status', '--porcelain=v1'],
      { timeout: 60000, hintDir: ws })
    if (runExitCode(stt) === 0) {
      out.changed = parseChangedPaths(stt.stdout).length
      out.dirty = out.changed > 0
    }
    const ref = st.branch ? ('origin/' + st.branch) : 'origin/main'
    const lg = runCaptured(git, ['--no-optional-locks', '-C', ws, 'rev-list', '--left-right', '--count',
      (st.branch || 'HEAD') + '...' + ref], { timeout: 60000, hintDir: ws })
    if (runExitCode(lg) === 0) {
      const ab = parseAheadBehind(lg.stdout)
      if (ab) { out.behind = ab.behind; out.ahead = ab.ahead }
    }
    out.pullCmd = ['cd "' + ws + '"', 'git pull --ff-only'].join('\n')
    if (out.behind === null) {
      out.level = 'unknown'
      // ⚠️ 措辞不点名 GitHub：远端可能是自建 git（见 sanitizeRemoteUrl）
      out.text = '读不到「远端有没有新东西」（多半是还没 fetch 过，或者现在连不上远端）。'
      out.hint = '等网络好一点再打开面板；也可以自己在终端里跑一次 `git fetch`。'
      return out
    }
    if (out.behind === 0) {
      out.level = 'up-to-date'
      out.text = '已经是最新的。'
      return out
    }
    if (out.dirty) {
      out.level = 'blocked'
      out.text = '远端有 ' + out.behind + ' 个新提交，但你这台机器上有 ' + out.changed
        + ' 个文件改了还没提交 —— 所以这次**不替你更新**。'
      out.hint = '先把你自己的改动提交掉（或者先挪到别处），再点「拉取更新」。'
      return out
    }
    out.canPull = true
    out.level = 'behind'
    out.text = '远端有 ' + out.behind + ' 个新提交可以拉'
      + (out.ahead ? ('（本机另有 ' + out.ahead + ' 个没推上去的，那些不受影响）') : '') + '。'
    return out
  }

  /**
   * 真的拉一次。**只有 updateState 说 canPull 时才动手。**
   * 永远返回 `ok:true`（见上面第 ③ 条：失败只提示）。`pulled:true` 才算真的更新了。
   */
  function updatePull() {
    const before = updateState()
    if (!before.canPull) return Object.assign({ pulled: false, reason: before.level }, before)
    const git = gitBin()
    const r = runCaptured(git, ['--no-optional-locks', '-C', WORKSPACE, 'pull', '--ff-only'],
      { timeout: 180000, hintDir: WORKSPACE })
    if (runExitCode(r) === 0) {
      return Object.assign({ pulled: true, reason: 'ok', output: runOutput(r).slice(-2000) }, updateState())
    }
    // 快进不了（本地也有提交，或远端被 force push 过）：**说清楚，把命令给他**
    return Object.assign({}, updateState(), {
      pulled: false, reason: 'ff-failed', canPull: false,
      output: runOutput(r).slice(-2000),
      level: 'blocked',
      text: '拉不动：远端和本机都往前走过了，自动更新**不会**替你合并。',
      hint: '在终端里跑一次 `git pull --rebase`（或 `git pull --no-rebase`），'
        + '看清冲突再决定怎么处理。命令在下面。',
    })
  }

  /** 向导的动作集合。各插件在自己的 handlers 里 `...core.coreHandlers` 合并进去。 */
  const coreHandlers = {
    'setup.info': async () => setupState(),
    /**
     * ⚠️ 这个动作**不再**同步跑完 clone —— 它起一个后台任务，立刻返回 `jobId`。
     *
     * 为什么改：clone 要几十秒到几分钟，同步动作会让界面卡在"处理中…"，
     * 用户既看不到进度、也不知道是不是死了（老师这次提的就是「加一个进度条可视化」）。
     * 返回值里带上任务状态的第一帧，界面就不必先猜再轮询。
     * 界面拿 `setup.progress` 每 500ms 轮一次，跑完时最后一次响应里带 `result`。
     */
    'setup.clone': async (args) => {
      const input = args && typeof args === 'object' ? args : {}
      const jobId = startCloneJob(input)
      return Object.assign({ ok: true, async: true, jobId }, cloneProgress(jobId))
    },
    'setup.progress': async (args) => cloneProgress(args && args.jobId),
    /**
     * 解析老师发来的「接入文字」。
     *
     * 学生端只做一件事：把这段文字整段粘进来。这里把它拆成
     * 课程名/课程码/课程仓/版本/提问仓，并**顺便算出建议落点**
     * （`~/DSH-<课程码>`）—— 学生不需要自己拼路径，也不需要懂 URL。
     */
    'setup.enroll': async (args) => {
      const input = args && typeof args === 'object' ? args : {}
      const r = parseEnrollText(input.text)
      if (!r.ok) return r
      const suggestedDir = defaultTargetDir(os.homedir(), r.repoName || '', r.code || COURSE.code || '')
      return Object.assign({ ok: true }, r, { suggestedDir })
    },
    /**
     * 目录浏览（给向导的「选个位置」用）。
     *
     * 老师的要求：**存储位置改为选择而非输入**。输入路径是最容易出错的
     * 一种交互（少一层、盘符写错、中文空格），而错的后果是 clone 到一个奇怪的
     * 地方、下次面板又找不到。
     *
     * 只列目录、不读文件内容；不传 path 时从用户主目录开始（Windows 下额外给盘符）。
     */
    'setup.browse': async (args) => {
      const input = args && typeof args === 'object' ? args : {}
      const want = oneLine(input.path)
      const dir = want ? path.resolve(want) : os.homedir()
      let items = []
      try {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!e.isDirectory()) continue
          if (e.name === 'node_modules' || e.name[0] === '.') continue
          items.push({ name: e.name, path: path.join(dir, e.name) })
        }
      } catch (e) {
        return { ok: false, error: '读不到这个目录：' + dir + '（' + oneLine(e && e.message) + '）' }
      }
      items.sort((a, b) => a.name.localeCompare(b.name))
      const parent = path.dirname(dir)
      // Windows：把盘符也列出来，否则学生从主目录没法走到 D:/
      const drives = []
      if (process.platform === 'win32') {
        for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
          const p = letter + ':\\'
          try { if (fs.existsSync(p)) drives.push({ name: letter + ':', path: p }) } catch (e) { /* 没有这个盘 */ }
        }
      }
      return {
        ok: true, dir, parent: parent === dir ? '' : parent, items, drives,
        sep: path.sep,
      }
    },
    'setup.use': async (args) => setupUse(args && typeof args === 'object' ? args : {}),
    // 「资料」页的数据源。与 setup.* 放在一起的理由一样：
    // 它是**两端都要有**的内核能力（学生要下载、老师要核对清单），
    // 让两个插件各自展开同一份，就不存在"一端加了另一端忘了"。
    'materials.list': async () => materialsState(),
    // 课程切换（多门课 / 多个 clone 时用）。
    //
    // ⚠️ 只挂**一个**动作，而且名字是 `course.switch`（两端通用）。
    //    那个"还能去哪几门课"的清单**不进 coreHandlers**，而是像 `setupState`
    //    那样挂在 core 对象上（`courseOptions`）—— 因为教师端已经有一个
    //    `course.list`，形状不同。两边同名的话，谁赢取决于 `...core.coreHandlers`
    //    的展开顺序，而对象字面量允许重复键、**不报错**：
    //    症状是界面上少了几个可切的课，且没有任何地方提示。
    //    这个项目已经在 `info().course` 那个键上栽过一次同样的跟头。
    'course.switch': async (args) => courseSwitch(args && typeof args === 'object' ? args : {}),
    // 自动更新：`update.status` 纯读盘 + 一次 rev-list；`update.pull` 只在
    // updateState 说 canPull 时才动工作区（见那两个函数的注释）。
    // 两端都要有 —— 学生拉课程内容，老师拉学生推上来的东西，是同一件事。
    'update.status': async () => updateState(),
    'update.pull': async () => updatePull(),
  }

  // ── 资料（课件原件 / 讲义 PDF / 数据集）─────────────────────────────
  /**
   * 读 `资料.json`，把它变成界面能直接渲染的东西。
   *
   * 三件事在这里定好，界面不再自己判断（判断散成三处必然漂移）：
   *   ① **本地文件的实际大小**：清单里的 size 是老师（或生成器）填的，
   *      而文件可能后来被换过。以磁盘为准，清单那个只作远程项的参考。
   *   ② **本地那一项到底存不存在**：不存在时界面要能说出来（"这一项指向的文件不在仓里"），
   *      而不是给一个点了 404 的下载按钮。这是最容易让老师困惑的一档 ——
   *      他明明写了清单，学生却点不动。
   *   ③ **预览方式**：`previewTarget()` 决定用 iframe / img / video / 还是"去课件页"。
   */
  async function materialsState() {
    let raw = null
    let readError = ''
    try {
      if (fs.existsSync(abs(MATERIALS_REL))) raw = JSON.parse(readText(MATERIALS_REL))
    } catch (e) {
      // 清单坏了不能把面板弄挂（同 readCourseConfig 的口径）：给空清单 + 一句原因
      readError = '资料.json 读不动：' + oneLine(e && e.message)
    }
    const norm = normalizeManifest(raw || {})
    const items = norm.items.map((it) => {
      const localAbs = it.remote ? '' : abs(it.target)
      let exists = false
      let size = it.size
      try {
        if (localAbs && fs.existsSync(localAbs)) {
          exists = true
          const st = fs.statSync(localAbs)
          if (st.isFile()) size = st.size
        }
      } catch (e) { /* 读不到就当不存在 */ }
      const pv = previewTarget(it)
      const jump = slidesJump(it)
      return Object.assign({}, it, {
        size,
        sizeText: sizeText(size),
        /** 仓内文件是否真的在（远程项一律 true —— 它的可达性由学生那边的网络决定） */
        ok: it.remote || exists,
        missingWhy: (it.remote || exists) ? '' : ('仓里没有这个文件：' + it.target),
        preview: pv,
        jump,
      })
    })
    return {
      ok: true,
      hasManifest: !!raw || norm.items.length > 0,
      updated: norm.updated,
      note: norm.note,
      readError,
      /** 坏项单列：某项从清单里静默消失是最难查的一类（见 resources.js 的注释） */
      bad: norm.bad,
      items,
      count: items.length,
      kinds: MATERIAL_KINDS,
    }
  }

  async function loadIndex() {
    if (cache.index && Date.now() - cache.indexAt < 120000) return cache.index
    if (!exists(INDEX_REL)) return null
    const data = JSON.parse(readText(INDEX_REL))
    // 这里**不能**顺手把 cache.tree 清掉：内存层 2 分钟会过期一次，
    // 若那次过期同时废掉树，磁盘快照就永远用不上 —— 树是否有效由它自己的
    // 指纹（索引 + 教案目录的 mtime）决定，不该由索引的内存过期时间决定。
    cache.index = data; cache.indexAt = Date.now()
    return data
  }
  /**
   * 课程树。
   *
   * ⚠️ `hasPlan` / `planPath` **必须**和 `lesson.open` 走同一套解析（`planPathFor`）。
   *
   * 踩过的坑（端侧实测，学生机器上真实复现）：这里原来自己拼一条教师机路径 ——
   *     hasPlan: !!(l.plan && fs.existsSync(abs(m.dir + '\\' + m.planDir + '\\' + l.plan)))
   * 而公开仓里教案是**平铺**在 `教案/<模块>/` 下的，学生机上没有 `<模块>\\详细教案\\`
   * 这个目录 → 30 个课时全部 `hasPlan=false`。
   * 可 `lesson.open` 走的是 `planPathFor()`，它有三条兜底（课程.json / 模块目录 / 平铺目录），
   * 所以**同一份教案，一个页面说有、另一个页面说没有** ——
   * 鱼骨图整张在喊「这里没教案」，而那 6 份教案其实都在。
   *
   * 所以这里改成逐课时问 `planPathFor()`，不再另写一套路径拼接。
   * 之前把 `buildTree` 写成同步的没有理由 —— `getTree` 本来就是 async。
   */
  async function buildTree(idx) {
    if (!idx) return null
    // 「已发布」以 课程.json 为准（它才是老师发布动作的产物）。
    // 读不到时退回「有教案即已发布」—— 教师机就是这种情形（本地直接有教案文件，
    // 但没有 课程.json，因为那是发布工具生成的）。两条路都给一个明确布尔值，
    // 绝不能再让客户端拿 undefined 去判断。
    const pub = publishedFromCourseJson()
    const mods = []
    for (const m of idx.modules || []) {
      const lessons = []
      for (const l of m.lessons || []) {
        const rel = await planPathFor(l.no)
        lessons.push(Object.assign({}, l, {
          hasPlan: !!rel,
          planPath: rel,
          published: pub.fromJson ? pub.nos.has(Number(l.no)) : !!rel,
        }))
      }
      mods.push({
        name: m.name, theme: m.theme || '', range: m.range || '',
        dir: m.dir || '', planDir: m.planDir || '',
        lessons,
      })
    }
    return { course: idx.course, totalLessons: idx.totalLessons, modules: mods, gradingDimensions: idx.gradingDimensions || [] }
  }
  /**
   * 课程树。
   *
   * `hasPlan` 要对每个课时做一次 `existsSync`（30 次），而它只在
   * 「索引变了」或「教案目录变了」时才可能变。所以：
   *   指纹 = 索引文件 + 各模块的教案目录，任一 mtime 变化就整体重算。
   * 只缓存**这一份派生结果**，不缓存 AI 相关数据 —— 那是学生的钱换来的，
   * 缓存错位会给出「看起来对、其实答的是别的问题」的内容。
   */
  async function getTree(traces) {
    if (cache.tree) { if (traces) traces.push('缓存命中: tree(内存)'); return cache.tree }
    const idx = await loadIndex()
    if (!idx) return null
    const stamp = treeStamp(idx)
    cache.tree = await cached(WORKSPACE, 'tree', stamp, () => buildTree(idx), traces)
    return cache.tree
  }

  /**
   * 课程树的指纹：索引文件本身 + 每个模块的教案目录 + **平铺的 `教案/` 目录**。
   *
   * 为什么要带目录 mtime：`hasPlan` 取决于**教案文件在不在**，
   * 而新增一份教案**不会**改索引文件。只盯索引的话，老师刚写完教案，
   * 面板还会说「教案未撰写」——那正是最需要它说对的时候。
   *
   * 为什么还要加 `教案/`：`hasPlan` 现在走 `planPathFor()`，而它有**第三条兜底** ——
   * 公开仓里教案平铺在 `教案/<模块>/` 下。学生机上模块级教案目录**根本不存在**，
   * 只盯它们的话指纹就只剩索引那一项，于是「老师新发布了教案、学生拉取更新后
   * 树还是旧的」——`hasPlan` 永远不刷新。同理见 buildTree 的注释。
   */
  function treeStamp(idx) {
    const parts = [statOf(abs(INDEX_REL))]
    for (const m of (idx && idx.modules) || []) {
      if (m.dir && m.planDir) parts.push(statOf(abs(m.dir + '\\' + m.planDir)))
    }
    // 平铺目录（公开仓形态）也要进指纹，否则它的变化推不动树
    parts.push(statOf(abs('教案')))
    // 课程.json 决定 published（老师重新发布会改它，而教案文件本身没变）
    for (const rel of ['课程.json', '课程中心\\课程.json']) parts.push(statOf(abs(rel)))
    const ok = parts.filter(Boolean)
    if (!ok.length) return null
    // 把多个指纹合成一个：任一项变化都会改变这一串
    return {
      file: 'tree:' + ok.length,
      mtime: ok.reduce((a, x) => a + x.mtime, 0),
      size: ok.reduce((a, x) => a + x.size, 0),
    }
  }
  /**
   * 课时分隔页检测。
   *
   * 课件的课时分隔页有一个**极硬的版面签名**（实测第一章第 1/10/30/36 页完全一致）：
   *   4 个形状 —— 模块名(y≈83,h≈123) / 课时副标题(y≈239,h≈155) / 主讲人(y≈321) / 占位图(y≈475)
   * 用几何特征而不是标题文本判断，是因为：
   *   · 文本会变（"模块零"/"模块一"/"模块二"…）
   *   · 而且 PPT 里的课时标题与索引里的课时标题**并不严格一致**
   *     （例：PPT 写「用线性代数勒死自己（logits模型为例）」，索引写
   *       「从统计学习理论到深度学习的矩阵化重构」）
   * 所以这里只负责**切出边界并取出 PPT 自己的标题**，编号由顺序决定；
   * 映射到哪个课时（索引）交给人和 UI，不在这里猜。
   */
  function detectLessonDividers(slides) {
    const out = []
    for (const s of slides || []) {
      const shapes = s.shapes || []
      if (shapes.length !== 4) continue
      // 按 y 排序后核对四段的几何特征（容差放宽，不同章节略有余量）
      const byY = shapes.slice().sort((a, b) => a.y - b.y)
      const [mod, sub, who, ph] = byY
      const near = (v, t, tol) => Math.abs(v - t) <= tol
      if (!near(mod.y, 83, 20) || !near(mod.h, 123, 30)) continue
      if (!near(sub.y, 239, 20) || !near(sub.h, 155, 30)) continue
      if (!near(who.y, 321, 20)) continue
      if (!near(ph.y, 475, 25)) continue
      const moduleName = oneLine(mod.text)
      const title = oneLine(sub.text)
      if (!title) continue
      // 模块名形如「模块一：从机器学习到深度学习」，取冒号前作为模块标识
      const m = /^(模块[一二三四五六七八九十]+)/.exec(moduleName)
      out.push({
        index: s.index,
        module: m ? m[1] : moduleName,
        moduleLabel: moduleName,
        title: title,
      })
    }
    return out
  }

  async function getSlides(chapter) {
    const ch = CHAPTERS.indexOf(oneLine(chapter)) >= 0 ? oneLine(chapter) : CHAPTERS[1]
    if (cache.chapterCode === ch && cache.slides && Date.now() - cache.slidesAt < 60000) return cache.slides
    const rel = SLIDES_DIR + '\\' + ch + '.json'
    if (!exists(rel)) return null
    const data = JSON.parse(readText(rel))
    data.chapter = ch
    // ⚠️ 绝不改写 m.file。客户端把它当**裸文件名**再拼路由；
    //    曾经在这里拼过一次前缀，结果双前缀 → 媒体路由 400 → 所有图片都加载不出来。
    for (const slide of data.slides) for (const m of slide.media) if (!m.file) m.file = null

    // 课时切分：分隔页本身算作新课时的第一页，直到下一个分隔页为止
    const dividers = detectLessonDividers(data.slides)
    data.lessons = dividers.map((d, i) => ({
      seq: i + 1,
      startIndex: d.index,
      endIndex: dividers[i + 1] ? dividers[i + 1].index - 1 : (data.slides[data.slides.length - 1] || {}).index,
      module: d.module,
      moduleLabel: d.moduleLabel,
      title: d.title,
    }))
    // 每页回标它属于第几个课件课时，客户端据此做「课时 ↔ 页」联动
    const byIndex = new Map()
    for (const L of data.lessons) for (let k = L.startIndex; k <= L.endIndex; k += 1) byIndex.set(k, L.seq)
    for (const s of data.slides) s.lessonSeq = byIndex.get(s.index) || 0

    cache.slides = data; cache.slidesAt = Date.now(); cache.chapterCode = ch
    return data
  }

  // ── 教案与材料 ──
  /**
   * 公开仓的课程清单：`课程.json` 里**逐课时**的发布记录。
   *
   * 为什么单独抽出来：`课程.json` 是「老师发布了什么」的**权威来源** ——
   * 它里面出现过的课时号才算已发布。面板的「已发布 N」必须照它算。
   *
   * 踩过的坑（端侧实测）：树的每个课时原来**没有 published 字段**，
   * 而客户端写的是 `lessons.filter(l => l.published !== false).length` ——
   * `undefined !== false` 恒为真，于是 **30 个课时全被算成「已发布」**，
   * 而 `课程.json` 明明写着 publishedLessons=6。
   * 学生于是看到 24 个他根本拿不到资料的课时被标成「已发布」，
   * 点进去发现没教案，只会怀疑是面板坏了。
   *
   * @returns {{nos:Set<number>, total:number, fromJson:boolean}}
   */
  function publishedFromCourseJson() {
    for (const rel of ['课程.json', '课程中心\\课程.json']) {
      if (!exists(rel)) continue
      try {
        const j = JSON.parse(readText(rel))
        const nos = new Set()
        for (const mod of j.modules || []) {
          for (const l of mod.lessons || []) {
            if (l && l.no !== undefined && l.no !== null && l.no !== '') nos.add(Number(l.no))
          }
        }
        return { nos, total: Number(j.totalLessons) || nos.size, fromJson: true }
      } catch (e) { /* 换下一个候选 */ }
    }
    return { nos: new Set(), total: 0, fromJson: false }
  }

  /** 公开仓里的 课程.json 带 planPath，是学生端最可靠的「课时→教案」映射 */
  function planFromCourseJson(lessonNo) {
    for (const rel of ['课程.json', '课程中心\\课程.json']) {
      if (!exists(rel)) continue
      try {
        const j = JSON.parse(readText(rel))
        for (const mod of j.modules || []) {
          for (const l of mod.lessons || []) {
            if (Number(l.no) === Number(lessonNo) && l.planPath) {
              const rel2 = String(l.planPath).replace(/\//g, '\\')
              if (fs.existsSync(abs(rel2))) return rel2
            }
          }
        }
      } catch (e) { /* 换下一个候选 */ }
    }
    return ''
  }
  /**
   * 按课时号找教案。
   * 三条路，按可靠性排序：
   *   1. 公开仓的 课程.json（学生端就靠这条 —— 他们的 clone 里没有原始模块目录）
   *   2. 索引里的 m.dir\m.planDir\l.plan（老师机上是这条）
   *   3. 在 教案\<模块>\ 下按「课时N_*.md」找（兜底）
   */
  async function planPathFor(lessonNo) {
    const fromJson = planFromCourseJson(lessonNo)
    if (fromJson) return fromJson
    const idx = await loadIndex()
    for (const m of (idx && idx.modules) || []) {
      for (const l of m.lessons || []) {
        if (Number(l.no) !== Number(lessonNo)) continue
        const rel = m.dir + '\\' + m.planDir + '\\' + (l.plan || '')
        if (l.plan && fs.existsSync(abs(rel))) return rel
        const hit = listDir(m.dir + '\\' + m.planDir)
          .map((e) => e.name)
          .find((n) => /^课时(\d+)_/.test(n) && Number(/^课时(\d+)_/.exec(n)[1]) === Number(lessonNo))
        if (hit) return m.dir + '\\' + m.planDir + '\\' + hit
      }
    }
    for (const d of listDir('教案')) {
      if (!d.isDirectory()) continue
      const hit = listDir('教案\\' + d.name)
        .map((e) => e.name)
        .find((n) => /^课时(\d+)_/.test(n) && Number(/^课时(\d+)_/.exec(n)[1]) === Number(lessonNo))
      if (hit) return '教案\\' + d.name + '\\' + hit
    }
    return ''
  }
  async function listDocs() {
    const out = []
    const idx = await loadIndex()
    for (const m of (idx && idx.modules) || []) {
      for (const e of listDir(m.dir + '\\' + m.planDir)) {
        if (e.isFile() && /^课时\d+_.+\.md$/.test(e.name)) {
          out.push({ path: m.dir + '\\' + m.planDir + '\\' + e.name, name: e.name, kind: m.name, module: m.name })
        }
      }
    }
    // 公开仓里教案被平铺在 教案/<模块>/ 下，学生端没有原始模块目录，也一并收进来
    for (const d of listDir('教案')) {
      if (!d.isDirectory()) continue
      for (const e of listDir('教案\\' + d.name)) {
        if (e.isFile() && /\.md$/i.test(e.name)) {
          out.push({ path: '教案\\' + d.name + '\\' + e.name, name: e.name, kind: d.name, module: d.name })
        }
      }
    }
    for (const e of listDir('课程中心')) {
      if (e.isFile() && /\.md$/i.test(e.name)) out.push({ path: '课程中心\\' + e.name, name: e.name, kind: '课程中心' })
    }
    // 同一课时在原始模块目录和公开仓平铺目录里各有一份时，去掉重复（按文件名）
    const seen = new Set()
    return out.filter((d) => (seen.has(d.name) ? false : (seen.add(d.name), true)))
  }

  // ── 问题条目：公共面 + 学生私有面 ────────────────────────────
  function itemDirs() {
    const out = []
    if (exists(PUBLIC_ITEMS_REL)) out.push({ rel: PUBLIC_ITEMS_REL, scope: 'public' })
    for (const e of listDir(STUDENT_ITEMS_REL)) {
      if (e.isDirectory()) out.push({ rel: STUDENT_ITEMS_REL + '\\' + e.name, scope: 'student', student: e.name })
    }
    // 兼容旧布局（没有公共/学生分层时，条目直接放在 课程问题池\问题条目）
    if (exists('课程问题池\\问题条目')) out.push({ rel: '课程问题池\\问题条目', scope: 'legacy' })
    return out
  }
  async function listItems() {
    const items = []
    for (const d of itemDirs()) {
      for (const e of listDir(d.rel)) {
        if (!e.isFile() || !/\.md$/i.test(e.name)) continue
        const rel = d.rel + '\\' + e.name
        try {
          const doc = parseMarkdown(readText(rel))
          const f = doc.fields
          items.push({
            path: rel, scope: d.scope, student: d.student || f.student || '',
            id: f.id || '', title: f.title || e.name, summary: f.summary || '',
            topic: f.topic || '', concept: f.concept || '', loc: f.loc || '',
            module: f.module || '', lesson: f.lesson || '', type: f.type || '',
            // source 必须投影出来：面板已经区分「阅读器框选图区 / 作业 / B站评论…」，
            // 而「这条是批改自动生成的吗」正是靠它判断的 —— 少了它，
            // 界面上所有条目看起来都一样，没法把「批改生成的一堆」单独归拢。
            source: f.source || '',
            severity: f.severity || '', status: f.status || '', audit: f.audit || '',
            created: f.created || '', updated: f.updated || '', ai: f.ai || '',
            tokens: f.tokens || '', common: f.common || '',
            turns: readThread(abs(threadPathFor(rel))).length,
          })
        } catch (err) { /* 单条坏了不影响整池 */ }
      }
    }
    items.sort((a, b) => String(b.created + b.id).localeCompare(String(a.created + a.id)))
    return items
  }
  async function nextId(scope, student) {
    const all = await listItems()
    let max = 0
    for (const it of all) { const n = Number(String(it.id).replace(/\D/g, '')); if (n > max) max = n }
    void scope; void student
    return pad4(max + 1)
  }
  /** 读取一条条目：md + 线程 */
  function readItem(rel) {
    const doc = parseMarkdown(readText(rel))
    return { rel, fields: doc.fields, body: doc.body, turns: readThread(abs(threadPathFor(rel))) }
  }
  /** 写回一条条目：md（含线程的可读渲染）+ thread.json */
  function writeItem(rel, fields, sections, turns) {
    const parts = []
    for (const t of SECTION_ORDER) if (sections[t] !== undefined && sections[t] !== '') parts.push(fold(t, sections[t]))
    parts.push(renderThread(turns || []))
    writeText(rel, serialize(fields, parts.filter(Boolean).join('\n')))
    if (turns && turns.length) writeThread(abs(threadPathFor(rel)), turns)
  }
  /** 从既有 md 里取出各小节（丢掉线程小节，它另有存放） */
  function sectionsOf(body) {
    const s = {}
    for (const x of parseSections(body)) if (x.title !== THREAD_TITLE) s[x.title] = x.content
    return s
  }
  function itemRelFor(fields, title, scope, student) {
    const dir = scope === 'public' ? PUBLIC_ITEMS_REL : (STUDENT_ITEMS_REL + '\\' + safeId(student || 'anonymous'))
    return dir + '\\' + today() + '-' + fields.id + '-' + slugify(title, fields.id) + '.md'
  }

  // ── 学生提交 ──
  function submitDirOf(student) { return SUBMIT_ROOT_REL + '\\' + safeId(student || 'anonymous') }
  /**
   * 老师视角的「学生交了什么」清单。
   *
   * 必须跳过**元数据**与**附件**：版本清单（*.versions.json）是面板自己的记账文件，
   * 附件（_附件/）是正文的附图。两者都不是「学生交的作业」，
   * 混进来会让老师端的提交列表出现一堆看起来像作业的东西。
   */
  function listSubmissions(student) {
    const dir = student ? submitDirOf(student) : SUBMIT_ROOT_REL
    const out = []
    const skip = (nm) => nm.charAt(0) === '_' || nm.charAt(0) === '.'
      || /\.versions\.json$/i.test(nm) || /\.grade\.json$/i.test(nm)
    const walk = (rel, who) => {
      for (const e of listDir(rel)) {
        if (skip(e.name)) continue
        if (e.isDirectory()) { walk(rel + '\\' + e.name, who || e.name); continue }
        if (!e.isFile()) continue
        out.push({ path: rel + '\\' + e.name, name: e.name, student: who || '', bytes: (() => { try { return fs.statSync(abs(rel + '\\' + e.name)).size } catch (x) { return 0 } })() })
      }
    }
    walk(dir, student || '')
    return out
  }

  /**
   * 提交的附件目录。与「问题截图」分开放：
   *   作业提交/<学号>/_附件/      → 学生交上来的文件（pdf/zip/png…）
   *   课程问题池/学生/<学号>/图/   → 提问时框选的截图
   * 分开的理由：老师在「作业批改」里只需要看到学生**交了什么**，
   * 混在一起会让那个目录变成杂物间。
   */
  const SUBMIT_FILES_DIR = '_附件'
  const QUESTION_IMG_DIR = '图'

  /** 把 data URL 写成一个文件，返回相对路径。用于提交图片与提问截图。 */
  function saveBlobDataUrl(relDir, name, dataUrl) {
    const s = String(dataUrl || '')
    const comma = s.indexOf(',')
    if (comma < 0) throw new Error('不是合法的 data URL')
    const head = s.slice(0, comma)
    // payload 可能是 base64，也可能是 URL 编码的纯文本（FileReader 的另一种读法）。
    // 只按 base64 解会把纯文本附件解成乱码，所以两种都认。
    const payload = s.slice(comma + 1)
    const bytes = /;base64/i.test(head)
      ? Buffer.from(payload, 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8')
    if (bytes.length > MAX_BLOB_BYTES) {
      throw new Error('附件太大：' + bytes.length + ' 字节（上限 ' + MAX_BLOB_BYTES + '）')
    }
    const mm = /^data:([^;]+)/.exec(head)
    const mediaType = mm ? mm[1] : 'application/octet-stream'
    const ext = mediaType === 'image/png' ? '.png'
      : (mediaType === 'image/jpeg' ? '.jpg'
        : (mediaType === 'image/webp' ? '.webp'
          : (mediaType === 'image/gif' ? '.gif'
            : (mediaType === 'application/pdf' ? '.pdf' : ''))))
    const keepExt = /\.[A-Za-z0-9]+$/.exec(String(name || ''))
    const useExt = ext || (keepExt ? keepExt[0].toLowerCase() : '.bin')
    // safeId 会把非 [A-Za-z0-9._-] 全换成 _，所以中文名会被压成下划线 —— 可接受，
    // 原始文件名另有记录（显示用），磁盘上只需要「唯一且安全」。
    const stem = safeId(String(name || '').replace(/\.[A-Za-z0-9]+$/, '') || 'file') || 'file'
    const rel = relDir + '\\' + stem + useExt
    writeBytes(rel, bytes)
    try { fs.chmodSync(abs(rel), 0o644) } catch (e) { /* Windows 上无所谓 */ }
    return { rel: rel, bytes: bytes.length, mediaType: mediaType }
  }
  /** 给提问截图用：落在学生自己的目录里 */
  function saveQuestionImage(student, dataUrl, name) {
    return saveBlobDataUrl(STUDENT_ITEMS_REL + '\\' + safeId(student) + '\\' + QUESTION_IMG_DIR, name || 'region', dataUrl)
  }

  /**
   * 一个课时的提交版本清单。
   *
   * 为什么要有「版本」：学生第一次交完拿到的批改意见，改完要能再交一次，
   * 而且**要能看见自己之前交了什么、当时被说了什么** —— 否则「再上传」
   * 只是覆盖，之前那份批改就成了孤儿，学生也无从判断自己有没有改对。
   * 所以每次提交都是一个新版本，历史全部保留。
   *
   * 版本号取当天已有版本数 +1（同一天多次提交也各自成版），不做全局自增 ——
   * 那需要锁，而这里只有一个学生自己在写自己的目录，不必要。
   */
  function versionsPathOf(student, lessonNo) {
    return submitDirOf(student) + '\\课时' + lessonNo + '.versions.json'
  }
  function readVersions(student, lessonNo) {
    const p = versionsPathOf(student, lessonNo)
    try {
      const t = readText(p)
      if (!t) return []
      const j = JSON.parse(t)
      return Array.isArray(j.versions) ? j.versions : []
    } catch (e) { return [] }
  }
  function writeVersions(student, lessonNo, versions) {
    writeText(versionsPathOf(student, lessonNo), JSON.stringify({
      student: safeId(student), lesson: Number(lessonNo) || 0,
      updatedAt: new Date().toISOString(),
      _说明: '这一课时的提交历史（每次提交一个版本，含批改结论）。附件在 _附件/ 下，正文在同目录的 .md 里。',
      versions: versions,
    }, null, 2) + '\n')
  }
  function submissionVersionDir(student, lessonNo, v) {
    return submitDirOf(student) + '\\课时' + lessonNo + '\\v' + v
  }
  function submissionBlobDir(student, lessonNo, v) {
    return submissionVersionDir(student, lessonNo, v) + '\\' + SUBMIT_FILES_DIR
  }
  /** 列出某个学生某课时各版本目录里的附件 */
  function listVersionFiles(student, lessonNo, v) {
    const dir = submissionBlobDir(student, lessonNo, v)
    return listDir(dir).filter((e) => e.isFile()).map((e) => ({
      name: e.name, rel: dir + '\\' + e.name, bytes: (() => { try { return fs.statSync(abs(dir + '\\' + e.name)).size } catch (x) { return 0 } })(),
    }))
  }

  // ── 路由装配 ─────────────────────────────────────────────────
  const routes = []
  function reg(r) { routes.push(r); return r }

  function registerStatic() {
    // 样式表：老师机上可指向工作区源文件（改完刷新即生效），否则用核心包内的副本
    const cssCandidates = [abs('课程中心\\_插件源码\\panel.css'), path.join(CORE_LIB, 'panel.css')]
    reg({ kind: 'prefix', path: P.css, handler: (req, res) => {
      for (const p of cssCandidates) {
        try {
          const bytes = fs.readFileSync(p)
          res.statusCode = 200; res.setHeader('Content-Type', 'text/css; charset=utf-8')
          res.setHeader('Cache-Control', 'no-cache'); res.end(bytes); return
        } catch (e) { /* 试下一个 */ }
      }
      res.statusCode = 404; res.end('not found')
    } })
    const allow = { 'katex.min.js': 'application/javascript; charset=utf-8', 'katex.min.css': 'text/css; charset=utf-8' }
    reg({ kind: 'prefix', path: P.katex, handler: (req, res) => {
      let nm = ''
      try {
        let rel = String(req.url || '')
        if (rel.indexOf(P.katex) === 0) rel = rel.slice(P.katex.length)
        if (rel[0] === '/') rel = rel.slice(1)
        const qi = rel.indexOf('?'); if (qi >= 0) rel = rel.slice(0, qi)
        nm = decodeURIComponent(rel)
      } catch (e) { nm = '' }
      if (!Object.prototype.hasOwnProperty.call(allow, nm)) { res.statusCode = 404; res.end('not found'); return }
      const full = path.join(katexDir, nm)
      if (path.dirname(path.resolve(full)) !== path.resolve(katexDir)) { res.statusCode = 404; res.end('not found'); return }
      try {
        const bytes = fs.readFileSync(full)
        res.statusCode = 200; res.setHeader('Content-Type', allow[nm])
        res.setHeader('Cache-Control', 'public, max-age=86400'); res.end(bytes)
      } catch (e) { res.statusCode = 404; res.end('not found') }
    } })
  }

  function registerMedia() {
    const mediaDirRel = MEDIA_DIR_REL
    /**
     * 媒体取用：**本地优先 → 远程回退 → 落缓存**（策略与纯函数见 src/media.js）。
     *
     * 这一段是把「媒体放在哪」从插件里解耦出去的地方。以前这里是纯本地读盘，
     * 文件不在就 404 —— 于是「课件图要不要随仓分发」这件事被钉死在插件里：
     * 想不随仓分发就得改插件。现在只要 课程配置.json 里填一行 mediaBase，
     * 媒体放 GitHub raw / 对象存储 / 学校 NAS 都行，插件一行不用改。
     *
     * 四档的行为都是刻意的：
     *   ① 本地有 → 直接给，**一个网络请求都不发**（离线优先，与今天完全一样）
     *   ② 本地没有、配了 mediaBase → 取回来给客户端，并落一份缓存
     *   ③ 缓存命中 → 走①那一档（所以**看过一次之后断网也能看**）
     *   ④ 没有 mediaBase / 取不到 → 404 + 一句能被看懂的日志，不假装成功
     */
    const remoteTo = async (chapter, fileName, res) => {
      const base = MEDIA_BASE
      if (!base) return false
      /**
       * ⚠️ 远程这一档**也要做扩展名回退**，与本地那一档完全一样。
       *
       * 这是实机探索抓出来的真 bug（差点就发给学生了）：
       * `第一章.json` 的坐标里记的是**抽取时的原始扩展名**（`slide001_image1.png`），
       * 而发出去的图是转换后的 `.webp` —— 本地那一档靠 RASTER_EXT 换扩展名找得到，
       * 远程那一档却只会照原名请求，于是**每一张图都 404**。
       * 症状是学生那边整页都是「图片不可用」，而老师本机一切正常（他本地有图）。
       * 这个 bug 只在「图不在本地 + 配了远程源」这一档才现形 ——
       * 也就是**摘掉媒体之后才会出现**，所以必须在摘之前验。
       */
      const stem = fileName.replace(/\.[^.]+$/, '')
      const tries = RASTER_EXT.some((x) => x === fileName.toLowerCase())
        ? [fileName]
        : [fileName, ...RASTER_EXT.map((x) => stem + x).filter((x) => x !== fileName)]
      let lastWhy = ''
      for (const nm of tries) {
        const url = mediaRemoteUrl(base, chapter, nm)
        if (!url) return false
        /**
         * ⚠️ 用**分段可续**的取回，不是裸 fetch。
         *
         * 课件图里混着一张 7.3 MB 的（其余大多几十 KB），实测「一次请求拉完」
         * 在本机这条链路上对它稳定失败（超时 / ECONNRESET），而分段拉秒级成功 ——
         * 失败的不是"文件太大"，是"一个连接活不了那么久"。
         * 对学生的意义更直接：断网时只重拉断掉那一段，而不是整份重来。
         * 判据与实现见 src/media.js 的 fetchMediaResumable。
         */
        const got = await fetchMediaResumable(url, { tries: 3, timeout: 45000 })
        if (!got.ok) { lastWhy = '取远程媒体失败：' + got.why + '　' + url; continue }
        const buf = got.buf
        const judged = looksLikeMedia(nm, got.contentType || '')
        if (!judged.ok) { lastWhy = judged.why + '　' + url; continue }
        // 先回给客户端，再谈缓存 —— 让用户等的是「拿到图」，
        // 而不是「图 + 一次磁盘写」。缓存失败不影响这一次显示。
        res.statusCode = 200
        res.setHeader('Content-Type', contentTypeOf(nm))
        res.setHeader('Cache-Control', 'public, max-age=3600')
        // 让客户端/诊断能看出「这张是从远程来的」——排查时第一眼要能分清
        res.setHeader('X-CIP-Media', 'remote')
        res.end(buf)
        cache.mediaOk = true
        cache.mediaRemoteHits = (cache.mediaRemoteHits || 0) + 1
        cache.mediaError = ''
        try {
          // 缓存**按实际取到的名字**存：下次本地那一档会用同一个名字找到它
          const p = mediaCachePath(mediaCacheRootAbs(), chapter, nm)
          fs.mkdirSync(path.dirname(p), { recursive: true })
          fs.writeFileSync(p, buf)
          cache.mediaCached = (cache.mediaCached || 0) + 1
        } catch (e) {
          // 写不进缓存**不算失败**：这一次图已经给出来了，只是下次还要再取一遍。
          cache.mediaError = '媒体缓存没写成：' + oneLine(e && e.message)
        }
        return true
      }
      if (lastWhy) cache.mediaError = lastWhy
      return false
    }

    reg({ kind: 'prefix', path: P.media, handler: async (req, res) => {
      let nm = ''
      try {
        let rel = String(req.url || '')
        if (rel.indexOf(P.media) === 0) rel = rel.slice(P.media.length)
        if (rel[0] === '/') rel = rel.slice(1)
        const qi = rel.indexOf('?'); if (qi >= 0) rel = rel.slice(0, qi)
        nm = decodeURIComponent(rel)
      } catch (e) { nm = '' }
      nm = nm.replace(/\\/g, '/')
      const segs = nm.split('/')
      if (!nm || nm.indexOf('..') >= 0 || segs.length !== 2 || CHAPTERS.indexOf(segs[0]) < 0 || !segs[1]) {
        res.statusCode = 400; res.end('bad name'); return
      }
      const dirAbs = abs(mediaDirRel + '\\' + segs[0])
      let useName = segs[1]
      let full = path.join(dirAbs, useName)
      if (!fs.existsSync(full)) {
        // 扩展名回退：JSON 里是抽取时的原始扩展名（.png/.gif），学生包里可能是 .webp
        const stem = useName.replace(/\.[^.]+$/, '')
        const hit = RASTER_EXT.map((x) => stem + x).find((x) => fs.existsSync(path.join(dirAbs, x)))
        if (hit) { useName = hit; full = path.join(dirAbs, hit) }
        else if (VIDEO_EXT.test(useName)) {
          // 视频有意不随课程包分发：返回一张说明牌，比破图有用
          // ⚠️ 但**配了 mediaBase 时先去远程找** —— 视频正是最该放对象存储的那一类，
          //    否则「配了远程源、视频还是说明牌」会让老师以为配置没生效。
          if (MEDIA_BASE && await remoteTo(segs[0], useName, res)) return
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180">'
            + '<rect width="640" height="180" fill="#f4f4f5" stroke="#d4d4d8"/>'
            + '<text x="320" y="80" text-anchor="middle" font-size="17" fill="#52525b" font-family="sans-serif">此视频未随课程包分发</text>'
            + '<text x="320" y="112" text-anchor="middle" font-size="13" fill="#71717a" font-family="sans-serif">' + oneLine(useName) + '</text>'
            + '<text x="320" y="140" text-anchor="middle" font-size="12" fill="#a1a1aa" font-family="sans-serif">原始 PPT 内嵌的录屏片段，体积过大；需要请看课程录制</text>'
            + '</svg>'
          res.statusCode = 200; res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8')
          res.setHeader('Cache-Control', 'public, max-age=86400'); res.end(svg); return
        }
      }
      // ③ 本地没有 → **先看缓存**，再看远程。
      //
      // ⚠️ 这一档是上面「落缓存」那一步的**兑现处**，第一版漏了它：
      //    写进去的缓存从来没被读过 —— 于是每次翻到那一页都要重新下载一遍，
      //    而「离线也能看」这句承诺根本没生效（症状轻到没人报：只是有点慢、
      //    断网就坏）。是 verify-media-fallback.mjs 里那条「第二次不再发远程请求」
      //    的断言把它抓出来的，那一条的判据是**远程请求计数为 0** ——
      //    只断言「第二次也能拿到图」是假绿，因为走远程同样能拿到。
      //
      // ⚠️ 而且缓存查找**也要换扩展名**：缓存是按「实际取到的名字」存的
      //    （远程那份是 .webp，而 json 里写的是 .png）。
      //    只按原名找会每次都 miss —— 第二次仍然要联网，只是慢得不明显。
      //    实机探针（.tmp-probe-slim）第二次请求走了远程，就是这么发现的。
      if (!fs.existsSync(full) && MEDIA_BASE) {
        const stem = useName.replace(/\.[^.]+$/, '')
        const tryNames = [useName].concat(RASTER_EXT.map((x) => stem + x).filter((x) => x !== useName))
        for (const nm of tryNames) {
          try {
            const cached = mediaCachePath(mediaCacheRootAbs(), segs[0], nm)
            if (fs.existsSync(cached)) {
              full = cached; useName = nm
              cache.mediaCacheHits = (cache.mediaCacheHits || 0) + 1
              res.setHeader('X-CIP-Media', 'cache')
              break
            }
          } catch (e) { /* 段名不安全时本来就走不到这里（上面已校验），忽略 */ }
        }
      }
      if (!fs.existsSync(full)) {
        if (await remoteTo(segs[0], useName, res)) return
        cache.mediaError = cache.mediaError || ('找不到这个媒体文件，也没有可用的远程源：' + segs[0] + '/' + segs[1])
        res.statusCode = 404; res.end('not found'); return
      }
      try {
        const bytes = fs.readFileSync(full)
        cache.mediaOk = true
        res.statusCode = 200
        res.setHeader('Content-Type', contentTypeOf(useName))
        res.setHeader('Cache-Control', 'public, max-age=3600')
        // 与远程那一档用同一个头：诊断时能一眼分清「这张是本机就有的」还是「取回来的」。
        // 缓存命中时上面已经设过 'cache' 了（它是"取回来的、已落盘"），不要覆盖掉。
        if (!res.getHeader || !res.getHeader('X-CIP-Media')) {
          res.setHeader('X-CIP-Media', full === path.join(dirAbs, useName) ? 'local' : 'cache')
        }
        res.end(bytes)
      } catch (error) {
        cache.mediaError = '读图失败 ' + oneLine(segs[0] + '/' + segs[1]) + '：' + oneLine(error && error.message)
        res.statusCode = 404; res.end('not found')
      }
    } })
  }

  /**
   * 「资料」的仓内文件路由（`<prefix>-mat/<相对路径>`）。
   *
   * 为什么不复用 `-media`：那条被钉死在「章节/文件名」两段 + 三章白名单，
   * 而资料是任意相对路径（`第一章-原件.pdf`、`讲义/第3讲.pdf`…）。
   * 硬塞进去只会让那条路由长出两种语义 —— 与下面 registerSubmissions
   * 不复用 media 是同一个理由。
   *
   * 安全判据与 registerSubmissions 完全一致（**不能只查 `..` 子串**，
   * Windows 上 `%5C`、盘符、`....//` 都能绕过朴素检查）：
   *   ① 解码后必须是相对路径、不含 `..`、不是绝对路径
   *   ② `path.resolve` 之后必须真的落在 `资料/` 里
   * 两道都要 —— 这一条读的是磁盘上的任意文件，判错就是任意文件读取。
   */
  function registerMaterials() {
    const rootRel = MATERIALS_DIR
    reg({ kind: 'prefix', path: P.mat, handler: (req, res) => {
      let nm = ''
      try {
        let rel = String(req.url || '')
        if (rel.indexOf(P.mat) === 0) rel = rel.slice(P.mat.length)
        if (rel[0] === '/') rel = rel.slice(1)
        const qi = rel.indexOf('?'); if (qi >= 0) rel = rel.slice(0, qi)
        nm = decodeURIComponent(rel)
      } catch (e) { nm = '' }
      nm = nm.replace(/\\/g, '/')
      const rootAbs = path.resolve(abs(rootRel))
      let full = ''
      try {
        full = path.resolve(rootAbs, nm)
      } catch (e) { full = '' }
      const withSep = rootAbs.endsWith(path.sep) ? rootAbs : rootAbs + path.sep
      /**
       * ⚠️ 四道判据，**缺一不可**（这一条读的是磁盘上的真实文件，判松一格就是任意文件读取）：
       *   ① 空名字
       *   ② 含 `..`
       *   ③ 以 `/` 开头（绝对路径）
       *   ④ 形如 `C:` 的盘符 —— **这一条是负向用例验出来的**：
       *      把判据削成只剩「不含 .. 子串」之后，`C%3A%5CWindows%5Cwin.ini`
       *      那条断言当场变红（HTTP 200，读到了系统文件）。
       * 再叠一道 `path.resolve` 兜底：解析结果必须真的落在 `资料/` 里。
       */
      const bad = !nm || nm.indexOf('..') >= 0 || nm[0] === '/' || /^[A-Za-z]:/.test(nm)
        || !full || (full !== rootAbs && full.indexOf(withSep) !== 0)
      if (bad) {
        res.statusCode = 400; res.end('bad name'); return
      }
      try {
        const st = fs.statSync(full)
        if (!st.isFile()) { res.statusCode = 404; res.end('not found'); return }
        const bytes = fs.readFileSync(full)
        res.statusCode = 200
        // PDF 内嵌预览要求正确的 Content-Type，否则浏览器会当成下载而不是显示
        res.setHeader('Content-Type', contentTypeOf(full))
        res.setHeader('Content-Length', String(bytes.length))
        // 资料基本不变，可以放心让浏览器缓存久一点（省得每次翻页都重下 4 MB 的 PDF）
        res.setHeader('Cache-Control', 'public, max-age=86400')
        res.end(bytes)
      } catch (error) {
        res.statusCode = 404; res.end('not found')
      }
    } })
  }

  /**
   * 提交附件与提问截图的服务路由。
   *
   * 为什么不复用 registerMedia：那个路由的取值域被钉死在「章节/文件名」两段，
   * 且只认课件目录。提交附件的路径形状完全不同（学号/课时/v N/_附件/名字），
   * 硬塞进去只会让那个路由长出两种语义。
   *
   * 与 media 同样做**路径规范化校验**：解码后必须是相对路径、
   * 不能有 ..、不能是绝对路径，且解析结果必须真的落在允许的根目录里。
   * 这是文件读取路由唯一正确的写法 —— 只查 '..' 子串是不够的
   * （Windows 上 %5C 和盘符都能绕过朴素检查）。
   *
   * ⚠️ 这里原来有一个**局部**的 contentTypeOf，而 registerMedia 现在从 media.js
   *    引入了同名函数 —— 局部声明会遮蔽引入的那个，两处各自演化。
   *    所以那段被删掉了，改用 media.js 的 contentTypeOf（含 .txt / .md），
   *    这样「本地读到的」与「远程取回来的」永远用同一张表。
   */

  function serveFileUnder(rootRel, urlPrefix, req, res, opts) {
    // 提交附件与提问截图里是**学生的私有数据**（作业、截图）。
    // 跨站请求一律拒 —— 否则任意网页都能把这些图读走（见 isSameOrigin 的注释）。
    if (!isSameOrigin(req)) {
      res.statusCode = 403
      res.end('forbidden: cross-site')
      return
    }
    let nm = ''
    try {
      let rel = String(req.url || '')
      if (rel.indexOf(urlPrefix) === 0) rel = rel.slice(urlPrefix.length)
      if (rel[0] === '/') rel = rel.slice(1)
      const qi = rel.indexOf('?'); if (qi >= 0) rel = rel.slice(0, qi)
      nm = decodeURIComponent(rel)
    } catch (e) { nm = '' }
    nm = nm.replace(/\\/g, '/')
    const bad = !nm || nm.indexOf('..') >= 0 || nm.charAt(0) === '/'
      || /^[A-Za-z]:/.test(nm) || nm.split('/').some((s) => !s || s.charAt(0) === '.')
    if (bad) { res.statusCode = 400; res.end('bad name'); return }
    const rootAbs = path.resolve(abs(rootRel))
    const full = path.resolve(path.join(rootAbs, nm))
    // 解析后必须仍在根目录内。用 path.relative 判断，比 startsWith 可靠
    // （startsWith 会把 C:\a\bc 当成 C:\a\b 的子路径）。
    const relCheck = path.relative(rootAbs, full)
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) { res.statusCode = 403; res.end('forbidden'); return }
    try {
      const bytes = fs.readFileSync(full)
      if (bytes.length > MAX_BLOB_BYTES) { res.statusCode = 413; res.end('too large'); return }
      res.statusCode = 200
      res.setHeader('Content-Type', opts && opts.forceType ? opts.forceType : contentTypeOf(nm))
      res.setHeader('Cache-Control', 'private, max-age=60')
      if (opts && opts.download) {
        res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(nm.split('/').pop()) + '"')
      }
      res.end(bytes)
    } catch (error) { res.statusCode = 404; res.end('not found') }
  }

  function registerSubmissions() {
    // 附件：GET /cip-stu-sub/<学号>/<课时>/v N/_附件/<名字>
    reg({ kind: 'prefix', path: P.sub, handler: (req, res) => serveFileUnder(SUBMIT_ROOT_REL, P.sub, req, res) })
    // 提问截图：GET /cip-stu-shot/<学号>/<名字>
    reg({ kind: 'prefix', path: P.shot, handler: (req, res) => serveFileUnder(STUDENT_ITEMS_REL, P.shot, req, res) })
  }

  /**
   * 只接受**同源**的请求。
   *
   * ── 为什么不是「随机令牌」────────────────────────────────────────────────
   * 端侧报告建议给 `cip-stu-api` 加一个启动时生成、注入页面的 `X-CIP-Token`。
   * 想清楚之后没这么做，理由：**任何本机进程都能 `GET /cip-stu-token` 把令牌读走**，
   * 所以令牌挡不住"本机任意程序" —— 而报告里那条威胁恰恰是本机。
   * 与其加一道自己会误以为有效的关卡，不如挡住**真正挡得住的那一半**。
   *
   * ── 这里挡住的是哪一半 ───────────────────────────────────────────────────
   * 浏览器发起跨站请求时，会**自动带上**且页面 JS **无法伪造**的两个头：
   *     Origin: http://evil.example
   *     Sec-Fetch-Site: cross-site
   * 于是「学生在浏览器里打开某个网页、那个网页偷偷打本机 API 烧他的额度 /
   * 读他的提问」这条路被堵死。这正是报告里最现实的那条攻击路径。
   *
   * 非浏览器进程（本机脚本 / 别的工具）仍可伪造这两个头 —— 那类进程本来就能
   * 直接读磁盘上的提问文件，所以不是这段代码能解决的边界，也不假装能解决。
   *
   * ── 判据顺序（重要）──────────────────────────────────────────────────────
   *   1. 有 `Sec-Fetch-Site` 且不是 same-origin / none → 拒（现代浏览器的权威判据）
   *   2. 有 `Origin` 且与 Host 不同源 → 拒（老浏览器兜底）
   *   3. 两个都没有 → **放行**（curl / 本地脚本 / 诊断工具；它们不带这两个头）
   */
  function isSameOrigin(req) {
    const h = (req && req.headers) || {}
    const sfs = String(h['sec-fetch-site'] || '').toLowerCase()
    if (sfs) return sfs === 'same-origin' || sfs === 'none'
    const origin = String(h.origin || '')
    if (!origin) return true
    try {
      const o = new URL(origin)
      const host = String(h.host || '').toLowerCase()
      return !host || o.host.toLowerCase() === host
    } catch (e) {
      return false // Origin 存在但解析不出来：宁可拒
    }
  }

  function registerApi(handlers) {    const readBody = (req) => new Promise((resolve) => {
      const chunks = []; let n = 0
      req.on('data', (c) => { n += c.length; if (n > 16 * 1024 * 1024) { req.destroy(); return } chunks.push(c) })
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { resolve({}) } })
      req.on('error', () => resolve({}))
    })
    reg({ kind: 'prefix', path: P.api, handler: async (req, res) => {
      // 跨站请求在**最前面**拒掉：连动作名都不解析，避免任何副作用。
      // 这一步挡的是「学生在浏览器里打开某个网页、那个网页偷打本机 API」
      // （见 isSameOrigin 的注释：非浏览器进程本来就能读磁盘，不在这道防线的范围内）。
      if (!isSameOrigin(req)) {
        res.statusCode = 403
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: '拒绝跨站请求（本面板只服务同源页面）' }))
        return
      }
      let action = ''
      try {
        let rel = String(req.url || '')
        if (rel.indexOf(P.api) === 0) rel = rel.slice(P.api.length)
        if (rel[0] === '/') rel = rel.slice(1)
        const qi = rel.indexOf('?'); if (qi >= 0) rel = rel.slice(0, qi)
        action = decodeURIComponent(rel)
      } catch (e) { action = '' }
      const out = { headers: { 'Content-Type': 'application/json; charset=utf-8' } }
      try {
        const fn = handlers[action]
        if (!fn) {
          res.statusCode = 404
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ error: '未知动作：' + action }))
          return
        }
        out.body = await fn(await readBody(req))
      } catch (error) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: oneLine(error && error.message) || '未知错误' }))
        return
      }
      res.statusCode = 200
      // 之前这里漏了 setHeader：out.headers 声明了却从未使用，响应一直没有
      // Content-Type。res.json() 不看它所以功能上没坏，但调试时很难判断
      // 返回的到底是 JSON 还是被 SPA 回退接管的 HTML —— 加上它。
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(out.body === undefined ? { ok: true } : out.body))
    } })
  }

  /**
   * 诊断页的 HTML。它只做一件事：在浏览器里逐个请求本插件的所有路径，
   * 把状态码 / Content-Type / 前若干字节原样显示出来。
   *
   * 判定标准写死在页面上，避免"要懂代码才能看懂结果"：
   *   · API 路径返回 HTML  → 说明该前缀没注册路由，被 SPA 回退接管了
   *   · API 路径不是 JSON   → 响应体被换掉或解析异常
   *   · fetch 直接抛错      → CSP 或网络层拦截
   */
  function diagHtml(P) {
    const cases = []
    // 必须用注入的 prefix 拼路径，不能按角色名硬拼：
    // 曾经写成 '/' + role + '-api'，得到 /stu-api，漏了 cip- 前缀，
    // 于是诊断页自己测的是不存在的路径，报"被 SPA 回退接管"——把排查方向带偏。
    const mine = P.api.replace(/-api$/, '')
    const other = mine.indexOf('-stu') >= 0 ? mine.replace('-stu', '-tea') : mine.replace('-tea', '-stu')
    // 两端都测：老师在一台机器上对测时两个插件同时装着，对照着看更清楚
    for (const base of [mine, other]) {
      for (const act of ['info', 'tree', 'threads']) cases.push({ kind: 'api', url: base + '-api/' + act })
    }
    // 新增的「课时页 / 提交历史 / 模型目录」也进诊断页：
    // 这三个是最近接入的，最容易在「宿主重启过没有」这件事上出问题 ——
    // 诊断页存在的意义就是自查这类「界面说未知动作」的情况。
    for (const act of ['lesson.open', 'submission.history', 'submission.all', 'model.catalog']) {
      cases.push({ kind: 'api', url: P.api + '/' + act })
    }
    // ⚠️ 再加两条**带参数**的探针：不带参数的只能证明「动作存在」，证明不了「逻辑对」。
    //    例如 item.share 传一个不存在的路径会返回「条目不存在」——那既是**成功**
    //    （说明动作在）也很容易被误读成**失败**。所以带上 note 说明该怎么读。
    cases.push({
      kind: 'api', url: P.api + '/lesson.open',
      markedWith: { lesson: 8 },
      note: '期望 200 且返回里有 plan 字段（教案正文）。若报「未知动作」= 宿主没重启。',
    })
    cases.push({
      kind: 'api', url: P.api + '/item.share',
      markedWith: { path: '不存在的路径', shared: true },
      note: '期望 200 且 error 为「条目不存在」= 动作正常；报「未知动作」= 宿主没重启。',
    })
    for (const u of [P.css, P.katex + '/katex.min.js', P.media + '/第一章/slide001_image1.png']) {
      cases.push({ kind: 'asset', url: u })
    }
    const head = [
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
      '<title>课程插件诊断</title><style>',
      'body{font:13px/1.6 Consolas,monospace;margin:16px;background:#111;color:#ddd}',
      'h1{font-size:16px;margin:0 0 4px}.note{color:#888;margin-bottom:12px}',
      '.row{border:1px solid #333;border-radius:6px;padding:8px 10px;margin-bottom:8px}',
      '.ok{border-color:#2e7d32}.bad{border-color:#c62828}.warn{border-color:#ef6c00}',
      '.u{font-weight:700}.m{color:#999;font-size:12px}',
      '.ok .s{color:#66bb6a;font-weight:700}.bad .s{color:#ef5350;font-weight:700}',
      'pre{margin:6px 0 0;padding:6px;background:#1b1b1b;border-radius:4px;max-height:170px;',
      'overflow:auto;white-space:pre-wrap;word-break:break-all;color:#b0bec5}',
      'button{font:inherit;padding:6px 14px;margin-bottom:12px;cursor:pointer}',
      '</style></head><body>',
      '<h1>课程插件诊断</h1>',
      '<div class="note">这个页面跑在<b>你的浏览器里</b>，与 DSH 同源。它逐个请求本插件的路径并显示真实结果。<br>',
      '判读：API 那几行应当返回 <b>合法 JSON</b>；若返回 HTML，说明该前缀没注册路由、被 SPA 回退接管了。</div>',
      '<button onclick="run()">重新检测</button><div id="out"></div>',
      '<script>var CASES=', JSON.stringify(cases), ';',
    ].join('\n')
    const tail = [
      'function esc(s){return String(s).replace(/[<>&]/g,function(m){return {"<":"&lt;",">":"&gt;","&":"&amp;"}[m]})}',
      'function kindOf(t){var x=t.trim();if(!x)return "空响应体";',
      ' if(/^<!doctype|^<html/i.test(x))return "HTML（被 SPA 回退接管 → 前缀没注册路由）";',
      ' try{var j=JSON.parse(x);return (j&&j.error)?("JSON 但带 error："+j.error):"合法 JSON"}catch(e){return "不是 JSON"}}',
      'async function one(c){var d=document.createElement("div");d.className="row";',
      ' d.innerHTML=\'<div class="u">\'+esc(c.url)+\'</div><div class="m">请求中…</div>\';document.getElementById("out").appendChild(d);',
      ' try{var opt=c.kind==="api"?{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}:undefined;',
      '  var r=await fetch(c.url,opt);var t=await r.text();var k=kindOf(t);',
      '  var good=r.ok;if(c.kind==="api"&&k!=="合法 JSON")good=false;',
      '  if(c.kind==="asset"&&/^<!doctype|^<html/i.test(t.trim()))good=false;',
      '  var extra="";if(c.kind==="api"&&k==="合法 JSON"){try{var j=JSON.parse(t);',
      '   if(j.role)extra+=" role="+j.role; if(j.prefix)extra+=" prefix="+j.prefix;',
      '   if(j.workspace)extra+=" workspace="+j.workspace;',
      '   if(j.workspaceLooksValid!==undefined)extra+=" workspaceLooksValid="+j.workspaceLooksValid;',
      '   if(j.mediaOk!==undefined)extra+=" mediaOk="+j.mediaOk;',
      '   if(j.katexOk!==undefined)extra+=" katexOk="+j.katexOk;',
      '   if(j.tree)extra+=" 模块="+j.tree.modules.length+" 总课时="+j.tree.totalLessons;',
      '   if(j.mine)extra+=" 我的提问="+j.mine.length; if(j.items)extra+=" 教师可见="+j.items.length;',
      '  }catch(e){}}',
      '  d.className="row "+(good?"ok":"bad");',
      '  d.innerHTML=\'<div class="u">\'+esc(c.url)+\'</div><div class="m"><span class="s">HTTP \'+r.status+\'</span>\'+',
      '   \' · type: \'+esc(r.headers.get("content-type")||"(无)")+\' · \'+t.length+\' 字节 · \'+esc(k)+esc(extra)+\'</div>\'+',
      '   \'<pre>\'+esc(t.slice(0,600))+(t.length>600?"\\n…(已截断)":"")+\'</pre>\';',
      '  return good?0:1;',
      ' }catch(e){d.className="row bad";',
      '  d.innerHTML=\'<div class="u">\'+esc(c.url)+\'</div><div class="m"><span class="s">fetch 抛错</span></div><pre>\'+esc(String(e&&e.message||e))+\'</pre>\';',
      '  return 1}}',
      'async function run(){var out=document.getElementById("out");out.innerHTML="";var bad=0;',
      ' for(var i=0;i<CASES.length;i++){bad+=await one(CASES[i])}',
      ' var s=document.createElement("div");s.className="row "+(bad?"warn":"ok");',
      ' s.innerHTML=\'<div class="u">汇总</div><div class="m">\'+(bad?bad+" 项异常 —— 把异常那几行截图发我":"全部正常 —— 说明接口没问题，故障在前端渲染层")+\'</div>\';',
      ' out.insertBefore(s,out.firstChild)}',
      'run();',
      '</scr'+'ipt></body></html>',
    ].join('\n')
    return head + '\n' + tail
  }

  /**
   * 诊断页：在**浏览器里**同源地打通所有接口，把真实状态码/响应体显示出来。
   *
   * 为什么要它：面板「点开但没数据」这类问题，在 Node 里直接请求接口永远是好的
   * （终端里 curl 过：info/tree/slides/threads 全 200 且内容正确），
   * 所以故障只可能出在「浏览器发请求」这一侧 —— CSP、请求被中间层拦截、
   * 或者路径被 SPA 回退接管。这几种只有从浏览器发才能看见。
   * 页面挂在独立前缀上（<prefix>-diag），不占用 .css 那个前缀，避免前缀重叠。
   */
  function registerDiag() {
    reg({ kind: 'prefix', path: P.diag, handler: (req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(diagHtml(P))
    } })
  }

  /** ctx.effect 包装注册，保证卸载时路由跟着撤掉 */
  function mount() {
    registerStatic(); registerMedia(); registerMaterials(); registerSubmissions(); registerDiag()
    for (const r of routes) ctx.effect(() => ctx.webServer.register(r), label + ' ' + r.path)
  }

  return {
    // 位置
    WORKSPACE, WS, P, role, isTeacher, pkgRoot,
    // 课程私有根 + 私有项清单：教案草稿这类**新建**的私有数据要靠它定位，
    // 不能走 abs() 的「文件在哪」判断（首次写入前它还不存在）。
    COURSE_DIR, PRIVATE_RELS,
    courseAbs: (rel) => path.join(COURSE_DIR, rel),
    sharedAbs: (rel) => path.join(WORKSPACE, rel),
    // 本地配置（明文 txt）：
    //   · localConfig()   —— **含密钥**，只给宿主自己用（推送/建仓时取 token）；
    //   · localConfigView() —— 安全视图，给界面/日志（一个密钥字段都没有）。
    // 两个函数**分开**是刻意的：调用方想显示状态时只能用 View，
    // 于是「顺手把 token 塞进返回值」这条路在类型上就不存在。
    localConfig: () => readLocalConfig(),
    localConfigView: () => localConfigView(),
    // 文件
    abs, readText, writeText, writeBytes, exists, listDir,
    // 课程
    loadIndex, getTree, getSlides, listDocs, planPathFor,
    // 同一个进程里刚写完文件（采纳草稿 / 重建索引）后必须显式失效 ——
    // 树的内存层没有 TTL，不会自己发现 mtime 变了。
    invalidateCache,
    // 换课（同步；理由见 useCourse 的注释）
    useCourse,
    // ⚠️ 章节名单也必须从**实例**上取（同 PUBLIC_ITEMS_REL 那条纪律的第三例）：
    //    模块级 CHAPTERS 是默认三章；换领域的课（CV 8 章）配了 layout.chapters，
    //    教师端 moduleSpans / suggestPlacement 若仍遍历模块级那份，
    //    第 4 章起连课件都读不到（静默，一条错都不报）。
    chapters: LAYOUT.chapters,
    // 条目
    listItems, readItem, writeItem, sectionsOf, itemRelFor, nextId, itemDirs,
    // 线程读写：各插件要按轮次判断「老师答过没有」，所以必须从这里暴露出去。
    // （曾经漏了这两个，调用方 core.readThread(...) 抛 TypeError，而调用处恰好
    //   是个 try/catch —— 于是「教师已答复」标记永远是 false，没人发现。）
    readThread, threadPathFor,
    PUBLIC_ITEMS_REL, STUDENT_ITEMS_REL, SUBMIT_ROOT_REL,
    submitDirOf, listSubmissions,
    versionsPathOf, readVersions, writeVersions, submissionVersionDir, submissionBlobDir, listVersionFiles,
    saveBlobDataUrl, saveQuestionImage, submitExtAllowed, SUBMIT_EXT, MAX_BLOB_BYTES, MAX_SUBMIT_FILES,
    // 缓存层：插件拿它缓存**自己**的派生数据（例如学生端的提交清单）。
    // 单一事实来源仍是磁盘原始文件，条目按来源 mtime+size 失效。
    cached, statOf, sameStat, clearCache, cacheInfo, cacheDir,
    // 路由
    registerApi, registerStatic, registerMedia, registerMaterials, registerSubmissions, mount, routes, readBodyForTest: null,
    // ── 首次启动向导 ──────────────────────────────────────────────
    //
    // 为什么是**另一个键**（coreHandlers）而不是并进各插件的 handlers 里：
    // 向导是「内核的能力」，学生端与教师端都要有（学生换台机器、老师换台机器
    // 是同一件事），而两端的 handlers 是各写各的。给一个现成的对象让它们展开，
    // 就不存在「一端加了、另一端忘了」这种半成品状态。
    //
    // ⚠️ 各插件必须以 `...core.coreHandlers` 的形式合并进去才会真的挂上路由
    //    （有断言守着，见 verify-setup-wizard.mjs）。
    coreHandlers,
    setupState,
    /**
     * 「这台机器上还有哪几门课能切过去」—— 只读，不起子进程。
     *
     * 挂在 core 对象上而不是 coreHandlers 里，理由见 coreHandlers 里那段：
     * 教师端已有同名的 `course.list`，两端各注册各的动作名，就不会打架。
     */
    courseOptions: () => courseState(),
    /** 顶栏切换器用它（学生端以后要加也走同一个动作）。 */
    switchCourse: (args) => courseSwitch(args || {}),
    // 同步的 clone 前置判断（不起进程、不联网）：断言用它测「地址/落点行不行」那几条，
    // 界面用它… 不用 —— 但两处的判据必须是同一份，所以它得能被测到。
    planClone,
    // 诊断
    info: () => {
      // 版本信息：**这套面板与课程内容是哪个版本**。
      // 为什么放进 info() 而不只放在教师端发布页：
      //   ① 学生端也要能显示「你 clone 到的是哪个版本」——拿错版本的症状是
      //      「面板某些功能报未知动作」，而学生根本无从判断；
      //   ② 老师要从这里抄一条命令给学生（命令里含远端地址）。
      //
      // withRemote:false —— info() 是高频调用（客户端顶栏会拉），
      // 不该每次都 spawn git 去连远端；真要比对走 repo.status。
      // 而且**只算一次**：versionInfo 内部会 spawn `git describe`，
      // 在这里写两遍就是两次子进程。
      const vi = versionInfo(WORKSPACE, { withRemote: false })
      return {
        workspace: WORKSPACE, workspaceHow: WS.how, workspaceTried: WS.tried,
        // 首次启动向导需要的三样：配没配过、配置文件在哪、旁边有没有现成的课。
        // ⚠️ 一起放在 info() 里是有意的：客户端**每次拉 info 都会看到当前状态**，
        //    所以向导认下工作区之后，界面不需要任何额外的「重新读一次」就能变。
        setup: setupState(),
      // 两个字段判的不是一回事，都要留着：
      //   workspaceResolved     = 解析链**有没有一个候选通过校验**（配置层面）
      //   workspaceLooksValid   = 解析出来的目录**里有没有「课程中心」**（数据层面）
      // 例：CIP_WORKSPACE 指对了目录但里面还没建 课程中心/ → resolved=true, looksValid=false。
      workspaceResolved: WS.resolved !== false,
      workspaceLooksValid: fs.existsSync(path.join(WORKSPACE, '课程中心')),
      role, label, prefix,
      mediaOk: cache.mediaOk === true, mediaError: cache.mediaError,
      // 媒体源的三个事实：配了没有、配的是哪、为什么是这样。
      // 界面要能回答学生的第一个问题：「这张图为什么显示不出来」——
      // 是没配源、配错了、还是取的时候网络断了（那三个的修法完全不同）。
      media: {
        base: MEDIA_BASE,
        how: MEDIA_BASE_WHY,
        configured: !!MEDIA_BASE,
        remoteHits: cache.mediaRemoteHits || 0,
        cached: cache.mediaCached || 0,
        cacheHits: cache.mediaCacheHits || 0,
        cacheDir: MEDIA_CACHE_REL,
      },
      katexOk: cache.katexOk, hasLlm: ctx.get('llm') !== undefined,
      chapters: CHAPTERS,
      // 当前课程：既有课程配置（课程名/课程码/目标），也有**定位信息**
      // （工作区在哪、课程目录在哪、有哪些课可切）。
      //   · 面板顶栏必须能显示「你在看哪门课」—— 否则老师很容易把 A 课的问题池
      //     当成 B 课的，而这种错误很难自己发现。
      //   · 两项合并成**一个** course 键：曾经写成两个同名键，
      //     后一个把前一个静默覆盖（对象字面量允许重复键，不报错），
      //     于是定位信息一条都没下发出去。
      course: Object.assign({}, COURSE, {
        code: COURSE.code || WS.courseCode || '',
        dir: COURSE_DIR,
        workspace: WORKSPACE,
        shared: !!WS.shared,
        available: listCourses(WORKSPACE),
        // 当前这一门是不是「根目录即课程」的旧布局 —— 界面据此决定
        // 要不要显示课程下拉框（只有一门课时显示它只会让人困惑）。
        rootIsCourse: COURSE_DIR === WORKSPACE,
      }),
      // 受控词表优先用**课程配置里的**（换课必须一起换，否则模型会拿「视觉任务」
      // 去分类一门文学课的问题 —— 分类错了不报错，只会让老师看到莫名其妙的归类）。
      defaults: {
        sources: SOURCES, modules: LAYOUT.modules, types: LAYOUT.issueTypes,
        severities: LAYOUT.severities, statuses: STATUSES, topics: LAYOUT.topics,
        planSections: LAYOUT.planSections, chapters: LAYOUT.chapters,
      },
      // 完整布局 + 自检：老师换课时第一件要看的「它现在按哪套形状在认我的文件」
      layout: LAYOUT,
      layoutReport: layoutReport(LAYOUT),
      // 版本（见上面 vi 的注释：只算一次）
      version: vi,
      versionSummary: versionSummary(vi),
      publicDir: PUBLIC_ITEMS_REL, studentDir: STUDENT_ITEMS_REL, submitDir: SUBMIT_ROOT_REL,
      maxSubBytes: MAX_SUB_BYTES, allowedExt: ALLOWED_EXT, maxTurns: MAX_THREAD_TURNS,
      submitExt: SUBMIT_EXT, maxBlobBytes: MAX_BLOB_BYTES, maxSubmitFiles: MAX_SUBMIT_FILES,
      // 供客户端拼附件 URL：提交附件与提问截图各有自己的前缀。
      // 绝不在这里写死 '/cip-stu-sub' —— 学生端与教师端前缀不同，
      // 写死就会让教师端去请求学生端的路由（这个坑在客户端那侧已经踩过一次）。
      prefixes: { api: P.api, media: P.media, katex: P.katex, css: P.css, sub: P.sub, shot: P.shot, mat: P.mat },
      routes: routes.map((r) => r.path),
    }
    },
    warn() {
      // 没解析到工作区时先说这一条（渲染与文案都在 reportUnresolvedWorkspace 里，
      // 那个函数有独立用例覆盖，见 tools/verify-workspace-warning.mjs）。
      if (reportUnresolvedWorkspace(WS, WORKSPACE, label)) return
      if (!fs.existsSync(path.join(WORKSPACE, '课程中心'))) {
        console.warn('[' + label + '] ⚠ 工作区里没有「课程中心」目录，面板会是空的。试过：')
        for (const t of WS.tried) console.warn('[' + label + ']   ' + t)
      }
      if (!cache.katexOk) console.warn('[' + label + '] ⚠ 找不到 katex，公式将无法渲染')
    },
  }
}

export { DEFAULT_WORKSPACE }
