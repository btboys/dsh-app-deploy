// 客户端构建工具识别逻辑回归：追加任务/参数后下拉仍保持选中（首 token 匹配，而非整串精确匹配）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const src = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
const start = src.indexOf('const BUILD_PRESETS')
const end = src.indexOf('function EnvCard')
assert.ok(start >= 0 && end > start, 'client.js 中应能定位 BUILD_PRESETS 与 detectBuildPreset 片段')
const detect = vm.runInNewContext(src.slice(start, end) + '\ndetectBuildPreset', {})

const cmdOf = (cmd) => (detect(cmd) || {}).cmd || ''

test('detectBuildPreset：预设原命令可识别', () => {
  assert.equal(cmdOf('./gradlew'), './gradlew')
  assert.equal(cmdOf('mvn -DskipTests package'), 'mvn -DskipTests package')
  assert.equal(cmdOf('npm run build'), 'npm run build')
  assert.equal(cmdOf('pnpm run build'), 'pnpm run build')
  assert.equal(cmdOf('yarn build'), 'yarn build')
})

test('detectBuildPreset：补任务/参数后仍保持工具选中', () => {
  assert.equal(cmdOf('yarn build --mode staging'), 'yarn build')
  assert.equal(cmdOf('yarn workspace @catering/tenant-web build'), 'yarn build')
  assert.equal(cmdOf('./gradlew client:client-server:bootJar -PexpTime=2026-12-31'), './gradlew')
  assert.equal(cmdOf('mvn -DskipTests package -Pprod'), 'mvn -DskipTests package')
  assert.equal(cmdOf('npm run build -- --foo'), 'npm run build')
})

test('detectBuildPreset：wrapper / Windows 变体与大小写', () => {
  assert.equal(cmdOf('gradlew.bat x:bootJar'), './gradlew')
  assert.equal(cmdOf('./mvnw package'), 'mvn -DskipTests package')
  assert.equal(cmdOf('YARN build'), 'yarn build')
  assert.equal(cmdOf('  pnpm run build  '), 'pnpm run build')
})

test('detectBuildPreset：pnpm 不误判为 npm，未知/空命令返回占位', () => {
  assert.equal(cmdOf('pnpm run build'), 'pnpm run build')
  assert.equal(cmdOf('make build'), '')
  assert.equal(cmdOf(''), '')
  assert.equal(cmdOf('   '), '')
  assert.equal(cmdOf(null), '')
})