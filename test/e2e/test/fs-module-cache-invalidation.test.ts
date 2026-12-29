import { mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'pathe'
import { expect, test } from 'vitest'
import { readModuleCacheFolders, runInlineTests, runVitest, useTmpFS } from '#test-utils'

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'

function repointDirLink(linkPath: string, targetPath: string) {
  rmSync(linkPath, { force: true, recursive: true })
  symlinkSync(targetPath, linkPath, dirLinkType)
}

function cacheTimestamps(cachePath: string) {
  const folders = readModuleCacheFolders(cachePath)
  expect(folders).toHaveLength(1)
  return readdirSync(folders[0]).map((file) => [file, statSync(join(folders[0], file)).mtimeMs])
}

// The import check must not report a false miss, or the cache is rewritten on
// every run: virtual modules resolve to ids that are not files.
test('an unchanged module graph is served from the cache', async () => {
  const cold = await runInlineTests({
    'vitest.config.js': /* js */ `
      export default {
        plugins: [
          {
            name: 'answer',
            resolveId(id) {
              if (id === 'virtual:answer') return '\\0virtual:answer'
            },
            load(id) {
              if (id === '\\0virtual:answer') return 'export const answer = 42'
            },
          },
        ],
        test: {
          fsModuleCache: true,
          fsModuleCachePath: './node_modules/.vitest-fs-cache',
        },
      }
    `,
    'src/a.ts': /* ts */ `
      import { answer } from 'virtual:answer'
      import { value } from './b'
      export const sum = answer + value
    `,
    'src/b.ts': `export const value = 1`,
    'src/a.test.ts': /* ts */ `
      import { expect, it } from 'vitest'
      import { sum } from './a'
      it('reads it', () => {
        expect(sum).toBe(43)
      })
    `,
  })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  const cachePath = join(cold.root, 'node_modules/.vitest-fs-cache')
  const timestamps = cacheTimestamps(cachePath)
  expect(timestamps.length).toBeGreaterThan(1)

  const warm = await runVitest({ root: cold.root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  expect(cacheTimestamps(cachePath)).toEqual(timestamps)
})

// An id can look like an absolute path without being a file, so the url does
// not give it back. Windows cannot run such a module: its url has no drive
// letter, which is not a valid file url there.
test.skipIf(process.platform === 'win32')(
  'an import with an id that its url does not give back is served from the cache',
  async () => {
    const cold = await runInlineTests({
      'vitest.config.js': /* js */ `
        export default {
          plugins: [
            {
              name: 'base',
              resolveId(id) {
                if (id === 'virtual:base' || id === '/virtual/base') return '/virtual/base'
              },
              load(id) {
                if (id === '/virtual/base') return 'export const base = 42'
              },
            },
          ],
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'src/a.ts': /* ts */ `
        import { base } from 'virtual:base'
        export const sum = base + 1
      `,
      'src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { sum } from './a'
        it('reads it', () => {
          expect(sum).toBe(43)
        })
      `,
    })
    expect(cold.stderr).toBe('')
    expect(cold.errorTree()).toMatchInlineSnapshot(`
      {
        "src/a.test.ts": {
          "reads it": "passed",
        },
      }
    `)
    await cold.ctx?.close()

    const cachePath = join(cold.root, 'node_modules/.vitest-fs-cache')
    const timestamps = cacheTimestamps(cachePath)
    expect(timestamps.length).toBeGreaterThan(1)

    const warm = await runVitest({ root: cold.root })
    expect(warm.stderr).toBe('')
    expect(warm.errorTree()).toMatchInlineSnapshot(`
      {
        "src/a.test.ts": {
          "reads it": "passed",
        },
      }
    `)
    expect(cacheTimestamps(cachePath)).toEqual(timestamps)
  },
)

// A cached transform embeds the resolved URLs of its imports, so it has to be
// dropped when those imports no longer resolve to the same modules, even if
// the importer's own source did not change (a branch switch renames a file).
test('a cached importer is re-transformed after its dependency is renamed', async () => {
  const structure = {
    'src/a.ts': `export { value } from './b'`,
    'src/b.ts': `export const value = 1`,
    'src/a.test.ts': /* ts */ `
      import { expect, it } from 'vitest'
      import { value } from './a'
      it('reads it', () => {
        expect(value).toBe(1)
      })
    `,
  }
  const config = {
    fsModuleCache: true,
    fsModuleCachePath: './node_modules/.vitest-fs-cache',
  }

  const cold = await runInlineTests(structure, config)
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  cold.fs.renameFile('src/b.ts', 'src/b.tsx')

  const warm = await runVitest({ root: cold.root, ...config })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
})

// Vite only lets a client environment read files outside `server.fs.allow`
// when import analysis saw them being imported. A cached importer skips import
// analysis, so its out-of-root imports have to be registered by the cache.
test('a changed dependency outside the root loads after its importer is served from the cache', async () => {
  const fs = useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      // keeps the workspace root at app/, so shared/ is outside `server.fs.allow`
      'app/pnpm-workspace.yaml': '',
      'app/vitest.config.mjs': /* js */ `
        export default {
          test: {
            environment: 'jsdom',
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'app/src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { value } from '../../shared/index'
        it('reads it', () => {
          expect(value).toBe(1)
        })
      `,
      'shared/index.ts': `export * from './b'`,
      'shared/b.ts': `export const value = 1`,
    },
    false,
  )
  const root = join(fs.root, 'app')

  const cold = await runVitest({ root })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  fs.editFile('shared/b.ts', (content) => `${content}\nexport const probe = 2\n`)

  const warm = await runVitest({ root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
})

// Imports from outside the root are rewritten to /@fs/ urls, which the
// resolver accepts without checking that the file still exists.
test('a cached importer is re-transformed after a dependency outside the root is renamed', async () => {
  const fs = useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      'app/vitest.config.mjs': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'app/src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { value } from '../../shared/index'
        it('reads it', () => {
          expect(value).toBe(1)
        })
      `,
      'shared/index.ts': `export * from './b'`,
      'shared/b.ts': `export const value = 1`,
    },
    false,
  )
  const root = join(fs.root, 'app')

  const cold = await runVitest({ root })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  fs.renameFile('shared/b.ts', 'shared/b.tsx')

  const warm = await runVitest({ root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
})

// Vite keeps a dynamic import that does not resolve as written, and the
// mocker turns static imports into dynamic ones.
test('a cached importer is re-transformed after its unresolved import is created', async () => {
  const fs = useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      'app/pnpm-workspace.yaml': '',
      'app/vitest.config.mjs': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'app/src/nested.test.js': /* js */ `
        import { expect, it } from 'vitest'
        it('loads the shared value', async () => {
          const { value } = await import('../../shared/value.js')
          expect(value).toBe(1)
        })
      `,
      'app/src/format.js': `export const format = (value) => String(value)`,
      'app/src/mocked.test.js': /* js */ `
        import { expect, it, vi } from 'vitest'
        import { value } from '../../shared/value.js'
        import { format } from './format.js'

        vi.mock('./format.js', () => ({ format: (value) => 'mocked ' + value }))

        it('formats the shared value', () => {
          expect(format(value)).toBe('mocked 1')
        })
      `,
    },
    false,
  )
  const root = join(fs.root, 'app')

  const cold = await runVitest({ root })
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/mocked.test.js": {
        "__module_errors__": [
          "Cannot find module '/shared/value.js' imported from <root>/src/mocked.test.js",
        ],
      },
      "src/nested.test.js": {
        "loads the shared value": [
          "Cannot find module '/shared/value.js' imported from <root>/src/nested.test.js",
        ],
      },
    }
  `)
  await cold.ctx?.close()

  fs.createFile('shared/value.js', `export const value = 1`)

  const warm = await runVitest({ root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/mocked.test.js": {
        "formats the shared value": "passed",
      },
      "src/nested.test.js": {
        "loads the shared value": "passed",
      },
    }
  `)
})

// A linked workspace package is resolved through a symlink/junction to its real
// target. When the link is repointed (while the old target still exists), the
// cached importer must be invalidated instead of continuing to load the old target.
test('a cached importer is re-transformed after a linked package is repointed', async () => {
  const pkgJson = JSON.stringify({ name: 'a', version: '1.0.0', type: 'module', main: 'index.js' })
  const pkgIndex = `export const where = import.meta.filename\n`
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'packages/a/package.json': pkgJson,
      'packages/a/index.js': pkgIndex,
      'packages/b/package.json': pkgJson,
      'packages/b/index.js': pkgIndex,
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'same.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { where } from 'a'
        test('resolves link target', () => {
          expect(where.replaceAll('\\\\', '/')).toContain(process.env.EXPECTED_TARGET)
        })
      `,
    },
    false,
  )
  mkdirSync(join(fs.root, 'node_modules'), { recursive: true })
  const linkPath = join(fs.root, 'node_modules', 'a')
  repointDirLink(linkPath, join(fs.root, 'packages', 'a'))

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({ 'same.test.js': { 'resolves link target': 'passed' } })
  await cold.ctx?.close()

  // Unchanged link must remain a cache hit without rewriting cached transforms.
  const cachePath = join(fs.root, 'node_modules/.vitest-fs-cache')
  const timestampsBefore = cacheTimestamps(cachePath)
  const warmHit = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(warmHit.stderr).toBe('')
  expect(warmHit.errorTree()).toEqual({ 'same.test.js': { 'resolves link target': 'passed' } })
  expect(cacheTimestamps(cachePath)).toEqual(timestampsBefore)
  await warmHit.ctx?.close()

  // Repoint the link to packages/b while packages/a still exists on disk.
  repointDirLink(linkPath, join(fs.root, 'packages', 'b'))

  const afterRepoint = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/b/' } })
  expect(afterRepoint.stderr).toBe('')
  expect(afterRepoint.errorTree()).toEqual({
    'same.test.js': { 'resolves link target': 'passed' },
  })
  await afterRepoint.ctx?.close()

  // Subsequent run with the new link unchanged must hit the cache again.
  const timestampsAfter = cacheTimestamps(cachePath)
  const warmAfterRepoint = await runVitest({
    root: fs.root,
    env: { EXPECTED_TARGET: '/packages/b/' },
  })
  expect(warmAfterRepoint.stderr).toBe('')
  expect(warmAfterRepoint.errorTree()).toEqual({
    'same.test.js': { 'resolves link target': 'passed' },
  })
  expect(cacheTimestamps(cachePath)).toEqual(timestampsAfter)
})

test('a cached importer is re-transformed after a chained link target is repointed', async () => {
  const pkgJson = JSON.stringify({ name: 'a', version: '1.0.0', type: 'module', main: 'index.js' })
  const pkgIndex = `export const where = import.meta.filename\n`
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'packages/a/package.json': pkgJson,
      'packages/a/index.js': pkgIndex,
      'packages/b/package.json': pkgJson,
      'packages/b/index.js': pkgIndex,
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'same.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { where } from 'a'
        test('resolves chained target', () => {
          expect(where.replaceAll('\\\\', '/')).toContain(process.env.EXPECTED_TARGET)
        })
      `,
    },
    false,
  )
  mkdirSync(join(fs.root, 'links'), { recursive: true })
  mkdirSync(join(fs.root, 'node_modules'), { recursive: true })
  const hopPath = join(fs.root, 'links', 'hop')
  const linkPath = join(fs.root, 'node_modules', 'a')
  repointDirLink(hopPath, join(fs.root, 'packages', 'a'))
  repointDirLink(linkPath, hopPath)

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({ 'same.test.js': { 'resolves chained target': 'passed' } })
  await cold.ctx?.close()

  // Repoint only the intermediate hop; node_modules/a itself is untouched.
  repointDirLink(hopPath, join(fs.root, 'packages', 'b'))

  const warm = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/b/' } })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toEqual({ 'same.test.js': { 'resolves chained target': 'passed' } })
})

test('a cached importer is re-transformed after a relative directory link is repointed', async () => {
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'targets/a/index.js': `export const where = import.meta.filename\n`,
      'targets/b/index.js': `export const where = import.meta.filename\n`,
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'src/a.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { where } from './linked/index.js'
        test('resolves relative link', () => {
          expect(where.replaceAll('\\\\', '/')).toContain(process.env.EXPECTED_TARGET)
        })
      `,
    },
    false,
  )
  const linkPath = join(fs.root, 'src', 'linked')
  repointDirLink(linkPath, join(fs.root, 'targets', 'a'))

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/targets/a/' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({ 'src/a.test.js': { 'resolves relative link': 'passed' } })
  await cold.ctx?.close()

  repointDirLink(linkPath, join(fs.root, 'targets', 'b'))

  const warm = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/targets/b/' } })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toEqual({ 'src/a.test.js': { 'resolves relative link': 'passed' } })
})

test('a cached importer is re-transformed after a linked package is replaced or deleted', async () => {
  const pkgJson = JSON.stringify({ name: 'a', version: '1.0.0', type: 'module', main: 'index.js' })
  const pkgIndex = `export const where = import.meta.filename\n`
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'packages/a/package.json': pkgJson,
      'packages/a/index.js': pkgIndex,
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'same.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { where } from 'a'
        test('resolves package', () => {
          expect(where.replaceAll('\\\\', '/')).toContain(process.env.EXPECTED_TARGET)
        })
      `,
    },
    false,
  )
  mkdirSync(join(fs.root, 'node_modules'), { recursive: true })
  const linkPath = join(fs.root, 'node_modules', 'a')
  repointDirLink(linkPath, join(fs.root, 'packages', 'a'))

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({ 'same.test.js': { 'resolves package': 'passed' } })
  await cold.ctx?.close()

  // Replace symlink with a real directory at node_modules/a.
  rmSync(linkPath, { force: true, recursive: true })
  mkdirSync(linkPath, { recursive: true })
  writeFileSync(join(linkPath, 'package.json'), pkgJson)
  writeFileSync(join(linkPath, 'index.js'), pkgIndex)

  const replaced = await runVitest({
    root: fs.root,
    env: { EXPECTED_TARGET: '/node_modules/a/' },
  })
  expect(replaced.stderr).toBe('')
  expect(replaced.errorTree()).toEqual({ 'same.test.js': { 'resolves package': 'passed' } })
  await replaced.ctx?.close()

  // Now replace the real directory back with a link to packages/a, then delete the link.
  repointDirLink(linkPath, join(fs.root, 'packages', 'a'))
  const relinked = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(relinked.stderr).toBe('')
  expect(relinked.errorTree()).toEqual({ 'same.test.js': { 'resolves package': 'passed' } })
  await relinked.ctx?.close()

  rmSync(linkPath, { force: true, recursive: true })
  const deleted = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(deleted.exitCode).toBe(1)
})

test('a cached transitive importer is re-transformed after a linked package is repointed', async () => {
  const pkgJson = JSON.stringify({ name: 'a', version: '1.0.0', type: 'module', main: 'index.js' })
  const pkgIndex = `export const where = import.meta.filename\n`
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'packages/a/package.json': pkgJson,
      'packages/a/index.js': pkgIndex,
      'packages/b/package.json': pkgJson,
      'packages/b/index.js': pkgIndex,
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'src/helper.js': `export { where } from 'a'\n`,
      'src/a.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { where } from './helper.js'
        test('resolves transitive link', () => {
          expect(where.replaceAll('\\\\', '/')).toContain(process.env.EXPECTED_TARGET)
        })
      `,
    },
    false,
  )
  mkdirSync(join(fs.root, 'node_modules'), { recursive: true })
  const linkPath = join(fs.root, 'node_modules', 'a')
  repointDirLink(linkPath, join(fs.root, 'packages', 'a'))

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/a/' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({ 'src/a.test.js': { 'resolves transitive link': 'passed' } })
  await cold.ctx?.close()

  repointDirLink(linkPath, join(fs.root, 'packages', 'b'))

  const warm = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/packages/b/' } })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toEqual({ 'src/a.test.js': { 'resolves transitive link': 'passed' } })
})

test.runIf(process.platform === 'win32')(
  'a cached importer is re-transformed when a Windows junction changes drive-letter casing',
  async () => {
    const pkgJson = JSON.stringify({
      name: 'a',
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
    })
    const pkgIndex = `export const where = import.meta.filename\n`
    const fs = useTmpFS(
      {
        'package.json': JSON.stringify({ type: 'module', private: true }),
        'packages/a/package.json': pkgJson,
        'packages/a/index.js': pkgIndex,
        'vitest.config.js': /* js */ `
          export default {
            test: {
              fsModuleCache: true,
              fsModuleCachePath: './node_modules/.vitest-fs-cache',
            },
          }
        `,
        'same.test.js': /* js */ `
          import { expect, test } from 'vitest'
          import { where } from 'a'
          test('matches drive letter case', () => {
            expect(where[0]).toBe(process.env.EXPECTED_DRIVE)
          })
        `,
      },
      false,
    )
    mkdirSync(join(fs.root, 'node_modules'), { recursive: true })
    const linkPath = join(fs.root, 'node_modules', 'a')
    const targetA = join(fs.root, 'packages', 'a').replaceAll('/', '\\')
    const upperDrive = targetA[0].toUpperCase()
    const lowerDrive = targetA[0].toLowerCase()
    const lowerTarget = lowerDrive + targetA.slice(1)
    const upperTarget = upperDrive + targetA.slice(1)

    repointDirLink(linkPath, lowerTarget)
    const cold = await runVitest({ root: fs.root, env: { EXPECTED_DRIVE: lowerDrive } })
    expect(cold.stderr).toBe('')
    expect(cold.errorTree()).toEqual({ 'same.test.js': { 'matches drive letter case': 'passed' } })
    await cold.ctx?.close()

    repointDirLink(linkPath, upperTarget)
    const warm = await runVitest({ root: fs.root, env: { EXPECTED_DRIVE: upperDrive } })
    expect(warm.stderr).toBe('')
    expect(warm.errorTree()).toEqual({ 'same.test.js': { 'matches drive letter case': 'passed' } })
  },
)

test('a cached importer is re-transformed after an externalized scoped package link is repointed', async () => {
  const pkgJson = JSON.stringify({
    name: '@scope/dep',
    version: '1.0.0',
    type: 'module',
    main: 'index.js',
  })
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'node_modules/.store/dep-v1/package.json': pkgJson,
      'node_modules/.store/dep-v1/index.js': `export const version = 'v1'\n`,
      'node_modules/.store/dep-v2/package.json': pkgJson,
      'node_modules/.store/dep-v2/index.js': `export const version = 'v2'\n`,
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'same.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { version } from '@scope/dep'
        test('loads externalized version', () => {
          expect(version).toBe(process.env.EXPECTED_VERSION)
        })
      `,
    },
    false,
  )
  mkdirSync(join(fs.root, 'node_modules', '@scope'), { recursive: true })
  const linkPath = join(fs.root, 'node_modules', '@scope', 'dep')
  repointDirLink(linkPath, join(fs.root, 'node_modules', '.store', 'dep-v1'))

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_VERSION: 'v1' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({
    'same.test.js': { 'loads externalized version': 'passed' },
  })
  await cold.ctx?.close()

  repointDirLink(linkPath, join(fs.root, 'node_modules', '.store', 'dep-v2'))

  const warm = await runVitest({ root: fs.root, env: { EXPECTED_VERSION: 'v2' } })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toEqual({
    'same.test.js': { 'loads externalized version': 'passed' },
  })
})

test('a cached importer is re-transformed after an aliased directory link is repointed', async () => {
  const fs = useTmpFS(
    {
      'package.json': JSON.stringify({ type: 'module', private: true }),
      'targets/a/index.js': `export const where = import.meta.filename\n`,
      'targets/b/index.js': `export const where = import.meta.filename\n`,
      'vitest.config.js': /* js */ `
        import { resolve } from 'node:path'
        export default {
          resolve: {
            alias: {
              '@linked': resolve(import.meta.dirname, 'linked'),
            },
          },
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'same.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { where } from '@linked/index.js'
        test('resolves aliased link', () => {
          expect(where.replaceAll('\\\\', '/')).toContain(process.env.EXPECTED_TARGET)
        })
      `,
    },
    false,
  )
  const linkPath = join(fs.root, 'linked')
  repointDirLink(linkPath, join(fs.root, 'targets', 'a'))

  const cold = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/targets/a/' } })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toEqual({ 'same.test.js': { 'resolves aliased link': 'passed' } })
  await cold.ctx?.close()

  repointDirLink(linkPath, join(fs.root, 'targets', 'b'))

  const warm = await runVitest({ root: fs.root, env: { EXPECTED_TARGET: '/targets/b/' } })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toEqual({ 'same.test.js': { 'resolves aliased link': 'passed' } })
})
