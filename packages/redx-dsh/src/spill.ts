import path from 'node:path'
import { createRequire } from 'node:module'
import type { RuntimeContext, RuntimeConfig } from './types.js'
import { load, mount } from './loader.js'

export const name = 'redx-spill'
export const inject = ['tools']

const require = createRequire(import.meta.url)
let loadedNative: { compactToolTexts(texts: string[]): (string | null)[] } | undefined
const native = () => loadedNative ??= require('../../redx-engine/src/native/redx_native.node') as { compactToolTexts(texts: string[]): (string | null)[] }
function compactToolTexts(texts: string[]): string[] {
  return native().compactToolTexts(texts).map((value, index) => value ?? texts[index])
}

/** Fold only adjacent byte-identical lines; keep the line and its exact count. */
export function compactToolText(text: string): string {
  return compactToolTexts([text])[0]
}

/** Detect binary/NUL-heavy tool outputs (e.g. raw memory/file dumps) before they bloat JSON escaping and model context. */
export function detectBinaryToolText(text: string): { isBinary: boolean; nulCount: number; controlCount: number } {
  let nulCount = 0, controlCount = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0) nulCount++
    else if (code < 32 && code !== 9 && code !== 10 && code !== 13) controlCount++
  }
  const isBinary = nulCount >= 8 || (text.length >= 256 && (nulCount + controlCount) / text.length >= 0.15)
  return { isBinary, nulCount, controlCount }
}

/** Printable preview of binary/NUL-polluted text with control bytes stripped. */
export function printablePreview(text: string, maxChars = 4096): string {
  const cleaned = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').replace(/ {2,}/g, ' ').trim()
  if (!cleaned) return '(无可打印文本)'
  if (cleaned.length <= maxChars) return cleaned
  const half = Math.floor(maxChars / 2)
  return `${cleaned.slice(0, half)}\n…[省略 ${cleaned.length - maxChars} 字符]…\n${cleaned.slice(-half)}`
}

export async function apply(ctx: RuntimeContext, config: RuntimeConfig): Promise<void> {
  if (!config.sessionRoot) throw new Error('redx-spill requires sessionRoot')
  await mount(ctx, 'vendor/deepseek-harness/packages/spill/spill-local/lib/index.js', {
    root: path.join(config.sessionRoot, 'spill'),
  })
  const { formatSpillNotice } = await load('vendor/deepseek-harness/packages/spill/spill-policy/lib/types/notice.js')
  // Run inside native retention: archive before folding or binary sanitization; PTC values stay untouched.
  const compact = async (exec: any, content: any[], toolName: string, callId: string, label: string) => {
    if (!exec.agent || ['read', 'evidence_query', 'project_evidence_read', 'evidence_read', 'legion_evidence_read', 'read_execution'].includes(toolName) || content.some(b => b.type !== 'text')) return content
    const source = content.map(b => b.text).join('')
    const binary = detectBinaryToolText(source)
    if (binary.isBinary) {
      const spillStore = ctx.get('spillStore') as any
      let notice = ''
      try {
        const ref = await spillStore.saveText({ owner: { sessionId: exec.agent.session.header.id }, source: { kind: 'tool', toolName, callId, label }, suggestedName: toolName + '.bin.txt', content: source })
        notice = `\n完整原始输出已落盘：${ref.locator}（含 NUL/二进制字节，勿用 read/grep 直接打开，请用 bash 的 tr '\\0' '\\n' / strings / xxd 按需查看）`
      } catch (error) {
        ctx.logger?.warn('Binary spill save failed: ' + String(error))
      }
      return [{ type: 'text', text: `[检测到二进制/控制字符输出：${source.length} 字符，含 ${binary.nulCount} 个 NUL 字节，已清洗防膨胀]\n可打印预览：\n${printablePreview(source)}${notice}` }]
    }
    const texts = compactToolTexts(content.map(b => b.text))
    if (texts.every((text, i) => text === content[i].text)) return content
    const foldedText = texts.join('')
    if (source.length - foldedText.length <= 256) return content
    const spillStore = ctx.get('spillStore') as any
    let ref
    try { ref = await spillStore.saveText({ owner: { sessionId: exec.agent.session.header.id }, source: { kind: 'tool', toolName, callId, label }, suggestedName: toolName + '.txt', content: source }) }
    catch (error) { ctx.logger?.warn('Tool deduplication: '+String(error)+'; keeping full output'); return content }
    const notice = formatSpillNotice({ kind: 'unknown' }, ref, 0)
    const compacted = [{ type: 'text', text: foldedText + '\n\n相邻相同行已按次数折叠，完整原文：\n' + notice }]
    return compacted[0].text.length < source.length ? compacted : content
  }
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || exec.parent !== undefined) return decision
    return { ...decision, content: await compact(exec, decision.content ?? result.content, exec.name, exec.callId, 'result') }
  })
  ctx.on('tools/ptc-dispatch-log', async (dispatch, next) => compact(dispatch.exec, await next(), dispatch.name, dispatch.subCallId, 'dispatch'))
  await mount(ctx, 'vendor/deepseek-harness/packages/spill/spill-policy/lib/index.js', {
    maxInlineTokens: 4000,
  })
}
