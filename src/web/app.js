const el = id => document.getElementById(id)
const taskId = location.pathname.split('/')[2]
const taskPath = '/api/tasks/' + encodeURIComponent(taskId || '')
const retries = new Map()
let operation = null
const activity = new Map()
let expanded = false
let newest = 0
let updates = Promise.resolve()
let before
let revision = 0
let source

function announce(message) { el('notice').textContent = message }
function show(id,value) { el(id).hidden = !value }
function element(tag,content,css) {
  const item = document.createElement(tag)
  item.textContent = content
  if (css) item.className = css
  return item
}

async function api(path, body, keyed = false) {
  const options = {headers:{Accept:'application/json'}, credentials:'same-origin', cache:'no-store'}
  if (body !== undefined) {
    options.method = 'POST'
    options.body = JSON.stringify(body)
    options.headers['Content-Type'] = 'application/json'
    options.headers['X-Requested-With'] = 'cloud-agent-harness'
    if (keyed) {
      const old = retries.get(path)
      const key = old?.body === options.body ? old.key : crypto.randomUUID()
      retries.set(path,{body:options.body,key})
      options.headers['Idempotency-Key'] = key
    }
  }
  const response = await fetch(path,options)
  let data
  try { data = await response.json() } catch { throw new Error('Unable to read the server response. Try again.') }
  if (!response.ok) {
    const error = new Error(data.error || 'Request failed.')
    error.status = response.status
    throw error
  }
  if (keyed) retries.delete(path)
  return data
}

function guard(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const button = form.querySelector('button[type="submit"]')
    if (button.disabled) return
    button.disabled = true
    announce('')
    try { await action() } catch(error) { await report(error) }
    finally { button.disabled = false }
  })
}

async function report(error) {
  if (error.status === 409 && taskId) {
    try {
      render(await api(taskPath))
      announce(error.message + '. Showing current task state.')
    } catch { announce('The task changed. Reload to get its current state.') }
  } else announce(error.message)
}

async function home() {
  show('home',true)
  const createButton = el('create').querySelector('button')
  createButton.disabled = true
  const [repos,models,tasks] = await Promise.all([api('/api/repositories'),api('/api/models'),api('/api/tasks')])
  for (const repo of repos.repositories) el('repository').add(new Option(repo.slug,repo.slug))
  for (const model of models.models) {
    const id = model.provider + '/' + model.modelId
    el('model').add(new Option(id,id,model.isDefault,model.isDefault))
  }
  createButton.disabled = !repos.repositories.length || !models.models.length
  if (createButton.disabled) announce('Creating a task requires an available repository and model.')
  for (const task of tasks.tasks.slice().reverse()) {
    const row = element('li','')
    const link = element('a',task.repository,'task-link')
    link.href = '/tasks/' + encodeURIComponent(task.id)
    link.setAttribute('aria-label',task.repository + ', ' + task.phase + ', task ' + task.id)
    const meta = element('div','','row-meta')
    meta.append(element('span',task.phase,'phase'),element('span',task.model),element('span',task.id.slice(0,8),'mono'))
    row.append(link,meta)
    el('task-list').append(row)
  }
  show('empty',!tasks.tasks.length)
  guard(el('create'),async () => {
    const result = await api('/api/tasks',{repository:el('repository').value,model:el('model').value,instruction:el('prompt').value},true)
    location.assign('/tasks/'+encodeURIComponent(result.task.id))
  })
}

function renderEntries(entries) {
  for (const entry of entries) activity.set(entry.id,entry)
  const rows = [...activity.values()].sort((a,b)=>a.id-b.id).map(item=>{
    const row = element('li','')
    row.append(element('span',item.kind,'kind'),element('pre',item.text))
    return row
  })
  el('entries').replaceChildren(...rows)
  show('older',before !== undefined && before !== null)
  show('no-activity',!rows.length)
}

function updateActivity(data,fresh) {
  if (fresh || !expanded || !data.before) {
    if (fresh || expanded) {
      revision++
      expanded = false
      updates = Promise.resolve()
    }
    activity.clear()
    newest = data.entries.at(-1)?.id ?? 0
    before = data.before
    renderEntries(data.entries)
    return
  }
  const start = revision
  updates = updates.then(async () => {
    if (start !== revision) return
    const entries = [...data.entries]
    let cursor = data.before
    // Polling may skip an entire window while a reader has earlier pages open.
    while (cursor > newest) {
      const page = await api(taskPath+'?before='+encodeURIComponent(cursor))
      if (start !== revision) return
      entries.push(...page.entries)
      if (page.before >= cursor) throw new Error('Unable to load the next activity page.')
      cursor = page.before
    }
    newest = Math.max(newest,data.entries.at(-1)?.id ?? 0)
    renderEntries(entries)
  }).catch(report)
}

function render(data,fresh = false) {
  const {task,usage} = data
  updateActivity(data,fresh)
  document.title = task.repository + ' · Cloud Agent'
  el('repo-name').textContent = task.repository
  el('task-id').textContent = task.id
  el('phase').textContent = task.phase
  el('model-name').textContent = task.model
  const reason = task.reason || (task.phase === 'waiting' ? 'Waiting for pull request feedback.' : '')
  el('reason').textContent = reason
  show('reason',Boolean(reason))
  const facts = el('facts')
  facts.replaceChildren()
  function fact(label,value) {
    if (value !== undefined && value !== null) facts.append(element('dt',label),element('dd',String(value)))
  }
  fact('Branch',task.branch)
  fact('Base revision',task.baseSha)
  fact('Checkpoint',task.checkpoint ? task.checkpoint.kind + ' · ' + task.checkpoint.digest : 'No saved checkpoint')
  fact('Pending operation',task.operationId)
  for (const use of usage) {
    fact('Tokens · ' + use.model,use.totalTokens)
    fact('Cost · ' + use.model, use.costUsd === null ? 'Price unavailable' : new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:6}).format(use.costUsd))
  }
  show('verification',Boolean(task.verification))
  if (task.verification) {
    const proof = task.verification
    el('check-status').textContent = (proof.exitCode === 0 ? 'Passed' : 'Failed') + ' · exit ' + proof.exitCode
    el('check-command').textContent = proof.command
    el('check-output').textContent = proof.output
    fact('Verified commit',proof.commit)
  }
  show('pr',Boolean(task.prUrl))
  if (task.prUrl) el('pr').href = task.prUrl
  else el('pr').removeAttribute('href')
  const canResume = ['attention','cancelled'].includes(task.phase)
  const canCancel = !['completed','cancelled','cancelling'].includes(task.phase)
  const canSteer = ['queued','preparing','running','publishing','waiting'].includes(task.phase) ||
    (task.phase === 'attention' && !task.operationId && task.verification && task.verification.exitCode !== 0)
  if (operation !== task.operationId) el('disposition').value = ''
  operation = task.operationId
  show('steer-panel',canSteer)
  show('controls',canResume || canCancel)
  show('resume',canResume)
  show('cancel',canCancel)
  show('resolve',canResume && Boolean(operation))
  el('disposition').required = canResume && Boolean(operation)
}

async function detail() {
  show('detail',true)
  render(await api(taskPath),true)
  source = new EventSource(taskPath+'/events')
  let first = true
  source.onopen = () => { first = true; el('connection').textContent = 'Live updates' }
  source.onerror = () => { el('connection').textContent = 'Reconnecting…' }
  source.addEventListener('snapshot',event=>{
    render(JSON.parse(event.data),first)
    first = false
  })
  window.addEventListener('pagehide',()=>source.close())
  window.addEventListener('pageshow',event=>{ if (event.persisted) location.reload() })
  el('older').addEventListener('click',async () => {
    const button = el('older')
    button.disabled = true
    const start = revision
    expanded = true
    try {
      const page = await api(taskPath+'?before='+encodeURIComponent(before))
      if (start !== revision) return
      before = page.before
      renderEntries(page.entries)
    } catch(error) { await report(error) }
    finally { button.disabled = false }
  })
  guard(el('steer'),async () => {
    const draft = el('message')
    const instruction = draft.value
    await api(taskPath+'/messages',{instruction},true)
    if (draft.value === instruction) draft.value = ''
    announce('Instruction queued.')
    render(await api(taskPath))
  })
  guard(el('resume'),async () => {
    const data = operation ? {operationId:operation,disposition:el('disposition').value} : {}
    await api(taskPath+'/resume',data)
    render(await api(taskPath))
    announce('Resume requested.')
  })
  el('cancel').addEventListener('click', async () => {
    const button = el('cancel')
    button.disabled = true
    try {
      await api(taskPath+'/cancel',{})
      render(await api(taskPath))
      announce('Cancellation requested.')
    } catch(error) { await report(error) }
    finally { button.disabled = false }
  })
}

;(taskId ? detail() : home()).catch(report)
