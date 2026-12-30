import { expect, it } from 'vitest'
import { loadConfig, testConfig } from '../../src/config.js'

it('keeps all document additions opt-in and independent of the project and task grants', () => {
  const { jwtSecret, masterKey } = testConfig()
  const env = { ECHO_JWT_SECRET: jwtSecret, ECHO_MASTER_KEY: masterKey }
  expect(loadConfig(env)).toMatchObject({ documentPlanner:false, directDocumentVision:false, wordPageRender:false, scopedFileInput:false })
  expect(loadConfig({ ...env, ECHO_DOCUMENT_PLANNER:'1', ECHO_DIRECT_DOCUMENT_VISION:'true',
    ECHO_WORD_PAGE_RENDER:'true', ECHO_SCOPED_FILE_INPUT:'1' })).toMatchObject({
    documentPlanner:true, directDocumentVision:true, wordPageRender:true, scopedFileInput:true,
    projectEchoAnalysis:false, projectEchoDocuments:false, projectTaskChatFiles:false
  })
})
