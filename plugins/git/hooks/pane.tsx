// The git pane: one line per repo (the session's repo and its submodules) with
// buttons that run the /git: commands (a ⋯ button shows the less used ones on
// a line of their own), a row of commands for the whole session, and a desktop
// right-click menu row that opens or closes the pane.
// Every button runs a /git: command as if typed, so the command's own rules
// and judgement apply; git itself only feeds the display.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { GitPr, GitRepo } from '../types'

const PANE = 'git'
const TITLE = 'Git tools'
const REFRESH_MS = 15000
// How long a branch's PR lookup is reused before gh is asked again.
const PR_TTL_MS = 60000

const repos = atom({ plugin: 'git', key: 'repos' } as const, [] as GitRepo[], {
  shape: 'repos-6',
})
const busy = atom({ plugin: 'git', key: 'busy' } as const, '')
const problem = atom({ plugin: 'git', key: 'problem' } as const, '')
// The paths of the repos whose ⋯ line is open.
const expanded = atom({ plugin: 'git', key: 'expanded' } as const, [] as string[])

type $ = EngineInterface

// The installed version, read from this plugin's own plugin.json so it always
// matches what is loaded. Undefined until read, or if it can't be read.
let version: string | undefined

async function loadVersion($: $): Promise<string | undefined> {
  if (version !== undefined) {
    return version
  }
  try {
    const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as {
      version?: unknown
    }
    if (typeof manifest.version === 'string') {
      version = manifest.version
    }
  } catch {
    // Leave it unknown: the pane works the same without it.
  }

  return version
}

async function git($: $, args: string[], cwd?: string) {
  try {
    const argv = cwd === undefined ? ['git', ...args] : ['git', '-C', cwd, ...args]
    const run = await $.process.run(argv, { timeoutMs: 15000 })
    return { isOk: run.exitCode === 0, out: run.stdout.trim() }
  } catch {
    return { isOk: false, out: '' }
  }
}

// The newest PR whose head is the branch, in any state, from the repo's own
// remote. Null when there is none, or gh isn't installed or signed in.
const prCache = new Map<string, { pr: GitPr | null; at: number }>()

async function branchPr($: $, path: string, branch: string): Promise<GitPr | null> {
  const key = `${path}
${branch}`
  const cached = prCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < PR_TTL_MS) {
    return cached.pr
  }
  let pr: GitPr | null = null
  try {
    const run = await $.process.run(
      ['gh', 'pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,url,state,headRefOid'],
      { cwd: path, timeoutMs: 15000 },
    )
    if (run.exitCode === 0) {
      const found = (
        JSON.parse(run.stdout) as { number: number; url: string; state: string; headRefOid: string }[]
      )[0]
      if (found !== undefined) {
        pr = { number: found.number, url: found.url, state: found.state.toLowerCase(), head: found.headRefOid }
      }
    }
  } catch {
    // Leave it out: the pane works the same without it.
  }
  prCache.set(key, { pr, at: Date.now() })

  return pr
}

const lastSegment = (path: string) => path.split('/').filter(Boolean).pop() ?? path

// A submodule's default is the branch the host's .gitmodules tracks, if any.
async function defaultBranchOf($: $, path: string, tracked?: string) {
  if (tracked !== undefined && tracked !== '') {
    return tracked
  }
  const head = await git($, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], path)

  return head.isOk ? head.out.replace(/^origin\//, '') : 'main'
}

// A changed submodule pointer whose commit isn't on the submodule's default branch.
async function pointerWarning($: $, root: string, sub: string) {
  const path = `${root}/${sub}`
  const subDefault = await defaultBranchOf($, path, await trackedBranch($, root, sub))
  const onDefault = await git($, ['merge-base', '--is-ancestor', 'HEAD', `origin/${subDefault}`], path)
  if (onDefault.isOk) {
    return undefined
  }
  const branch = await git($, ['symbolic-ref', '--short', '-q', 'HEAD'], path)
  const sha = await git($, ['rev-parse', '--short', 'HEAD'], path)
  const where = branch.isOk && branch.out !== '' ? branch.out : 'detached'

  return `${sub} pointer → ${where} @ ${sha.out}`
}

async function trackedBranch($: $, root: string, sub: string) {
  const branch = await git($, ['config', '-f', '.gitmodules', '--get', `submodule.${sub}.branch`], root)

  return branch.isOk ? branch.out : undefined
}

async function readRepo($: $, path: string, arg: string, name: string, tracked?: string): Promise<GitRepo> {
  const [head, defaultBranch, status, sha, remote] = await Promise.all([
    git($, ['symbolic-ref', '--short', '-q', 'HEAD'], path),
    defaultBranchOf($, path, tracked),
    git($, ['status', '--porcelain=v2', '--ignore-submodules=dirty'], path),
    git($, ['rev-parse', 'HEAD'], path),
    git($, ['remote', 'get-url', 'origin'], path),
  ])
  const branch = head.isOk && head.out !== '' ? head.out : null
  const lines = status.out.split('\n').filter(line => line !== '' && !line.startsWith('#'))
  // Porcelain v2: `1 XY <sub> …` where <sub> starts with S for a submodule.
  const pointers = lines
    .map(line => line.split(' '))
    .filter(fields => fields[0] === '1' && (fields[2] ?? '').startsWith('S'))
    .map(fields => fields.slice(8).join(' '))
  // Ordinary (1) and renamed (2) entries with a change in the index column.
  const staged = lines
    .map(line => line.split(' '))
    .filter(fields => (fields[0] === '1' || fields[0] === '2') && !(fields[1] ?? '.').startsWith('.')).length

  const onWorkBranch = branch !== null && branch !== defaultBranch
  const [ahead, park, from, pr] = await Promise.all([
    branch === null
      ? Promise.resolve({ isOk: false, out: '0' })
      : git($, ['rev-list', '--count', `origin/${defaultBranch}..HEAD`], path),
    branch === null
      ? Promise.resolve({ isOk: false, out: '' })
      : git($, ['config', '--get', `branch.${branch}.splitPark`], path),
    branch === null
      ? Promise.resolve({ isOk: false, out: '' })
      : git($, ['config', '--get', `branch.${branch}.splitFrom`], path),
    onWorkBranch ? branchPr($, path, branch) : Promise.resolve(null),
  ])

  // A merged PR published the commits up to its head. Only those added
  // since count as to publish; with its head unknown here, assume all did.
  const total = ahead.isOk ? Number(ahead.out) || 0 : 0
  let unpublished = total
  if (pr !== null && pr.state === 'merged') {
    const since = await git($, ['rev-list', '--count', `${pr.head}..HEAD`], path)
    unpublished = since.isOk ? Math.min(total, Number(since.out) || 0) : 0
  }

  const warnings: string[] = []
  for (const sub of pointers) {
    const warning = await pointerWarning($, path, sub)
    if (warning !== undefined) {
      warnings.push(warning)
    }
  }

  return {
    path,
    arg,
    name,
    branch,
    defaultBranch,
    changed: lines.length,
    staged,
    isPointerOnly: lines.length > 0 && pointers.length === lines.length,
    ahead: unpublished,
    published: total - unpublished,
    isParked: park.isOk && park.out !== '',
    splitFrom: from.isOk && from.out !== '' ? from.out : null,
    pr,
    warnings,
    commit: sha.isOk ? sha.out : '',
    remote: remote.isOk ? remote.out.replace(/\.git$/, '').toLowerCase() : '',
    pinnedBy: null,
    alsoAt: [],
    behindCopy: null,
  }
}

// Among rows that are checkouts of the same remote, mark each one whose commit
// is an ancestor of another's with how far behind it is. The check runs in
// the newer checkout, which holds both commits; diverged copies get no mark.
async function markOlderCopies($: $, shown: GitRepo[]) {
  for (const older of shown) {
    if (older.remote === '' || older.commit === '') {
      continue
    }
    for (const newer of shown) {
      if (newer === older || newer.remote !== older.remote || newer.commit === older.commit) {
        continue
      }
      const isAncestor = await git($, ['merge-base', '--is-ancestor', older.commit, newer.commit], newer.path)
      if (!isAncestor.isOk) {
        continue
      }
      const count = await git($, ['rev-list', '--count', `${older.commit}..${newer.commit}`], newer.path)
      const behind = count.isOk ? Number(count.out) || 0 : 0
      if (behind > (older.behindCopy?.count ?? 0)) {
        older.behindCopy = { count: behind, host: newer.pinnedBy ?? newer.name }
      }
    }
  }
}

// The repo that pins a submodule: the deepest other submodule whose path holds
// it, else the session's repo.
function hostOf(sub: string, subs: string[], rootName: string) {
  const parent = subs
    .filter(other => other !== sub && sub.startsWith(`${other}/`))
    .sort((a, b) => b.length - a.length)[0]

  return parent === undefined ? rootName : lastSegment(parent)
}

// Checkouts of the same remote collapse into the first (shallowest) one when
// they match it: clean, same commit, nothing to flag, and on the same branch
// or detached (as `git submodule update` leaves a checkout). Any that differ
// keep a row of their own, labelled with the repo that pins them, as does the
// first.
function consolidate(list: GitRepo[], hosts: Map<string, string>, root: string) {
  const shown: GitRepo[] = []
  for (const repo of list) {
    const first = repo.remote === '' ? undefined : shown.find(other => other.remote === repo.remote)
    if (first === undefined) {
      shown.push(repo)
      continue
    }
    const isSame =
      repo.changed === 0 &&
      repo.ahead === 0 &&
      !repo.isParked &&
      repo.warnings.length === 0 &&
      (repo.branch === first.branch || repo.branch === null) &&
      repo.commit === first.commit
    if (isSame) {
      const path = repo.path.slice(root.length + 1)
      first.alsoAt.push(repo.branch === null && first.branch !== null ? `${path} (detached)` : path)
    } else {
      first.pinnedBy = hosts.get(first.path) ?? null
      shown.push({ ...repo, pinnedBy: hosts.get(repo.path) ?? null })
    }
  }

  return shown
}

let isRefreshing = false
let isRefreshWanted = false

async function refresh($: $): Promise<void> {
  if (isRefreshing) {
    isRefreshWanted = true
    return
  }
  isRefreshing = true
  try {
    // The session's project root, not its current directory: a `cd` (Claude's
    // own included) moves the current directory, and with it the repo git finds.
    const top = await git($, ['rev-parse', '--show-toplevel'], await $.session.root())
    if (!top.isOk) {
      await update($, repos, () => [])
      await update($, problem, () => "This session isn't in a git repo.")
      return
    }
    const root = top.out
    const subs = (await git($, ['submodule', 'status', '--recursive'], root)).out
      .split('\n')
      .filter(line => line !== '' && !line.startsWith('-'))
      .map(line => line.slice(1).split(' ')[1] ?? '')
      .filter(sub => sub !== '')

    const list = await Promise.all([
      // Each button names its repo by absolute path: `.` or a relative path is
      // read against Claude's shell directory, which a `cd` can move.
      readRepo($, root, root, lastSegment(root)),
      ...subs.map(async sub =>
        readRepo(
          $,
          `${root}/${sub}`,
          `${root}/${sub}`,
          lastSegment(sub),
          await trackedBranch($, root, sub),
        ),
      ),
    ])
    const hosts = new Map(subs.map(sub => [`${root}/${sub}`, hostOf(sub, subs, lastSegment(root))]))
    const shown = consolidate(list, hosts, root)
    await markOlderCopies($, shown)
    await update($, repos, () => shown)
    await update($, problem, () => '')
  } finally {
    isRefreshing = false
    if (isRefreshWanted) {
      isRefreshWanted = false
      void refresh($)
    }
  }
}

async function runCommand($: $, command: string, arg: string) {
  const typed = `/${command}${arg === '' ? '' : ` ${arg}`}`
  await update($, busy, () => typed)
  try {
    await $.command.run({ command, args: arg })
  } catch (err) {
    await update($, busy, () => '')
    $.ui.toast(`${typed} didn't run: ${String(err)}`)
  }
}

async function openPane($: $) {
  await $.ui.open({ id: PANE, title: TITLE })
  await refresh($)
}

async function isPaneShown($: $) {
  return (await $.ui.panes()).some(pane => pane.id === PANE && pane.isShown)
}

function summary(repo: GitRepo) {
  const parts: string[] = []
  if (repo.changed > 0) {
    parts.push(`${repo.changed} changed${repo.isPointerOnly ? ' (pointer only)' : ''}`)
  }
  if (repo.published > 0) {
    parts.push(`${repo.published} published`)
  }
  if (repo.ahead > 0) {
    parts.push(`${repo.ahead} to publish`)
  }

  return parts.length === 0 ? 'clean' : parts.join(' · ')
}

// Why a command doesn't apply to the repo now; undefined when it does.
function unavailable(repo: GitRepo, command: string): string | undefined {
  const isResume = command === 'git:split-resume'
  if (repo.isParked) {
    return isResume ? undefined : 'edits are parked here, so resume the split first'
  }
  const onWorkBranch = repo.branch !== null && repo.branch !== repo.defaultBranch
  const hasChanges = repo.changed > 0
  switch (command) {
    case 'git:stage':
      return hasChanges ? undefined : 'nothing to stage'
    case 'git:commit':
      return hasChanges ? undefined : 'nothing to commit'
    case 'git:commit-staged':
      return repo.staged > 0 ? undefined : 'nothing staged'
    case 'git:publish-committed':
      return onWorkBranch && repo.ahead > 0 ? undefined : 'no commits to publish'
    case 'git:publish':
      return hasChanges || (onWorkBranch && repo.ahead > 0) ? undefined : 'nothing to publish'
    case 'git:split-commits':
      if (!hasChanges) {
        return 'no edits to split'
      }
      if (!onWorkBranch) {
        return 'needs a work branch, not ' + (repo.branch ?? 'a detached HEAD')
      }
      return repo.splitFrom === null ? undefined : 'this is already a split branch'
    case 'git:merged':
      return onWorkBranch ? undefined : 'not on a work branch'
    default:
      return repo.splitFrom !== null ? undefined : 'no split to resume'
  }
}

// Per-repo commands behind the ⋯ button, on a line under the main buttons.
const MORE: readonly (readonly [string, string])[] = [
  ['git:stage', 'Stage'],
  ['git:commit-staged', 'Commit staged'],
  ['git:publish-committed', 'Publish committed'],
]

// Commands for the session as a whole, in a row of their own under the repos.
const OTHER: readonly (readonly [string, string])[] = [['git:prune', 'Prune merged branches']]

const MAIN: readonly (readonly [string, string])[] = [
  ['git:commit', 'Commit'],
  ['git:publish', 'Publish'],
  ['git:merged', 'Merged'],
  ['git:split-commits', 'Split'],
  ['git:split-resume', 'Resume split'],
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'git-pane',
      description: 'Show the Git tools pane: Git commands for each repo',
    })
    $.clock.every(REFRESH_MS, () => {
      void (async () => {
        if (await isPaneShown($)) {
          await refresh($)
        }
      })()
    })
    void refresh($)

    return started
  })

  on('command.run', { command: 'git-pane' }, async $ => {
    await openPane($)

    return { text: 'Git tools pane opened.' }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await update($, busy, () => '')
    void refresh($)

    return done
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Link, Text } = $.ui.resolve(e)
    const list = await read($, repos)
    const running = await read($, busy)
    const issue = await read($, problem)
    const v = await loadVersion($)
    const open = await read($, expanded)

    const buttons = (repo: GitRepo, set: typeof MAIN) =>
      set.map(([command, label]) => {
        const why = unavailable(repo, command)

        return (
          <Button
            key={`${repo.path}:${command}`}
            dimColor={why !== undefined}
            variant={why === undefined && repo.isParked ? 'primary' : undefined}
            onPress={() =>
              why === undefined ? runCommand($, command, repo.arg) : $.ui.toast(`${label}: ${why}`)
            }
          >
            {label}
          </Button>
        )
      })

    return (
      <Box flexDirection="column" gap={1}>
        {issue !== '' && <Text color="error">{issue}</Text>}
        {list.map(repo => (
          <Box key={repo.path} flexDirection="column">
            <Text>
              <Text bold>{repo.name}</Text>
              {repo.pinnedBy !== null && <Text dimColor> in {repo.pinnedBy}</Text>} · <Text color="suggestion">{repo.branch ?? 'detached'}</Text> ·{' '}
              <Text color={repo.changed > 0 || repo.ahead > 0 ? 'warning' : 'subtle'}>{summary(repo)}</Text>
              {repo.behindCopy !== null && (
                <Text color="warning">
                  {' '}
                  · {repo.behindCopy.count} commit{repo.behindCopy.count === 1 ? '' : 's'} behind the copy in{' '}
                  {repo.behindCopy.host}
                </Text>
              )}
              {repo.splitFrom !== null && <Text dimColor> · split from {repo.splitFrom}</Text>}
            </Text>
            {repo.pr !== null && (
              <Text>
                <Link href={repo.pr.url}>PR #{repo.pr.number}</Link>
                <Text color={repo.pr.state === 'open' ? 'success' : 'subtle'}> · {repo.pr.state}</Text>
              </Text>
            )}
            {repo.alsoAt.map(path => (
              <Text key={path} dimColor>
                also at {path} · same commit
              </Text>
            ))}
            {repo.isParked && <Text color="warning">edits parked by a split</Text>}
            {repo.warnings.map(warning => (
              <Text color="warning">{warning}</Text>
            ))}
            <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop="sm">
              {buttons(repo, MAIN)}
              <Button
                key={`${repo.path}:more`}
                dimColor={!open.includes(repo.path)}
                onPress={() =>
                  update($, expanded, paths =>
                    paths.includes(repo.path) ? paths.filter(path => path !== repo.path) : [...paths, repo.path],
                  )
                }
              >
                ⋯
              </Button>
            </Box>
            {open.includes(repo.path) && (
              <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop="sm">
                {buttons(repo, MORE)}
              </Box>
            )}
          </Box>
        ))}
        <Box flexDirection="column">
          <Text bold>Other commands</Text>
          <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop="sm">
            {OTHER.map(([command, label]) => (
              <Button key={command} onPress={() => runCommand($, command, '')}>
                {label}
              </Button>
            ))}
          </Box>
        </Box>
        {running !== '' && <Text dimColor>Running {running}</Text>}
        {v !== undefined && <Text dimColor>Git tools v{v}</Text>}
      </Box>
    )
  })

  // Right-click menu: only the row that opens or closes the pane; every
  // command is a button on the pane itself.
  on('ui.render', { component: 'ContextMenu' }, async ($, e) => {
    const { Button } = $.ui.resolve(e)

    return (await isPaneShown($)) ? (
      <Button key="git:pane" label="Close Git tools" onPress={() => $.ui.close({ id: PANE })}>
        Close Git tools
      </Button>
    ) : (
      <Button key="git:pane" label="Open Git tools" onPress={() => openPane($)}>
        Open Git tools
      </Button>
    )
  })
}
