import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { Input, matchesKey, ProcessTerminal, SelectList, Text, truncateToWidth, TuiAltScreen } from '@earendil-works/pi-tui'
import type { Component, SelectItem, Terminal } from '@earendil-works/pi-tui'
import type { FactoryItem } from './http/tasks.ts'

type TaskView = {
  id: string; repository: string; phase: string; reason: string | null; operationId: string | null
  verification: { exitCode: number; commit: string } | null; prUrl: string | null
}
type Snapshot = { task: TaskView; entries: {kind: string; text: string}[]; before?: number }
const collection = '/api/factory/items'
const plain = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
const theme = {selectedPrefix: (s: string) => s, selectedText: (s: string) => s,
  description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s}
const option = (value: string, label: string): SelectItem => ({value, label: plain(label)})

export function serviceOrigin(address: string) {
  const url = new URL(address)
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Use an HTTPS service origin, or HTTP on localhost.')
  return url.origin
}

class PasswordInput extends Input {
  override render(width: number) { return [truncateToWidth('Password › ' + (this.getValue() ? '••••' : ''), width)] }
}

export async function runFactoryTerminal(terminal: Terminal, address: string, username?: string, password?: string) {
  const origin = serviceOrigin(address)
  const ui = new TuiAltScreen(terminal)
  const stop = new AbortController()
  const quit = () => stop.abort()
  const retries = new Map<string, {body: string; key: string}>()
  let auth = ''
  let cursor = ''
  let notice = ''
  const onKey = ui.addInputListener(data => {
    if (matchesKey(data,'ctrl+c')) { quit(); return {consume:true} }
    return undefined
  })

  function screen(title: string, content: string, component: Component) {
    ui.clear()
    ui.addChild(new Text('Cloud Agent Factory  /  ' + title, 0, 0))
    if (content) ui.addChild(new Text(content, 0, 1))
    if (notice) ui.addChild(new Text(plain(notice), 0, 0))
    ui.addChild(component)
    ui.setFocus(component)
    ui.requestRender()
  }

  async function waitForInput<T>(promise: Promise<T>) {
    stop.signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const listener = addAbortListener(stop.signal, () => aborted.reject(stop.signal.reason))
    try { return await Promise.race([promise, aborted.promise]) }
    finally { listener[Symbol.dispose](); ui.setFocus(null) }
  }

  async function menu(title: string, content: string, choices: SelectItem[], live = false): Promise<string> {
    const selected = Promise.withResolvers<string>()
    const list = new SelectList(choices, 8, theme, {maxPrimaryColumnWidth: 90})
    list.setSelectedIndex(Math.max(0, choices.findIndex(c => c.value === cursor)))
    list.onSelect = item => selected.resolve(item.value)
    list.onCancel = () => selected.resolve('back')
    screen(title, content, list)
    const timer = live ? setTimeout(() => selected.resolve('refresh'), 5000) : undefined
    try { return await waitForInput(selected.promise) }
    finally { clearTimeout(timer); cursor = list.getSelectedItem()?.value ?? '' }
  }

  async function ask(title: string, hint: string, secret = false): Promise<string | null> {
    const answer = Promise.withResolvers<string | null>()
    const input = secret ? new PasswordInput() : new Input({prompt: '› '})
    input.onSubmit = value => { if (value.trim()) answer.resolve(value) }
    input.onEscape = () => answer.resolve(null)
    screen(title, hint + '  ·  Esc to go back', input)
    return waitForInput(answer.promise)
  }

  async function api<T>(path: string, body?: object, keyed = false): Promise<T> {
    const headers: Record<string,string> = {Authorization: auth, Accept:'application/json'}
    const json = JSON.stringify(body)
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      headers['X-Requested-With'] = 'cloud-agent-harness'
      if (keyed) {
        const previous = retries.get(path)
        const key = previous?.body === json ? previous.key : randomUUID()
        retries.set(path,{body: json, key})
        headers['Idempotency-Key'] = key
      }
    }
    const response = await fetch(origin + path, {method: body === undefined ? 'GET' : 'POST',
      headers, body: json, redirect: 'error', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)])})
    if (response.status === 401) {
      auth = ''
      throw new Error('Sign in again with your harness username and password.')
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({})) as {error?:string}
      throw new Error(error.error || 'HTTP ' + response.status)
    }
    const result = await response.json() as T
    if (keyed) retries.delete(path)
    return result
  }

  async function newItem() {
    const {repositories} = await api<{repositories: {slug: string}[]}>('/api/repositories')
    const repository = await menu('New work item', 'Choose a repository', [
      ...repositories.map(r => option('repo:' + r.slug, r.slug)), option('back','Back')])
    if (repository === 'back') return
    const title = await ask('New work item', 'Title (up to 160 characters)')
    if (!title) return
    const instruction = await ask('New work item', 'Instruction shared with repository members')
    if (!instruction) return
    await api(collection, {repository:repository.slice(5), title, instruction}, true)
    notice = 'Added to backlog.'
  }

  async function transcript(path: string, page: Snapshot) {
    while (!stop.signal.aborted) {
      const content = page.entries.map(entry =>
        plain(entry.kind) + '\n' + entry.text.split('\n').map(plain).join('\n')).join('\n\n')
      const controls = 'PgUp/PgDn scroll   Esc back' + (page.before ? '   E earlier activity' : '')
      const choice = Promise.withResolvers<'back' | 'earlier'>()
      screen('Transcript', '', new Text((content || 'No activity yet.') + '\n\n' + controls, 0, 0))
      const remove = ui.addInputListener(data => {
        if (matchesKey(data,'escape')) choice.resolve('back')
        else if (page.before && data.toLowerCase() === 'e') choice.resolve('earlier')
        else return
        return {consume:true}
      })
      try { if (await waitForInput(choice.promise) === 'back') return }
      finally { remove() }
      page = await api<Snapshot>(path + '?before=' + page.before)
    }
  }

  async function taskView(id: string) {
    const path = '/api/tasks/' + encodeURIComponent(id)
    while (!stop.signal.aborted) {
      const snapshot = await api<Snapshot>(path)
      const {task, entries} = snapshot
      const lines = [plain(task.repository) + ' · ' + plain(task.phase)]
      if (task.reason) lines.push(plain(task.reason))
      if (task.verification) lines.push('Verification ' + (task.verification.exitCode === 0 ? 'passed' : 'failed') + ' · ' + plain(task.verification.commit))
      if (task.prUrl) lines.push(plain(task.prUrl))
      for (const entry of entries.slice(-3)) lines.push(plain(entry.kind) + ' · ' + plain(entry.text).slice(0,160))
      const choices = []
      if (['queued','preparing','running','publishing','waiting'].includes(task.phase) ||
          (task.phase === 'attention' && !task.operationId && task.verification && task.verification.exitCode !== 0))
        choices.push(option('message','Send follow-up'))
      if (['attention','cancelled'].includes(task.phase)) choices.push(option('resume','Resume task'))
      if (!['cancelled','cancelling','completed'].includes(task.phase)) choices.push(option('cancel','Cancel task'))
      const action = await menu('Task',lines.join('\n'),[...choices,option('activity','Read transcript'),option('back','Back')],true)
      if (action === 'back') return
      if (action === 'activity') await transcript(path,snapshot)
      if (action === 'message') {
        const instruction = await ask('Follow-up','Message for this conversation')
        if (instruction) { await api(path + '/messages',{instruction},true); notice = 'Instruction queued.' }
      } else if (action === 'cancel') {
        if (await menu('Cancel task','Request cancellation of this run?', [option('back','Keep running'),option('confirm','Cancel task')]) === 'confirm')
          await api(path + '/cancel',{})
      } else if (action === 'resume') {
        const disposition = task.operationId ? await ask('Resume task','Describe what happened to the pending operation') : null
        if (!task.operationId || disposition) await api(path + '/resume',task.operationId ? {operationId:task.operationId,disposition} : {})
      }
    }
  }

  async function board() {
    const {items} = await api<{items: FactoryItem[]}>(collection)
    const action = await menu('Board','↑ ↓ choose   Enter open   Esc quit',[
      option('new','+ New work item'), option('mine','My tasks'),
      ...items.map(i => option(i.id, i.stage + ' · ' + i.title + ' · ' + i.repository)),
      option('back','Quit'),
    ],true)
    if (action === 'back') { quit(); return }
    if (action === 'refresh') return
    notice = ''
    if (action === 'new') { await newItem(); return }
    if (action === 'mine') {
      const {tasks} = await api<{tasks: TaskView[]}>('/api/tasks')
      const id = await menu('My tasks','Select a task',[
        ...tasks.reverse().map(t => option(t.id,t.repository + ' · ' + t.phase + ' · ' + t.id.slice(0,8))), option('back','Back')])
      if (id !== 'back') await taskView(id)
      return
    }
    const item = items.find(i => i.id === action)!
    const lines = [plain(item.title), plain(item.repository) + ' · ' + item.stage, plain(item.instruction),
      'Submitted by ' + plain(item.createdBy)]
    if (item.assignee) lines.push('Claimed by ' + plain(item.assignee) + ' · ' + plain(item.phase ?? ''))
    if (item.verificationExitCode !== null) lines.push('Verification ' + (item.verificationExitCode === 0 ? 'passed' : 'failed'))
    if (item.prUrl) lines.push(plain(item.prUrl))
    const choices = [option('back','Back')]
    if (!item.phase) choices.unshift(option('claim','Claim and run'))
    if (item.taskId) choices.unshift(option('task','Open task'))
    const next = await menu('Work item',lines.join('\n'),choices)
    if (next === 'task' && item.taskId) await taskView(item.taskId)
    if (next === 'claim') {
      const {item: claimed} = await api<{item:FactoryItem}>(collection + '/' + item.id + '/dispatch',{})
      if (claimed.taskId) await taskView(claimed.taskId)
      else notice = 'Already claimed by ' + plain(claimed.assignee ?? 'another developer') + '.'
    }
  }

  process.once('SIGTERM', quit)
  process.once('SIGINT', quit)
  try {
    ui.start()
    while (!stop.signal.aborted) {
      if (!auth) {
        const user = username || await ask('Sign in', 'Username for ' + origin)
        if (!user) return
        const pass = password || await ask('Sign in', 'Password for ' + plain(user), true)
        if (!pass) return
        auth = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64')
        username = password = undefined
        notice = ''
      }
      try { await board() }
      catch (error) {
        if (stop.signal.aborted) break
        notice = error instanceof Error ? error.message : 'Service unavailable'
        if (!auth) continue
        if (await menu('Request failed', '', [option('retry','Return to board'),option('back','Quit')]) === 'back') break
      }
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error
  } finally {
    quit()
    process.off('SIGINT',quit)
    process.off('SIGTERM',quit)
    onKey()
    ui.stop()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('Run npm run tui from an interactive terminal.')
    process.exitCode = 1
  } else {
    runFactoryTerminal(new ProcessTerminal(), process.env.HARNESS_URL || 'https://localhost',
      process.env.HARNESS_USER, process.env.HARNESS_PASSWORD).catch(error => {
      console.error(error.message)
      process.exitCode = 1
    })
  }
}
