<script setup lang="ts">
import { computed } from 'vue'
import type { WxCodeRotateConfig, WxKickoutReloginStatus } from '@/composables/settings/useWxKickoutRelogin'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

const props = defineProps<{
  saving: boolean
  status: WxKickoutReloginStatus | null
  error?: string | null
}>()

const emit = defineEmits<{
  save: []
}>()

const config = defineModel<WxCodeRotateConfig>('config', { required: true })

const nextRotateText = computed(() => {
  const ts = Number(props.status?.nextRotateAt) || 0
  return ts ? ` · 下次 ${new Date(ts).toLocaleString()}` : ''
})

const statusLabel = computed(() => {
  if (props.error)
    return '定时换码状态读取失败'
  if (props.status?.blocked)
    return '微信授权已失效，请重新扫码'
  if (props.status?.rotateEnabled === false)
    return '定时换码已关闭'
  if (!props.status)
    return '状态读取中'
  if (!props.status.bound || !props.status.credentialReady)
    return '当前账号尚未保存可复用凭据，重新扫码一次即可'
  return props.status.nextRotateAt
    ? `定时换码已就绪${nextRotateText.value}`
    : '定时换码已就绪'
})

const statusTone = computed(() => {
  if (props.error || props.status?.blocked)
    return 'text-red-700 bg-red-50 dark:bg-red-900/30 dark:text-red-300'
  if (!props.status || props.status?.rotateEnabled === false)
    return 'text-gray-500 bg-gray-100 dark:bg-gray-700 dark:text-gray-300'
  if (!props.status.bound || !props.status.credentialReady)
    return 'text-amber-700 bg-amber-50 dark:bg-amber-900/30 dark:text-amber-300'
  return 'text-green-700 bg-green-50 dark:bg-green-900/30 dark:text-green-300'
})
</script>

<template>
  <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h4 class="flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
        <div class="i-carbon-time" />
        微信定时换码（随机间隔）
      </h4>
      <span class="rounded-full px-2 py-1 text-xs font-medium" :class="statusTone">
        {{ statusLabel }}
      </span>
    </div>

    <div class="space-y-3">
      <p v-if="error" class="text-xs text-red-600 dark:text-red-400">
        {{ error }}
      </p>
      <div class="flex flex-wrap items-center gap-3">
        <BaseSwitch v-model="config.enabled" label="启用" />
        <p class="text-xs text-gray-500 dark:text-gray-400">
          全局开关，仅对正在运行的微信账号生效。每轮主动换取新 Code 并重启该账号的 Worker；换码瞬间会短暂断线。不会消耗自动连回的每日次数。
        </p>
      </div>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <BaseInput
          v-model.number="config.minIntervalMinutes"
          label="间隔下限 (分钟)"
          type="number"
          min="5"
          max="1440"
        />
        <BaseInput
          v-model.number="config.maxIntervalMinutes"
          label="间隔上限 (分钟)"
          type="number"
          min="5"
          max="1440"
        />
      </div>

      <p class="text-xs text-gray-500 dark:text-gray-400">
        每轮在上下限之间重新随机，例如 55–65 分钟不会固定在同一分钟重启。建议间隔不低于 30 分钟；若账号频繁被踢或出现假在线，可缩短到 55–65 分钟。失败后 5–10 分钟重试，连续失败不会影响现有的被踢自动连回。
      </p>

      <div class="flex justify-end">
        <BaseButton size="sm" :loading="saving" :disabled="saving" @click="emit('save')">
          保存定时换码设置
        </BaseButton>
      </div>
    </div>
  </div>
</template>
