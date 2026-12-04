/**
 * 验「一个候选都没通过校验」那条分支 —— 也就是新机器上最先撞到的情况。
 *
 * 为什么需要它：这条分支在**教师本机上永远走不到**（兜底是教师机绝对路径，
 * 而那个目录恰好存在），所以它以前是「写坏了也没人知道」的状态。
 * 本轮要验的正是「改完还静默吗」。
 *
 * 怎么制造这个场景（而不动真实目录）：
 *   · CIP_WORKSPACE / CIP_COURSE_DIR / CIP_COURSE_CODE 清掉
 *   · CIP_WORKSPACE_FILE 指到一个必然不存在的文件（等价于 `~/.dsh/cip-workspace.txt` 不存在）
 *   · 用 resolveWorkspace({ defaultWorkspace }) 把兜底换成必然不存在的目录
 *     —— 这个参数只给测试用，生产代码走默认值，行为不变。
 *
 * 判据（不是「看着对」）：
 *   ① resolved === false
 *   ② how 里不再有「未验证」这种含糊说法，而是明确说没找到
 *   ③ tried 为空（一个候选都没过）
 *   ④ fallback 仍然给一个**能安全 path.join 的字符串**（否则下游会崩）
 *   ⑤ 真实路径不存在时，**不再**把它当作答案返回
 */
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * 找内核源码目录。**两种布局都要认**：
 *   ① 发布仓布局： <仓根>/tools/        + <仓根>/dsh-course-core/
 *   ② 开发侧布局： <工作区>/课程发布/tools/ + <工作区>/课程中心/course-plugin/dsh-course-core/
 * 写死任意一种都会让另一个位置跑不起来（本轮就是这么踩的：脚本在发布侧能跑、
 * 被开发侧的构建门调用时却 ERR_MODULE_NOT_FOUND）。
 */
function findCoreSrc(startDir) {
  let d = startDir
  for (let i = 0; i < 6; i++) {
    for (const rel of ['dsh-course-core/src', '课程中心/course-plugin/dsh-course-core/src']) {
      const p = path.resolve(d, rel)
      if (fs.existsSync(path.join(p, 'host.js'))) return p
    }
    const up = path.dirname(d)
    if (up === d) break
    d = up
  }
  return null
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORE_SRC = findCoreSrc(HERE)
if (!CORE_SRC) {
  console.error('✗ 找不到 dsh-course-core/src（向上找了 6 层，两种布局都试过）')
  process.exit(2)
}
const { resolveWorkspace, DEFAULT_WORKSPACE } = await import(pathToFileURL(path.join(CORE_SRC, 'host.js')).href)

let pass = 0, fail = 0
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  ✓ ' + name + (extra !== undefined ? '  ' + extra : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ' + extra : '')) }
}

// ── 场景 A：新机器（所有来源都不存在）────────────────────────────────
console.log('=== A. 模拟另一台电脑：所有候选都不存在 ===')
delete process.env.CIP_WORKSPACE
delete process.env.CIP_COURSE_DIR
delete process.env.CIP_COURSE_CODE
process.env.CIP_WORKSPACE_FILE = path.join(os.tmpdir(), 'cip-不存在的工作区文件.txt')
fs.rmSync(process.env.CIP_WORKSPACE_FILE, { force: true })

const NONEXISTENT = path.join(os.tmpdir(), 'cip-不存在的兜底目录')
const wsA = resolveWorkspace({ defaultWorkspace: NONEXISTENT })

console.log('  dir   =', wsA.dir)
console.log('  how   =', wsA.how)
console.log('  tried =', JSON.stringify(wsA.tried))
check('① resolved === false（机器可判，不再靠读文案）', wsA.resolved === false, String(wsA.resolved))
check('② how 明确说「未找到」，不再用「未验证」含糊过去', wsA.how.includes('未找到') && !wsA.how.includes('未验证'), wsA.how)
check('③ tried 为空（一个候选都没通过）', Array.isArray(wsA.tried) && wsA.tried.length === 0)
check('④ dir 仍是可拼接的字符串（下游 path.join 不会崩）', typeof wsA.dir === 'string' && wsA.dir.length > 0)
check('⑤ 没有把一个不存在的目录当成"成功解析"', wsA.dir !== NONEXISTENT || wsA.resolved === false)
check('⑥ 带上 defaultWorkspace 供提示文案使用', wsA.defaultWorkspace === NONEXISTENT)
// 关键：确实不存在
check('⑦ 该目录确实不存在（否则这个用例没意义）', !fs.existsSync(wsA.dir), wsA.dir)

// ── 场景 B/C：真机回归。判据**跟着 DEFAULT_WORKSPACE 走** ────────────────
//
// 这个文件原来的 B 段是「本机有个真实工作区就用内置兜底值解析到它」。
// 而内置兜底现在**故意留空**了（它原来是教师机绝对路径，是「换台机器必然落空」
// 的根源，也是「上面那条分支永远走不到」的根源）—— 于是 B 段要换个判据：
//
//   · 兜底为空时（现在的常态）：**没配过的机器必须如实失败**。
//     这条比原来那条更重要：它证明「教师机路径」不再被任何地方当成默认。
//   · 兜底非空时（老发布副本）：保留原来的解析回归，别把老版本测红。
console.log('\n=== B/C. 回归 ===')
if (!DEFAULT_WORKSPACE) {
  console.log('--- B. 兜底为空（现在就是这一档）：没配过就必须如实失败 ---')
  delete process.env.CIP_WORKSPACE
  delete process.env.CIP_COURSE_DIR
  delete process.env.CIP_COURSE_CODE
  process.env.CIP_WORKSPACE_FILE = path.join(os.tmpdir(), 'cip-不存在的工作区文件-2.txt')
  fs.rmSync(process.env.CIP_WORKSPACE_FILE, { force: true })
  const wsB = resolveWorkspace()
  console.log('  dir   =', wsB.dir)
  console.log('  how   =', wsB.how)
  check('① 这台机器上（开发机）不传任何参数也解析不到 —— 证明没有内置兜底',
    wsB.resolved === false, String(wsB.resolved))
  check('② 拿不到答案时不给一个「看起来像」的目录',
    !fs.existsSync(path.join(wsB.dir, '课程中心')), wsB.dir)
  check('③ tried 为空时 dir 落在配置文件那条路径上（不是进程工作目录）',
    path.resolve(wsB.workspaceFile || '') === path.resolve(wsB.dir), wsB.dir)
  // ⚠️ 这里**不能**断言它等于默认的 `~/.dsh/cip-workspace.txt`：
  //    上面为了模拟「配置文件不存在」把 CIP_WORKSPACE_FILE 指到了临时目录，
  //    而 workspaceFile 如实返回的正是那个被指过去的路径。
  //    要断言的是「它是**解析链真的会去读的那个文件**」——
  //    向导把路径写到这里，下一次解析就必须能读到它。指错了写进去也没用。
  check('④ workspaceFile 就是解析链读的那个文件（向导写它才有效）',
    path.resolve(wsB.workspaceFile || '') === path.resolve(process.env.CIP_WORKSPACE_FILE),
    wsB.workspaceFile)

  console.log('\n--- C. 配了就能解析（CIP_WORKSPACE 指对目录）---')
  // ⚠️ 判据放宽到「该目录**或它下面的课程子目录**」，理由是设计行为而不是妥协：
  //    真实工作区根下现在有 课程/CS2026/（换领域试跑的 CV 课），而共享式布局的
  //    解析链在根下发现「课程/」目录时会**优先挑课程子目录**（按课程码排序的第一个）
  //    —— 这是四之三十四定的语义（多门课靠切换器，根目录不再默认是课程）。
  //    所以「CIP_WORKSPACE 指根」解析到 根/课程/<码> 是**对**的；
  //    错的只能是「解析到根以外的地方」或「解析失败」。
  //    要钉住「根即课程」这一档的验收，应显式给 CIP_COURSE_DIR（见 verify-plans）。
  const realWs = path.resolve(HERE, '..', '..')
  if (fs.existsSync(path.join(realWs, '课程中心', '课程结构索引.json'))) {
    process.env.CIP_WORKSPACE = realWs
    const wsC = resolveWorkspace()
    check('resolved === true', wsC.resolved === true, wsC.how)
    const picked = path.resolve(wsC.dir)
    check('解析到该目录（或其下的课程子目录 —— 共享式布局会自动挑 课程/<码>）',
      picked === realWs || picked.indexOf(realWs + path.sep) === 0, wsC.dir)
    check('how 里提到 CIP_WORKSPACE', String(wsC.how).includes('CIP_WORKSPACE'), wsC.how)
    delete process.env.CIP_WORKSPACE
  } else {
    console.log('  （跳过：' + realWs + ' 下没有课程结构索引，这不是一个真实工作区）')
  }
} else {
  console.log('--- B. 老发布副本：兜底值存在时仍要能解析到它 ---')
  delete process.env.CIP_WORKSPACE_FILE
  delete process.env.CIP_WORKSPACE
  const wsB = resolveWorkspace()
  check('resolved === true', wsB.resolved === true, String(wsB.resolved))
  check('解析到兜底目录', wsB.dir === path.resolve(DEFAULT_WORKSPACE), wsB.dir)
  check('tried 有内容', wsB.tried.length > 0, wsB.tried.join(' | '))
  check('里面有 课程中心', fs.existsSync(path.join(wsB.dir, '课程中心')))

  console.log('\n--- C. CIP_WORKSPACE 指对目录 ---')
  process.env.CIP_WORKSPACE = DEFAULT_WORKSPACE
  const wsC = resolveWorkspace({ defaultWorkspace: NONEXISTENT })
  check('resolved === true', wsC.resolved === true)
  check('解析到该目录', wsC.dir === path.resolve(DEFAULT_WORKSPACE), wsC.dir)
  check('how 里提到 CIP_WORKSPACE', wsC.how.includes('CIP_WORKSPACE'), wsC.how)
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)
