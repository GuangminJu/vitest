import fs from 'node:fs'
import { cleanUrl } from '@vitest/utils/helpers'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'pathe'

export interface StaleSymlink {
  linkPath: string
  expected: string
  actual: string | null
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//
const UNC_PREFIX_RE = /^\/\/[^/]+\/[^/]+\//

export function normalizeFsPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

function isVirtualPath(filePath: string): boolean {
  return filePath.startsWith('\0') || filePath.startsWith('virtual:')
}

export function isPathWithin(filePath: string, dirPath: string): boolean {
  if (filePath === dirPath) {
    return true
  }
  const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`
  return filePath.startsWith(prefix)
}

export function splitAbsolutePath(normalizedPath: string): {
  root: string
  segments: string[]
} | null {
  let root: string
  if (WINDOWS_DRIVE_RE.test(normalizedPath)) {
    root = normalizedPath.slice(0, 3)
  } else {
    const uncMatch = UNC_PREFIX_RE.exec(normalizedPath)
    if (uncMatch) {
      root = uncMatch[0]
    } else if (normalizedPath.startsWith('/')) {
      root = '/'
    } else {
      return null
    }
  }
  const rest = normalizedPath.slice(root.length)
  const segments = rest ? rest.split('/').filter(Boolean) : []
  return { root, segments }
}

export function parseBarePackageSpecifier(specifier: string): {
  pkgName: string
  scope: string | undefined
  subpath: string
} | null {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.includes(':')
  ) {
    return null
  }
  const parts = specifier.split('/')
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || !parts[1]) {
      return null
    }
    return {
      pkgName: `${parts[0]}/${parts[1]}`,
      scope: parts[0],
      subpath: parts.slice(2).join('/'),
    }
  }
  return {
    pkgName: parts[0],
    scope: undefined,
    subpath: parts.slice(1).join('/'),
  }
}

function isDirectRelativeMatch(candidate: string, resolved: string): boolean {
  if (resolved === candidate) {
    return true
  }
  if (resolved.startsWith(`${candidate}.`) && !resolved.includes('/', candidate.length)) {
    return true
  }
  if (resolved.startsWith(`${candidate}/index.`) && !resolved.includes('/', candidate.length + 1)) {
    return true
  }
  return false
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  )
}

function hasExplainingSymlink(symlinks: Record<string, string>, resolved: string): boolean {
  for (const target of Object.values(symlinks)) {
    if (isPathWithin(resolved, target)) {
      return true
    }
  }
  return false
}

/**
 * Per-run memoized symlink/junction resolver used by `FileSystemModuleCache`.
 *
 * Uses `fs.realpathSync` (not `fs.realpathSync.native` or `fs.promises.realpath`)
 * because Node's JS realpath implementation preserves Windows junction drive-letter
 * casing (`c:\` vs `C:\`), matching Vite's resolver and detecting drive-letter
 * retargeting of Windows junctions.
 */
export class SymlinkResolutionCache {
  private realpaths = new Map<string, string | null>()
  private linkStates = new Map<string, boolean | null>()

  clear(): void {
    this.realpaths.clear()
    this.linkStates.clear()
  }

  resolveRealpath(filePath: string): string | null {
    const key = normalizeFsPath(filePath)
    if (this.realpaths.has(key)) {
      return this.realpaths.get(key)!
    }
    let resolved: string | null = null
    try {
      resolved = normalizeFsPath(fs.realpathSync(key))
    } catch {
      resolved = null
    }
    this.realpaths.set(key, resolved)
    return resolved
  }

  /**
   * Returns `true` for a symlink or Windows junction, `false` for a regular
   * file/directory, and `null` when the entry does not exist or cannot be stated.
   */
  getLinkState(filePath: string): boolean | null {
    const key = normalizeFsPath(filePath)
    if (this.linkStates.has(key)) {
      return this.linkStates.get(key)!
    }
    let state: boolean | null = null
    try {
      const stats = fs.lstatSync(key, { throwIfNoEntry: false })
      state = stats ? stats.isSymbolicLink() : null
    } catch {
      state = null
    }
    this.linkStates.set(key, state)
    return state
  }

  findStaleSymlink(symlinks: Record<string, string> | undefined): StaleSymlink | undefined {
    if (!symlinks) {
      return undefined
    }
    for (const [linkPath, expected] of Object.entries(symlinks)) {
      const actual = this.resolveRealpath(linkPath)
      if (actual !== expected) {
        return { linkPath, expected, actual }
      }
    }
    return undefined
  }

  collectPathSymlinks(targetPath: string, symlinks: Record<string, string>): boolean {
    const normalized = normalizeFsPath(targetPath)
    const parsed = splitAbsolutePath(normalized)
    if (!parsed) {
      return false
    }
    let found = false
    let current = parsed.root
    for (let i = 0; i < parsed.segments.length; i++) {
      current = i === 0 ? `${current}${parsed.segments[i]}` : `${current}/${parsed.segments[i]}`
      const state = this.getLinkState(current)
      if (state === null) {
        break
      }
      if (state) {
        const real = this.resolveRealpath(current)
        if (real != null) {
          symlinks[current] = real
          found = true
        }
      }
    }
    return found
  }

  collectImportDependencies(
    importerId: string,
    rawIds: Iterable<string> | undefined,
    resolvedId: string,
    resolvedFile: string | null,
    symlinks: Record<string, string>,
    specifiers: Record<string, string>,
  ): void {
    const cleanResolved = normalizeFsPath(cleanUrl(resolvedId))
    if (!cleanResolved || isVirtualPath(cleanResolved)) {
      return
    }

    if (resolvedFile && !isVirtualPath(resolvedFile)) {
      const normalizedFile = normalizeFsPath(resolvedFile)
      const actualRealpath = this.resolveRealpath(normalizedFile)
      if (actualRealpath != null && actualRealpath !== normalizedFile) {
        symlinks[normalizedFile] = actualRealpath
      }
    }

    if (!rawIds) {
      return
    }

    const cleanImporter = normalizeFsPath(cleanUrl(importerId))
    const importerDir = dirname(cleanImporter)
    const resolvedExt = extname(cleanResolved)
    const resolvedBase = basename(cleanResolved)

    // Inspect absolute paths first (e.g. inner `vite:alias` targets) so bare
    // aliases whose symlink was already recorded don't also trigger a `resolveId` fallback.
    const absoluteRawIds: string[] = []
    const otherRawIds: string[] = []
    for (const rawId of rawIds) {
      const cleanRaw = cleanUrl(rawId)
      if (!cleanRaw || isVirtualPath(cleanRaw)) {
        continue
      }
      if (isAbsolute(cleanRaw)) {
        absoluteRawIds.push(rawId)
      } else {
        otherRawIds.push(rawId)
      }
    }

    for (const rawId of absoluteRawIds) {
      const cleanRaw = normalizeFsPath(cleanUrl(rawId))
      if (cleanRaw === cleanResolved) {
        continue
      }
      this.collectCandidateSymlinks(cleanRaw, resolvedExt, resolvedBase, symlinks)
    }

    for (const rawId of otherRawIds) {
      const cleanRaw = cleanUrl(rawId)
      if (isRelativeSpecifier(cleanRaw)) {
        const candidate = normalizeFsPath(resolve(importerDir, cleanRaw))
        if (isDirectRelativeMatch(candidate, cleanResolved)) {
          continue
        }
        const found = this.collectCandidateSymlinks(candidate, resolvedExt, resolvedBase, symlinks)
        if (!found && !hasExplainingSymlink(symlinks, cleanResolved)) {
          specifiers[rawId] = resolvedId
        }
        continue
      }

      const bare = parseBarePackageSpecifier(cleanRaw)
      if (bare) {
        const explained = this.collectBarePackageSymlinks(
          importerDir,
          bare.pkgName,
          bare.scope,
          bare.subpath,
          cleanResolved,
          resolvedExt,
          resolvedBase,
          symlinks,
        )
        if (!explained && !hasExplainingSymlink(symlinks, cleanResolved)) {
          specifiers[rawId] = resolvedId
        }
        continue
      }

      if (!hasExplainingSymlink(symlinks, cleanResolved)) {
        specifiers[rawId] = resolvedId
      }
    }
  }

  private collectCandidateSymlinks(
    candidate: string,
    resolvedExt: string,
    resolvedBase: string,
    symlinks: Record<string, string>,
  ): boolean {
    let found = this.collectPathSymlinks(candidate, symlinks)
    if (this.getLinkState(candidate) === null) {
      if (resolvedExt) {
        found = this.collectPathSymlinks(`${candidate}${resolvedExt}`, symlinks) || found
      }
      if (resolvedBase) {
        found = this.collectPathSymlinks(join(candidate, resolvedBase), symlinks) || found
      }
    }
    return found
  }

  private collectBarePackageSymlinks(
    startDir: string,
    pkgName: string,
    scope: string | undefined,
    subpath: string,
    cleanResolved: string,
    resolvedExt: string,
    resolvedBase: string,
    symlinks: Record<string, string>,
  ): boolean {
    let dir = startDir
    while (dir) {
      const nodeModulesDir = normalizeFsPath(join(dir, 'node_modules'))
      if (scope) {
        const scopePath = `${nodeModulesDir}/${scope}`
        if (this.getLinkState(scopePath) === true) {
          const scopeReal = this.resolveRealpath(scopePath)
          if (scopeReal != null) {
            symlinks[scopePath] = scopeReal
          }
        }
      }

      const pkgPath = `${nodeModulesDir}/${pkgName}`
      const pkgState = this.getLinkState(pkgPath)
      if (pkgState !== null) {
        if (pkgState) {
          const pkgReal = this.resolveRealpath(pkgPath)
          if (pkgReal != null) {
            symlinks[pkgPath] = pkgReal
            if (subpath) {
              this.collectCandidateSymlinks(
                normalizeFsPath(join(pkgReal, subpath)),
                resolvedExt,
                resolvedBase,
                symlinks,
              )
            }
            if (isPathWithin(cleanResolved, pkgReal)) {
              return true
            }
          }
        } else {
          this.collectPathSymlinks(pkgPath, symlinks)
          if (subpath) {
            this.collectCandidateSymlinks(
              normalizeFsPath(join(pkgPath, subpath)),
              resolvedExt,
              resolvedBase,
              symlinks,
            )
          }
          if (isPathWithin(cleanResolved, pkgPath)) {
            return true
          }
        }
        return false
      }

      const parent = dirname(dir)
      if (parent === dir) {
        break
      }
      dir = parent
    }
    return false
  }
}
