import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8')

test('定时换码卡片提供开关与随机区间输入', () => {
  const source = read('web/src/components/settings/WxCodeRotateCard.vue')
  assert.match(source, /wxCodeRotateConfig|WxCodeRotateConfig/)
  assert.match(source, /config\.minIntervalMinutes/)
  assert.match(source, /config\.maxIntervalMinutes/)
  assert.match(source, /config\.enabled/)
  assert.match(source, /nextRotateAt/)
})

test('定时换码设置通过 login-config 端口保存并暴露独立保存状态', () => {
  const source = read('web/src/composables/settings/useWxKickoutRelogin.ts')
  assert.match(source, /wxCodeRotate/)
  assert.match(source, /saveWxCodeRotate/)
  assert.match(source, /rotateSaving/)
})

test('设置页挂载定时换码卡片并绑定保存事件', () => {
  const source = read('web/src/views/Settings.vue')
  assert.match(source, /WxCodeRotateCard/)
  assert.match(source, /wxCodeRotateConfig/)
  assert.match(source, /saveWxCodeRotate/)
})
