// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatApp, type ChatAppProps } from '@/components/ChatApp'
import { clearModelCaches } from '@/lib/models'
import { DEFAULT_SYSTEM_PROMPT } from '@/lib/prompts'
import { getScheduleStore } from '@/lib/schedule-store'
import { getStore } from '@/lib/store'
import { appFetch } from '../helpers/app-fetch'
import { signIn, type TestSession } from '../helpers/auth'
import { warmUpDatabase } from '../helpers/database'
import { chunk, createFakeOllama, HttpError, type FakeOllama } from '../helpers/fake-ollama'
import { makeTempDataDir } from '../helpers/temp-data'

/** A user message as the model sees it: stamped with when it was sent. */
const stamped = (text: string, zone = 'UTC') =>
  expect.stringMatching(new RegExp(`^\\[Sent \\w+ \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d[+-]\\d\\d:\\d\\d \\(${zone}\\)\\]\\n${text}$`))

const holder = vi.hoisted(() => ({ fake: undefined as FakeOllama | undefined, backends: [] as string[] }))
vi.mock('@/lib/ollama', () => ({
  getOllamaClient: (backend = 'cloud') => {
    holder.backends.push(backend)
    return holder.fake!.client
  },
}))
vi.mock('next/navigation', () => import('../helpers/next-navigation'))
vi.mock('next/link', async () => ({ default: (await import('../helpers/next-navigation')).Link }))

let dataDir: string
let cleanup: () => Promise<void>
let session: TestSession

beforeAll(warmUpDatabase)

beforeEach(async () => {
  ;({ dir: dataDir, cleanup } = await makeTempDataDir())
  vi.stubEnv('DATA_DIR', dataDir)
  vi.stubEnv('OLLAMA_API_KEY', 'test-key')
  vi.stubEnv('OLLAMA_HOST', '')
  vi.stubEnv('OLLAMA_MODEL', 'kimi-k2.6')
  vi.stubEnv('OLLAMA_CONTEXT_WINDOW', '128000')
  vi.stubEnv('SYSTEM_PROMPT', '')
  vi.stubEnv('OLLAMA_LOCAL_HOST', '')
  vi.stubEnv('OLLAMA_LOCAL_MODEL', '')
  vi.stubGlobal('fetch', appFetch)
  holder.fake = createFakeOllama()
  holder.backends = []
  clearModelCaches()
  window.localStorage.clear()
  document.cookie = 'secret-interface.sidebar=; path=/; max-age=0'
  window.history.replaceState(null, '', '/')
  session = await signIn()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await cleanup()
})

function renderApp(props: Partial<ChatAppProps> = {}) {
  const user = userEvent.setup()
  render(
    <ChatApp defaultModel="kimi-k2.6" defaultContextWindow={128000} systemPrompt={DEFAULT_SYSTEM_PROMPT} {...props} />,
  )
  return user
}

async function send(user: ReturnType<typeof userEvent.setup>, text: string) {
  const box = screen.getByRole('textbox', { name: 'Message' })
  await user.click(box)
  await user.type(box, `${text}{Enter}`)
}

const sidebar = () => screen.getByRole('complementary', { name: 'Conversation history' })
const idle = () => waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument())

async function seedConversation(title: string, archived = false) {
  const store = getStore(session.user.id)
  const conversation = store.create({ title })
  conversation.messages.push({ role: 'user', content: title }, { role: 'assistant', content: `An answer about *${title}*.` })
  await store.save(conversation)
  if (archived) await store.setArchived(conversation.id, true)
  return conversation
}

describe('ChatApp (UI → API routes → store → Ollama)', () => {
  it('shows the signed-in user and signs out', async () => {
    // jsdom can't load /login, and says so on the console.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = renderApp({ username: 'ada' })
    await idle()
    expect(within(sidebar()).getByTitle('Signed in as ada')).toBeInTheDocument()
    await user.click(within(sidebar()).getByRole('button', { name: 'Sign out' }))
    await waitFor(async () => expect((await appFetch('/api/conversations')).status).toBe(401))
  })

  it('chats with streaming Markdown rendered in the serif prose style and saves the conversation', async () => {
    holder.fake!.push({
      chunks: [
        chunk.content('Here is a **table**:\n\n'),
        chunk.content('| Fruit | Colour |\n| --- | --- |\n'),
        chunk.content('| Apple | Red |\n'),
        chunk.done(30, 12),
      ],
    })
    const user = renderApp()
    expect(await screen.findByRole('heading', { name: 'Nice to meet you, stranger.' })).toBeInTheDocument()

    await send(user, 'Show me a table')
    expect(screen.getByText('Show me a table', { selector: '.user-bubble' })).toBeInTheDocument()

    const cell = await screen.findByRole('cell', { name: 'Apple' })
    const reply = cell.closest('article')!
    expect(reply).toHaveAccessibleName('Assistant message')
    expect(cell.closest('.prose')).not.toBeNull()
    expect(within(reply).getByText('table', { selector: 'strong' })).toBeInTheDocument()
    await idle()

    // Sidebar history and the topbar pick up the new conversation.
    expect(within(sidebar()).getByRole('link', { name: 'Show me a table' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('heading', { level: 1, name: 'Show me a table' })).toBeInTheDocument()

    const [summary] = await getStore(session.user.id).list()
    const saved = (await getStore(session.user.id).get(summary.id))!
    expect(saved.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(holder.fake!.requests[0]).toMatchObject({ model: 'kimi-k2.6', stream: true })
    expect(holder.fake!.requests[0]).not.toHaveProperty('think')
  })

  it('exposes the thinking option and shows the streamed reasoning', async () => {
    holder.fake!.push({
      chunks: [chunk.thinking('Weighing '), chunk.thinking('the options.'), chunk.content('Go with B.'), chunk.done()],
    })
    const user = renderApp()
    const thinking = screen.getByRole('combobox', { name: 'Thinking' })
    expect(within(thinking).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Thinking: auto',
      'Thinking: off',
      'Thinking: on',
      'Thinking: low',
      'Thinking: medium',
      'Thinking: high',
      'Thinking: max',
    ])
    await user.selectOptions(thinking, 'high')
    await send(user, 'A or B?')

    expect(await screen.findByText('Go with B.')).toBeInTheDocument()
    await idle()
    expect(holder.fake!.requests[0].think).toBe('high')

    const toggle = screen.getByRole('button', { name: /Thought process/ })
    await user.click(toggle)
    expect(screen.getByText('Weighing the options.')).toBeInTheDocument()
    expect(window.localStorage.getItem('secret-interface.think')).toBe('high')
  })

  it('streams tool calls (web search, web fetch) with their results', async () => {
    holder.fake!.push(
      { chunks: [chunk.toolCall('web_search', { query: 'ollama news' }), chunk.done()] },
      { chunks: [chunk.toolCall('web_fetch', { url: 'https://ollama.com/blog' }), chunk.done()] },
      { chunks: [chunk.content('Latest news summarised.'), chunk.done()] },
    )
    const user = renderApp()
    await send(user, "What's new with Ollama today?")

    expect(await screen.findByText('Latest news summarised.')).toBeInTheDocument()
    await idle()
    const reply = screen.getByRole('article', { name: 'Assistant message' })
    const cards = within(reply).getAllByRole('button', { expanded: false })
    expect(cards.map((c) => c.textContent)).toEqual([
      'Searched the web for “ollama news”',
      'Read ollama.com',
    ])
    await user.click(within(reply).getByRole('button', { name: /Searched the web/ }))
    expect(within(reply).getByText(/About ollama news: Ollama runs models/)).toBeInTheDocument()
    expect(holder.fake!.client.webSearch).toHaveBeenCalledWith({ query: 'ollama news', max_results: 5 })
    expect(holder.fake!.client.webFetch).toHaveBeenCalledWith({ url: 'https://ollama.com/blog' })
  })

  it('shows the context estimate growing as the conversation does', async () => {
    holder.fake!.push({ chunks: [chunk.content('x'.repeat(4000)), chunk.done()] })
    const user = renderApp()
    const meter = screen.getByRole('meter', { name: 'Context window usage (estimate)' })
    await waitFor(() => expect(meter).toHaveAttribute('aria-valuemax', '131072'))
    const before = Number(meter.getAttribute('aria-valuenow'))
    expect(before).toBeGreaterThan(100)

    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'y'.repeat(40))
    expect(Number(meter.getAttribute('aria-valuenow'))).toBe(before + 4 + 10)

    await user.keyboard('{Enter}')
    await screen.findByText('x'.repeat(4000))
    await idle()
    expect(Number(meter.getAttribute('aria-valuenow'))).toBeGreaterThan(before + 1000)
  })

  it('starts new conversations and reopens old ones from history', async () => {
    await seedConversation('Earlier chat')
    holder.fake!.push({ chunks: [chunk.content('Fresh reply.'), chunk.done()] })
    const user = renderApp()

    await user.click(await within(sidebar()).findByRole('link', { name: 'Earlier chat' }))
    expect(await screen.findByText('about', { exact: false, selector: '.prose p' })).toHaveTextContent(
      'An answer about Earlier chat.',
    )

    await user.click(screen.getByRole('link', { name: /New conversation/ }))
    expect(screen.getByRole('heading', { name: 'Nice to meet you, stranger.' })).toBeInTheDocument()
    expect(screen.queryByText('An answer about', { exact: false })).not.toBeInTheDocument()

    await send(user, 'Brand new topic')
    await screen.findByText('Fresh reply.')
    await idle()
    const titles = within(sidebar())
      .getAllByRole('link')
      .map((b) => b.textContent)
    expect(titles).toContain('Brand new topic')
    expect(titles).toContain('Earlier chat')
    expect(await getStore(session.user.id).list()).toHaveLength(2)
    // The new conversation did not include the old one's messages.
    expect(holder.fake!.requests[0].messages!.map((m) => m.content)).toEqual([DEFAULT_SYSTEM_PROMPT, stamped('Brand new topic', 'Europe/London')])
  })

  it('gives each conversation its own URL', async () => {
    await seedConversation('Earlier chat')
    holder.fake!.push({ chunks: [chunk.content('Fresh reply.'), chunk.done()] })
    const user = renderApp()
    const entries = window.history.length

    await send(user, 'Brand new topic')
    await screen.findByText('Fresh reply.')
    await idle()
    const created = (await getStore(session.user.id).list()).find((c) => c.title === 'Brand new topic')!
    // The new conversation takes over the URL of the blank one rather than adding a history entry.
    expect(window.location.pathname).toBe(`/c/${created.id}`)
    expect(window.history.length).toBe(entries)

    const earlier = within(sidebar()).getByRole('link', { name: 'Earlier chat' })
    await user.click(earlier)
    expect(window.location.pathname).toBe(earlier.getAttribute('href'))
    expect(await screen.findByText('Earlier chat', { selector: '.user-bubble' })).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: /New conversation/ }))
    expect(window.location.pathname).toBe('/')
    expect(screen.getByRole('heading', { name: 'Nice to meet you, stranger.' })).toBeInTheDocument()
  })

  it('edits a user message and regenerates the reply after it', async () => {
    await seedConversation('Original question')
    holder.fake!.push({ chunks: [chunk.content('Revised answer.'), chunk.done()] })
    const user = renderApp()

    await user.click(await within(sidebar()).findByRole('link', { name: 'Original question' }))
    await screen.findByText('Original question', { selector: '.user-bubble' })

    await user.click(screen.getByRole('button', { name: 'Edit message' }))
    const box = screen.getByRole('textbox', { name: 'Edit message' })
    expect(box).toHaveValue('Original question')
    await user.clear(box)
    await user.type(box, 'Revised question{Enter}')

    expect(await screen.findByText('Revised answer.')).toBeInTheDocument()
    await idle()

    expect(screen.getByText('Revised question', { selector: '.user-bubble' })).toBeInTheDocument()
    expect(screen.queryByText('Original question', { selector: '.user-bubble' })).not.toBeInTheDocument()
    expect(screen.getByRole('article', { name: 'Assistant message' })).toHaveTextContent('Revised answer.')
    expect(screen.getByRole('article', { name: 'Assistant message' })).not.toHaveTextContent('An answer about')

    const [summary] = await getStore(session.user.id).list()
    const saved = await getStore(session.user.id).get(summary.id)
    expect(saved!.messages).toHaveLength(2)
    expect(saved!.messages[0]).toMatchObject({ role: 'user', content: 'Revised question' })
    expect(saved!.messages[1]).toMatchObject({ role: 'assistant', content: 'Revised answer.' })
  })

  it('opens the conversation named in the URL', async () => {
    const conversation = await seedConversation('Bookmarked')
    window.history.replaceState(null, '', `/c/${conversation.id}`)
    renderApp()

    expect(screen.getByText('Loading conversation…')).toBeInTheDocument()
    expect(await screen.findByText('Bookmarked', { selector: '.user-bubble' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Bookmarked' })).toBeInTheDocument()
    expect(await within(sidebar()).findByRole('link', { name: 'Bookmarked' })).toHaveAttribute('aria-current', 'page')
  })

  it('follows the browser back and forward buttons', async () => {
    await seedConversation('First')
    await seedConversation('Second')
    const user = renderApp()

    await user.click(await within(sidebar()).findByRole('link', { name: 'First' }))
    await screen.findByText('First', { selector: '.user-bubble' })
    await user.click(within(sidebar()).getByRole('link', { name: 'Second' }))
    await screen.findByText('Second', { selector: '.user-bubble' })

    window.history.back()
    expect(await screen.findByText('First', { selector: '.user-bubble' })).toBeInTheDocument()
    expect(screen.queryByText('Second', { selector: '.user-bubble' })).not.toBeInTheDocument()

    window.history.back()
    expect(await screen.findByRole('heading', { name: 'Nice to meet you, stranger.' })).toBeInTheDocument()

    window.history.forward()
    expect(await screen.findByText('First', { selector: '.user-bubble' })).toBeInTheDocument()
  })

  describe('private mode', () => {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone

    it('chats without saving anything, sending the history from the browser', async () => {
      holder.fake!.push(
        { chunks: [chunk.content('First secret answer.'), chunk.done()] },
        { chunks: [chunk.content('Second secret answer.'), chunk.done()] },
      )
      const user = renderApp()
      const toggle = screen.getByRole('button', { name: 'Private' })
      await user.click(toggle)
      expect(toggle).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('heading', { name: 'Off the record.' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Repeat/ })).toBeDisabled()

      await send(user, 'First secret')
      await screen.findByText('First secret answer.')
      await idle()
      await send(user, 'Second secret')
      await screen.findByText('Second secret answer.')
      await idle()

      expect(screen.getByRole('heading', { level: 1, name: 'First secret' })).toBeInTheDocument()
      expect(holder.fake!.requests[1].messages!.slice(1)).toEqual([
        { role: 'user', content: stamped('First secret', browserZone) },
        { role: 'assistant', content: 'First secret answer.' },
        { role: 'user', content: stamped('Second secret', browserZone) },
      ])
      expect(window.location.pathname).toBe('/')
      expect(within(sidebar()).queryByRole('link', { name: 'First secret' })).not.toBeInTheDocument()
      expect(await getStore(session.user.id).list()).toEqual([])
    })

    it('edits a private message and regenerates the reply', async () => {
      holder.fake!.push(
        { chunks: [chunk.content('Original answer.'), chunk.done()] },
        { chunks: [chunk.content('Revised answer.'), chunk.done()] },
      )
      const user = renderApp()
      await user.click(screen.getByRole('button', { name: 'Private' }))
      await send(user, 'Original question')
      await screen.findByText('Original answer.')
      await idle()

      await user.click(screen.getByRole('button', { name: 'Edit message' }))
      const box = screen.getByRole('textbox', { name: 'Edit message' })
      await user.clear(box)
      await user.type(box, 'Revised question{Enter}')
      await screen.findByText('Revised answer.')
      await idle()

      expect(screen.queryByText('Original answer.')).not.toBeInTheDocument()
      expect(holder.fake!.requests[1].messages!.slice(1)).toEqual([{ role: 'user', content: stamped('Revised question', browserZone) }])
      expect(await getStore(session.user.id).list()).toEqual([])
    })

    it('discards the private conversation when leaving it', async () => {
      await seedConversation('Saved chat')
      holder.fake!.push({ chunks: [chunk.content('Hush.'), chunk.done()] })
      const user = renderApp()
      await user.click(screen.getByRole('button', { name: 'Private' }))
      await send(user, 'Whisper')
      await screen.findByText('Hush.')
      await idle()

      // Turning it off starts a fresh, saved conversation.
      await user.click(screen.getByRole('button', { name: 'Private' }))
      expect(screen.getByRole('button', { name: 'Private' })).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('heading', { name: 'Nice to meet you, stranger.' })).toBeInTheDocument()
      expect(screen.queryByText('Hush.')).not.toBeInTheDocument()

      // Opening a saved conversation leaves private mode too.
      await user.click(screen.getByRole('button', { name: 'Private' }))
      await user.click(within(sidebar()).getByRole('link', { name: 'Saved chat' }))
      expect(await screen.findByText('Saved chat', { selector: '.user-bubble' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Private' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('link', { name: /New conversation/ }))
      expect(screen.getByRole('button', { name: 'Private' })).toHaveAttribute('aria-pressed', 'false')
    })
  })

  it('reports a conversation URL that does not exist and starts afresh', async () => {
    window.history.replaceState(null, '', '/c/missing')
    holder.fake!.push({ chunks: [chunk.content('Fresh start.'), chunk.done()] })
    const user = renderApp()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open conversation: Conversation not found')
    expect(screen.getByRole('heading', { name: 'Nice to meet you, stranger.' })).toBeInTheDocument()

    await send(user, 'Something else')
    await screen.findByText('Fresh start.')
    await idle()
    const [created] = await getStore(session.user.id).list()
    expect(window.location.pathname).toBe(`/c/${created.id}`)
  })

  it('archives conversations and restores them', async () => {
    const conversation = await seedConversation('Old plans')
    const user = renderApp()

    await user.click(await within(sidebar()).findByRole('button', { name: 'Archive “Old plans”' }))
    await waitFor(() =>
      expect(within(sidebar()).queryByRole('link', { name: 'Old plans' })).not.toBeInTheDocument(),
    )
    expect(await getStore(session.user.id).get(conversation.id)).toMatchObject({ archived: true })

    await user.click(within(sidebar()).getByRole('button', { name: /^Archived/ }))
    await user.click(await within(sidebar()).findByRole('link', { name: 'Old plans' }))

    // Archived conversations open read-only with a restore prompt.
    expect(await screen.findByText('This conversation is archived.')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Restore to continue' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
    expect(await getStore(session.user.id).get(conversation.id)).toMatchObject({ archived: false })
    await user.click(within(sidebar()).getByRole('button', { name: 'Recent' }))
    expect(within(sidebar()).getByRole('link', { name: 'Old plans' })).toBeInTheDocument()
  })

  it('archives the open conversation from the top bar', async () => {
    const conversation = await seedConversation('Current one')
    const user = renderApp()
    await user.click(await within(sidebar()).findByRole('link', { name: 'Current one' }))
    await screen.findByText('Current one', { selector: '.user-bubble' })

    await user.click(within(screen.getByRole('banner')).getByRole('button', { name: /Archive/ }))
    await screen.findByRole('heading', { name: 'Nice to meet you, stranger.' })
    expect(window.location.pathname).toBe('/')
    expect(await getStore(session.user.id).get(conversation.id)).toMatchObject({ archived: true })
  })

  it('stops a streaming reply and keeps the partial answer', async () => {
    holder.fake!.push({ chunks: [chunk.content('Part one of the answer')], hang: true })
    const user = renderApp()
    await send(user, 'Tell me everything')
    await screen.findByText('Part one of the answer')

    await user.click(screen.getByRole('button', { name: 'Stop generating' }))
    await idle()
    expect(screen.getByText('Part one of the answer')).toBeInTheDocument()

    await waitFor(async () => {
      const [summary] = await getStore(session.user.id).list()
      const saved = await getStore(session.user.id).get(summary.id)
      expect(saved?.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Part one of the answer' })
    })
  })

  it('reports errors, restores the draft and shows notices', async () => {
    vi.stubEnv('OLLAMA_API_KEY', '')
    const user = renderApp()
    await send(user, 'Hello?')
    expect(await screen.findByRole('alert')).toHaveTextContent('OLLAMA_API_KEY is not set')
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Hello?')
    expect(screen.queryByText('Hello?', { selector: '.user-bubble' })).not.toBeInTheDocument()

    vi.stubEnv('OLLAMA_API_KEY', 'test-key')
    holder.fake!.push(
      { error: new HttpError('"kimi-k2.6" does not support thinking', 400) },
      { chunks: [chunk.content('Answer without thinking.'), chunk.done()] },
    )
    await user.selectOptions(screen.getByRole('combobox', { name: 'Thinking' }), 'on')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    expect(await screen.findByText('Answer without thinking.')).toBeInTheDocument()
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('does not support thinking')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lets the user switch models', async () => {
    holder.fake!.push({ chunks: [chunk.content('From gpt-oss.'), chunk.done()] })
    const user = renderApp()
    const select = screen.getByRole('combobox', { name: 'Model' })
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2))
    await user.selectOptions(select, 'gpt-oss:120b')
    await send(user, 'Which model?')
    await screen.findByText('From gpt-oss.')
    expect(holder.fake!.requests[0].model).toBe('gpt-oss:120b')
    expect(window.localStorage.getItem('secret-interface.model')).toBe('gpt-oss:120b')
  })

  describe('switching to the local server', () => {
    const localModels = { models: [{ name: 'qwen3:8b', model: 'qwen3:8b' }] }

    it('lists its models and sends replies there, remembering the choice', async () => {
      holder.fake!.push({ chunks: [chunk.content('From local.'), chunk.done()] })
      const user = renderApp()
      const model = screen.getByRole('combobox', { name: 'Model' })
      await waitFor(() => expect(within(model).getAllByRole('option')).toHaveLength(2))

      holder.fake!.client.list.mockResolvedValueOnce(localModels)
      await user.selectOptions(screen.getByRole('combobox', { name: 'Ollama server' }), 'local')
      await waitFor(() => expect(model).toHaveValue('qwen3:8b'))
      expect(within(model).getAllByRole('option')).toHaveLength(1)
      expect(screen.getByRole('combobox', { name: 'Ollama server' })).toHaveAttribute(
        'title',
        'Models from http://127.0.0.1:11434',
      )

      await send(user, 'Hello local')
      await screen.findByText('From local.')
      expect(holder.fake!.requests[0].model).toBe('qwen3:8b')
      expect(holder.backends.at(-1)).toBe('local')
      expect(window.localStorage.getItem('secret-interface.backend')).toBe('local')
    })

    it('starts on the remembered backend and model', async () => {
      window.localStorage.setItem('secret-interface.backend', 'local')
      window.localStorage.setItem('secret-interface.model.local', 'llama3.2')
      holder.fake!.client.list.mockResolvedValueOnce({
        models: [...localModels.models, { name: 'llama3.2', model: 'llama3.2' }],
      })
      renderApp()
      expect(screen.getByRole('combobox', { name: 'Ollama server' })).toHaveValue('local')
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('llama3.2'))
    })

    it('says so when the local server is unreachable', async () => {
      const user = renderApp()
      await waitFor(() => expect(within(screen.getByRole('combobox', { name: 'Model' })).getAllByRole('option')).toHaveLength(2))
      holder.fake!.client.list.mockRejectedValueOnce(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
      )
      await user.selectOptions(screen.getByRole('combobox', { name: 'Ollama server' }), 'local')
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Could not list models from http://127.0.0.1:11434: Could not connect to Ollama',
      )
      expect(screen.getByRole('combobox', { name: 'Model' })).toBeDisabled()
      expect(screen.getByRole('option', { name: 'No models' })).toBeInTheDocument()
    })
  })

  it('collapses and expands the sidebar, remembering the choice in a cookie', async () => {
    await seedConversation('Kept safe')
    const user = renderApp()
    await within(sidebar()).findByRole('link', { name: 'Kept safe' })

    await user.click(screen.getByRole('button', { name: 'Hide conversations' }))
    expect(sidebar()).toHaveAttribute('inert')
    expect(document.cookie).toContain('secret-interface.sidebar=collapsed')

    await user.click(screen.getByRole('button', { name: 'Show conversations' }))
    expect(sidebar()).not.toHaveAttribute('inert')
    expect(within(sidebar()).getByRole('link', { name: 'Kept safe' })).toBeInTheDocument()
    expect(document.cookie).toContain('secret-interface.sidebar=expanded')
  })

  it('starts collapsed when the page restores that preference', () => {
    renderApp({ sidebarCollapsed: true })
    expect(sidebar()).toHaveAttribute('inert')
    expect(screen.getByRole('button', { name: 'Show conversations' })).toBeInTheDocument()
  })

  it('uses a drawer on small screens and leaves the wide-screen preference alone', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: media === '(max-width: 820px)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    await seedConversation('On the go')
    const user = renderApp({ sidebarCollapsed: true })

    // Collapsing only applies to wide screens; the drawer starts closed.
    expect(sidebar()).not.toHaveAttribute('inert')
    expect(sidebar()).not.toHaveAttribute('data-open')

    await user.click(screen.getByRole('button', { name: 'Show conversations' }))
    expect(sidebar()).toHaveAttribute('data-open')
    await user.click(await within(sidebar()).findByRole('link', { name: 'On the go' }))
    await waitFor(() => expect(sidebar()).not.toHaveAttribute('data-open'))
    expect(document.cookie).not.toContain('secret-interface.sidebar')
  })

  describe('scheduled conversations', () => {
    async function schedulePrompt(user: ReturnType<typeof userEvent.setup>, text: string) {
      await user.click(screen.getByRole('button', { name: 'Repeat' }))
      await user.type(screen.getByRole('textbox', { name: 'Message' }), `${text}{Enter}`)
    }

    async function seedSchedule(overrides: Parameters<ReturnType<typeof getScheduleStore>['update']>[1] = () => {}) {
      const store = getScheduleStore()
      const schedule = store.create({
        userId: session.user.id,
        prompt: 'Top news',
        rule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
      })
      await store.save(schedule)
      // Up to date unless a test says otherwise, so opening the app doesn't start it.
      await store.update(schedule.id, (s) => {
        s.lastRunAt = '2026-11-01T09:00:00.000Z'
        overrides(s)
      })
      return schedule
    }

    it('schedules the composer text in one step, using the chosen model, without sending it', async () => {
      const user = renderApp()
      await schedulePrompt(user, 'Top news, briefly')

      const notice = await screen.findByText(/Scheduled “Top news, briefly”: Every day at 09:00\. First run:/)
      expect(notice).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
      expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
      expect(holder.fake!.client.chat).not.toHaveBeenCalled()

      const list = within(sidebar()).getByRole('list', { name: 'Schedules' })
      expect(list).toHaveTextContent('Top news, briefly')
      expect(list).toHaveTextContent('Scheduled · Every day at 09:00')

      const [saved] = await getScheduleStore().list(session.user.id)
      expect(saved).toMatchObject({ prompt: 'Top news, briefly', model: 'kimi-k2.6', conversationId: null })
    })

    it('offers weekdays, weekly and monthly, and waits until the choice is complete', async () => {
      const user = renderApp()
      await user.click(screen.getByRole('button', { name: 'Repeat' }))
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Report')
      const picker = screen.getByRole('group', { name: 'Schedule' })

      await user.click(within(picker).getByRole('button', { name: 'Weekdays' }))
      expect(picker).toHaveTextContent('Weekdays at 09:00')

      await user.click(within(picker).getByRole('button', { name: 'Monthly' }))
      await user.clear(within(picker).getByRole('spinbutton'))
      await user.type(within(picker).getByRole('spinbutton'), '15')
      expect(picker).toHaveTextContent('Day 15 of each month at 09:00')

      await user.click(within(picker).getByRole('button', { name: 'Weekly' }))
      const days = within(picker).getByRole('group', { name: 'Days' })
      for (const day of within(days).getAllByRole('button')) {
        if (day.getAttribute('aria-pressed') === 'true') await user.click(day)
      }
      expect(screen.getByRole('button', { name: 'Schedule' })).toBeDisabled()
      expect(picker).toHaveTextContent('Pick when this should run.')

      await user.click(within(days).getByRole('button', { name: 'Mon' }))
      await user.click(within(days).getByRole('button', { name: 'Wed' }))
      expect(picker).toHaveTextContent('Every Mon, Wed at 09:00')
      await user.click(screen.getByRole('button', { name: 'Schedule' }))

      await waitFor(async () => {
        expect((await getScheduleStore().list(session.user.id))[0]?.rule).toMatchObject({ kind: 'weekly', weekdays: [1, 3] })
      })
    })

    it('can schedule from an archived conversation, which cannot be replied to', async () => {
      const old = await seedConversation('Old chat', true)
      window.history.replaceState(null, '', `/c/${old.id}`)
      const user = renderApp()
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled())
      await schedulePrompt(user, 'Top news')
      expect(await screen.findByText(/Scheduled “Top news”/)).toBeInTheDocument()
      expect(await getStore(session.user.id).get(old.id)).toMatchObject({ archived: true })
    })

    it('leaves the normal send behaviour alone when Repeat is switched back off', async () => {
      holder.fake!.push({ chunks: [chunk.content('Sent normally.'), chunk.done()] })
      const user = renderApp()
      await user.click(screen.getByRole('button', { name: 'Repeat' }))
      await user.click(screen.getByRole('button', { name: 'Repeat' }))
      await send(user, 'Just once')
      expect(await screen.findByText('Sent normally.')).toBeInTheDocument()
      expect(await getScheduleStore().list(session.user.id)).toEqual([])
    })

    it('shows a run through to unread, then completed once it is opened', async () => {
      holder.fake!.push({ chunks: [chunk.content('Monday report'), chunk.done()] })
      await seedSchedule()
      const user = renderApp()
      await user.click(within(sidebar()).getByRole('button', { name: 'Scheduled' }))
      await user.click(await within(sidebar()).findByRole('button', { name: 'Run “Top news” now' }))

      const badge = await within(sidebar()).findByRole('button', { name: 'Scheduled, 1 unread' }, { timeout: 5000 })
      expect(badge).toBeInTheDocument()

      await user.click(within(sidebar()).getByRole('button', { name: 'Recent' }))
      await user.click(await within(sidebar()).findByRole('link', { name: 'Unread: Top news' }))
      expect(await screen.findByText('Monday report')).toBeInTheDocument()

      await waitFor(() => expect(within(sidebar()).getByRole('button', { name: 'Scheduled' })).toBeInTheDocument())
      await user.click(within(sidebar()).getByRole('button', { name: 'Scheduled' }))
      expect(within(sidebar()).getByRole('list', { name: 'Schedules' })).toHaveTextContent('Completed')
      expect((await getScheduleStore().list(session.user.id))[0].unread).toBe(false)
    })

    it('runs a schedule that comes due while the app stays open, with no server clock', async () => {
      holder.fake!.push({ chunks: [chunk.content('Due report'), chunk.done()] })
      const schedule = await seedSchedule()
      const user = renderApp()
      await user.click(within(sidebar()).getByRole('button', { name: 'Scheduled' }))
      expect(await within(sidebar()).findByRole('button', { name: 'Run “Top news” now' })).toBeInTheDocument()
      expect(holder.fake!.client.chat).not.toHaveBeenCalled()

      // Comes due while the tab is in the background; looking at the tab again is enough to start it.
      await getScheduleStore().update(schedule.id, (s) => {
        s.nextRunAt = new Date(Date.now() - 60_000).toISOString()
      })
      document.dispatchEvent(new Event('visibilitychange'))

      expect(await within(sidebar()).findByRole('button', { name: 'Scheduled, 1 unread' }, { timeout: 5000 })).toBeInTheDocument()
      expect(holder.fake!.client.chat).toHaveBeenCalledTimes(1)
      expect(new Date((await getScheduleStore().get(schedule.id))!.nextRunAt!).getTime()).toBeGreaterThan(Date.now())
    })

    it('swaps in the new report when the open conversation refreshes, keeping the unsent draft', async () => {
      const report = await seedConversation('Top news')
      await seedSchedule((s) => {
        s.conversationId = report.id
        s.lastRunAt = '2026-11-01T09:00:00.000Z'
      })
      holder.fake!.push({ chunks: [chunk.content('Tuesday report'), chunk.done()] })
      window.history.replaceState(null, '', `/c/${report.id}`)
      const user = renderApp()
      expect(await screen.findByText(/An answer about/)).toBeInTheDocument()
      expect(await screen.findByText(/Each run replaces this conversation, including replies/)).toBeInTheDocument()
      await user.type(screen.getByRole('textbox', { name: 'Message' }), 'unsent')

      await user.click(within(sidebar()).getByRole('button', { name: 'Scheduled' }))
      await user.click(within(sidebar()).getByRole('button', { name: 'Run “Top news” now' }))

      expect(await screen.findByText('Tuesday report', {}, { timeout: 5000 })).toBeInTheDocument()
      expect(screen.queryByText(/An answer about/)).not.toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('unsent')
      // Read on arrival, since it is already on screen.
      await waitFor(async () => expect((await getScheduleStore().list(session.user.id))[0].unread).toBe(false))
    })

    it('blocks replies while the open conversation refreshes', async () => {
      const report = await seedConversation('Top news')
      const schedule = await seedSchedule((s) => {
        s.conversationId = report.id
      })
      holder.fake!.push({ chunks: [chunk.content('Slow')], hang: true })
      window.history.replaceState(null, '', `/c/${report.id}`)
      const user = renderApp()
      await user.click(within(sidebar()).getByRole('button', { name: 'Scheduled' }))
      await user.click(await within(sidebar()).findByRole('button', { name: 'Run “Top news” now' }))

      expect(await screen.findByText(/Refreshing\. The new report/)).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled()

      await user.click(within(sidebar()).getByRole('button', { name: 'Delete schedule “Top news”' }))
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
      expect(await getScheduleStore().get(schedule.id)).toBeNull()
      expect(await getStore(session.user.id).get(report.id)).not.toBeNull()
    })

    it('says so when a run fails and keeps showing the last report', async () => {
      const report = await seedConversation('Top news')
      await seedSchedule((s) => {
        s.conversationId = report.id
        s.lastRunAt = '2026-11-01T09:00:00.000Z'
        s.lastError = 'Rate limited by Ollama (429)'
      })
      // Opening the app retries it; this retry fails too.
      holder.fake!.push({ error: new Error('Rate limited by Ollama (429)') })
      window.history.replaceState(null, '', `/c/${report.id}`)
      renderApp()
      await waitFor(() => expect(holder.fake!.client.chat).toHaveBeenCalledTimes(1))
      expect(
        await screen.findByText(/The last run failed, so this is the previous report/, {}, { timeout: 5000 }),
      ).toBeInTheDocument()
      expect(screen.getByText(/An answer about/)).toBeInTheDocument()
    })

    it('starts every schedule that is not up to date when the app opens', async () => {
      const report = await seedConversation('Top news')
      await seedSchedule((s) => {
        s.conversationId = report.id
        s.lastRunAt = '2026-11-01T09:00:00.000Z'
        s.lastError = 'fetch failed'
      })
      holder.fake!.push({ chunks: [chunk.content('Fresh report'), chunk.done()] })
      window.history.replaceState(null, '', `/c/${report.id}`)
      renderApp()

      expect(await screen.findByText('Fresh report', {}, { timeout: 5000 })).toBeInTheDocument()
      expect(screen.queryByText(/The last run failed/)).not.toBeInTheDocument()
      expect((await getScheduleStore().list(session.user.id))[0].lastError).toBeNull()
      expect(holder.fake!.client.chat).toHaveBeenCalledTimes(1)
    })
  })
})
