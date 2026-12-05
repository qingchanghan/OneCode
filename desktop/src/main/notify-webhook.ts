export interface PushNotificationPayload {
  event: 'reply_finished' | 'question_asked' | 'test'
  title: string
  subtitle: string
  body: string
  host: string
  agent: string
  sessionId: string
  deepLink: string
}

export function detectWebhookProvider(rawUrl: string): string {
  const u = rawUrl.trim().toLowerCase()
  if (u.includes('api.day.app') || /\/[a-z0-9]{16,}\/?$/i.test(u) && u.includes('bark')) return 'Bark'
  if (u.includes('qyapi.weixin.qq.com')) return '企业微信'
  if (u.includes('sctapi.ftqq.com') || u.includes('sc.ftqq.com')) return 'Server酱 (个人微信)'
  if (u.includes('pushplus.plus')) return 'PushPlus (个人微信)'
  if (u.includes('open.feishu.cn') || u.includes('open.larksuite.com')) return '飞书'
  if (u.includes('oapi.dingtalk.com')) return '钉钉'
  return 'Webhook'
}

function buildRequestForUrl(rawUrl: string, payload: PushNotificationPayload): { url: string; body: string } {
  const url = rawUrl.trim()
  const lower = url.toLowerCase()
  const fullTitle = payload.title
  const mdBody = `**${payload.subtitle}**\n\n${payload.body || '请打开 OneCode 查看详情'}`

  // 1. Bark (iOS native APNs push + 1-tap deep-link directly into OneCode)
  // Accepts https://api.day.app/<KEY>/, https://api.day.app/<KEY>/title/body?..., or self-hosted Bark URLs.
  if (lower.includes('api.day.app') || lower.includes('bark')) {
    try {
      const parsed = new URL(url)
      const segments = parsed.pathname.split('/').filter(Boolean)
      const firstSeg = segments[0] || ''
      if (firstSeg && firstSeg !== 'push') {
        return {
          url: `${parsed.origin}/push`,
          body: JSON.stringify({
            device_key: firstSeg,
            title: fullTitle,
            subtitle: payload.subtitle,
            body: payload.body || '点击打开 OneCode 查看',
            group: 'OneCode',
            level: payload.event === 'question_asked' ? 'timeSensitive' : 'active',
            sound: payload.event === 'question_asked' ? 'bell' : 'minuet',
            url: payload.deepLink
          })
        }
      }
    } catch {}
    return {
      url: url.replace(/\/+$/, ''),
      body: JSON.stringify({
        title: fullTitle,
        subtitle: payload.subtitle,
        body: payload.body || '点击打开 OneCode 查看',
        group: 'OneCode',
        level: payload.event === 'question_asked' ? 'timeSensitive' : 'active',
        sound: payload.event === 'question_asked' ? 'bell' : 'minuet',
        url: payload.deepLink
      })
    }
  }

  // 2. 企业微信群机器人 (WeCom -> supports personal WeChat interop)
  if (lower.includes('qyapi.weixin.qq.com')) {
    return {
      url,
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { content: `### ${fullTitle}\n> ${payload.subtitle}\n\n${payload.body || '请打开 OneCode 查看详情'}` }
      })
    }
  }

  // 3. Server酱 (方糖 -> pushes directly to personal WeChat!)
  if (lower.includes('sctapi.ftqq.com') || lower.includes('sc.ftqq.com')) {
    return {
      url,
      body: JSON.stringify({
        title: fullTitle.slice(0, 32),
        desp: mdBody
      })
    }
  }

  // 4. PushPlus (pushes directly to personal WeChat!)
  if (lower.includes('pushplus.plus')) {
    let token = ''
    try {
      const parsed = new URL(url)
      token = parsed.searchParams.get('token') || ''
    } catch {}
    const cleanEndpoint = url.includes('/send') ? url.split('?')[0] : 'https://www.pushplus.plus/send'
    return {
      url: cleanEndpoint,
      body: JSON.stringify({
        ...(token ? { token } : {}),
        title: fullTitle,
        content: mdBody,
        template: 'markdown'
      })
    }
  }

  // 5. 飞书群机器人
  if (lower.includes('open.feishu.cn') || lower.includes('open.larksuite.com')) {
    return {
      url,
      body: JSON.stringify({
        msg_type: 'text',
        content: { text: `${fullTitle}\n${payload.subtitle}\n\n${payload.body}` }
      })
    }
  }

  // 6. 钉钉群机器人
  if (lower.includes('oapi.dingtalk.com')) {
    return {
      url,
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: fullTitle, text: `### ${fullTitle}\n> ${payload.subtitle}\n\n${payload.body}` }
      })
    }
  }

  // 7. Generic JSON Webhook
  return {
    url,
    body: JSON.stringify({ ...payload, timestamp: Date.now() })
  }
}

export async function dispatchWebhooks(
  urls: string[],
  payload: PushNotificationPayload
): Promise<Array<{ url: string; provider: string; ok: boolean; error?: string }>> {
  const valid = urls.map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u))
  if (!valid.length) return []
  return Promise.all(
    valid.map(async (rawUrl) => {
      const provider = detectWebhookProvider(rawUrl)
      try {
        const { url, body } = buildRequestForUrl(rawUrl, payload)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8_000)
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body,
            signal: controller.signal
          })
          if (!res.ok) {
            return { url: rawUrl, provider, ok: false, error: `HTTP ${res.status}` }
          }
          return { url: rawUrl, provider, ok: true }
        } finally {
          clearTimeout(timer)
        }
      } catch (err) {
        return { url: rawUrl, provider, ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
  )
}
