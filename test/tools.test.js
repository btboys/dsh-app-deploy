import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { initConfig, getEnvs } from '../server/config.js'
import { envSummaryForModel, saveEnvForModel } from '../server/tools.js'
import { runDeploy, deployRunResult } from '../server/deployment.js'

test('envSummaryForModel：剥离密码，保留目标/模块关键信息', () => {
  const s = envSummaryForModel({
    id: 'fxy', name: '分析云', note: '', group: '', projectPath: '/p',
    jdkHome: '', nodeHome: '', pmPath: '',
    sshs: [{ id: 'prod', name: '生产', host: 'a.com', port: 22, user: 'root', password: 'secret', keyFile: '/k/id_rsa', options: '', proxyType: 'jump', jumpHost: 'b.com', jumpPort: 2222, jumpUser: 'ops', jumpKeyFile: '/k/bastion' }],
    modules: [{ id: 'bsServer', name: 'bs 服务端', kind: 'server', enabled: true, buildCmd: './gradlew x:bootJar', sshId: 'prod', localPath: 'x.jar', remotePath: '/r', postCommand: '', healthCheckUrl: '' }],
  })
  assert.equal(s.sshs[0].password, undefined)
  assert.equal(s.sshs[0].hasPassword, true)
  assert.equal(s.sshs[0].keyFile, '/k/id_rsa')
  assert.equal(s.sshs[0].proxyType, 'jump')
  assert.equal(s.sshs[0].jumpHost, 'b.com')
  assert.equal(s.sshs[0].jumpPort, 2222)
  assert.equal(s.sshs[0].jumpUser, 'ops')
  assert.equal(s.sshs[0].jumpKeyFile, '/k/bastion')
  assert.equal(s.sshs[0].proxyHost, '')
  assert.equal(s.sshs[0].proxyPort, 0)
  assert.equal(s.modules[0].sshId, 'prod')
  assert.equal(JSON.stringify(s).includes('secret'), false)
})

test('runDeploy：未知环境/无启用模块时给出可读错误', async () => {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), 'dad-tools-'))
  await initConfig({ dataDir: dir, defaultProjectPath: '/tmp/project' })
  await assert.rejects(() => runDeploy('nope'), /未知环境/)
})

test('saveEnvForModel：校验失败整体拒绝不写盘，成功按 id upsert', async () => {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), 'dad-tools-'))
  await initConfig({ dataDir: dir, defaultProjectPath: '/tmp/project' })

  // 非法配置：坏 id + 缺模块 + 坏 host → 返回全部错误，磁盘仍是 []
  const bad = await saveEnvForModel({
    id: 'BAD ID', name: 'x', projectPath: '/p',
    sshs: [{ host: 'bad host', user: 'u' }], modules: [],
  })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.length >= 2)
  assert.equal(getEnvs().length, 0)
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(dir, 'envs.json'), 'utf8')), [])

  // 合法配置：写入并可重读
  const env = {
    id: 'cat', name: '餐饮', projectPath: '/p',
    sshs: [{ id: 'prod', name: '生产', host: 'a.com', port: 22, user: 'root', keyFile: '/k/id_rsa' }],
    modules: [{ id: 'tenantWeb', name: '租户端', kind: 'front', enabled: true, buildCmd: 'yarn workspace @catering/tenant-web build', buildDir: '', localPath: 'catering/tenant-web/dist/', remotePath: '/www/tenant/' }],
  }
  const created = await saveEnvForModel(env)
  assert.deepEqual(created, { ok: true, envId: 'cat' })
  assert.equal(getEnvs()[0].modules[0].buildCmd, 'yarn workspace @catering/tenant-web build')

  // 同 id 覆盖更新（改 buildDir），不追加
  const updated = await saveEnvForModel({ ...env, modules: [{ ...env.modules[0], buildDir: 'catering' }] })
  assert.deepEqual(updated, { ok: true, envId: 'cat' })
  assert.equal(getEnvs().length, 1)
  assert.equal(getEnvs()[0].modules[0].buildDir, 'catering')
})

test('deployRunResult：成功时省略 failedModule/failedStep，不再返回 null', () => {
  // 工具输出 schema 的 type 只接受单个类型字符串（宿主明确不支持 type 数组与 null），
  // 成功部署若返回 null 会让宿主把合法结果判成 invalid output —— 这里锁死回归。
  const ok = deployRunResult({ exitCode: 0, status: 'success', durationMs: 1200, logTail: 'done', failedModule: null, failedStep: null })
  assert.deepEqual(ok, { code: 0, status: 'success', durationMs: 1200, logTail: 'done' })
  assert.equal(Object.hasOwn(ok, 'failedModule'), false)
  assert.equal(Object.hasOwn(ok, 'failedStep'), false)
  assert.equal(JSON.stringify(ok).includes('null'), false)

  // 可选字段只要出现就必须是 string，符合 schema 声明
  for (const value of Object.values(ok)) assert.notEqual(typeof value, 'object')

  const bad = deployRunResult({ exitCode: 1, status: 'failed', durationMs: 900, logTail: 'boom', failedModule: 'bs 前端', failedStep: '构建' })
  assert.deepEqual(bad, { code: 1, status: 'failed', durationMs: 900, logTail: 'boom', failedModule: 'bs 前端', failedStep: '构建' })

  // 空字符串同样视为缺失，避免出现 "非 null 但无意义" 的字段
  const blank = deployRunResult({ exitCode: 0, status: 'success', durationMs: 1, logTail: '', failedModule: '', failedStep: '' })
  assert.equal(Object.hasOwn(blank, 'failedModule'), false)
  assert.equal(Object.hasOwn(blank, 'failedStep'), false)

  // durationMs 同为可选 integer，异常态不是有限数字时同样省略，避免再触发一次假失败
  const noDuration = deployRunResult({ exitCode: 0, status: 'success', durationMs: null, logTail: 'x', failedModule: null, failedStep: null })
  assert.equal(Object.hasOwn(noDuration, 'durationMs'), false)
  assert.deepEqual(noDuration, { code: 0, status: 'success', logTail: 'x' })
})
