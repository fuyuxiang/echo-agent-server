import { expect, it } from 'vitest'
import { loadConfig, testConfig } from '../src/config.js'
import { searchPolicy } from '../src/projects/conversation-search.js'

const base = { ECHO_JWT_SECRET:'J'.repeat(40), ECHO_MASTER_KEY:Buffer.alloc(32,1).toString('base64') }

it('requires separate production opt-ins for answers, documents and task inputs', () => {
  const off = loadConfig(base)
  expect(off).toMatchObject({projectEchoAnalysis:false, projectEchoDocuments:false, projectTaskChatFiles:false})
  expect(searchPolicy(off)).toBeUndefined()
  const captions = loadConfig({...base,ECHO_PROJECT_ANALYSIS:'true'})
  expect(captions).toMatchObject({projectEchoAnalysis:true, projectEchoDocuments:false, projectTaskChatFiles:false})
  const text = loadConfig({...base,ECHO_PROJECT_ANALYSIS:'true',ECHO_PROJECT_ANALYSIS_DOCUMENTS:'1'})
  expect(text).toMatchObject({projectEchoDocuments:true, projectTaskChatFiles:false})
  const tasks = loadConfig({...base,ECHO_PROJECT_TASK_CHAT_FILES:'1'})
  expect(tasks).toMatchObject({projectEchoAnalysis:false,projectTaskChatFiles:true})
  expect(() => loadConfig({...base,ECHO_PROJECT_TASK_CHAT_FILES:'invalid'})).toThrow()
  expect(testConfig({projectEchoDocuments:false,projectTaskChatFiles:false})).toMatchObject({projectEchoDocuments:false,projectTaskChatFiles:false})
})

it('keeps public search unavailable without analysis or an approved HTTPS host', () => {
  expect(searchPolicy(loadConfig({...base,ECHO_PROJECT_SEARCH_URL:'https://approved.test'}))).toBeUndefined()
  expect(searchPolicy(loadConfig({...base,ECHO_PROJECT_ANALYSIS:'true',ECHO_PROJECT_SEARCH_URL:'http://plain.test'}))).toBeUndefined()
  expect(searchPolicy(loadConfig({...base,ECHO_PROJECT_ANALYSIS:'true',ECHO_PROJECT_SEARCH_URL:'https://approved.test'}))).toMatchObject({host:'approved.test'})
})
