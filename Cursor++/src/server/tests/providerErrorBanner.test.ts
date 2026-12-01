import { Code } from '@connectrpc/connect'
import { expect, it } from 'vitest'
import { ErrorDetailsSchema } from '../gen/aiserver_v1_shared_pb'
import { makeProviderError } from '../handlers/errors'

it('summarizes a gateway challenge while keeping the retry button', () => {
  const error = makeProviderError(new Error('HTTP 403: <!doctype html><html><title>Vercel Security Checkpoint</title></html>'))
  const banner = error.findDetails(ErrorDetailsSchema)[0]?.details
  expect(banner).toMatchObject({ title: 'Upstream gateway security check', isRetryable: true })
  expect(banner?.detail).toContain('HTTP 403')
  expect(banner?.detail).not.toContain('<html>')
})

it('still treats an ordinary forbidden response as an authentication failure', () => {
  const error = makeProviderError(new Error('HTTP 403: access denied'))
  expect(error.findDetails(ErrorDetailsSchema)[0]?.details).toMatchObject({ detail: 'HTTP 403: access denied', isRetryable: false })
})

it('marks HTTP 400 / model_not_found / unsupported model errors as non-retryable FailedPrecondition', () => {
  const err = Object.assign(
    new Error('400 ChatGPT: The \'gpt-6.2-sol\' model is not supported when using Codex with a ChatGPT account. (HTTP 400, model_not_found)'),
    { status: 400 },
  )
  const connectErr = makeProviderError(err)
  expect(connectErr.code).toBe(Code.FailedPrecondition)
  expect(connectErr.findDetails(ErrorDetailsSchema)[0]?.details).toMatchObject({
    title: 'BYOK request rejected',
    isRetryable: false,
  })
})

it('marks plain-message 400 / 422 / model_not_found errors non-retryable without false positives on transient timings', () => {
  const plain400 = makeProviderError(new Error('400 bad_request: invalid parameter'))
  expect(plain400.code).toBe(Code.FailedPrecondition)
  expect(plain400.findDetails(ErrorDetailsSchema)[0]?.details?.isRetryable).toBe(false)

  const rateLimit = makeProviderError(Object.assign(new Error('429 rate limited, retry after 400ms'), { status: 429 }))
  expect(rateLimit.code).toBe(Code.Unavailable)
  expect(rateLimit.findDetails(ErrorDetailsSchema)[0]?.details?.isRetryable).toBe(true)
})
