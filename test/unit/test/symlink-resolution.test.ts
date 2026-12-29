import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, test } from 'vitest'
import {
  isPathWithin,
  normalizeFsPath,
  parseBarePackageSpecifier,
  splitAbsolutePath,
  SymlinkResolutionCache,
} from '../../../packages/vitest/src/node/cache/symlinkResolution'

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
const tempDirs: string[] = []

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vitest-symlink-unit-'))
  tempDirs.push(dir)
  return normalizeFsPath(dir)
}

function repointDirLink(linkPath: string, targetPath: string): void {
  rmSync(linkPath, { force: true, recursive: true })
  symlinkSync(targetPath, linkPath, dirLinkType)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { force: true, recursive: true })
  }
})

describe('symlinkResolution helpers', () => {
  test('parses bare and scoped package specifiers', () => {
    expect(parseBarePackageSpecifier('a')).toEqual({
      pkgName: 'a',
      scope: undefined,
      subpath: '',
    })
    expect(parseBarePackageSpecifier('a/sub/file.js')).toEqual({
      pkgName: 'a',
      scope: undefined,
      subpath: 'sub/file.js',
    })
    expect(parseBarePackageSpecifier('@scope/pkg')).toEqual({
      pkgName: '@scope/pkg',
      scope: '@scope',
      subpath: '',
    })
    expect(parseBarePackageSpecifier('@scope/pkg/dist/index.js')).toEqual({
      pkgName: '@scope/pkg',
      scope: '@scope',
      subpath: 'dist/index.js',
    })
    expect(parseBarePackageSpecifier('./local.js')).toBeNull()
    expect(parseBarePackageSpecifier('/abs/file.js')).toBeNull()
    expect(parseBarePackageSpecifier('virtual:foo')).toBeNull()
    expect(parseBarePackageSpecifier('#internal')).toBeNull()
    expect(parseBarePackageSpecifier('@scope')).toBeNull()
  })

  test('splits POSIX, Windows drive, and UNC absolute paths without treating roots as segments', () => {
    expect(splitAbsolutePath('/a/b/c')).toEqual({ root: '/', segments: ['a', 'b', 'c'] })
    expect(splitAbsolutePath('C:/Users/dev/pkg')).toEqual({
      root: 'C:/',
      segments: ['Users', 'dev', 'pkg'],
    })
    expect(splitAbsolutePath('//server/share/dir/file.js')).toEqual({
      root: '//server/share/',
      segments: ['dir', 'file.js'],
    })
    expect(splitAbsolutePath('relative/path')).toBeNull()
  })

  test('checks path containment case-sensitively without prefix confusion', () => {
    expect(isPathWithin('/repo/packages/a/index.js', '/repo/packages/a')).toBe(true)
    expect(isPathWithin('/repo/packages/a', '/repo/packages/a')).toBe(true)
    expect(isPathWithin('/repo/packages/ab/index.js', '/repo/packages/a')).toBe(false)
    expect(isPathWithin('c:/repo/packages/a/index.js', 'C:/repo/packages/a')).toBe(false)
  })
})

describe('SymlinkResolutionCache', () => {
  test('detects repointed, deleted, and replaced workspace links without false misses', () => {
    const root = makeTmpDir()
    const pkgA = `${root}/packages/a`
    const pkgB = `${root}/packages/b`
    const linkPath = `${root}/node_modules/a`
    mkdirSync(pkgA, { recursive: true })
    mkdirSync(pkgB, { recursive: true })
    mkdirSync(`${root}/node_modules`, { recursive: true })
    writeFileSync(`${pkgA}/index.js`, 'export const x = 1\n')
    writeFileSync(`${pkgB}/index.js`, 'export const x = 1\n')
    repointDirLink(linkPath, pkgA)

    const cache = new SymlinkResolutionCache()
    const symlinks: Record<string, string> = {}
    const specifiers: Record<string, string> = {}
    const resolvedA = cache.resolveRealpath(`${pkgA}/index.js`)!

    cache.collectImportDependencies(
      `${root}/same.test.js`,
      ['a'],
      resolvedA,
      resolvedA,
      symlinks,
      specifiers,
    )

    expect(symlinks).toEqual({ [linkPath]: cache.resolveRealpath(pkgA)! })
    expect(specifiers).toEqual({})
    expect(cache.findStaleSymlink(symlinks)).toBeUndefined()

    // Repointing while keeping the old target on disk invalidates after cache reset.
    repointDirLink(linkPath, pkgB)
    cache.clear()
    expect(cache.findStaleSymlink(symlinks)).toEqual({
      linkPath,
      expected: cache.resolveRealpath(pkgA)!,
      actual: cache.resolveRealpath(pkgB)!,
    })

    // Deleting the link reports actual: null.
    rmSync(linkPath, { force: true, recursive: true })
    cache.clear()
    expect(cache.findStaleSymlink(symlinks)).toEqual({
      linkPath,
      expected: cache.resolveRealpath(pkgA)!,
      actual: null,
    })

    // Replacing the link with a real directory changes realpath to linkPath itself.
    mkdirSync(linkPath, { recursive: true })
    cache.clear()
    expect(cache.findStaleSymlink(symlinks)).toEqual({
      linkPath,
      expected: cache.resolveRealpath(pkgA)!,
      actual: cache.resolveRealpath(linkPath)!,
    })
  })

  test('detects chained link repointing when only the intermediate hop changes', () => {
    const root = makeTmpDir()
    const pkgA = `${root}/packages/a`
    const pkgB = `${root}/packages/b`
    const hopPath = `${root}/links/hop`
    const linkPath = `${root}/node_modules/a`
    mkdirSync(pkgA, { recursive: true })
    mkdirSync(pkgB, { recursive: true })
    mkdirSync(`${root}/links`, { recursive: true })
    mkdirSync(`${root}/node_modules`, { recursive: true })
    writeFileSync(`${pkgA}/index.js`, 'export const x = 1\n')
    writeFileSync(`${pkgB}/index.js`, 'export const x = 1\n')
    repointDirLink(hopPath, pkgA)
    repointDirLink(linkPath, hopPath)

    const cache = new SymlinkResolutionCache()
    const symlinks: Record<string, string> = {}
    const specifiers: Record<string, string> = {}
    const resolvedA = cache.resolveRealpath(`${pkgA}/index.js`)!

    cache.collectImportDependencies(
      `${root}/same.test.js`,
      ['a'],
      resolvedA,
      resolvedA,
      symlinks,
      specifiers,
    )
    expect(cache.findStaleSymlink(symlinks)).toBeUndefined()

    repointDirLink(hopPath, pkgB)
    cache.clear()
    expect(cache.findStaleSymlink(symlinks)).toEqual({
      linkPath,
      expected: cache.resolveRealpath(pkgA)!,
      actual: cache.resolveRealpath(pkgB)!,
    })
  })

  test('records zero symlinks or specifiers for direct non-symlink relative imports', () => {
    const root = makeTmpDir()
    mkdirSync(`${root}/src`, { recursive: true })
    writeFileSync(`${root}/src/b.ts`, 'export const b = 1\n')

    const cache = new SymlinkResolutionCache()
    const realRoot = cache.resolveRealpath(root)!
    const resolvedB = `${realRoot}/src/b.ts`
    const symlinks: Record<string, string> = {}
    const specifiers: Record<string, string> = {}

    cache.collectImportDependencies(
      `${realRoot}/src/a.ts`,
      ['./b'],
      resolvedB,
      resolvedB,
      symlinks,
      specifiers,
    )

    expect(symlinks).toEqual({})
    expect(specifiers).toEqual({})
  })

  test('records scoped package links and aliased absolute symlink paths without specifier fallback', () => {
    const root = makeTmpDir()
    const pkgA = `${root}/packages/scoped-a`
    const linkPath = `${root}/node_modules/@myorg/pkg`
    mkdirSync(pkgA, { recursive: true })
    mkdirSync(`${root}/node_modules/@myorg`, { recursive: true })
    writeFileSync(`${pkgA}/sub.js`, 'export const x = 1\n')
    repointDirLink(linkPath, pkgA)

    const cache = new SymlinkResolutionCache()
    const resolvedSub = cache.resolveRealpath(`${pkgA}/sub.js`)!
    const symlinks: Record<string, string> = {}
    const specifiers: Record<string, string> = {}

    cache.collectImportDependencies(
      `${root}/src/test.js`,
      ['@myorg/pkg/sub.js'],
      resolvedSub,
      resolvedSub,
      symlinks,
      specifiers,
    )
    expect(symlinks).toEqual({ [linkPath]: cache.resolveRealpath(pkgA)! })
    expect(specifiers).toEqual({})

    // Aliased import observed alongside its inner resolved absolute symlink path.
    const aliasSymlinks: Record<string, string> = {}
    const aliasSpecifiers: Record<string, string> = {}
    cache.collectImportDependencies(
      `${root}/src/test.js`,
      ['@alias/sub.js', `${linkPath}/sub.js`],
      resolvedSub,
      resolvedSub,
      aliasSymlinks,
      aliasSpecifiers,
    )
    expect(aliasSymlinks[linkPath]).toBe(cache.resolveRealpath(pkgA)!)
    expect(aliasSpecifiers).toEqual({})
  })

  test.runIf(process.platform === 'win32')(
    'preserves Windows junction drive-letter casing in resolveRealpath',
    () => {
      const root = makeTmpDir()
      const pkgA = `${root}/packages/a`
      const linkPath = `${root}/node_modules/a`
      mkdirSync(pkgA, { recursive: true })
      mkdirSync(`${root}/node_modules`, { recursive: true })
      const winTarget = pkgA.replaceAll('/', '\\')
      const lowerTarget = winTarget[0].toLowerCase() + winTarget.slice(1)
      const upperTarget = winTarget[0].toUpperCase() + winTarget.slice(1)

      repointDirLink(linkPath, lowerTarget)
      const cache = new SymlinkResolutionCache()
      const lowerResolved = cache.resolveRealpath(linkPath)
      expect(lowerResolved?.[0]).toBe(winTarget[0].toLowerCase())

      const symlinks = { [linkPath]: lowerResolved! }
      repointDirLink(linkPath, upperTarget)
      cache.clear()

      const stale = cache.findStaleSymlink(symlinks)
      expect(stale?.linkPath).toBe(linkPath)
      expect(stale?.expected[0]).toBe(winTarget[0].toLowerCase())
      expect(stale?.actual?.[0]).toBe(winTarget[0].toUpperCase())
    },
  )
})
