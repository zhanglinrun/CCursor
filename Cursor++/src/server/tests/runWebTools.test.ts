import { createClient, createRouterTransport } from '@connectrpc/connect'
import { expect, it, vi } from 'vitest'
import { AiService } from '../gen/aiserver_v1_pb'
import { performWebFetch, performWebSearch } from '../handlers/agent/web'
import registerAiService from '../services/core/AiService'

vi.mock('../handlers/agent/web', () => ({
  performWebFetch: vi.fn(),
  performWebSearch: vi.fn(),
}))

const client = createClient(AiService, createRouterTransport(registerAiService))

it('returns local search results in the native document format', async () => {
  vi.mocked(performWebSearch).mockResolvedValueOnce([{ url: 'https://example.com', title: 'Example', chunk: 'Search result' }])
  expect(await client.runWebSearch({ searchTerm: 'test query' })).toMatchObject({
    answer: 'Example\nSearch result',
    documents: [{ url: 'https://example.com', title: 'Example', text: 'Search result' }],
  })
  expect(performWebSearch).toHaveBeenCalledWith('test query')
})

it('returns fetched markdown as the success oneof', async () => {
  const url = 'https://example.com'
  vi.mocked(performWebFetch).mockResolvedValueOnce({ url, markdown: '# Example' })
  expect((await client.runWebFetch({ url })).result).toMatchObject({ case: 'success', value: { content: '# Example' } })
  expect(performWebFetch).toHaveBeenCalledWith(url)
})

it.each([
  [new DOMException('This operation was aborted', 'AbortError'), true],
  [new Error('Invalid or blocked URL'), false],
])('returns a native fetch error', async (error, isTimeout) => {
  vi.mocked(performWebFetch).mockRejectedValueOnce(error)
  expect((await client.runWebFetch({ url: 'https://example.com' })).result).toMatchObject({
    case: 'error',
    value: { error: error.message, isTimeout },
  })
})

it('returns a model-restricted error for RunGenerateImage in BYOK mode', async () => {
  expect((await client.runGenerateImage({ description: 'a cat', modelId: 'model-0wl5bk' })).result).toMatchObject({
    case: 'error',
    value: { modelRestricted: true },
  })
})
