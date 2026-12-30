import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const git = (...args) => execFileSync('git', args, { cwd: resolve(import.meta.dirname, '..') })
const sha = data => createHash('sha256').update(data).digest('hex')
const revision = git('rev-parse', '--verify', (process.argv[3] ?? 'HEAD') + '^{commit}').toString().trim()
const target = resolve(process.argv[2])
const show = path => git('show', revision + ':' + path)
const pkg = JSON.parse(show('package-lock.json'))
const dependencies = Object.fromEntries(['jszip','fast-csv','@xmldom/xmldom'].map(name =>
  [name, pkg.packages['node_modules/' + name].version]))
const manifest = { version:1, revision, dependencies, files:{} }
const sources = [
  'coverage','index','lexical','limits','locations','plan','render-preflight','scope','segments','types',
  ...['docx','office','pptx','table-sums','text','xlsx'].map(name => 'readers/' + name)
].map(name => name + '.ts')
await mkdir(target)
for (const name of [...sources, 'portable.json']) {
  const bytes = show(name === 'portable.json' ? 'test/documents/portable.json' : 'src/documents/core/' + name)
  manifest.files[name] = sha(bytes)
  await mkdir(dirname(resolve(target, name)), { recursive:true })
  await writeFile(resolve(target, name), bytes, { flag:'wx' })
}
const content = JSON.stringify(manifest, null, 2) + '\n'
await writeFile(resolve(target, 'manifest.json'), content, { flag:'wx' })
console.log('revision',revision,'manifest',sha(content))
