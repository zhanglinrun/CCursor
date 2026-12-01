import type { ConnectRouter } from '@connectrpc/connect'
import type { RunInferenceClientMessage } from '../../gen/runInference_v1_pb'
import { fromBinary } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import {
  InferenceService,
  RunInferenceClientMessageSchema,
  RunInferenceImagePrecaptionOutcome,
} from '../../gen/runInference_v1_pb'
import { claimInferenceSession } from '../../handlers/agent/session'
import { InferenceQueue, runInference } from '../../handlers/inference/runInferenceHandler'
import { logger } from '../../logger'

export default (router: ConnectRouter) => {
  router.service(InferenceService, {
    async* runInferenceSSE({ requestId }, { signal }) {
      if (!requestId)
        throw new ConnectError('Request ID is required', Code.InvalidArgument)
      const input = new InferenceQueue<RunInferenceClientMessage>()
      const release = claimInferenceSession(requestId, (bytes) => {
        try {
          const frame = fromBinary(RunInferenceClientMessageSchema, bytes)
          if (frame.message.case)
            input.push(frame)
        }
        catch (error) {
          logger.warn({ requestId, bytes: bytes.length, error }, '[INFERENCE] invalid BidiAppend frame')
        }
      })
      try {
        yield* runInference(input, signal)
      }
      finally {
        release()
        input.close()
      }
    },
    runInference: (input, context) => runInference(input, context.signal),
    recordAgentFollowupClassification: async () => ({}),
    recordAgentPostTurnLabeling: async () => ({}),
    startRunInferenceImagePrecaption: async () => ({ outcome: RunInferenceImagePrecaptionOutcome.SKIPPED }),
  })
}
