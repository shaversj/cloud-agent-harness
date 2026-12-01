import {
  AssistantRuntimeProvider, ComposerPrimitive, MessageNotSentError, MessagePrimitive,
  ThreadPrimitive, useExternalStoreRuntime,
} from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'

import type { TranscriptEntry } from '../tasks/transcript.ts'

type ToolStep = {
  type: 'tool-call'
  toolCallId: string
  toolName: string
  artifact?: string
  result?: string
  isError?: boolean
}

function conversationMessages(entries: TranscriptEntry[]): ThreadMessageLike[] {
  const messages: ThreadMessageLike[] = []
  let steps: ToolStep[] = []
  const calls = new Map<string, ToolStep>()
  const finish = (reply?: TranscriptEntry) => {
    if (!steps.length && !reply) return
    messages.push({
      id: steps[0]?.toolCallId ?? String(reply!.id),
      role: 'assistant',
      content: reply ? [...steps, { type: 'text', text: reply.text }] : steps,
    })
    steps = []
    calls.clear()
  }

  for (const entry of entries) {
    if (entry.toolCalls?.length) {
      for (const [index, call] of entry.toolCalls.entries()) {
        const step: ToolStep = { type: 'tool-call', toolCallId: entry.id + '-' + index, toolName: call.name }
        if (!index) step.artifact = entry.text
        steps.push(step)
        calls.set(call.id, step)
      }
    } else if (entry.toolResult || entry.kind === 'pi.tool-result' || entry.kind.startsWith('tool')) {
      const result = entry.toolResult
      let step = result && calls.get(result.id)
      // A page can start with a result whose original call is on an earlier page.
      if (!step) {
        step = { type: 'tool-call', toolCallId: 'result-' + entry.id, toolName: result?.name ?? 'Tool output' }
        steps.push(step)
      }
      step.result = entry.text
      step.isError = result?.failed
      if (result) calls.delete(result.id)
    } else if (entry.kind === 'pi.assistant' || entry.kind === 'assistant') {
      if (entry.text) finish(entry)
    } else {
      finish()
      const user = entry.kind === 'pi.user' || entry.kind === 'user'
      messages.push({ id: String(entry.id), role: user ? 'user' : 'system', content: entry.text || entry.kind })
    }
  }
  finish()
  return messages
}

function AgentMessage() {
  return <MessagePrimitive.Root className="turn agent-turn">
    <div className="speaker">Agent</div>
    <MessagePrimitive.GroupedParts groupBy={part => part.type === 'tool-call' ? ['group-tools'] : null}>
      {({ part, children }) => {
        if (part.type === 'group-tools') return <details className="tool-group">
          <summary>Tool activity <span>{part.indices.length}</span></summary>{children}
        </details>
        if (part.type === 'tool-call') return <details className="tool-step">
          <summary><code>{part.toolName}</code>{part.isError && <span className="tool-failed">Failed</span>}</summary>
          {typeof part.artifact === 'string' && <pre>{part.artifact}</pre>}
          <pre>{typeof part.result === 'string' ? part.result : 'No result recorded yet.'}</pre>
        </details>
        if (part.type === 'text') return <MarkdownTextPrimitive className="reply" smooth={false} skipHtml
          disallowedElements={['img']} components={{ a: ({ href, children }) => <a href={href} rel="noreferrer">{children}</a> }} />
        return null
      }}
    </MessagePrimitive.GroupedParts>
  </MessagePrimitive.Root>
}

function UserMessage() {
  return <MessagePrimitive.Root className="turn user-turn">
    <div className="speaker">Instruction</div>
    <MessagePrimitive.Parts components={{ Text: ({ text }) => <div className="instruction-text">{text}</div> }} />
  </MessagePrimitive.Root>
}

function SystemMessage() {
  return <MessagePrimitive.Root className="session-event"><details>
    <summary>Session record</summary>
    <MessagePrimitive.Parts components={{ Text: ({ text }) => <pre>{text}</pre> }} />
  </details></MessagePrimitive.Root>
}

const convertMessage = (message: ThreadMessageLike) => message
const messageViews = { AssistantMessage: AgentMessage, UserMessage, SystemMessage }
type Props = {
  entries: TranscriptEntry[]
  canSend: boolean
  send: (instruction: string) => Promise<void>
}

function Conversation({ entries, canSend, send }: Props) {
  const messages = useMemo(() => conversationMessages(entries), [entries])
  const [sending, setSending] = useState(false)
  const runtime = useExternalStoreRuntime({
    messages, convertMessage,
    isSendDisabled: !canSend || sending,
    onNew: async message => {
      const text = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      setSending(true)
      try {
        await send(text)
      } catch (error) {
        throw new MessageNotSentError(error instanceof Error ? error.message : 'Unable to queue instruction')
      } finally {
        setSending(false)
      }
    },
  })

  return <AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Root>
    <div id="entries"><ThreadPrimitive.Messages components={messageViews} /></div>
    {!messages.length && <p className="muted">Messages will appear when the agent starts.</p>}
    {canSend && <ComposerPrimitive.Root className="thread-composer">
      <label htmlFor="message">Follow-up instruction</label>
      <ComposerPrimitive.Input id="message" rows={2} maxLength={32768} submitMode="ctrlEnter"
        placeholder="Ask for a change or give the agent more context…" />
      <ComposerPrimitive.Send>Send instruction</ComposerPrimitive.Send>
    </ComposerPrimitive.Root>}
  </ThreadPrimitive.Root></AssistantRuntimeProvider>
}

export function mountConversation(container: HTMLElement) {
  const root = createRoot(container)
  return (props: Props) => root.render(<Conversation {...props} />)
}
