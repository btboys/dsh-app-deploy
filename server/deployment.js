import { spawn } from 'node:child_process'
import { promises as fsp, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { getEnvs, instanceList, validateSshProxy } from './config.js'
import { getHistory, saveHistory, LOGTAIL_CHARS } from './history.js'
import { listWorktrees, which, rcloneObscure } from './local-tools.js'
import { checkHealth } from './health-check.js'

// ---------- SSE 日志与部署锁（同一时刻只允许一个部署） ----------
const IS_WIN = process.platform === 'win32'
// Windows 上 gradlew 是 .bat，必须经 cmd 启动（shell:true 仅用于 win32；参数均过 BAD_CMD 白名单校验）
const GRADLEW = IS_WIN ? 'gradlew.bat' : './gradlew'
let running = null // { clients: Set<ServerResponse>, done, label, record, logTail, lastCode }
let activeProc = null // 当前正在执行的子进程（gradlew/rsync/ssh），插件卸载时终止

function sseWrite(res, chunk) {
  if (!res || res.writableEnded || res.destroyed) return
  try {
    res.write(chunk)
    // dsh Web 宿主对 text/event-stream 也开 gzip，事件会积压在 zlib 缓冲里不刷新；
    // compression 中间件在此响应上挂了 res.flush，写完立刻冲刷（未挂中间件时为 no-op）
    res.flush?.()
  } catch {}
}

function broadcast(text) {
  if (!running) return
  // 累积尾部日志，写入执行记录（按字符截断到整行，避免频繁分行开销）
  running.logTail += text
  if (running.logTail.length > LOGTAIL_CHARS) {
    const cut = running.logTail.slice(-LOGTAIL_CHARS)
    running.logTail = cut.slice(cut.indexOf('\n') + 1 || 0)
  }
  // 带记录 ID 作为 SSE id：断线重连时浏览器回传 Last-Event-ID，服务端据此加入原部署而非重新开始
  const idLine = running.record ? `id: ${running.record.id}\n` : ''
  for (const c of running.clients) sseWrite(c, `${idLine}data: ${JSON.stringify(text)}\n\n`)
}

// SSE 心跳（注释行，不进日志）：防止长静默期连接被中间层断开，浏览器也能感知连接活性
setInterval(() => {
  if (!running || running.done) return
  for (const c of running.clients) sseWrite(c, ': hb\n\n')
}, 15000).unref()

// 插件卸载/重载时终止正在运行的构建子进程，避免 gradlew 成为孤儿继续跑；
// gradlew 客户端被杀后，daemon 端会因连接断开取消本次构建
export function killActiveProcess() {
  // Windows 上构建进程跑在 cmd.exe 下，kill() 只杀 cmd 会留下 java 孤儿，必须 taskkill 整棵树
  try {
    if (activeProc?.pid && IS_WIN) spawn('taskkill', ['/pid', String(activeProc.pid), '/t', '/f'])
    else activeProc?.kill()
  } catch {}
  activeProc = null
}

// 运行一步子进程并流式广播输出；返回退出码（启动失败为 127）
function runStep(label, args, opts = {}) {
  broadcast(`>>> ${label}\n`)
  return new Promise((resolve) => {
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      activeProc = null
      resolve(code)
    }
    let child
    try {
      child = spawn(args[0], args.slice(1), { cwd: opts.cwd, env: opts.env, shell: opts.shell, stdio: ['ignore', 'pipe', 'pipe'] })
      activeProc = child
    } catch (err) {
      broadcast(`启动失败: ${String(err)}\n`)
      return resolve(127)
    }
    child.stdout.on('data', (chunk) => broadcast(chunk.toString('utf8')))
    child.stderr.on('data', (chunk) => broadcast(chunk.toString('utf8')))
    child.once('error', (err) => { broadcast(`启动失败: ${String(err)}\n`); finish(127) })
    child.once('close', (code) => finish(code ?? 1))
  })
}

// 组装跳板/代理的 ssh 选项（返回 argv token 数组，字段均经校验白名单，无 shell 元字符）。
// 统一走 ProxyCommand：跳板与目标认证相互独立（跳板仅用密钥/agent——sshpass 无法应答两级密码提示）。
// argv 场景（testSsh/远程命令）直接用本函数返回值；rsync -e 与 rclone --sftp-ssh 是字符串场景，
// 由 sshProxyShellArg / sshProxyCsvArg 按各自分词规则加引号。
// socks5/http 依赖 OpenBSD nc（macOS/多数 Linux 自带；不支持代理自身认证）。
export function sshProxyTokens(t) {
  const type = t?.proxyType || ''
  if (type === 'jump') {
    const host = (t.jumpHost || '').trim()
    if (!host) return []
    const pc = ['ssh', '-p', String(Number(t.jumpPort) || 22), '-o', 'BatchMode=yes']
    if (t.jumpKeyFile) pc.push('-i', t.jumpKeyFile)
    pc.push('-W', '%h:%p', `${(t.jumpUser || 'root').trim()}@${host}`)
    return ['-o', `ProxyCommand=${pc.join(' ')}`]
  }
  if (type === 'socks5' || type === 'http') {
    const host = (t.proxyHost || '').trim()
    if (!host) return []
    const port = Number(t.proxyPort) || (type === 'socks5' ? 1080 : 8080)
    return ['-o', `ProxyCommand=nc -X ${type === 'socks5' ? '5' : 'connect'} -x ${host}:${port} %h %p`]
  }
  return []
}

// 字符串场景的引号包裹（值均为白名单校验字段，不含引号，两种包裹都安全）：
// rsync -e 命令行经 /bin/sh 执行 → 单引号；rclone --sftp-ssh 经 csv(空格) 解析（rclone fs.SpaceSepList）→ 双引号。
// 不加引号时，ProxyCommand 值里的空格被拆散，外层 ssh 会把 -W %h:%p 等错当成自己的选项
// （实测报错：Bad stdio forwarding specification '%h:%p'）。
export function sshProxyShellArg(t) {
  const tokens = sshProxyTokens(t)
  return tokens.length ? `${tokens[0]} '${tokens[1]}'` : ''
}
export function sshProxyCsvArg(t) {
  const tokens = sshProxyTokens(t)
  return tokens.length ? `${tokens[0]} "${tokens[1]}"` : ''
}

// rsync -e 的完整 ssh 命令行（目标参数由 rsync 自行追加）：经 /bin/sh 执行，跳板/代理选项须单引号包裹
export function buildSshBase(t) {
  const proxy = sshProxyShellArg(t)
  return `ssh -p ${t.port}${t.keyFile ? ' -i ' + t.keyFile : ''}${proxy ? ' ' + proxy : ''}${t.options ? ' ' + t.options : ''}`
}

// 测试 SSH 连通性：BatchMode 禁止交互询问（密码仍走 sshpass），10 秒超时；返回 { ok, ms?, error? }
export async function testSsh(target) {
  if (!/^[a-zA-Z0-9.-]+$/.test(target.host || '')) return { ok: false, error: 'host 非法' }
  if (!/^[a-zA-Z0-9._-]+$/.test(target.user || '')) return { ok: false, error: 'user 非法' }
  const port = Number(target.port) || 22
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'port 非法' }
  // 跳板/代理字段与 validateEnv 同一套白名单校验：测试连接拿到的是未保存的表单值，而 ProxyCommand 会经 /bin/sh 执行
  const perr = validateSshProxy(target)
  if (perr) return { ok: false, error: perr }
  const args = ['-p', String(port), '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new']
  // BatchMode 禁止交互询问，但会同时禁掉密码提示导致 sshpass 失效——仅无密码（密钥/agent）时使用
  if (!target.password) args.push('-o', 'BatchMode=yes')
  if (target.keyFile) args.push('-i', target.keyFile)
  args.push(...sshProxyTokens(target))
  if (target.options) args.push(...String(target.options).trim().split(/\s+/).filter(Boolean))
  args.push(`${target.user}@${target.host}`, 'true')
  let cmd = 'ssh', cargs = args, env = process.env
  if (target.password) {
    if (!(await which('sshpass'))) return { ok: false, error: '本机未安装 sshpass，无法以密码测试（留空密码改用密钥/agent 测试）' }
    cmd = 'sshpass'
    cargs = ['-e', 'ssh', ...args]
    env = { ...process.env, SSHPASS: target.password }
  }
  const start = Date.now()
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(cmd, cargs, { env, shell: IS_WIN, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (err) {
      return resolve({ ok: false, error: String(err) })
    }
    let errOut = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, error: '连接超时（10s）' })
    }, 10000)
    child.stderr.on('data', (c) => { errOut += c.toString('utf8') })
    child.once('error', (err) => { clearTimeout(timer); resolve({ ok: false, error: String(err) }) })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ ok: true, ms: Date.now() - start })
      else resolve({ ok: false, error: (errOut.trim().split('\n').pop() || `退出码 ${code}`).slice(0, 300) })
    })
  })
}

// 部署结束后尽力停掉 Gradle daemon：daemon 是常驻 JVM（默认空闲 3 小时才退出），
// 多次构建复用后类加载器/缓存累积会把堆耗尽（报 "Daemon will expire ... running out of JVM heap space"）。
// 无 daemon 时 --stop 也返回 0；任何失败都忽略，不影响部署结果。
async function stopGradleDaemon(env) {
  // 非 gradle 项目没有 wrapper，跳过（也避免误播"已停止"）
  if (!existsSync(path.join(env.projectPath, IS_WIN ? 'gradlew.bat' : 'gradlew'))) return
  try {
    const stopEnv = env.jdkHome ? { ...process.env, JAVA_HOME: env.jdkHome } : process.env
    await new Promise((resolve) => {
      const p = spawn(GRADLEW, ['--stop'], { cwd: env.projectPath, env: stopEnv, shell: IS_WIN, stdio: 'ignore' })
      p.once('error', resolve)
      p.once('close', resolve)
    })
    broadcast('>>> 已停止 Gradle daemon，释放构建内存\n')
  } catch {}
}

function finishDeploy(code) {
  broadcast(`\n>>> ${code === 0 ? '部署完成' : '部署失败'}，退出码 ${code}\n`)
  if (!running) return
  const idLine = running.record ? `id: ${running.record.id}\n` : ''
  for (const c of running.clients) {
    sseWrite(c, `${idLine}event: done\ndata: ${JSON.stringify({ code })}\n\n`)
    try { c.end() } catch {}
  }
  // 落盘执行记录（failedModule/failedStep 由 runDeployment 在调用前写入）
  const r = running.record
  if (r) {
    r.endTime = Date.now()
    r.durationMs = r.endTime - r.startTime
    r.exitCode = code
    r.status = code === 0 ? 'success' : 'failed'
    r.logTail = running.logTail
    saveHistory().catch(() => {})
  }
  running.done = true
  running.lastCode = code // 保留会话供断线重连获取最终结果
  running.clients.clear()
}

// 递归删除（含隐藏文件）；lstat 不存在时抛出 ENOENT 由调用方处理
async function rmTree(p) {
  const st = await fsp.lstat(p)
  if (st.isDirectory()) {
    for (const ent of await fsp.readdir(p)) await rmTree(path.join(p, ent))
    await fsp.rmdir(p)
  } else {
    await fsp.unlink(p)
  }
}

// 推导构建前要清空的目录（相对 projectPath 的绝对路径），不满足安全约束返回 null
// 前端（kind=front）：取 localPath 中 dist 及之前部分（client/client-front/dist/fxy/ → …/dist）
// 服务端（kind=server）：清空 localPath 所在目录（…/build/libs/financial-v5.jar → …/build/libs；目录型 localPath 清空自身）
export function cleanTarget(env, m) {
  const pp = path.resolve(env.projectPath.replace(/[\\/]+$/, ''))
  const local = path.isAbsolute(m.localPath) ? m.localPath : path.join(pp, m.localPath)
  // 统一成正斜杠视图做推导，兼容 Windows 反斜杠路径
  const lv = local.replace(/\\/g, '/')
  let rel
  if (m.kind === 'front') {
    const i = lv.lastIndexOf('/dist')
    if (i < 0) return null
    rel = lv.slice(0, i + 5)
  } else {
    // 目录型（以 / 或 \ 结尾）清空自身，文件型清空所在目录
    const isDir = /[\\/]$/.test(local)
    const p = lv.replace(/\/+$/, '')
    rel = isDir ? p : p.slice(0, p.lastIndexOf('/'))
  }
  // 安全约束：不含 ..、解析后须在 projectPath 内、深度 ≥ projectPath 下 2 级
  if (!rel || rel.includes('..')) return null
  const resolved = path.resolve(rel.replace(/\/+/g, '/'))
  const relToPp = path.relative(pp, resolved)
  if (relToPp.startsWith('..') || path.isAbsolute(relToPp)) return null
  if (relToPp.split(/[\\/]/).length < 2) return null
  return resolved
}

// 构建前清理构建目录；返回 0 成功/跳过，非 0 中止部署
async function cleanBuildDir(env, m) {
  const dir = cleanTarget(env, m)
  if (!dir) {
    broadcast(`[${m.name}] 警告: 无法推导安全的清理目标，跳过清理构建目录\n`)
    return 0
  }
  broadcast(`>>> [${m.name}] 清理构建目录: ${dir}\n`)
  try {
    const st = await fsp.stat(dir)
    if (!st.isDirectory()) { broadcast(`[${m.name}] 警告: 清理目标不是目录，跳过\n`); return 0 }
    for (const ent of await fsp.readdir(dir)) await rmTree(path.join(dir, ent))
    return 0
  } catch (err) {
    if (err?.code === 'ENOENT') return 0 // 目录不存在则跳过
    broadcast(`[${m.name}] 清理失败: ${String(err)}，中止部署\n`)
    return 1
  }
}

// 组装 rclone 同步参数（SFTP 后端）：sync 自带 --delete 用于前端镜像，copy 不删用于服务端目录；
// 服务端单文件用 copyto：copy 永远把目标当目录，会把已有 JAR 当成目录写进去（rsync 无此问题）
// 密码用 obscure 混淆值（只进 spawn 参数，不进日志标签）；密钥取 SSH 自定义选项里的 -i
export function buildRcloneArgs(target, m, local, rclone) {
  const isFront = m.kind === 'front'
  const isFile = !isFront && statSync(local.replace(/[\\/]+$/, ''), { throwIfNoEntry: false })?.isFile() === true
  const args = [isFront ? 'sync' : isFile ? 'copyto' : 'copy', local, `:sftp:${m.remotePath}`,
    '--sftp-host', target.host, '--sftp-port', String(target.port), '--sftp-user', target.user,
    '--stats-one-line', '--stats', '10s', '-v']
  if (isFront) args.push('--exclude', '.user.ini') // 宝塔锁定文件；exclude 同时豁免 sync 的删除
  // 密码：优先按目标密码查 obscure 缓存（多目标部署），否则用调用方直接给的 pass
  const pass = (rclone.cache && target.password) ? rclone.cache.get(target.password) : rclone.pass
  if (pass) args.push('--sftp-pass', pass)
  // 私钥：专用 keyFile 字段优先，兼容旧的 options 里 -i 写法
  const key = target.keyFile || ((target.options || '').match(/(?:^|\s)-i\s+(\S+)/) || [])[1]
  // 与 ssh/rsync 路径行为一致：私钥可与密码同时存在（rclone 自身会依次尝试）
  if (key) args.push('--sftp-key-file', key)
  // 跳板/代理：rclone 内部 ssh 库不支持 ProxyCommand，改用外部 ssh（--sftp-ssh）。
  // 此时 rclone 忽略内置认证（含 --sftp-pass），外部 ssh 须能免密登录（密钥/agent），故仅允许无密码目标
  const proxyStr = sshProxyCsvArg(target)
  if (proxyStr) {
    // 自定义 options 一并带上，与 rsync 的 sshBase 行为一致（如 StrictHostKeyChecking=no）
    const opts = (target.options || '').trim()
    const sshCmd = ['ssh', '-p', String(Number(target.port) || 22), key ? `-i ${key}` : '', proxyStr, opts, `${target.user}@${target.host}`]
      .filter(Boolean).join(' ')
    args.push('--sftp-ssh', sshCmd)
  }
  return args
}

// scp 参数（仅无 rsync 环境下的服务端单文件回退，Windows 自带 OpenSSH 可用）：
// 目标是完整文件路径，不会像 rclone copy 那样把已有 JAR 当目录；密码仍依赖 sshpass
export function buildScpArgs(target, local, remotePath, usePass) {
  const args = []
  if (usePass) args.push('sshpass', '-e')
  args.push('scp', '-P', String(Number(target.port) || 22))
  if (target.keyFile) args.push('-i', target.keyFile)
  args.push(...sshProxyTokens(target))
  if (target.options) args.push(...target.options.trim().split(/\s+/).filter(Boolean))
  args.push(local, `${target.user}@${target.host}:${remotePath}`)
  return args
}

// 返回退出码与失败阶段（清理/构建/同步/远程命令/健康检查），用于执行记录
// rclone 非空时用 rclone（SFTP）替代 rsync 同步；scpBin 非空（无 rsync）时服务端单文件优先 scp；rsyncEnv 同时承载 sshpass 的 SSHPASS
// 发布目标不再作为参数：模块可能多实例（instanceList），逐实例在内部解析
export async function deployModule(env, m, sshpass, rclone = null, scpBin = null) {
  // 0. 清理构建目录（恢复原 update-*.sh 行为）
  const c0 = await cleanBuildDir(env, m)
  if (c0 !== 0) return { code: c0, step: '清理' }

  // 1. 构建：通用命令（./gradlew…/mvn…/npm run build…），按空白切分；校验已禁引号与 shell 元字符，无需 shell 拼接
  const buildArgs = m.buildCmd.trim().split(/\s+/).filter(Boolean)
  // Windows 上 ./gradlew 无法经 cmd 解析，回退为 gradlew.bat
  if (IS_WIN && buildArgs[0] === './gradlew') buildArgs[0] = 'gradlew.bat'
  if (m.kind === 'server' && env.expTime && buildArgs[0].includes('gradle')) buildArgs.push(`-PexpTime=${env.expTime}`)
  const jdkNote = [env.jdkHome ? `JAVA_HOME=${env.jdkHome}` : '', env.nodeHome ? `Node=${env.nodeHome}` : ''].filter(Boolean).join('，')
  const noteSuffix = jdkNote ? `（${jdkNote}）` : ''
  const envForGradle = { ...process.env }
  if (env.jdkHome) envForGradle.JAVA_HOME = env.jdkHome
  if (env.nodeHome) {
    // nodeHome 允许指向安装目录或 bin 目录；加入 PATH 后 npm/npx/node 均可用
    const bin = /[\\/]bin$/.test(env.nodeHome) ? env.nodeHome : path.join(env.nodeHome, 'bin')
    envForGradle.PATH = `${bin}${IS_WIN ? ';' : ':'}${envForGradle.PATH || ''}`
  }
  if (env.pmPath) {
    // 包管理器（pnpm/yarn 全局 bin 常在 Node 目录之外）：所在目录加入 PATH 首位
    envForGradle.PATH = `${path.dirname(env.pmPath)}${IS_WIN ? ';' : ':'}${envForGradle.PATH || ''}`
  }
  if (env.nodeOptions) envForGradle.NODE_OPTIONS = env.nodeOptions
  // 注入 KEY=VALUE 行到构建子进程 env；先环境级 buildEnv，后模块级 frontEnv（后者覆盖前者）
  const injectEnv = (text) => {
    for (const line of (text || '').split('\n')) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const eq = t.indexOf('=')
      if (eq <= 0) continue
      const k = t.slice(0, eq).trim(), v = t.slice(eq + 1).trim()
      if (/^[A-Za-z0-9_]+$/.test(k)) envForGradle[k] = v
    }
  }
  injectEnv(env.buildEnv)
  // 前端模块：frontEnv 注入；Vite loadEnv 对 process.env 中 VITE_ 前缀变量优先级最高，会覆盖 .env 文件
  if (m.kind === 'front') injectEnv(m.frontEnv)
  // 构建执行目录：模块可配 buildDir（相对项目路径或绝对路径），留空 = 项目根目录
  const buildCwd = m.buildDir ? (path.isAbsolute(m.buildDir) ? m.buildDir : path.join(env.projectPath, m.buildDir)) : env.projectPath
  const cwdNote = m.buildDir ? `（目录: ${buildCwd}）` : ''
  const c1 = await runStep(`[${m.name}] 构建: ${buildArgs.join(' ')} ${noteSuffix}${cwdNote}`, buildArgs, { cwd: buildCwd, env: envForGradle, shell: IS_WIN })
  if (c1 !== 0) { broadcast(`[${m.name}] 构建失败，退出码 ${c1}，中止部署\n`); return { code: c1, step: '构建' } }

  // 2/3. 多实例滚动发布：按实例列表顺序，逐个 同步 → 远程命令 → 探活；探活通过才更新下一个实例。
  // 无实例配置 = 单实例（模块默认目标与健康检查 URL）。
  const isFront = m.kind === 'front'
  // 保留 rsync 的目录尾斜杠语义：dist/ 传内容本身，dist 传 dist 目录
  const isDirLike = /[\\/]$/.test(m.localPath)
  const joined = path.isAbsolute(m.localPath) ? m.localPath : path.join(env.projectPath, m.localPath)
  const local = joined.replace(/[\\/]+$/, '') + (isDirLike ? '/' : '')
  const instances = instanceList(env, m)
  if (instances.length > 1) broadcast(`[${m.name}] 多实例滚动发布：共 ${instances.length} 个实例，探活通过才更新下一个\n`)
  for (let ii = 0; ii < instances.length; ii++) {
    const inst = instances[ii]
    const t = inst.target
    const prefix = instances.length > 1 ? `[${m.name} ${inst.label}]` : `[${m.name}]`
    const sshBase = buildSshBase(t)
    const dest = `${t.user}@${t.host}`
    // 仅当该实例目标配置了密码才挂 sshpass（避免空 SSHPASS 破坏密钥/agent 认证）
    const usePass = sshpass && t.password
    const rsyncEnv = usePass ? { ...process.env, SSHPASS: t.password } : process.env
    // 2. 同步：优先 rsync；本机没有时，服务端单文件优先 scp（Windows 自带），其余回退 rclone
    let c2
    const singleFile = !isFront && statSync(local.replace(/[\\/]+$/, ''), { throwIfNoEntry: false })?.isFile() === true
    // 密码目标无 sshpass 时不能用 scp（会交互等待密码），留给 rclone copyto 走 SFTP 密码认证
    const useScp = scpBin && singleFile && (!t.password || usePass)
    if (useScp) {
      const scpArgs = buildScpArgs(t, local, m.remotePath, usePass)
      c2 = await runStep(`${prefix} scp ${local} → ${dest}:${m.remotePath}`, scpArgs, { env: rsyncEnv })
    } else if (rclone) {
      const args = buildRcloneArgs(t, m, local, rclone)
      c2 = await runStep(`${prefix} rclone ${args[0]} ${local} → :sftp:${m.remotePath}${isFront ? '（镜像 --delete）' : ''}`, [rclone.bin, ...args], {})
    } else if (scpBin) {
      // 只有 scp：仅支持服务端单文件；前端镜像与目录模块需 rclone/rsync
      broadcast(`${prefix} 错误: 未找到 rsync/rclone，scp 只能发布服务端单文件${isFront ? '（前端需镜像删除）' : singleFile ? '（SSH 密码需 sshpass，请改用密钥认证）' : '（目录模块请安装 rclone 或 rsync）'}\n`)
      return { code: 127, step: instances.length > 1 ? `同步（${inst.label}）` : '同步' }
    } else {
      const rsyncArgs = ['rsync', '-r', '-t', '-z', '-e', usePass ? `sshpass -e ${sshBase}` : sshBase]
      if (isFront) rsyncArgs.push('--delete', '--exclude=.user.ini') // 排除宝塔 .user.ini（chattr +i 锁定，--delete 无法删除且会导致退出码非 0）
      rsyncArgs.push(local, `${dest}:${m.remotePath}`)
      c2 = await runStep(`${prefix} rsync ${local} → ${dest}:${m.remotePath}${isFront ? '（--delete）' : ''}`, rsyncArgs, { env: rsyncEnv })
    }
    if (c2 !== 0) { broadcast(`${prefix} 同步失败，退出码 ${c2}，中止部署\n`); return { code: c2, step: instances.length > 1 ? `同步（${inst.label}）` : '同步' } }

    // 3. ssh 远程命令
    if (m.postCommand.trim()) {
      const sshArgs = []
      if (usePass) sshArgs.push('sshpass', '-e')
      sshArgs.push('ssh', '-p', String(t.port))
      if (t.keyFile) sshArgs.push('-i', t.keyFile)
      sshArgs.push(...sshProxyTokens(t))
      if (t.options) sshArgs.push(...t.options.trim().split(/\s+/).filter(Boolean))
      sshArgs.push(dest, m.postCommand.trim())
      const c3 = await runStep(`${prefix} 远程执行: ${m.postCommand.trim()}`, sshArgs, { env: rsyncEnv })
      if (c3 !== 0) { broadcast(`${prefix} 远程命令失败，退出码 ${c3}，中止部署\n`); return { code: c3, step: instances.length > 1 ? `远程命令（${inst.label}）` : '远程命令' } }
    }
    // 探活：通过才继续下一个实例（滚动发布闸门）
    if (!await checkHealth(inst.healthCheckUrl || '', inst.healthCheckPattern || '', message => broadcast(`${prefix} ${message}`))) {
      return { code: 1, step: instances.length > 1 ? `健康检查（${inst.label}）` : '健康检查' }
    }
  }
  return { code: 0, step: null }
}

async function runDeployment(env, mods) {
  let code = 1
  try {
    // 预检本地工具，缺失时给出可操作的提示（避免到同步步骤才报 127 启动失败）
    // 同步优先 rsync，缺失回退 rclone（SFTP）；ssh 仅 rsync 传输或有远程命令时需要
    const hasRsync = await which('rsync')
    const rcloneBin = hasRsync ? null : await which('rclone')
    const scpBin = hasRsync ? null : await which('scp')
    const needSsh = mods.some(m => m.enabled && m.postCommand.trim())
    // 每个启用的模块按其 sshId 解析发布目标（env.sshs 之一）
    const usedTargets = [...new Set(mods.filter(m => m.enabled).flatMap(m => instanceList(env, m).map(i => i.target)))]
    const missing = []
    if (!hasRsync && !rcloneBin && !scpBin) missing.push('rsync（或 rclone/scp）')
    if ((hasRsync || needSsh) && !(await which('ssh'))) missing.push('ssh')
    // sshpass：rsync 密码传输恒需要；rclone 模式自身支持密码，仅「密码 + 远程命令」时才需要
    const needSshpass = usedTargets.some(t => t.password) && (hasRsync || needSsh || (!rcloneBin && !!scpBin))
    const sshpass = needSshpass ? await which('sshpass') : null
    if (missing.length) {
      broadcast(`错误: 本机未找到 ${missing.join('、')}（须在 PATH 中）。${IS_WIN ? 'Windows 服务端单文件可用系统自带 OpenSSH 的 scp；前端/目录模块请安装 rclone（https://rclone.org）' : '请先安装 rsync（或 rclone/scp）与 OpenSSH'}\n`)
      code = 127
    } else if (!hasRsync && rcloneBin && usedTargets.some(t => t.proxyType && t.password)) {
      // rclone 回退走 --sftp-ssh 外部 ssh（须免密登录），密码被忽略；该组合不可用须提前拦截
      broadcast('错误: 有目标配置了跳板/代理且使用密码认证，rclone 同步不支持该组合（rclone 经外部 ssh 连接，须密钥/agent 免密）。请安装 rsync，或改用密钥认证并清空密码\n')
      code = 127
    } else if (needSshpass && !sshpass) {
      broadcast(IS_WIN
        ? '错误: 该路径下 SSH 密码需要 sshpass，而 Windows 无此工具；请改用密钥认证（SSH 自定义选项填 -i 私钥路径，并清空密码）\n'
        : '错误: 配置了 SSH 密码但本机没有 sshpass。请先安装: brew install hudochenkov/sshpass/sshpass\n')
      code = 127
    } else {
      // rclone 密码认证走 obscure 混淆值（按密码缓存，多目标各自处理；失败立即中止）
      const passCache = new Map()
      let rclone = null
      if (rcloneBin) {
        rclone = { bin: rcloneBin, pass: null, cache: passCache }
      }
      code = 0
      for (const m of mods) {
        if (!m.enabled) { broadcast(`[跳过] ${m.name} 已禁用\n`); continue }
        // 预检该模块所有实例目标的 rclone 密码（逐实例 obscure，按密码缓存）
        for (const inst of instanceList(env, m)) {
          const target = inst.target
          if (rclone && target.password && !passCache.has(target.password)) {
            const pass = await rcloneObscure(rcloneBin, target.password)
            if (!pass) {
              broadcast(`错误: rclone obscure 密码处理失败（目标 ${target.name}），无法使用密码认证\n`)
              code = 127
              break
            }
            passCache.set(target.password, pass)
          }
        }
        if (code !== 0) break
        const res = await deployModule(env, m, sshpass, rclone, scpBin)
        if (res.code !== 0) {
          if (running?.record) { running.record.failedModule = m.name; running.record.failedStep = res.step }
          code = res.code
          break
        }
      }
    }
  } catch (err) {
    broadcast(`部署异常: ${String(err)}\n`)
    code = 1
  }
  await stopGradleDaemon(env) // 无论成败都停掉 daemon，避免堆累积
  finishDeploy(code)
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

export async function handleDeploy(req, res, url) {
  const bad = (error) => sendJson(res, 400, { error })
  const env = getEnvs().find(e => e.id === url.searchParams.get('env'))
  if (!env) return bad('未知环境')
  // 可选 path：前端在 git 信息条临时选择的构建 worktree（不写回配置）；必须等于项目路径或属于该仓库 worktree 列表
  let runEnv = env
  const selPath = url.searchParams.get('path') || ''
  if (selPath) {
    const wts = await listWorktrees(env.projectPath)
    if (!wts.some(w => w.path === selPath)) return bad('所选构建路径不属于该仓库的 worktree')
    if (selPath !== env.projectPath.replace(/\/+$/, '')) runEnv = { ...env, projectPath: selPath }
  }
  const orderIds = (url.searchParams.get('modules') || '').split(',').filter(Boolean)
  const want = new Set(orderIds)
  if (!want.size) return bad('未指定模块')
  // 按请求中 modules 参数给出的顺序筛选（前端已按用户拖动后的执行顺序提交），保证按照界面编排的顺序执行
  const ordered = env.modules.filter(m => m.enabled && want.has(m.id))
  const mods = orderIds.map(id => ordered.find(m => m.id === id)).filter(m => !!m)
  if (!mods.length) return bad('所选模块在环境中均不可用或已禁用')
  // 所选模块涉及的 SSH 目标都必须有 host/user
  const runTargets = [...new Set(mods.flatMap(m => instanceList(env, m).map(i => i.target)))]
  if (runTargets.some(t => !t.host || !t.user)) return bad('SSH 目标配置不完整')

  const sseHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }
  const lastEventId = req.headers['last-event-id']
  const drop = () => { if (running) running.clients.delete(res) }
  const startSse = () => {
    res.writeHead(200, sseHeaders)
    res.flushHeaders()
    req.on('close', drop)
    req.on('error', drop)
  }

  // EventSource 断线自动重连（带 Last-Event-ID=部署记录 ID）：只加入对应部署，绝不重复触发新部署
  if (lastEventId) {
    if (running && running.record && running.record.id === lastEventId) {
      startSse()
      sseWrite(res, `event: replay\ndata: ${JSON.stringify(running.logTail)}\n\n`)
      if (running.done) {
        // 部署已结束：回放日志后直接发最终结果
        sseWrite(res, `id: ${lastEventId}\nevent: done\ndata: ${JSON.stringify({ code: running.lastCode })}\n\n`)
        res.end()
      } else {
        running.clients.add(res)
        broadcast(`（重连加入部署: ${running.label}）\n`)
      }
      return
    }
    // 对应部署已不存在（如服务已重启）：204 告知浏览器停止重连
    res.writeHead(204)
    res.end()
    return
  }

  if (!running || running.done) {
    startSse()
    const rec = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      envId: env.id, envName: env.name,
      modules: mods.map(m => ({ id: m.id, name: m.name })),
      startTime: Date.now(), endTime: null, durationMs: null,
      status: 'running', exitCode: null, failedModule: null, failedStep: null, logTail: '',
    }
    getHistory().push(rec)
    saveHistory().catch(() => {})
    running = { clients: new Set([res]), done: false, label: `${env.name} / ${mods.map(m => m.name).join('+')}`, record: rec, logTail: '', lastCode: null }
    broadcast(`>>> 开始部署 [${env.name} / ${mods.map(m => m.name).join('+')}]\n`)
    if (runEnv !== env) broadcast(`>>> 使用临时构建路径（worktree）: ${runEnv.projectPath}\n`)
    runDeployment(runEnv, mods) // 异步执行，不阻塞
  } else {
    // 新浏览器标签页加入：先回放已有日志，再接收后续输出
    startSse()
    sseWrite(res, `event: replay\ndata: ${JSON.stringify(running.logTail)}\n\n`)
    running.clients.add(res)
    broadcast(`（已加入正在进行的部署: ${running.label}）\n`)
  }
}

// 供 AI 工具调用：同步执行一次部署并返回结果；与 SSE 入口共用部署锁、执行记录与日志尾部
export async function runDeploy(envId, moduleIds = []) {
  const env = getEnvs().find(e => e.id === envId)
  if (!env) throw new Error(`未知环境: ${envId}`)
  if (running && !running.done) throw new Error(`已有部署进行中（${running.label}），请稍后再试`)
  const want = (moduleIds || []).filter(Boolean)
  const enabled = env.modules.filter(m => m.enabled)
  // 未指定模块 = 全部启用模块（按配置顺序）；指定则按给定顺序
  const mods = want.length
    ? want.map(id => enabled.find(m => m.id === id)).filter(Boolean)
    : enabled
  if (!mods.length) throw new Error('没有可部署的启用模块（检查模块 ID 与启用状态）')
  if (want.length && mods.length !== want.length) {
    const missing = want.filter(id => !enabled.some(m => m.id === id))
    throw new Error(`模块不可用或已禁用: ${missing.join('、')}`)
  }
  const runTargets = [...new Set(mods.flatMap(m => instanceList(env, m).map(i => i.target)))]
  if (runTargets.some(t => !t.host || !t.user)) throw new Error('SSH 目标配置不完整')

  const rec = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    envId: env.id, envName: env.name,
    modules: mods.map(m => ({ id: m.id, name: m.name })),
    startTime: Date.now(), endTime: null, durationMs: null,
    status: 'running', exitCode: null, failedModule: null, failedStep: null, logTail: '',
  }
  getHistory().push(rec)
  saveHistory().catch(() => {})
  running = { clients: new Set(), done: false, label: `${env.name} / ${mods.map(m => m.name).join('+')}`, record: rec, logTail: '', lastCode: null }
  broadcast(`>>> 开始部署 [AI 工具] ${env.name} / ${mods.map(m => m.name).join('+')}\n`)
  await runDeployment(env, mods) // 结束后 running.done 已置位、rec 已补齐
  return deployRunResult(rec)
}

// deploy_run 的工具输出 schema 只接受单个 type 字符串（不支持 type 数组，也不支持 null），
// 所以成功时「省略」failedModule/failedStep，而不是返回 null：
// 返回 null 会让宿主校验失败，把一次成功的部署误报成 tool returned invalid output。
export function deployRunResult(rec) {
  const out = {
    code: rec.exitCode,
    status: rec.status,
    logTail: rec.logTail,
  }
  if (Number.isFinite(rec.durationMs)) out.durationMs = rec.durationMs
  if (typeof rec.failedModule === 'string' && rec.failedModule) out.failedModule = rec.failedModule
  if (typeof rec.failedStep === 'string' && rec.failedStep) out.failedStep = rec.failedStep
  return out
}

export function activeRecord() { return running && !running.done ? running.record : null }
