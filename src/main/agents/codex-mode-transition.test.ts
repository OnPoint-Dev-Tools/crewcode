import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeStartOpts } from './bridge-types'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('./agent-spawn', () => ({ spawnAgentProcess: spawn }))
import { createCodexBridge } from './codex-bridge'

afterEach(() => vi.clearAllMocks())

describe('Codex native policy across mode changes', () => {
  it.each([
    { initial: 'plan', mode: 'build', resume: false },
    { initial: 'plan', mode: 'full', resume: false },
    { initial: 'full', mode: 'full', resume: true },
  ] as const)('reasserts $mode policy after $initial startup (resume: $resume)', async ({ initial, mode, resume }) => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
      pid: 42, kill: vi.fn(),
    })
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    proc.stdin.on('data', chunk => {
      const message = JSON.parse(String(chunk))
      if (message.id === undefined) return
      calls.push(message)
      const result = message.method === 'thread/start' || message.method === 'thread/resume'
        ? { thread: { id: 'thread' } } : {}
      queueMicrotask(() => proc.stdout.write(JSON.stringify({ id: message.id, result }) + '\n'))
    })
    spawn.mockResolvedValue({ proc, dir: '/host/repo', remote: true })
    const opts: BridgeStartOpts = {
      bridgeId: 'mode', provider: 'codex', cwd: 'ssh://host/repo', mode: initial,
      ...(resume ? { resumeSessionId: 'thread' } : {}),
    }
    const bridge = await createCodexBridge('codex', opts, () => {})
    const send = async () => {
      expect(await bridge.prompt('continue')).toEqual({ ok: true })
      return calls.filter(call => call.method === 'turn/start').at(-1)!.params
    }

    expect(calls.find(call => call.method === (resume ? 'thread/resume' : 'thread/start'))!.params).toMatchObject({
      sandbox: initial === 'plan' ? 'read-only' : 'workspace-write',
      approvalPolicy: initial === 'plan' ? 'untrusted' : 'on-request',
    })
    await send()
    opts.mode = mode
    expect(await send()).toMatchObject({
      threadId: 'thread', approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/host/repo'], networkAccess: false },
    })
    opts.mode = 'ask'
    expect(await send()).toMatchObject({ approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' } })
    opts.mode = 'full'
    opts.toolPolicy = 'read-only'
    expect(await send()).toMatchObject({ approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' } })
    expect(calls.filter(call => call.method === 'thread/start')).toHaveLength(resume ? 0 : 1)
    proc.emit('close', 0)
  })
})
